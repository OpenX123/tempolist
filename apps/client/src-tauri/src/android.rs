//! 安卓的平台能力，经应用内的 Kotlin 插件调用系统接口，见 gen/android 中的 TempolistPlugin.kt。
//! Kotlin 端的命令都在界面线程执行。同步调用会等它返回，所以不能从界面线程发起。
use crate::{NotifyStatus, OpenedTask, Permission};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use std::{error::Error as StdError, fmt::Display};
use tauri::{
    ipc::{Channel, InvokeResponseBody},
    plugin::{Builder as Plugin, PluginHandle},
    AppHandle, Builder, Manager, RunEvent, Url, Webview, Wry,
};
use tempolist_core::{Host, Reminder};

type Error = Box<dyn StdError>;

/// 应用自己的页面。其余网址都不在 WebView 里打开。
fn is_own(url: &Url) -> bool {
    url.host_str() == Some("tauri.localhost") || url.scheme() == "about" || (tauri::is_dev() && url.port() == Some(5174))
}
fn navigate(webview: &Webview<Wry>, url: &Url) -> bool {
    if is_own(url) {
        return true;
    }
    if matches!(url.scheme(), "http" | "https" | "mailto") {
        let (app, url) = (webview.app_handle().clone(), url.to_string());
        tauri::async_runtime::spawn(async move { let _ = call::<Value>(&app, "browse", json!({ "url": url })).await; });
    }
    false
}
pub fn plugins(builder: Builder<Wry>) -> Builder<Wry> {
    builder.plugin(
        Plugin::<Wry>::new("tempolist")
            .setup(|app, api| {
                app.manage(api.register_android_plugin("io.github.openx123.tempolist", "TempolistPlugin")?);
                Ok(())
            })
            .on_navigation(navigate)
            .build(),
    )
}

fn plugin(app: &AppHandle) -> PluginHandle<Wry> { app.state::<PluginHandle<Wry>>().inner().clone() }
fn text(e: impl Display) -> String { e.to_string() }
async fn call<T: DeserializeOwned>(app: &AppHandle, command: &str, args: Value) -> Result<T, String> {
    plugin(app).run_mobile_plugin_async(command, args).await.map_err(text)
}

struct Android(PluginHandle<Wry>);
impl Host for Android {
    fn secret(&self, key: &str) -> Result<Option<String>, String> {
        #[derive(Deserialize)]
        struct Found { value: Option<String> }
        self.0.run_mobile_plugin::<Found>("getSecret", json!({ "key": key })).map(|f| f.value).map_err(text)
    }
    fn set_secret(&self, key: &str, value: Option<&str>) -> Result<(), String> {
        self.0.run_mobile_plugin::<Value>("setSecret", json!({ "key": key, "value": value })).map(drop).map_err(text)
    }
    fn schedule(&self, plan: &[Reminder]) {
        let plan = serde_json::to_string(plan).expect("提醒计划可以序列化");
        if let Err(e) = self.0.run_mobile_plugin::<Value>("schedule", json!({ "plan": plan })) {
            eprintln!("提醒没有安排成功：{e}");
        }
    }
}
pub fn host(app: &AppHandle) -> Result<Box<dyn Host>, Error> { Ok(Box::new(Android(plugin(app)))) }

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Signal {
    Wake,
    Replan,
    Open { workspace: String, task_id: String },
}
pub fn setup(app: &AppHandle) -> Result<(), Error> {
    let to = app.clone();
    let channel = Channel::<Value>::new(move |body| {
        let InvokeResponseBody::Json(json) = body else { return Ok(()) };
        let (app, signal) = (to.clone(), serde_json::from_str::<Signal>(&json)?);
        // 回调在界面线程，而核心和事件都可能反过来等界面线程
        tauri::async_runtime::spawn_blocking(move || match signal {
            Signal::Wake => if let Some(core) = crate::core(&app) { core.wake() },
            Signal::Replan => if let Some(core) = crate::core(&app) { core.replan() },
            Signal::Open { workspace, task_id } => crate::open_task(&app, OpenedTask { workspace, task_id }),
        });
        Ok(())
    });
    plugin(app).run_mobile_plugin::<Value>("listen", json!({ "channel": channel }))?;
    Ok(())
}
pub fn on_event(_app: &AppHandle, _event: RunEvent) {}

#[derive(Deserialize)]
struct Status { permission: String, exact: bool }
impl From<Status> for NotifyStatus {
    fn from(s: Status) -> Self {
        let permission = match s.permission.as_str() {
            "granted" => Permission::Granted,
            "default" => Permission::Default,
            _ => Permission::Denied,
        };
        NotifyStatus { permission, exact: s.exact }
    }
}
pub async fn notify_status(app: &AppHandle) -> Result<NotifyStatus, String> { call::<Status>(app, "status", json!({})).await.map(Into::into) }
pub async fn request_notify(app: &AppHandle) -> Result<NotifyStatus, String> { call::<Status>(app, "request", json!({})).await.map(Into::into) }
pub async fn open_system_settings(app: &AppHandle, kind: &str) -> Result<(), String> { call::<Value>(app, "settings", json!({ "kind": kind })).await.map(drop) }

/// 备份可能有几十 MB，经临时文件交给 Kotlin，不转成 JSON。
pub async fn save_file(app: &AppHandle, name: String, bytes: Vec<u8>) -> Result<bool, String> {
    #[derive(Deserialize)]
    struct Done { saved: bool }
    let path = app.path().app_cache_dir().map_err(text)?.join("export.tmp");
    let done = match std::fs::write(&path, bytes) {
        Ok(()) => call::<Done>(app, "save", json!({ "path": path, "name": name })).await.map(|d| d.saved),
        Err(e) => Err(text(e)),
    };
    let _ = std::fs::remove_file(&path);
    done
}
