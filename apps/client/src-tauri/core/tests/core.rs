//! 经公开接口检验本机行为。与服务器往来的部分由 apps/client/test 和 packages/*/test 的用例经 examples/bridge.rs 检验。
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tempolist_core::{complete_alone, CallError, Core, Host, Reminder};

#[derive(Default)]
struct Device { secrets: Mutex<HashMap<String, String>>, locked: AtomicBool, pending: AtomicBool, plans: Mutex<Vec<Vec<Reminder>>>, widget: Mutex<Value>, events: Mutex<Vec<Value>> }
struct Shared(Arc<Device>);
impl Host for Shared {
    fn secret(&self, key: &str) -> Result<Option<String>, String> {
        if self.0.locked.load(SeqCst) { return Err("钥匙串已锁定".into()) }
        Ok(self.0.secrets.lock().unwrap().get(key).cloned())
    }
    fn set_secret(&self, key: &str, value: Option<&str>) -> Result<(), String> {
        if self.0.locked.load(SeqCst) { return Err("钥匙串已锁定".into()) }
        let mut all = self.0.secrets.lock().unwrap();
        match value { Some(v) => { all.insert(key.into(), v.into()); } None => { all.remove(key); } }
        Ok(())
    }
    fn begin_logout(&self) -> Result<bool, String> { Ok(!self.0.pending.load(SeqCst)) }
    fn schedule(&self, plan: &[Reminder]) { self.0.plans.lock().unwrap().push(plan.to_vec()) }
    fn widget(&self, content: &dyn Fn() -> Option<Value>) { if let Some(v) = content() { *self.0.widget.lock().unwrap() = v } }
}
/// 用完即删的数据目录。
struct Dir(PathBuf);
impl Drop for Dir { fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); } }
struct App { dir: Arc<Dir>, device: Arc<Device>, core: Core, rt: tokio::runtime::Runtime }
impl App {
    fn open(dir: Arc<Dir>) -> App {
        let device = Arc::new(Device::default());
        let events = device.clone();
        let core = Core::open(&dir.0, Box::new(Shared(device.clone())), move |e| events.events.lock().unwrap().push(e)).unwrap();
        let app = App { dir, device, core, rt: tokio::runtime::Runtime::new().unwrap() };
        app.wait("启动后交出计划", || !app.device.plans.lock().unwrap().is_empty());
        app
    }
    fn new() -> App {
        static N: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!("tempolist-core-{}-{}", std::process::id(), N.fetch_add(1, SeqCst)));
        App::open(Arc::new(Dir(dir)))
    }
    fn try_call(&self, cmd: &str, args: Value) -> Result<Value, CallError> { self.rt.block_on(self.core.call(cmd, args)) }
    fn call(&self, cmd: &str, args: Value) -> Value { self.try_call(cmd, args).unwrap() }
    fn wait(&self, what: &str, done: impl Fn() -> bool) {
        let start = Instant::now();
        while !done() { assert!(start.elapsed() < Duration::from_secs(3), "没有等到：{what}"); std::thread::sleep(Duration::from_millis(5)) }
    }
    fn login(&self, ws: &str) { self.call("save_workspace", json!({ "info": info(ws, "account") })); self.call("open", json!({ "info": info(ws, "account") })); }
    fn activate(&self, ws: &str) { self.call("activate", json!({ "key": ws })); }
    fn add(&self, ws: &str, id: &str, patch: Value) { self.call("commit", json!({ "ws": ws, "id": "c", "mutations": [{ "entity": "task", "id": id, "action": "create", "changes": task(patch) }] })); }
    /// 最近一次交给系统的计划。等后台线程交完。
    fn plan(&self) -> Vec<(String, String)> {
        std::thread::sleep(Duration::from_millis(60));
        self.device.plans.lock().unwrap().last().unwrap().iter().map(|r| (r.task_id.clone(), r.title.clone())).collect()
    }
    fn handed(&self) -> usize { std::thread::sleep(Duration::from_millis(60)); self.device.plans.lock().unwrap().len() }
}
fn info(ws: &str, kind: &str) -> Value {
    json!({ "key": ws, "kind": kind, "workspace_id": ws, "timezone": "UTC", "created_at": "2026-12-25T00:00:00.000Z", "server_url": "https://example.com", "instance_id": "i",
        "site_name": null, "user": null, "token": if kind == "account" { json!(format!("秘密令牌-{ws}")) } else { Value::Null }, "auth": "ok", "migrated_to": null })
}
fn task(patch: Value) -> Value {
    let mut t = json!({ "title": "任务", "status": "todo", "deleted_at": null, "due_date": "2999-01-01", "start_time": "09:00", "remind_before": 0, "remind_time": null,
        "timezone": "UTC", "parent_id": null, "list_id": null, "tag_ids": [], "sort_order": 0, "created_at": "2026-12-25T00:00:00.000Z", "updated_at": "2026-12-25T00:00:00.000Z" });
    t.as_object_mut().unwrap().extend(patch.as_object().unwrap().clone());
    t
}
fn names(list: &[(&str, &str)]) -> Vec<(String, String)> { list.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect() }
fn bytes(dir: &Dir) -> Vec<u8> {
    std::fs::read_dir(&dir.0).unwrap().flat_map(|f| std::fs::read(f.unwrap().path()).unwrap()).collect()
}

#[test]
fn 小组件待落盘时不允许退出或清除() {
    let app = App::new();
    app.login("a");
    app.activate("a");
    app.device.pending.store(true, SeqCst);
    let args = |clear| json!({ "ws": "a", "token": info("a", "account")["token"], "clear": clear });
    for clear in [true, false] {
        let e = app.try_call("logout_workspace", args(clear)).unwrap_err();
        assert_eq!(e.code, "unsynced");
        assert_eq!(app.call("workspaces", json!({}))[0]["auth"], "ok");
        assert_eq!(app.call("active", json!({})), "a");
    }
    app.device.pending.store(false, SeqCst);
    app.call("logout_workspace", args(true));
    assert_eq!(app.call("workspaces", json!({})), json!([]));
}

#[test]
fn 令牌只在安全存储中() {
    let app = App::new();
    app.login("a");
    app.activate("a");
    app.add("a", "t", json!({}));
    assert_eq!(app.call("workspaces", json!({}))[0]["token"], "秘密令牌-a");
    let all = bytes(&app.dir);
    let has = |s: &str| all.windows(s.len()).any(|w| w == s.as_bytes());
    assert!(has("2999-01-01") && !has("秘密令牌"));
}
#[test]
fn 安全存储不可用时如实报错并保留工作区和队列() {
    let app = App::new();
    app.login("a");
    app.add("a", "t", json!({}));
    app.device.locked.store(true, SeqCst);
    let e = app.try_call("save_workspace", json!({ "info": info("b", "account") })).unwrap_err();
    assert_eq!((e.code.as_str(), e.message.as_str()), ("secret", "钥匙串已锁定"));
    let all = app.call("workspaces", json!({}));
    assert_eq!((all.as_array().unwrap().len(), &all[0]["token"], &all[0]["auth"]), (1, &Value::Null, &json!("ok")));
    assert!(app.device.events.lock().unwrap().iter().any(|e| e["type"] == "error" && e["message"] == "钥匙串已锁定"));
    assert_eq!(app.call("counts", json!({ "ws": "a" }))["pending"], 1);
    // 退出登录时令牌删不掉要报错，但仍记下已退出
    let mut out = info("a", "account");
    (out["token"], out["auth"]) = (Value::Null, json!("expired"));
    assert_eq!(app.try_call("save_workspace", json!({ "info": out })).unwrap_err().code, "secret");
    assert_eq!(app.call("workspaces", json!({}))[0]["auth"], "expired");
}
#[test]
fn 较新版本的数据库拒绝打开且不改动() {
    let app = App::new();
    app.call("save_workspace", json!({ "info": info("a", "local") }));
    let dir = app.dir.clone();
    drop(app);
    std::thread::sleep(Duration::from_millis(100)); // 后台线程放开数据库
    let file = dir.0.join("tempolist.db");
    let db = rusqlite::Connection::open(&file).unwrap();
    db.execute_batch("PRAGMA user_version = 2").unwrap();
    drop(db);
    let before = std::fs::read(&file).unwrap();
    let e = Core::open(&dir.0, Box::new(Shared(Arc::default())), |_| {}).err().unwrap();
    assert!(e.to_string().contains("升级"));
    assert_eq!(before, std::fs::read(&file).unwrap());
}
#[test]
fn 非活跃账号保留计划并隐去内容() {
    let app = App::new();
    app.login("a");
    app.login("b");
    app.activate("a");
    app.add("a", "私事", json!({ "title": "体检" }));
    app.add("a", "过去", json!({ "due_date": "2020-01-01" }));
    assert_eq!(app.plan(), names(&[("私事", "体检")]));
    app.activate("b");
    app.add("b", "公事", json!({ "title": "周会", "start_time": "08:00" }));
    assert_eq!(app.plan(), names(&[("公事", "周会"), ("私事", "你有一条提醒")]));
    app.call("set_meta", json!({ "ws": "a", "key": "prefs", "value": { "notifyInactiveContent": true } }));
    assert_eq!(app.plan(), names(&[("公事", "周会"), ("私事", "体检")]));
    app.call("set_meta", json!({ "ws": "a", "key": "prefs", "value": { "notifyInactiveContent": false } }));
    assert_eq!(app.plan(), names(&[("公事", "周会"), ("私事", "你有一条提醒")]));
    // 旧版已退出的工作区不再提醒，重新登录后正常恢复。
    let mut out = info("a", "account");
    (out["token"], out["auth"]) = (Value::Null, json!("expired"));
    app.call("save_workspace", json!({ "info": out.clone() }));
    assert_eq!(app.plan(), names(&[("公事", "周会")]));
    app.login("a");
    assert_eq!(app.plan().len(), 2);
    let mut out = info("a", "account");
    out["migrated_to"] = json!("b");
    app.call("save_workspace", json!({ "info": out }));
    assert_eq!(app.plan(), names(&[("公事", "周会")]));
}
#[test]
fn 计划跟随任务且没有变化时不重复交出() {
    let app = App::new();
    app.login("a");
    app.activate("a");
    app.add("a", "t", json!({ "title": "旧" }));
    let first = app.device.plans.lock().unwrap().last().cloned();
    let n = app.handed();
    let edit = |changes: Value| app.call("commit", json!({ "ws": "a", "id": "c", "mutations": [{ "entity": "task", "id": "t", "action": "update", "changes": changes, "base": {} }] }));
    edit(json!({ "priority": 3 }));
    assert_eq!(app.handed(), n);
    app.core.replan();
    assert_eq!(app.handed(), n + 1);
    edit(json!({ "start_time": "10:00", "title": "新" }));
    assert_eq!(app.plan(), names(&[("t", "新")]));
    assert_ne!(first.unwrap().first().map(|r| r.id.clone()), app.device.plans.lock().unwrap().last().unwrap().first().map(|r| r.id.clone()));
    for (off, on) in [(json!({ "status": "done" }), json!({ "status": "todo" })), (json!({ "deleted_at": "2026-12-25T00:00:00.000Z" }), json!({ "deleted_at": null }))] {
        edit(off);
        assert_eq!(app.plan(), []);
        edit(on);
        assert_eq!(app.plan(), names(&[("t", "新")]));
    }
}
#[test]
fn 小组件内容跟随当前账号的未完成任务和时区() {
    let app = App::new();
    let shows = |what: &str, want: Value| app.wait(what, || {
        let w = app.device.widget.lock().unwrap();
        let titles: Vec<_> = w["tasks"].as_array().into_iter().flatten().map(|t| t["title"].clone()).collect();
        json!([w["ws"], w["zone"], w["server"], w["cursor"], titles]) == want
    });
    app.login("a");
    app.activate("a");
    app.add("a", "t", json!({ "title": "周会" }));
    shows("还没同步过，不给服务器地址", json!(["a", "UTC", null, null, ["周会"]]));
    let items = json!([{ "entity": "task", "id": "u", "data": task(json!({ "title": "无日期", "due_date": null, "start_time": null, "remind_before": null })) },
        { "entity": "task", "id": "v", "data": task(json!({ "status": "done" })) }, { "entity": "task", "id": "w", "data": task(json!({ "deleted_at": "2026-12-25T00:00:00.000Z" })) }]);
    app.call("replace_snapshot", json!({ "ws": "a", "items": items, "version": 7 }));
    shows("只含未完成的，包括还没上传的", json!(["a", "UTC", "https://example.com", 7, ["周会", "无日期"]]));
    app.call("commit", json!({ "ws": "a", "id": "c", "mutations": [{ "entity": "task", "id": "t", "action": "update", "changes": { "status": "done" }, "base": {} }] }));
    shows("完成后移除", json!(["a", "UTC", "https://example.com", 7, ["无日期"]]));
    app.call("set_meta", json!({ "ws": "a", "key": "prefs", "value": { "timezone": "system" } }));
    shows("使用系统时区", json!(["a", "system", "https://example.com", 7, ["无日期"]]));
    app.call("save_workspace", json!({ "info": info("b", "local") }));
    app.activate("b");
    shows("本地工作区默认上海时区", json!(["b", "Asia/Shanghai", null, null, []]));
    app.call("activate", json!({ "key": null }));
    shows("没有账号时清空", json!([null, null, null, null, []]));
    assert!(!app.device.widget.lock().unwrap().to_string().contains("秘密令牌"));
}
#[test]
fn 应用没运行时小组件也能完成任务且不丢改动() {
    let app = App::new();
    app.login("a");
    app.activate("a");
    let (one, two) = ("6b1f7c5e-0000-4000-8000-000000000001", "6b1f7c5e-0000-4000-8000-000000000002");
    app.add("a", one, json!({ "title": "唯一的提醒" }));
    app.add("a", two, json!({ "title": "不提醒", "remind_before": null, "sort_order": 100.0 }));
    let dir = app.dir.clone();
    drop(app);
    std::thread::sleep(Duration::from_millis(100));
    let done = complete_alone(&dir.0, "a", one, &[]).unwrap();
    assert_eq!(done["plan"], json!([]), "完成后不能再提醒");
    assert_eq!(done["content"]["tasks"].as_array().unwrap().iter().map(|t| &t["title"]).collect::<Vec<_>>(), ["不提醒"]);
    let unsent: Vec<Value> = done["unsent"].as_array().unwrap().iter().map(|s| serde_json::from_str(s.as_str().unwrap()).unwrap()).collect();
    assert_eq!(unsent.len(), 3);
    assert_eq!(unsent[2]["operations"][0]["mutations"][0]["changes"]["status"], "done");
    // 重复点、任务已不在，都不再产生改动
    for id in [one, "没有这项"] { assert_eq!(complete_alone(&dir.0, "a", id, &[]).unwrap()["unsent"].as_array().unwrap().len(), 3); }
    // 应用再打开时以同样的操作编号上传，服务器只认一次
    let app = App::open(dir);
    let ids = |v: &[Value]| v.iter().map(|o| o["operation_id"].clone()).collect::<Vec<_>>();
    let sent: Vec<Value> = unsent.iter().map(|u| u["operations"][0].clone()).collect();
    app.call("open", json!({ "info": info("a", "account") }));
    assert_eq!(ids(app.call("pending", json!({ "ws": "a" })).as_array().unwrap()), ids(&sent));
}
#[test]
fn 小组件在后台取回的任务也能完成() {
    let app = App::new();
    app.login("a");
    app.activate("a");
    app.call("replace_snapshot", json!({ "ws": "a", "items": [], "version": 5 }));
    let dir = app.dir.clone();
    drop(app);
    std::thread::sleep(Duration::from_millis(100));
    let new = |id: &str| { let mut data = task(json!({ "title": id })); data["id"] = json!(id); data["version"] = json!(1); json!({ "entity": "task", "id": id, "data": data }) };
    let page = |after: i64, id: &str| serde_json::from_value(json!({ "after": after, "cursor": after + 1, "changes": [new(id)] })).unwrap();
    // 第一页数据库里已有，应跳过
    let done = complete_alone(&dir.0, "a", "七", &[page(4, "旧"), page(5, "六"), page(6, "七")]).unwrap();
    assert_eq!(done["unsent"].as_array().unwrap().len(), 1);
    assert_eq!(done["content"]["cursor"], 7);
    assert_eq!(done["content"]["tasks"].as_array().unwrap().iter().map(|t| &t["title"]).collect::<Vec<_>>(), ["六"]);
}
#[test]
fn 重启后不等界面就交出计划() {
    let app = App::new();
    app.login("a");
    app.login("b");
    app.activate("a");
    app.add("a", "甲", json!({}));
    app.activate("b");
    app.add("b", "乙", json!({ "start_time": "10:00" }));
    let dir = app.dir.clone();
    drop(app);
    assert_eq!(App::open(dir).plan(), names(&[("甲", "你有一条提醒"), ("乙", "任务")]));
}
#[test]
fn 界面收到的大批变化是完整的一批() {
    let app = App::new();
    app.login("a");
    let items: Vec<_> = (0..1200).map(|i| json!({ "entity": "task", "id": i.to_string(), "data": task(json!({})) })).collect();
    app.device.events.lock().unwrap().clear();
    app.call("replace_snapshot", json!({ "ws": "a", "items": items, "version": 1 }));
    let events = app.device.events.lock().unwrap();
    assert_eq!(events.iter().map(|e| (e["changes"].as_array().unwrap().len(), e["more"] == true, e["rev"] == events[0]["rev"])).collect::<Vec<_>>(), [(500, true, true), (500, true, true), (200, false, true)]);
}
#[test]
fn 一万条任务时提交仍然很快() {
    let app = App::new();
    app.login("a");
    app.activate("a");
    let items: Vec<_> = (0..10_000).map(|i| json!({ "entity": "task", "id": format!("{i:036}"), "data": task(json!({ "title": format!("任务 {i}"), "description": "描述".repeat(40) })) })).collect();
    let time = |what: &str, job: &dyn Fn()| { let t = Instant::now(); job(); let ms = t.elapsed().as_secs_f64() * 1000.0; println!("{what}：{ms:.1} ms"); ms };
    time("写入快照", &|| { app.call("replace_snapshot", json!({ "ws": "a", "items": items, "version": 1 })); });
    time("读取全部", &|| { app.call("open", json!({ "info": info("a", "account") })); });
    let mut all: Vec<f64> = (0..50).map(|i| time("提交", &|| {
        app.call("commit", json!({ "ws": "a", "id": "c", "mutations": [{ "entity": "task", "id": format!("{i:036}"), "action": "update", "base_version": 1,
            "changes": { "title": "改", "start_time": "11:00" }, "base": { "title": format!("任务 {i}"), "start_time": "09:00" } }] }));
    })).collect();
    all.sort_by(f64::total_cmp);
    println!("提交：中位 {:.1} ms，最慢 {:.1} ms", all[25], all[49]);
    assert!(all[25] < 100.0);
}
