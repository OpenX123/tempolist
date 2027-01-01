//! 账号工作区的同步。规则与 packages/sync/src/engine.ts 对应：推送、拉取、订阅序号、断线退避。
use crate::model::{Change, Mutation, OpError, OpResult};
use crate::store::{now_iso, Item};
use crate::{fail, net, CallError, Inner, Res};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use tokio::runtime::Handle;
use tokio::sync::Notify;
use tokio::task::AbortHandle;

const PROTOCOL: i64 = 1;
const BATCH: usize = 100;
const MAX_WAIT: u64 = 30_000;

/// 与 packages/sync 的 SyncStatus 对应。
#[derive(Clone, Serialize)]
struct Status { phase: &'static str, pending: i64, conflicts: i64, last_synced_at: Option<String>, loading: bool }

pub struct Engine {
    pub id: String,
    pub ws: String,
    core: Arc<Inner>,
    status: Mutex<Status>,
    kick: Notify,
    wake: Notify,
    relink: Notify,
    connected: AtomicBool,
}
/// 丢弃即停止。写库都在两次等待之间完成，不会停在半途，迟到的响应随任务一起丢掉。
pub struct Running { pub engine: Arc<Engine>, task: AbortHandle }
impl Drop for Running { fn drop(&mut self) { self.task.abort() } }

struct Link { http: reqwest::Client, root: String, token: Option<String> }
impl Link {
    async fn call<T: DeserializeOwned>(&self, method: &str, path: &str, body: Option<Value>) -> Res<T> {
        let data = net::request(&self.http, method, &format!("{}/api/v2{path}", self.root), self.token.as_deref(), body.as_ref()).await?;
        Ok(serde_json::from_value(data.unwrap_or_default())?)
    }
}
#[derive(Deserialize)]
struct Capabilities { instance_id: Option<String>, protocol: i64, min_protocol: i64 }
#[derive(Deserialize)]
struct SnapshotPage { version: i64, items: Vec<Change>, next: Option<String> }
#[derive(Deserialize)]
struct Batch { changes: Vec<Change> }
#[derive(Deserialize)]
struct ChangesPage { batches: Vec<Batch>, cursor: i64, has_more: bool }
#[derive(Deserialize)]
struct Results { results: Vec<OpResult> }

/// 可以放进同一个请求的操作。后面的改动依赖前面写过的实体时留到下一次，等前面的冲突先有结论。
fn independent(items: Vec<Item>, limit: usize) -> Vec<Item> {
    fn refs(m: &Mutation) -> impl Iterator<Item = &str> {
        let get = |key: &str| m.changes.as_ref().and_then(|c| c.get(key));
        let tags = get("tag_ids").and_then(Value::as_array).into_iter().flatten();
        std::iter::once(m.id.as_str()).chain(["task_id", "list_id", "parent_id", "prev_id"].into_iter().filter_map(get).chain(tags).filter_map(Value::as_str))
    }
    let mut written = HashSet::new();
    items.into_iter().take(limit).take_while(|item| {
        let free = !item.mutations.iter().flat_map(refs).any(|id| written.contains(id));
        if free { written.extend(item.mutations.iter().map(|m| m.id.clone())) }
        free
    }).collect()
}
fn phase_of(e: &CallError) -> &'static str {
    match e.code.as_str() {
        _ if e.status == 401 => "expired",
        "disabled" => "disabled",
        "upgrade" => "upgrade",
        "insecure_server" => "insecure_server",
        "secret" => "locked",
        _ => "offline",
    }
}

pub fn start(core: Arc<Inner>, rt: &Handle, ws: String, id: String) -> Res<Running> {
    let (pending, conflicts, last, cursor) = {
        let s = core.store();
        let (pending, conflicts) = s.counts(&ws)?;
        (pending, conflicts, s.meta(&ws, "last_synced_at")?, s.cursor(&ws)?)
    };
    let last_synced_at = last.and_then(|v| v.as_str().map(String::from));
    let status = Mutex::new(Status { phase: "syncing", pending, conflicts, last_synced_at, loading: cursor.is_none() });
    let engine = Arc::new(Engine { id, ws, core, status, kick: Notify::new(), wake: Notify::new(), relink: Notify::new(), connected: AtomicBool::new(false) });
    engine.show(|_| {});
    let task = rt.spawn(engine.clone().run()).abort_handle();
    Ok(Running { engine, task })
}
impl Engine {
    fn show(&self, patch: impl FnOnce(&mut Status)) {
        let mut status = self.status.lock().unwrap();
        patch(&mut status);
        self.core.emit(json!({ "type": "status", "engine": self.id, "status": *status }));
    }
    fn count(&self) -> Res<i64> {
        let (pending, conflicts) = self.core.store().counts(&self.ws)?;
        self.show(|s| (s.pending, s.conflicts) = (pending, conflicts));
        Ok(pending)
    }
    /// 界面改动了待发队列。
    pub fn queued(&self) { if self.count().is_ok_and(|pending| pending > 0) { self.kick.notify_one() } }
    /// 立即核对一次。暂停或断线等待中则马上重试。
    pub fn sync_now(&self) { if self.connected.load(SeqCst) { self.kick.notify_one() } else { self.wake.notify_waiters() } }
    /// 回到前台或系统唤醒。睡眠期间连接可能已经失效而本机不知道，所以重新连接，不在旧连接上等超时。
    pub fn foreground(&self) {
        let phase = self.status.lock().unwrap().phase;
        match phase { "idle" => self.relink.notify_waiters(), "offline" | "locked" => self.wake.notify_waiters(), _ => {} }
    }

    async fn run(self: Arc<Self>) {
        let mut failures = 0;
        loop {
            let done = self.connect(&mut failures).await;
            self.connected.store(false, SeqCst);
            let Err(e) = done else { continue };
            if matches!(e.code.as_str(), "storage" | "invalid" | "secret") { self.core.report(&e) }
            let phase = phase_of(&e);
            if let "expired" | "disabled" = phase { self.authorize(phase).await }
            let woken = self.wake.notified(); // 先开始等再告知界面，紧接着的重试才不会丢
            self.show(|s| s.phase = phase);
            // 断线退避重试。身份失效、停用和版本不兼容要等用户处理。
            if let "offline" | "locked" = phase {
                let jitter = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(0.5, |d| f64::from(d.subsec_nanos()) / 1e9);
                let wait = MAX_WAIT.min(1000 << failures.min(5)) as f64 * (0.5 + jitter / 2.0);
                failures += 1;
                tokio::select! { _ = woken => {}, _ = tokio::time::sleep(Duration::from_millis(wait as u64)) => {} }
            } else { woken.await }
        }
    }
    async fn authorize(&self, auth: &'static str) {
        let (core, ws) = (self.core.clone(), self.ws.clone());
        let done = tokio::task::spawn_blocking(move || {
            let token = core.store().info(&ws)?.token;
            core.set_auth(&ws, token, auth)
        }).await;
        if let Ok(Err(e)) = done { self.core.report(&e) }
    }

    /// 正常情况下一直运行，出错时返回。返回 Ok 表示需要立即重新连接。
    async fn connect(&self, failures: &mut u32) -> Res<()> {
        self.show(|s| s.phase = "syncing");
        let info = self.core.store().info(&self.ws)?;
        let token = match info.token {
            Some(token) => Some(token),
            None => {
                let (core, ws) = (self.core.clone(), self.ws.clone());
                tokio::task::spawn_blocking(move || core.secret(&ws)).await.map_err(|e| fail("storage", &e.to_string()))??
            }
        };
        let http = net::client().map_err(|e| fail("storage", &e.to_string()))?;
        let link = Link { http, root: info.server_url.unwrap_or_default().trim_end_matches('/').into(), token };
        let caps: Capabilities = link.call("GET", "/capabilities", None).await?;
        if caps.min_protocol > PROTOCOL || caps.protocol < PROTOCOL { return Err(fail("upgrade", "当前版本与服务器不兼容")) }
        // 同一地址换了实例，原账号的队列不能发给它。
        if caps.instance_id != info.instance_id { return Err(CallError { status: 401, ..fail("instance_changed", "服务器已更换，请重新登录") }) }
        self.connected.store(true, SeqCst);
        let relink = self.relink.notified();
        let mut acked = None;
        self.sync(&link, &mut acked).await?;
        if info.auth != "ok" { self.authorize("ok").await }
        *failures = 0;
        let listen = async {
            let mut events = net::events(&link.http, &link.root, link.token.as_deref()).await?;
            // 首个事件就是当前序号，核对与订阅之间的提交由它补上。
            loop {
                let cursor = events.next().await?;
                if self.core.store().cursor(&self.ws)? != Some(cursor) { self.kick.notify_one() }
            }
        };
        let work = async { loop { self.kick.notified().await; self.sync(&link, &mut acked).await? } };
        tokio::select! { r = listen => r, r = work => r, _ = relink => Ok(()) }
    }
    async fn sync(&self, link: &Link, acked: &mut Option<i64>) -> Res<()> {
        self.show(|s| s.phase = "syncing");
        self.push(link, acked).await?;
        self.pull(link, acked).await?;
        let at = now_iso();
        self.core.store().save_meta(&self.ws, "last_synced_at", &json!(at))?;
        let (pending, conflicts) = self.core.store().counts(&self.ws)?;
        self.show(|s| *s = Status { phase: "idle", pending, conflicts, last_synced_at: Some(at), loading: false });
        Ok(())
    }
    async fn push(&self, link: &Link, acked: &mut Option<i64>) -> Res<()> {
        let mut limit = BATCH;
        loop {
            let batch = independent(self.core.store().outbox(&self.ws)?, limit);
            let Some(first) = batch.first() else { return Ok(()) };
            let operations: Vec<_> = batch.iter().map(|o| json!({ "operation_id": o.operation_id, "mutations": o.mutations })).collect();
            let results = match link.call::<Results>("POST", "/operations", Some(json!({ "operations": operations }))).await {
                Ok(r) => r.results,
                // 整个请求被拒时不知道错在哪一个，改为逐个发送。
                Err(e) if matches!(e.status, 422 | 413) => {
                    if batch.len() > 1 { limit = 1; continue }
                    let error = Some(OpError { code: e.code, message: e.message });
                    vec![OpResult { operation_id: first.operation_id.clone(), status: "rejected".into(), seq: None, conflicts: vec![], error }]
                }
                Err(e) => return Err(e),
            };
            let (failed, applied): (Vec<_>, Vec<_>) = results.into_iter().partition(OpResult::failed);
            self.core.store().acknowledge(&self.ws, &applied)?;
            if !failed.is_empty() {
                self.pull(link, acked).await?; // 先取得云端现值再撤下本机改动，界面不会闪回更早的内容
                for r in &failed { self.core.store().set_aside(&self.ws, r)? }
            }
            self.count()?;
        }
    }
    async fn snapshot(&self, link: &Link) -> Res<i64> {
        let mut items = vec![];
        let mut path = "/snapshot".to_string();
        loop {
            let page: SnapshotPage = link.call("GET", &path, None).await?;
            items.extend(page.items);
            let Some(next) = page.next else {
                self.core.store().replace_snapshot(&self.ws, &items, page.version)?;
                return Ok(page.version);
            };
            let query = reqwest::Url::parse_with_params("http://x", [("version", page.version.to_string()), ("page", next)]).map_err(|e| fail("invalid", &e.to_string()))?;
            path = format!("/snapshot?{}", query.query().unwrap_or_default());
        }
    }
    async fn pull(&self, link: &Link, acked: &mut Option<i64>) -> Res<()> {
        let known = self.core.store().cursor(&self.ws)?;
        let mut rebuilt = known.is_none();
        let mut after = match known { Some(after) => after, None => self.snapshot(link).await? };
        loop {
            match link.call::<ChangesPage>("GET", &format!("/changes?after={after}"), None).await {
                Ok(page) => {
                    if page.cursor != after {
                        let changes: Vec<_> = page.batches.into_iter().flat_map(|b| b.changes).collect();
                        self.core.store().apply_changes(&self.ws, after, &changes, page.cursor)?;
                    }
                    after = page.cursor;
                    if !page.has_more { break }
                }
                Err(e) if e.status == 410 && !rebuilt => { rebuilt = true; after = self.snapshot(link).await? }
                Err(e) => return Err(e),
            }
        }
        if *acked != Some(after) { link.call::<Value>("POST", "/devices/ack", Some(json!({ "cursor": after }))).await?; }
        *acked = Some(after);
        Ok(())
    }
}
