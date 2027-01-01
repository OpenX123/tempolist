//! 安装版的本机存储、同步和提醒计划。不依赖 Tauri，可以脱离界面测试。
mod engine;
mod image;
mod model;
mod net;
mod plan;
mod store;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{mpsc, Arc, Mutex, MutexGuard};
use store::{Info, Store};
use tokio::runtime::Runtime;
use tokio::task::AbortHandle;

/// 平台提供的能力。测试中用内存实现。
pub trait Host: Send + Sync + 'static {
    /// 系统安全存储。会话令牌只放在这里，不进数据库。
    fn secret(&self, key: &str) -> Result<Option<String>, String>;
    /// value 为 None 时删除。
    fn set_secret(&self, key: &str, value: Option<&str>) -> Result<(), String>;
    /// 用整份计划替换系统中已安排的提醒，包含本机全部工作区，按时间升序。相同 id 已经展示过的不得再次展示。
    fn schedule(&self, plan: &[Reminder]);
    /// 桌面小组件显示的内容可能变了。用得上的平台才调用 content 读取，格式见 Store::widget。
    fn widget(&self, _content: &dyn Fn() -> Option<Value>) {}
    /// 小组件有未落库的编辑时拒绝退出。获准后暂停新勾选，直到退出事务结束。
    fn begin_logout(&self) -> Result<bool, String> { Ok(true) }
    fn end_logout(&self, _ws: &str, _committed: bool) -> Result<(), String> { Ok(()) }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Reminder {
    /// 工作区、任务和触发时刻共同决定，改期后不同。
    pub id: String,
    pub workspace: String,
    pub task_id: String,
    /// Unix 毫秒。
    pub at: i64,
    /// 可以直接展示的文字。非活跃账号默认已隐去任务内容。
    pub title: String,
}

/// 界面据 code 区分处理。http 请求失败时 status 为服务器状态码，连不上为 0。
#[derive(Clone, Debug, Serialize)]
pub struct CallError {
    pub code: String,
    pub message: String,
    pub status: u16,
}

type Emit = Arc<dyn Fn(Value) + Send + Sync>;
type Res<T> = Result<T, CallError>;
fn fail(code: &str, message: &str) -> CallError { CallError { code: code.into(), message: message.into(), status: 0 } }
impl From<rusqlite::Error> for CallError { fn from(e: rusqlite::Error) -> Self { fail("storage", &format!("读写本机数据失败：{e}")) } }
impl From<serde_json::Error> for CallError { fn from(e: serde_json::Error) -> Self { fail("invalid", &format!("内容无法识别：{e}")) } }

struct Inner {
    store: Mutex<Store>,
    // 退出时不能同时换令牌，或在清理后送达上一次登录的小组件内容。
    session: Mutex<()>,
    host: Box<dyn Host>,
    emit: Emit,
    http: reqwest::Client,
    requests: Mutex<HashMap<String, AbortHandle>>,
    engine: Mutex<Option<engine::Running>>,
}
impl Inner {
    fn store(&self) -> MutexGuard<'_, Store> { self.store.lock().unwrap() }
    fn emit(&self, event: Value) { (self.emit)(event) }
    /// 没有调用方等着处理的错误，交给界面记录。
    fn report(&self, e: &CallError) { self.emit(json!({ "type": "error", "message": e.message })) }
    // 系统安全存储可能弹窗等待用户，读写它时不占用数据库锁。
    fn secret(&self, key: &str) -> Res<Option<String>> { self.host.secret(key).map_err(|e| fail("secret", &e)) }

    fn workspaces(&self) -> Res<Vec<Info>> {
        let mut all = self.store().workspaces()?;
        for w in all.iter_mut().filter(|w| w.kind == "account" && w.auth != "locked") {
            // 读不到令牌时工作区和待发队列照常可用，只是暂时不能同步。
            w.token = self.secret(&w.key).unwrap_or_else(|e| { self.report(&e); None });
        }
        Ok(all)
    }
    fn save_workspace(&self, info: &Info) -> Res<()> {
        let _guard = self.session.lock().unwrap();
        let secret = || match info.kind.as_str() {
            "account" => self.host.set_secret(&info.key, info.token.as_deref()).map_err(|e| fail("secret", &e)),
            _ => Ok(()),
        };
        // 登录时先存令牌，存不进去就不算登录成功。退出时先记下已退出，令牌删不掉再报错。
        if info.token.is_some() { secret()?; self.store().save(info) } else { self.store().save(info)?; secret() }
    }
    /// 记录会话状态。已保存的令牌换新后不改，避免旧会话的失效盖掉刚登录的身份。
    fn set_auth(&self, ws: &str, token: Option<String>, auth: &str) -> Res<()> {
        if token.is_some() && self.secret(ws)? != token { return Ok(()) }
        let mut store = self.store();
        match store.registered(ws)? {
            Some(info) if info.auth != "locked" && info.auth != auth => store.save(&Info { auth: auth.into(), ..info }),
            _ => Ok(()),
        }
    }
    fn engine(&self, ws: &str) -> Option<Arc<engine::Engine>> {
        self.engine.lock().unwrap().as_ref().map(|r| r.engine.clone()).filter(|e| e.ws == ws)
    }
}

/// after 之后的完整批次，与 apply_changes 命令的参数一致。
#[derive(Deserialize)]
pub struct Page { pub after: i64, pub cursor: i64, pub changes: Vec<model::Change> }

/// 应用没有运行、只有小组件时完成一项任务。写入数据库后随即关闭，提醒计划、小组件内容和上传由调用方处理。
/// pages 是小组件自己取回、数据库可能还没有的改动，先补上。同一进程里已有 Core 时不能用，内存副本会过期，应改用它的同名命令。
pub fn complete_alone(dir: &Path, ws: &str, id: &str, pages: &[Page]) -> Result<Value, Box<dyn std::error::Error>> {
    let (plans, inbox) = mpsc::channel();
    let mut store = Store::open(dir, Arc::new(|_| {}), plans, mpsc::channel().0)?;
    let done = |s: &mut Store| -> Res<Value> {
        for p in pages { s.apply_changes(ws, p.after, &p.changes, p.cursor)? }
        s.complete(ws, id)?;
        s.replan()?;
        Ok(json!({ "plan": inbox.try_iter().last(), "content": s.widget()?, "unsent": s.unsent(ws)? }))
    };
    done(&mut store).map_err(|e| e.message.into())
}

pub struct Core { inner: Arc<Inner>, rt: Option<Runtime> }
/// 从参数中取一项。
fn arg<T: DeserializeOwned>(args: &mut Value, key: &str) -> Res<T> { Ok(serde_json::from_value(args[key].take())?) }

impl Core {
    /// 打开后随即交出一次提醒计划。
    pub fn open(dir: &Path, host: Box<dyn Host>, emit: impl Fn(Value) + Send + Sync + 'static) -> Result<Core, Box<dyn std::error::Error>> {
        let emit: Emit = Arc::new(emit);
        let (plans, inbox) = mpsc::channel::<Vec<Reminder>>();
        let (touched, touches) = mpsc::channel::<()>();
        let inner = Arc::new(Inner {
            session: Mutex::new(()), store: Mutex::new(Store::open(dir, emit.clone(), plans, touched)?), host, emit, http: net::client()?, requests: Mutex::default(), engine: Mutex::default(),
        });
        // 系统排程可能较慢，放到单独的线程，保存任务不用等它。积压时只交最新一份。
        let weak = Arc::downgrade(&inner);
        std::thread::Builder::new().name("tempolist-plan".into()).spawn(move || while let Ok(plan) = inbox.recv() {
            let plan = inbox.try_iter().last().unwrap_or(plan);
            let Some(inner) = weak.upgrade() else { return };
            inner.host.schedule(&plan);
        })?;
        let weak = Arc::downgrade(&inner);
        std::thread::Builder::new().name("tempolist-widget".into()).spawn(move || while touches.recv().is_ok() {
            std::thread::sleep(std::time::Duration::from_millis(100)); // 连续改动合成一次
            touches.try_iter().for_each(drop);
            let Some(inner) = weak.upgrade() else { return };
            let _guard = inner.session.lock().unwrap();
            inner.host.widget(&|| { let read = inner.store().widget(); read.map_err(|e| inner.report(&e)).ok() });
        })?;
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).thread_name("tempolist-sync").enable_all().build()?;
        let core = Core { inner, rt: Some(rt) };
        core.replan();
        Ok(core)
    }
    fn rt(&self) -> &Runtime { self.rt.as_ref().expect("只在释放时取走") }

    /// 供 packages/storage/src/native.ts 和 packages/sync/src/native.ts 调用。
    pub async fn call(&self, cmd: &str, args: Value) -> Result<Value, CallError> {
        let mut args = if args.is_object() { args } else { json!({}) };
        let a = &mut args;
        let core = &self.inner;
        if cmd == "http" { return self.http(args).await }
        if cmd == "image" {
            let http = core.http.clone();
            return self.rt().spawn(image::request(http, args)).await.map_err(|_| fail("aborted", "图片请求已取消"))?
        }
        // 其余命令只读写本机，很快返回。
        let done = |r: Res<()>| r.map(|_| Value::Null);
        match cmd {
            // 界面刚加载。之前那个界面启动的同步没有人听了，由新界面重新启动。
            "attach" => {
                self.stop(|_| true);
                core.requests.lock().unwrap().drain().for_each(|(_, r)| r.abort());
                core.store().close_all();
                Ok(Value::Null)
            }
            "http_cancel" => {
                if let Some(r) = core.requests.lock().unwrap().remove(&arg::<String>(a, "id")?) { r.abort() }
                Ok(Value::Null)
            }
            "workspaces" => Ok(serde_json::to_value(core.workspaces()?)?),
            "save_workspace" => done(core.save_workspace(&arg(a, "info")?)),
            "set_auth" => done(core.set_auth(&arg::<String>(a, "ws")?, arg(a, "token")?, &arg::<String>(a, "auth")?)),
            "save_timezone" => {
                let ws: String = arg(a, "ws")?;
                let token: Option<String> = arg(a, "token")?;
                if token.is_some() && core.secret(&ws)? == token {
                    let mut store = core.store();
                    if let Some(info) = store.registered(&ws)?.filter(|w| w.auth != "locked") {
                        store.save(&Info { timezone: arg(a, "timezone")?, ..info })?;
                    }
                }
                Ok(Value::Null)
            }
            "logout_workspace" => {
                let ws: String = arg(a, "ws")?;
                let token: Option<String> = arg(a, "token")?;
                let clear = arg(a, "clear")?;
                let _guard = core.session.lock().unwrap();
                if token.is_none() || core.secret(&ws)? != token {
                    return Err(fail("session_changed", "登录状态已变化，请重新打开账号设置"))
                }
                if !core.host.begin_logout().map_err(|e| fail("unsynced", &e))? {
                    return Err(fail("unsynced", "小组件的勾选尚未保存，请稍后再退出"))
                }
                let result = core.store().logout(&ws, clear);
                if let Err(e) = core.host.end_logout(&ws, result.is_ok()) { core.report(&fail("widget", &e)) }
                result?;
                self.stop(|e| e.ws == ws);
                // 即使系统密钥库临时不可写，也不能让残留令牌重新打开已经锁定的缓存。
                if let Err(e) = core.host.set_secret(&ws, None) { core.report(&fail("secret", &e)) }
                Ok(Value::Null)
            }
            "active" => Ok(json!(core.store().active)),
            "activate" => {
                let key: Option<String> = arg(a, "key")?;
                self.stop(|e| Some(&e.ws) != key.as_ref());
                done(core.store().activate(key))
            }
            "device_id" => Ok(json!(core.store().device_id()?)),
            "open" => core.store().open_repo(arg(a, "info")?),
            "stop" => { let id: String = arg(a, "id")?; self.stop(|e| e.id == id); Ok(Value::Null) }
            _ => self.workspace(cmd, &arg::<String>(a, "ws")?, a),
        }
    }
    fn workspace(&self, cmd: &str, ws: &str, a: &mut Value) -> Res<Value> {
        let core = &self.inner;
        if matches!(cmd, "meta" | "set_meta" | "conflicts" | "start") { core.store().info(ws)?; }
        let queue = match cmd {
            "sync_now" => { if let Some(e) = core.engine(ws) { e.sync_now() } return Ok(Value::Null) }
            "close" => { core.store().close_repo(ws); return Ok(Value::Null) }
            "meta" => return Ok(core.store().meta(ws, &arg::<String>(a, "key")?)?.map_or(Value::Null, |v| json!([v]))),
            "set_meta" => { core.store().save_meta(ws, &arg::<String>(a, "key")?, &a["value"])?; return Ok(Value::Null) }
            "pending" => return Ok(serde_json::to_value(core.store().outbox(ws)?)?),
            "counts" => { let (pending, conflicts) = core.store().counts(ws)?; return Ok(json!({ "pending": pending, "conflicts": conflicts })) }
            "conflicts" => return Ok(serde_json::to_value(core.store().conflicts(ws)?)?),
            "start" => {
                let mut engine = core.engine.lock().unwrap();
                *engine = None; // 先停下旧的，同一时间只有一条事件流
                *engine = Some(engine::start(core.clone(), self.rt().handle(), ws.into(), arg(a, "id")?)?);
                return Ok(Value::Null);
            }
            "apply_changes" => { core.store().apply_changes(ws, arg(a, "after")?, &arg::<Vec<_>>(a, "changes")?, arg(a, "cursor")?)?; false }
            "replace_snapshot" => { core.store().replace_snapshot(ws, &arg::<Vec<_>>(a, "items")?, arg(a, "version")?)?; false }
            "commit" => { core.store().commit(ws, &arg::<String>(a, "id")?, arg(a, "mutations")?)?; true }
            "complete" => { core.store().complete(ws, &arg::<String>(a, "id")?)?; true }
            "unsent" => return Ok(json!(core.store().unsent(ws)?)),
            "acknowledge" => { core.store().acknowledge(ws, &arg::<Vec<_>>(a, "results")?)?; true }
            "set_aside" => { core.store().set_aside(ws, &arg(a, "result")?)?; true }
            "resolve" => { core.store().resolve(ws, &arg::<String>(a, "id")?, arg(a, "mutations")?)?; true }
            _ => return Err(fail("unknown", &format!("没有这个命令 {cmd}"))),
        };
        if queue {
            core.emit(json!({ "type": "queue", "ws": ws }));
            if let Some(e) = core.engine(ws) { e.queued() }
        }
        Ok(Value::Null)
    }
    fn stop(&self, which: impl Fn(&engine::Engine) -> bool) {
        let mut engine = self.inner.engine.lock().unwrap();
        if engine.as_ref().is_some_and(|r| which(&r.engine)) { *engine = None }
    }
    async fn http(&self, args: Value) -> Res<Value> {
        #[derive(Deserialize)]
        struct Request { id: String, method: String, url: String, token: Option<String>, body: Option<Value> }
        let r: Request = serde_json::from_value(args)?;
        let http = self.inner.http.clone();
        let id = r.id.clone();
        let task = self.rt().spawn(async move { net::request(&http, &r.method, &r.url, r.token.as_deref(), r.body.as_ref()).await });
        self.inner.requests.lock().unwrap().insert(id.clone(), task.abort_handle());
        let done = task.await;
        self.inner.requests.lock().unwrap().remove(&id);
        Ok(done.map_err(|_| fail("aborted", "请求已取消"))??.map_or(Value::Null, |v| json!([v])))
    }
    /// 回到前台、网络恢复或系统唤醒时调用，立即核对一次同步。
    pub fn wake(&self) { if let Some(r) = self.inner.engine.lock().unwrap().as_ref() { r.engine.foreground() } }
    /// 时区、权限变化或重启后调用，重新计算并交出整份提醒计划。立即返回，算好后经 Host::schedule 交出。
    pub fn replan(&self) {
        let inner = self.inner.clone();
        self.rt().spawn_blocking(move || { let done = inner.store().replan(); if let Err(e) = done { inner.report(&e) } });
    }
}
impl Drop for Core {
    fn drop(&mut self) {
        self.stop(|_| true);
        if let Some(rt) = self.rt.take() { rt.shutdown_background() } // 可能在异步环境中释放，不能等待
    }
}
