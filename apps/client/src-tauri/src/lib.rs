//! 安装版外壳：把界面的调用转给 tempolist-core，把核心的事件转给界面。平台能力在 desktop.rs 和 android.rs。
#[cfg_attr(target_os = "android", path = "android.rs")]
#[cfg_attr(target_os = "macos", path = "desktop.rs")]
#[cfg_attr(windows, path = "windows.rs")]
mod platform;
mod update;

use serde::Serialize;
use serde_json::Value;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};
use tempolist_core::{CallError, Core};

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Permission {
    Granted,
    Denied,
    Default,
}
#[derive(Serialize)]
pub struct NotifyStatus {
    pub permission: Permission,
    /// 能否准点触发。只有安卓可能为 false。
    pub exact: bool,
}
#[derive(Clone, Serialize)]
pub struct OpenedTask {
    pub workspace: String,
    /// 为空表示从小组件点了添加。
    pub task_id: Option<String>,
    /// 从四象限小组件添加时，那一格的优先级。
    pub priority: Option<u8>,
}
/// 用户点过、界面还没取走的通知或小组件。
#[derive(Default)]
struct Opened(Mutex<Option<OpenedTask>>);

/// 平台层在用户点击通知时调用。应用可能刚被通知拉起，界面还没开始监听，所以先存下再通知。
pub fn open_task(app: &AppHandle, task: OpenedTask) {
    *app.state::<Opened>().0.lock().unwrap() = Some(task);
    let _ = app.emit("opened-task", ());
}

/// 本机数据打不开的原因。此时没有核心，界面仍要能打开并说明。
struct Broken(String);
/// 数据打不开时为空。
fn core(app: &AppHandle) -> Option<Arc<Core>> { app.try_state::<Arc<Core>>().map(|c| c.inner().clone()) }

#[tauri::command]
async fn call(app: AppHandle, cmd: String, args: Value) -> Result<Value, CallError> {
    match core(&app) {
        Some(core) => core.call(&cmd, args).await,
        None => Err(CallError { code: "storage".into(), message: app.state::<Broken>().0.clone(), status: 0 }),
    }
}
#[tauri::command]
fn take_opened_task(opened: State<'_, Opened>) -> Option<OpenedTask> {
    opened.0.lock().unwrap().take()
}
#[tauri::command]
async fn notify_status(app: AppHandle) -> Result<NotifyStatus, String> {
    platform::notify_status(&app).await
}
#[tauri::command]
async fn request_notify(app: AppHandle) -> Result<NotifyStatus, String> {
    platform::request_notify(&app).await
}
#[tauri::command]
async fn open_system_settings(app: AppHandle, kind: String) -> Result<(), String> {
    platform::open_system_settings(&app, &kind).await
}
/// 文件内容走原始请求体，不转成 JSON 数组。文件名经 URI 编码放在请求头。
#[tauri::command]
async fn save_file(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<bool, String> {
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        // 安卓的 WebView 传不了二进制，main.tsx 改传 base64
        #[cfg(target_os = "android")]
        tauri::ipc::InvokeBody::Json(body) => base64::Engine::decode(&base64::prelude::BASE64_STANDARD, body["data"].as_str().unwrap_or_default()).map_err(|_| "文件内容不完整")?,
        #[cfg(not(target_os = "android"))]
        _ => return Err("缺少文件内容".into()),
    };
    let name = request.headers().get("name").and_then(|v| v.to_str().ok()).unwrap_or_default();
    let name = percent_encoding::percent_decode_str(name).decode_utf8_lossy().into_owned();
    platform::save_file(&app, name, bytes).await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(not(target_os = "android"))]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    platform::plugins(builder)
        .manage(Opened::default())
        .setup(|app| {
            let handle = app.handle().clone();
            let events = handle.clone();
            #[cfg(target_os = "android")]
            let mut live = platform::LIVE.lock().unwrap();
            let core = Core::open(
                &handle.path().app_data_dir()?,
                platform::host(&handle)?,
                move |event| { let _ = events.emit("core", event); },
            );
            match core {
                Ok(core) => {
                    let core = Arc::new(core);
                    #[cfg(target_os = "android")]
                    { *live = Arc::downgrade(&core); }
                    app.manage(core);
                }
                Err(e) => { app.manage(Broken(e.to_string())); }
            }
            #[cfg(target_os = "android")]
            drop(live);
            platform::setup(&handle)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![update::check_update, update::install_update, call, take_opened_task, notify_status, request_notify, open_system_settings, save_file])
        .build(tauri::generate_context!())
        .expect("应用启动失败")
        .run(platform::on_event);
}
