//! Windows credentials, system tray, notifications and file export.
use crate::{NotifyStatus, Permission};
use std::{
    io,
    sync::mpsc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Builder, Manager, RunEvent, WindowEvent, Wry,
};
use tempolist_core::{Host, Reminder};
use windows::{core::HSTRING, Data::Xml::Dom::XmlDocument, UI::Notifications::*};
use windows_sys::Win32::{
    Foundation::ERROR_NOT_FOUND,
    Security::Credentials::*,
    UI::{Controls::Dialogs::*, Shell::ShellExecuteW},
};

type Error = Box<dyn std::error::Error>;
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}
struct Win {
    id: String,
    tx: mpsc::Sender<Vec<Reminder>>,
}
impl Host for Win {
    fn secret(&self, key: &str) -> Result<Option<String>, String> {
        let name = wide(&format!("{}/{}", self.id, key));
        let mut cred = std::ptr::null_mut();
        // The credential and its blob share one allocation owned by CredFree.
        unsafe {
            if CredReadW(name.as_ptr(), CRED_TYPE_GENERIC, 0, &mut cred) == 0 {
                let e = io::Error::last_os_error();
                return if e.raw_os_error() == Some(ERROR_NOT_FOUND as i32) {
                    Ok(None)
                } else {
                    Err(e.to_string())
                };
            }
            let data = if (*cred).CredentialBlobSize == 0 {
                vec![]
            } else {
                std::slice::from_raw_parts(
                    (*cred).CredentialBlob,
                    (*cred).CredentialBlobSize as usize,
                )
                .to_vec()
            };
            CredFree(cred.cast());
            String::from_utf8(data).map(Some).map_err(|e| e.to_string())
        }
    }
    fn set_secret(&self, key: &str, value: Option<&str>) -> Result<(), String> {
        let mut name = wide(&format!("{}/{}", self.id, key));
        let ok = if let Some(token) = value {
            let mut user = wide(key);
            let cred = CREDENTIALW {
                Type: CRED_TYPE_GENERIC,
                TargetName: name.as_mut_ptr(),
                UserName: user.as_mut_ptr(),
                CredentialBlobSize: token.len() as u32,
                CredentialBlob: token.as_ptr().cast_mut(),
                Persist: CRED_PERSIST_LOCAL_MACHINE,
                ..Default::default()
            };
            unsafe { CredWriteW(&cred, 0) }
        } else {
            unsafe { CredDeleteW(name.as_ptr(), CRED_TYPE_GENERIC, 0) }
        };
        if ok != 0 {
            return Ok(());
        }
        let e = io::Error::last_os_error();
        if value.is_none() && e.raw_os_error() == Some(ERROR_NOT_FOUND as i32) {
            Ok(())
        } else {
            Err(e.to_string())
        }
    }
    fn schedule(&self, plan: &[Reminder]) {
        let _ = self.tx.send(plan.to_vec());
    }
}

fn notifier(app: &AppHandle) -> windows::core::Result<ToastNotifier> {
    ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(&app.config().identifier))
}
fn toast(app: &AppHandle, r: Reminder) -> windows::core::Result<()> {
    let doc = XmlDocument::new()?;
    doc.LoadXml(&HSTRING::from(r#"<toast><visual><binding template="ToastGeneric"><text>时序清单</text><text/></binding></visual></toast>"#))?;
    doc.GetElementsByTagName(&HSTRING::from("text"))?
        .Item(1)?
        .SetInnerText(&HSTRING::from(&r.title))?;
    let msg = ToastNotification::CreateToastNotification(&doc)?;
    let handle = app.clone();
    msg.Activated(&windows::Foundation::TypedEventHandler::new(move |_, _| {
        show(&handle);
        crate::open_task(
            &handle,
            crate::OpenedTask {
                workspace: r.workspace.clone(),
                task_id: Some(r.task_id.clone()),
                priority: None,
            },
        );
        Ok(())
    }))?;
    notifier(app)?.Show(&msg)
}
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
fn reminders(app: AppHandle, rx: mpsc::Receiver<Vec<Reminder>>) {
    let mut plan = Vec::<Reminder>::new();
    let mut shown = std::collections::HashSet::new();
    loop {
        let wait = plan
            .first()
            .map_or(30000, |r| (r.at - now()).clamp(0, 30000));
        match rx.recv_timeout(Duration::from_millis(wait as u64)) {
            Ok(items) => {
                let at = now();
                plan = items
                    .into_iter()
                    .filter(|r| {
                        !shown.contains(&r.id) && (r.at > at || plan.iter().any(|p| p.id == r.id))
                    })
                    .collect();
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        while plan.first().is_some_and(|r| r.at <= now()) {
            let r = plan.remove(0);
            if shown.insert(r.id.clone()) {
                let _ = toast(&app, r);
            }
        }
    }
}
pub fn host(app: &AppHandle) -> Result<Box<dyn Host>, Error> {
    let (tx, rx) = mpsc::channel();
    let handle = app.clone();
    std::thread::spawn(move || reminders(handle, rx));
    Ok(Box::new(Win {
        id: app.config().identifier.clone(),
        tx,
    }))
}
fn open(url: &str) -> Result<(), String> {
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            wide("open").as_ptr(),
            wide(url).as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
        )
    };
    if result as usize <= 32 {
        Err("打开失败".into())
    } else {
        Ok(())
    }
}
pub fn plugins(builder: Builder<Wry>) -> Builder<Wry> {
    builder.plugin(
        tauri::plugin::Builder::<Wry>::new("links")
            .on_navigation(|_, url| {
                let own = matches!(url.scheme(), "http" | "https")
                    && (url.host_str() == Some("tauri.localhost")
                        || (tauri::is_dev()
                            && url.host_str() == Some("127.0.0.1")
                            && url.port() == Some(5174)));
                if !own && matches!(url.scheme(), "http" | "https" | "mailto") {
                    let _ = open(url.as_str());
                }
                own
            })
            .build(),
    )
}
fn show(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}
pub fn setup(app: &AppHandle) -> Result<(), Error> {
    let menu = Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, "open", "打开时序清单", true, None::<&str>)?,
            &MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?,
        ],
    )?;
    TrayIconBuilder::new()
        .icon(app.default_window_icon().unwrap().clone())
        .tooltip("时序清单")
        .menu(&menu)
        .build(app)?;
    Ok(())
}
pub fn on_event(app: &AppHandle, event: RunEvent) {
    match event {
        RunEvent::WindowEvent {
            event: WindowEvent::CloseRequested { api, .. },
            ..
        } => {
            api.prevent_close();
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.hide();
            }
        }
        RunEvent::WindowEvent {
            event: WindowEvent::Focused(true),
            ..
        } => {
            if let Some(c) = crate::core(app) {
                c.wake();
                c.replan()
            }
        }
        RunEvent::MenuEvent(e) if e.id() == "open" => show(app),
        RunEvent::MenuEvent(e) if e.id() == "quit" => app.exit(0),
        _ => {}
    }
}
pub async fn notify_status(app: &AppHandle) -> Result<NotifyStatus, String> {
    let enabled = notifier(app)
        .and_then(|n| n.Setting())
        .is_ok_and(|s| s == NotificationSetting::Enabled);
    Ok(NotifyStatus {
        permission: if enabled {
            Permission::Granted
        } else {
            Permission::Denied
        },
        exact: true,
    })
}
pub async fn request_notify(app: &AppHandle) -> Result<NotifyStatus, String> {
    notify_status(app).await
}
pub async fn open_system_settings(_: &AppHandle, _: &str) -> Result<(), String> {
    open("ms-settings:notifications")
}
pub async fn save_file(_: &AppHandle, name: String, bytes: Vec<u8>) -> Result<bool, String> {
    use std::os::windows::ffi::OsStringExt;
    tauri::async_runtime::spawn_blocking(move || {
        let mut buf = wide(name.rsplit(['/', '\\']).next().unwrap_or("export"));
        buf.resize(32768, 0);
        let mut dialog = OPENFILENAMEW {
            lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
            lpstrFile: buf.as_mut_ptr(),
            nMaxFile: buf.len() as u32,
            Flags: OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR,
            ..Default::default()
        };
        if unsafe { GetSaveFileNameW(&mut dialog) } == 0 {
            let code = unsafe { CommDlgExtendedError() };
            return if code == 0 {
                Ok(false)
            } else {
                Err(format!("保存对话框错误 {code}"))
            };
        }
        let path = std::ffi::OsString::from_wide(&buf[..buf.iter().position(|&c| c == 0).unwrap()]);
        std::fs::write(path, bytes).map_err(|e| e.to_string())?;
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
}
