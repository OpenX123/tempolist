//! 只用于测试：把 tempolist-core 接到标准输入输出，每行一个 JSON，让网页版的测试用例直接检验它。
//! 参数为数据目录。令牌存放在该目录的 secrets.json，放一个 secrets.lock 即可模拟系统安全存储不可用。
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tempolist_core::{Core, Host, Reminder};

fn say(line: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{line}").and_then(|_| out.flush());
}
struct Files { dir: PathBuf, lock: Mutex<()> }
impl Files {
    fn read(&self) -> Result<serde_json::Map<String, Value>, String> {
        if self.dir.join("secrets.lock").exists() { return Err("系统安全存储不可用".into()) }
        Ok(std::fs::read(self.dir.join("secrets.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default())
    }
}
impl Host for Files {
    fn secret(&self, key: &str) -> Result<Option<String>, String> {
        let _guard = self.lock.lock().unwrap();
        Ok(self.read()?.get(key).and_then(Value::as_str).map(String::from))
    }
    fn set_secret(&self, key: &str, value: Option<&str>) -> Result<(), String> {
        let _guard = self.lock.lock().unwrap();
        let mut all = self.read()?;
        match value { Some(v) => { all.insert(key.into(), v.into()); } None => { all.remove(key); } }
        std::fs::write(self.dir.join("secrets.json"), Value::Object(all).to_string()).map_err(|e| e.to_string())
    }
    fn schedule(&self, plan: &[Reminder]) { say(json!({ "plan": plan })) }
}

fn main() {
    let dir = PathBuf::from(std::env::args().nth(1).expect("缺少数据目录"));
    let core = match Core::open(&dir, Box::new(Files { dir: dir.clone(), lock: Mutex::default() }), |event| say(json!({ "event": event }))) {
        Ok(core) => Arc::new(core),
        Err(e) => { eprintln!("{e}"); std::process::exit(1) }
    };
    let rt = tokio::runtime::Runtime::new().unwrap();
    for line in std::io::stdin().lock().lines() {
        let mut line: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let (id, cmd, args) = (line["id"].take(), line["cmd"].as_str().unwrap().to_string(), line["args"].take());
        match cmd.as_str() {
            "!wake" => core.wake(),
            "!replan" => core.replan(),
            _ => {
                let core = core.clone();
                rt.spawn(async move { say(match core.call(&cmd, args).await { Ok(ok) => json!({ "id": id, "ok": ok }), Err(e) => json!({ "id": id, "err": e }) }) });
                continue
            }
        }
        say(json!({ "id": id, "ok": null }));
    }
}
