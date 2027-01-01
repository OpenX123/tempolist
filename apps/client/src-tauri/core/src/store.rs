//! 本机数据库。全部工作区在同一个 SQLite 文件里，按工作区键区分。
//! rows 只放服务端确认过的值，界面值由 rows 叠加 outbox 得出。本地工作区没有 outbox，直接写 rows。
//! 每次写入是一个事务，提交成功后才更新内存和通知界面。失败时丢弃内存中的副本，下次从库中重读。
// shortcut: 内存副本假定只有一个进程打开这个库。小组件只读交出去的一份内容，不碰这个库。需要分享扩展等第二个进程写入时，再改为按库的变更重读。
use crate::model::{apply_local, complete, joins, split, Action, Change, Entity, Mutation, OpResult, State, StoredConflict};
use crate::{fail, plan, Emit, Reminder, Res};
use jiff::Timestamp;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::mpsc;
use uuid::Uuid;

const MAX_MUTATIONS: usize = 2000; // 与服务端单次操作的上限一致
const EVENT_ROWS: usize = 500; // 单个事件过大时界面会卡顿，超出的分几个发
/// 到点后多久内仍留在计划里。安卓没有精确闹钟权限时最多晚一小时才响，期间的编辑不能把它冲掉。与 Plan.kt 的 LATE 一致。
const GRACE: i64 = 7_200_000;
const VERSION: i64 = 1;
const SCHEMA: &str = "
CREATE TABLE workspaces (key TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE meta (ws TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (ws, key)) WITHOUT ROWID;
CREATE TABLE rows (ws TEXT NOT NULL, entity TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (ws, entity, id));
CREATE TABLE outbox (n INTEGER PRIMARY KEY AUTOINCREMENT, ws TEXT NOT NULL, operation_id TEXT NOT NULL, created_at TEXT NOT NULL,
  mutations TEXT NOT NULL, seq INTEGER, local TEXT NOT NULL DEFAULT '[]');
CREATE INDEX outbox_ws ON outbox (ws, n);
CREATE TABLE conflicts (ws TEXT NOT NULL, id TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (ws, id));
CREATE TABLE reminders (ws TEXT NOT NULL, task_id TEXT NOT NULL, at INTEGER NOT NULL, title TEXT NOT NULL, PRIMARY KEY (ws, task_id)) WITHOUT ROWID;
";

/// 与 packages/storage 的 WorkspaceInfo 对应。token 只在内存中经过，写库前去掉。
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Info {
    pub key: String,
    pub kind: String,
    pub workspace_id: String,
    pub timezone: String,
    pub created_at: String,
    pub server_url: Option<String>,
    pub instance_id: Option<String>,
    pub site_name: Option<String>,
    pub user: Option<Value>,
    pub token: Option<String>,
    pub auth: String,
    pub migrated_to: Option<String>,
}
#[derive(Clone, Debug, Serialize)]
pub struct Item {
    pub n: i64,
    pub operation_id: String,
    pub created_at: String,
    pub mutations: Vec<Mutation>,
    /// 已收到回执的提交序号。拉到该序号前仍叠加在界面上，避免内容回退。
    pub seq: Option<i64>,
    /// 目标被他端彻底删除时留下的完整内容。
    pub local: Vec<Change>,
}
struct Repo { account: bool, base: State, view: State, outbox: Vec<Item> }
impl Repo {
    fn overlay(&self, base: &State) -> State {
        let mut next = base.clone();
        let all: Vec<_> = self.outbox.iter().flat_map(|o| o.mutations.iter().cloned()).collect();
        if !all.is_empty() { next.merge(&apply_local(base, &all)) }
        next
    }
    /// 按现有的 base 和 outbox 重算界面值，返回变化。
    fn refresh(&mut self) -> Vec<Change> {
        let next = self.overlay(&self.base);
        let changes = self.view.diff(&next);
        self.view = next;
        changes
    }
}

pub struct Store {
    conn: Connection,
    repos: HashMap<String, Repo>,
    /// 界面打开过的工作区。含会话令牌，因此只留在内存。
    infos: HashMap<String, Info>,
    pub active: Option<String>,
    rev: u64,
    handed: Vec<Reminder>,
    emit: Emit,
    plans: mpsc::Sender<Vec<Reminder>>,
    touched: mpsc::Sender<()>,
}
pub fn now_ms() -> i64 { Timestamp::now().as_millisecond() }
pub fn now_iso() -> String { Timestamp::now().strftime("%Y-%m-%dT%H:%M:%S.%3fZ").to_string() }
pub fn new_id() -> String { Uuid::new_v4().to_string() }

impl Store {
    pub fn open(dir: &Path, emit: Emit, plans: mpsc::Sender<Vec<Reminder>>, touched: mpsc::Sender<()>) -> Result<Store, Box<dyn std::error::Error>> {
        std::fs::create_dir_all(dir)?;
        let conn = Connection::open(dir.join("tempolist.db"))?;
        // 先核对版本再做任何写入，旧版应用不能改动新版的数据。
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version > VERSION { return Err("本机数据已由更新的版本使用，请升级应用后再打开".into()) }
        conn.pragma_update(None, "journal_mode", "WAL")?;
        if version < 1 { conn.execute_batch(&format!("BEGIN IMMEDIATE; {SCHEMA} PRAGMA user_version = {VERSION}; COMMIT;"))? }
        conn.set_prepared_statement_cache_capacity(64);
        let mut store = Store { conn, repos: HashMap::new(), infos: HashMap::new(), active: None, rev: 0, handed: vec![], emit, plans, touched };
        store.active = store.meta("", "active").map_err(|e| e.message)?.and_then(|v| v.as_str().map(String::from));
        Ok(store)
    }
    pub fn emit(&self, event: Value) { (self.emit)(event) }

    fn tx<T>(&mut self, job: impl FnOnce(&mut Self) -> Res<T>) -> Res<T> {
        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let done = job(self).and_then(|v| { self.conn.execute_batch("COMMIT")?; Ok(v) });
        // 空间不足时 SQLite 可能已自行回滚，再次回滚的报错没有意义。
        if done.is_err() { let _ = self.conn.execute_batch("ROLLBACK"); }
        done
    }
    fn run(&self, sql: &str, args: impl rusqlite::Params) -> Res<usize> { Ok(self.conn.prepare_cached(sql)?.execute(args)?) }

    // —— 注册库 ——

    pub fn workspaces(&self) -> Res<Vec<Info>> {
        let mut stmt = self.conn.prepare_cached("SELECT data FROM workspaces ORDER BY json_extract(data, '$.created_at'), key")?;
        let all = stmt.query_map([], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
        all.iter().map(|s| Ok(serde_json::from_str(s)?)).collect()
    }
    pub fn registered(&self, ws: &str) -> Res<Option<Info>> {
        let data: Option<String> = self.conn.prepare_cached("SELECT data FROM workspaces WHERE key = ?")?.query_row([ws], |r| r.get(0)).optional()?;
        Ok(data.map(|s| serde_json::from_str(&s)).transpose()?)
    }
    pub fn save(&mut self, info: &Info) -> Res<()> {
        let data = serde_json::to_string(&Info { token: None, ..info.clone() })?;
        self.run("INSERT INTO workspaces VALUES (?, ?) ON CONFLICT DO UPDATE SET data = excluded.data", [&info.key, &data])?;
        self.hand_over(false)
    }
    /// 退出时撤销该账号的提醒和活动状态。清除与检查待发队列、冲突表在同一事务内。
    pub fn logout(&mut self, ws: &str, clear: bool) -> Res<()> {
        let active = self.active.as_deref() == Some(ws);
        self.tx(|s| {
            let Some(mut info) = s.registered(ws)?.filter(|w| w.kind == "account" && w.auth != "locked")
                else { return Err(fail("locked", "该工作区已锁定，请重新登录")) };
            if clear {
                if s.counts(ws)? != (0, 0) {
                    return Err(fail("unsynced", "仍有未同步内容或未处理冲突，不能清除。可先退出并保留本机内容"))
                }
                for table in ["rows", "outbox", "conflicts", "meta"] {
                    s.run(&format!("DELETE FROM {table} WHERE ws = ?"), [ws])?;
                }
                s.run("DELETE FROM workspaces WHERE key = ?", [ws])?;
            } else {
                info.auth = "locked".into();
                s.run("UPDATE workspaces SET data = ? WHERE key = ?", [serde_json::to_string(&info)?, ws.to_string()])?;
            }
            s.run("DELETE FROM reminders WHERE ws = ?", [ws])?;
            if active { s.set_meta("", "active", &Value::Null)? }
            Ok(())
        })?;
        if active { self.active = None }
        self.infos.remove(ws);
        self.repos.remove(ws);
        self.hand_over(true)
    }
    pub fn info(&self, ws: &str) -> Res<Info> {
        let info = match self.infos.get(ws) {
            Some(info) => info.clone(),
            None => self.registered(ws)?.ok_or_else(|| fail("missing", "没有这个工作区"))?,
        };
        if info.auth == "locked" { return Err(fail("locked", "该工作区已锁定，请重新登录")) }
        Ok(info)
    }
    /// 界面同一时间只使用一个工作区。换掉后，之前那个停在当时的内容和提醒计划上。
    pub fn activate(&mut self, key: Option<String>) -> Res<()> {
        self.tx(|s| {
            s.set_meta("", "active", &json!(key))?;
            key.as_deref().map_or(Ok(()), |ws| s.rebuild_plan(ws))
        })?;
        let old = std::mem::replace(&mut self.active, key);
        if old != self.active { self.repos.retain(|ws, _| self.active.as_ref() == Some(ws)) }
        self.hand_over(false)
    }
    pub fn device_id(&mut self) -> Res<String> {
        self.tx(|s| {
            if let Some(Value::String(id)) = s.meta("", "device_id")? { return Ok(id) }
            let id = new_id();
            s.set_meta("", "device_id", &json!(id))?;
            Ok(id)
        })
    }

    // —— 工作区内容 ——

    pub fn open_repo(&mut self, info: Info) -> Res<Value> {
        let ws = info.key.clone();
        if info.auth == "locked" || (info.kind == "account" && info.auth != "ok" && info.token.is_none())
            || self.registered(&ws)?.is_some_and(|w| w.auth == "locked") {
            return Err(fail("locked", "该工作区已锁定，请重新登录"))
        }
        self.infos.insert(ws.clone(), info);
        let r = self.take(&ws)?;
        let out = json!({ "state": r.view.json(), "rev": self.rev });
        self.repos.insert(ws, r);
        Ok(out)
    }
    /// 释放内存中的副本。之后再用到时会重新读取。
    pub fn close_repo(&mut self, ws: &str) { if self.active.as_deref() != Some(ws) { self.repos.remove(ws); } }
    pub fn close_all(&mut self) { self.repos.clear() }
    fn take(&mut self, ws: &str) -> Res<Repo> {
        if let Some(r) = self.repos.remove(ws) { return Ok(r) }
        let mut r = Repo { account: self.info(ws)?.kind == "account", base: State::default(), view: State::default(), outbox: vec![] };
        let mut stmt = self.conn.prepare_cached("SELECT entity, id, data FROM rows WHERE ws = ?")?;
        let mut rows = stmt.query([ws])?;
        while let Some(row) = rows.next()? {
            // 不认识的实体类型由更新的版本写入，留在库里不动。
            let Some(entity) = Entity::parse(row.get_ref(0)?.as_str().unwrap_or_default()) else { continue };
            let data: Value = serde_json::from_str(row.get_ref(2)?.as_str().unwrap_or_default())?;
            r.base.insert(entity, row.get(1)?, data.into());
        }
        let mut stmt = self.conn.prepare_cached("SELECT n, operation_id, created_at, mutations, seq, local FROM outbox WHERE ws = ? ORDER BY n")?;
        let mut rows = stmt.query([ws])?;
        while let Some(row) = rows.next()? {
            r.outbox.push(Item {
                n: row.get(0)?, operation_id: row.get(1)?, created_at: row.get(2)?, seq: row.get(4)?,
                mutations: serde_json::from_str(&row.get::<_, String>(3)?)?, local: serde_json::from_str(&row.get::<_, String>(5)?)?,
            });
        }
        r.view = r.overlay(&r.base);
        Ok(r)
    }
    /// 所有内容改动都经过这里。内容、提醒计划在同一事务内落盘，成功后通知界面。
    fn change(&mut self, ws: &str, from: Option<&str>, job: impl FnOnce(&mut Self, &mut Repo) -> Res<Vec<Change>>) -> Res<()> {
        let mut r = self.take(ws)?;
        let (changes, moved) = self.tx(|s| {
            let changes = job(s, &mut r)?;
            let moved = s.active.as_deref() == Some(ws) && s.update_plan(ws, &changes)?;
            Ok((changes, moved))
        })?;
        self.repos.insert(ws.into(), r);
        if from.is_some() || !changes.is_empty() {
            self.rev += 1;
            let mut parts = changes.chunks(EVENT_ROWS).peekable();
            loop {
                let part = parts.next().unwrap_or_default();
                let more = parts.peek().is_some();
                self.emit(json!({ "type": "changes", "ws": ws, "from": from, "rev": self.rev, "changes": part, "more": more }));
                if !more { break }
            }
        }
        if moved { self.hand_over(false)? }
        else if !changes.is_empty() && self.active.as_deref() == Some(ws) { let _ = self.touched.send(()); }
        Ok(())
    }
    fn write(&self, ws: &str, changes: &[Change]) -> Res<()> {
        for c in changes {
            match &c.data {
                Some(row) => self.run("INSERT INTO rows VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET data = excluded.data", params![ws, c.entity.name(), c.id, serde_json::to_string(row)?])?,
                None => self.run("DELETE FROM rows WHERE ws = ? AND entity = ? AND id = ?", params![ws, c.entity.name(), c.id])?,
            };
        }
        Ok(())
    }
    fn enqueue(&self, ws: &str, r: &mut Repo, mutations: Vec<Mutation>) -> Res<()> {
        let mut item = Item { n: 0, operation_id: new_id(), created_at: now_iso(), mutations, seq: None, local: vec![] };
        self.run("INSERT INTO outbox (ws, operation_id, created_at, mutations) VALUES (?, ?, ?, ?)", params![ws, item.operation_id, item.created_at, serde_json::to_string(&item.mutations)?])?;
        item.n = self.conn.last_insert_rowid();
        r.outbox.push(item);
        Ok(())
    }
    fn update_item(&self, item: &Item) -> Res<()> {
        self.run("UPDATE outbox SET operation_id = ?, mutations = ?, seq = ?, local = ? WHERE n = ?",
            params![item.operation_id, serde_json::to_string(&item.mutations)?, item.seq, serde_json::to_string(&item.local)?, item.n])?;
        Ok(())
    }
    fn delete_item(&self, n: i64) -> Res<usize> { self.run("DELETE FROM outbox WHERE n = ?", [n]) }

    /// from 标出是界面的哪次提交，界面据此把结果交还给提交者。
    pub fn commit(&mut self, ws: &str, from: &str, mutations: Vec<Mutation>) -> Res<()> {
        if self.registered(ws)?.is_some_and(|w| w.migrated_to.is_some()) {
            return Err(fail("migrated", "这个工作区已迁入账号，请在账号工作区中编辑"));
        }
        self.change(ws, Some(from), |s, r| {
            if r.account && mutations.len() > MAX_MUTATIONS { return Err(fail("too_many", "一次改动的内容太多，请分批操作")) }
            let changes = apply_local(&r.view, &mutations);
            r.view.merge(&changes);
            if r.account { s.enqueue(ws, r, mutations)? } else { s.write(ws, &changes)?; r.base = r.view.clone() }
            Ok(changes)
        })
    }
    /// 从小组件完成一项。已完成、已删除的不再改动。
    pub fn complete(&mut self, ws: &str, id: &str) -> Res<()> {
        let r = self.take(ws)?;
        let mutations = complete(&r.view, id, &now_iso());
        self.repos.insert(ws.into(), r);
        if mutations.is_empty() { Ok(()) } else { self.commit(ws, "widget", mutations) }
    }
    /// 待上传的操作，每条是一个可以直接发送的请求正文。服务器按编号和内容去重，所以只能原样发送，不能重新序列化。
    pub fn unsent(&mut self, ws: &str) -> Res<Vec<String>> {
        if self.info(ws)?.kind != "account" { return Ok(vec![]) }
        Ok(self.outbox(ws)?.iter().map(|o| json!({ "operations": [{ "operation_id": o.operation_id, "mutations": o.mutations }] }).to_string()).collect())
    }
    pub fn outbox(&mut self, ws: &str) -> Res<Vec<Item>> {
        let r = self.take(ws)?;
        let out = r.outbox.iter().filter(|o| o.seq.is_none()).cloned().collect();
        self.repos.insert(ws.into(), r);
        Ok(out)
    }
    pub fn counts(&self, ws: &str) -> Res<(i64, i64)> {
        let count = |sql: &str| -> Res<i64> { Ok(self.conn.prepare_cached(sql)?.query_row([ws], |r| r.get(0))?) };
        Ok((count("SELECT count(*) FROM outbox WHERE ws = ? AND seq IS NULL")?, count("SELECT count(*) FROM conflicts WHERE ws = ?")?))
    }
    pub fn meta(&self, ws: &str, key: &str) -> Res<Option<Value>> {
        let value: Option<String> = self.conn.prepare_cached("SELECT value FROM meta WHERE ws = ? AND key = ?")?.query_row([ws, key], |r| r.get(0)).optional()?;
        Ok(value.map(|s| serde_json::from_str(&s)).transpose()?)
    }
    fn set_meta(&self, ws: &str, key: &str, value: &Value) -> Res<()> {
        self.run("INSERT INTO meta VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value", params![ws, key, value.to_string()])?;
        Ok(())
    }
    pub fn save_meta(&mut self, ws: &str, key: &str, value: &Value) -> Res<()> {
        self.set_meta(ws, key, value)?;
        if key == "prefs" { self.hand_over(false)? }
        Ok(())
    }
    /// 已完整应用的提交序号。未完成首次快照时为空。
    pub fn cursor(&self, ws: &str) -> Res<Option<i64>> { Ok(self.meta(ws, "cursor")?.and_then(|v| v.as_i64())) }

    /// 确认已生效的操作。只影响待发队列，不推进游标。
    pub fn acknowledge(&mut self, ws: &str, results: &[OpResult]) -> Res<()> {
        self.change(ws, None, |s, r| {
            let cursor = s.cursor(ws)?.unwrap_or(-1);
            for result in results {
                let Some(i) = r.outbox.iter().position(|o| o.operation_id == result.operation_id) else { continue };
                if result.seq.is_some_and(|seq| seq > cursor) {
                    r.outbox[i].seq = result.seq;
                    s.update_item(&r.outbox[i])?;
                } else { s.delete_item(r.outbox.remove(i).n)?; }
            }
            Ok(r.refresh())
        })
    }
    /// 冲突或被拒的操作出队：相关改动进冲突表，其余改动以新编号留在原位。
    pub fn set_aside(&mut self, ws: &str, result: &OpResult) -> Res<()> {
        self.change(ws, None, |s, r| {
            let Some(i) = r.outbox.iter().position(|o| o.operation_id == result.operation_id) else { return Ok(vec![]) };
            let mut view = r.view.clone();
            for c in &r.outbox[i].local {
                if let (None, Some(row)) = (view.get(c.entity, &c.id), &c.data) { view.insert(c.entity, c.id.clone(), row.clone()) }
            }
            let (held, rest) = split(&r.outbox[i].mutations, result, &view);
            let mut known = s.conflicts(ws)?;
            for h in held {
                let local = view.whole(h.conflict.entity, &h.conflict.id);
                let at = known.iter().position(|p| joins(p, &h.conflict)).unwrap_or(known.len());
                if let Some(p) = known.get_mut(at) {
                    p.mutations.extend(h.mutations);
                    p.local.extend(local);
                    for f in h.conflict.fields { if !p.conflict.fields.contains(&f) { p.conflict.fields.push(f) } }
                } else {
                    known.push(StoredConflict { id: new_id(), created_at: now_iso(), mutations: h.mutations, conflict: h.conflict, message: h.message, local });
                }
                let c = &known[at];
                s.run("INSERT INTO conflicts VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET data = excluded.data", params![ws, c.id, c.created_at, serde_json::to_string(c)?])?;
            }
            if rest.is_empty() { s.delete_item(r.outbox.remove(i).n)?; }
            else {
                r.outbox[i].operation_id = new_id();
                r.outbox[i].mutations = rest;
                s.update_item(&r.outbox[i])?;
            }
            Ok(r.refresh())
        })
    }
    /// 应用 after 之后的完整批次并把游标推进到 cursor。游标已不在 after 时忽略。
    pub fn apply_changes(&mut self, ws: &str, after: i64, changes: &[Change], cursor: i64) -> Res<()> {
        self.change(ws, None, |s, r| {
            if s.cursor(ws)? != Some(after) { return Ok(vec![]) }
            s.write(ws, changes)?;
            let mut base = r.base.clone();
            base.merge(changes);
            s.advance(ws, r, base, cursor)
        })
    }
    pub fn replace_snapshot(&mut self, ws: &str, items: &[Change], version: i64) -> Res<()> {
        self.change(ws, None, |s, r| {
            s.run("DELETE FROM rows WHERE ws = ?", [ws])?;
            s.write(ws, items)?;
            let mut base = State::default();
            base.merge(items);
            s.advance(ws, r, base, version)
        })
    }
    fn advance(&mut self, ws: &str, r: &mut Repo, base: State, cursor: i64) -> Res<Vec<Change>> {
        let applied = |o: &Item| o.seq.is_some_and(|seq| seq <= cursor);
        for o in r.outbox.iter().filter(|o| applied(o)) { self.delete_item(o.n)?; }
        r.outbox.retain(|o| !applied(o));
        let next = r.overlay(&base);
        for o in &mut r.outbox {
            // 目标被他端彻底删除后队列里只剩改动片段，趁内容还在先留一份完整的。
            let gone: Vec<_> = o.mutations.iter()
                .filter(|m| m.action == Action::Update && r.view.get(m.entity, &m.id).is_some() && next.get(m.entity, &m.id).is_none())
                .flat_map(|m| r.view.whole(m.entity, &m.id)).collect();
            if gone.is_empty() { continue }
            o.local.extend(gone);
            self.update_item(o)?;
        }
        self.set_meta(ws, "cursor", &json!(cursor))?;
        r.base = base;
        let changes = r.view.diff(&next);
        r.view = next;
        Ok(changes)
    }
    pub fn conflicts(&self, ws: &str) -> Res<Vec<StoredConflict>> {
        let mut stmt = self.conn.prepare_cached("SELECT data FROM conflicts WHERE ws = ? ORDER BY created_at, id")?;
        let all = stmt.query_map([ws], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
        all.iter().map(|s| Ok(serde_json::from_str(s)?)).collect()
    }
    /// mutations 为界面按现值改写好的本机改动，空表示采用云端。已处理过的冲突不再重复提交。
    pub fn resolve(&mut self, ws: &str, id: &str, mutations: Vec<Mutation>) -> Res<()> {
        self.change(ws, None, |s, r| {
            if s.run("DELETE FROM conflicts WHERE ws = ? AND id = ?", [ws, id])? > 0 && !mutations.is_empty() { s.enqueue(ws, r, mutations)? }
            Ok(r.refresh())
        })
    }

    // —— 提醒计划 ——

    /// 返回计划是否变了。
    fn update_plan(&self, ws: &str, changes: &[Change]) -> Res<bool> {
        let since = now_ms() - GRACE;
        let mut moved = false;
        for c in changes.iter().filter(|c| c.entity == Entity::Task) {
            let at = c.data.as_ref().and_then(|t| Some((plan::remind_at(t).filter(|at| *at >= since)?, t["title"].as_str()?)));
            moved |= 0 < match at {
                Some((at, title)) => self.run("INSERT INTO reminders VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET at = excluded.at, title = excluded.title
                    WHERE at <> excluded.at OR title <> excluded.title", params![ws, c.id, at, title])?,
                None => self.run("DELETE FROM reminders WHERE ws = ? AND task_id = ?", [ws, &c.id])?,
            };
        }
        Ok(moved)
    }
    fn rebuild_plan(&mut self, ws: &str) -> Res<()> {
        if self.info(ws).is_err() { return Ok(()) } // 注册库里已经没有它
        let r = self.take(ws)?;
        self.run("DELETE FROM reminders WHERE ws = ?", [ws])?;
        self.update_plan(ws, &State::default().diff(&r.view))?;
        self.repos.insert(ws.into(), r);
        Ok(())
    }
    /// 重新计算活跃工作区，并无条件交出整份计划。
    pub fn replan(&mut self) -> Res<()> {
        if let Some(ws) = self.active.clone() { self.tx(|s| s.rebuild_plan(&ws))? }
        self.hand_over(true)
    }
    /// 切换工作区保留提醒，主动退出后不再展示该账号的计划。
    fn hand_over(&mut self, always: bool) -> Res<()> {
        let now = now_ms();
        let mut stmt = self.conn.prepare_cached("SELECT r.ws, r.task_id, r.at,
              CASE WHEN r.ws = ?1 OR json_extract(p.value, '$.notifyInactiveContent') THEN r.title ELSE '你有一条提醒' END
            FROM reminders r JOIN workspaces w ON w.key = r.ws AND json_extract(w.data, '$.migrated_to') IS NULL
              AND json_extract(w.data, '$.auth') NOT IN ('locked', 'expired')
            LEFT JOIN meta p ON p.ws = r.ws AND p.key = 'prefs' WHERE r.at >= ?2 ORDER BY r.at, r.ws, r.task_id")?;
        let all = stmt.query_map(params![self.active, now - GRACE], |r| {
            let (workspace, task_id, at): (String, String, i64) = (r.get(0)?, r.get(1)?, r.get(2)?);
            Ok(Reminder { id: format!("{workspace}/{task_id}@{at}"), workspace, task_id, at, title: r.get(3)? })
        })?.collect::<Result<Vec<_>, _>>()?;
        drop(stmt);
        // 刚到点的可能正在响，之前交出过的要留着。此前没安排过的过去时刻不补。
        let due: HashSet<_> = self.handed.iter().filter(|r| r.at < now).map(|r| r.id.clone()).collect();
        let next: Vec<_> = all.into_iter().filter(|r| r.at >= now || due.contains(&r.id)).collect();
        if always || next != self.handed {
            self.handed = next.clone();
            let _ = self.plans.send(next);
        }
        let _ = self.touched.send(()); // 切换账号、改时区、重启后也走到这里
        Ok(())
    }

    // —— 桌面小组件 ——

    /// 当前工作区未完成的任务。登录账号且同步过的，另带服务器地址和游标，供小组件在后台补拉。没有工作区时为空值。
    pub fn widget(&mut self) -> Res<Value> {
        let Some(ws) = self.active.clone() else { return Ok(Value::Null) };
        let Some(info) = self.registered(&ws)? else { return Ok(Value::Null) };
        let account = info.kind == "account";
        if account && info.auth != "ok" { return Ok(Value::Null) }
        // 与 packages/workspace/src/store.ts 的 zoneOf 一致
        let chosen = self.meta(&ws, "prefs")?.and_then(|p| p["timezone"].as_str().map(String::from));
        let zone = match chosen {
            Some(zone) if zone == "system" || !account => zone,
            _ if account => info.timezone,
            _ => "Asia/Shanghai".into(),
        };
        let cursor = if account { self.cursor(&ws)? } else { None };
        let r = self.take(&ws)?;
        let tasks: Vec<_> = r.view.table(Entity::Task).iter().filter(|(_, t)| t["status"] == "todo" && t["deleted_at"].is_null()).map(|(id, t)| json!({
            "id": id, "title": t["title"], "due_date": t["due_date"], "start_time": t["start_time"], "priority": t["priority"], "sort_order": t["sort_order"],
        })).collect();
        self.repos.insert(ws.clone(), r);
        Ok(json!({ "ws": ws, "zone": zone, "server": cursor.and(info.server_url), "cursor": cursor, "tasks": tasks }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn 到点后还没响的提醒不会被别的编辑冲掉() {
        let dir = std::env::temp_dir().join(format!("tempolist-late-{}", std::process::id()));
        let (plans, inbox) = mpsc::channel();
        let mut s = Store::open(&dir, Arc::new(|_| {}), plans, mpsc::channel().0).unwrap();
        let ws = Info { key: "w".into(), kind: "local".into(), workspace_id: "w".into(), timezone: "UTC".into(), created_at: String::new(), server_url: None,
            instance_id: None, site_name: None, user: None, token: None, auth: "ok".into(), migrated_to: None };
        s.save(&ws).unwrap();
        s.activate(Some("w".into())).unwrap();
        let at = |minutes: i64| Reminder { id: format!("w/{minutes}@{}", now_ms() / 60_000 * 60_000 - minutes * 60_000), workspace: "w".into(), task_id: minutes.to_string(), at: now_ms() / 60_000 * 60_000 - minutes * 60_000, title: "x".into() };
        let all = [at(150), at(50), at(20)];
        for r in &all { s.run("INSERT INTO reminders VALUES ('w', ?, ?, 'x')", params![r.task_id, r.at]).unwrap(); }
        s.handed = vec![all[0].clone(), all[1].clone()]; // 20 分钟前的那条从未安排过，不能补发
        s.hand_over(true).unwrap();
        assert_eq!(inbox.try_iter().last().unwrap(), [all[1].clone()]);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
