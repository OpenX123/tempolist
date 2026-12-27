//! macOS 的平台能力：钥匙串、系统通知、菜单栏、窗口和存储面板。
use crate::{NotifyStatus, OpenedTask, Permission};
use block2::{DynBlock, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{Bool, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{define_class, msg_send, AnyThread, DefinedClass, MainThreadMarker, Message};
use objc2_app_kit::{NSModalResponseOK, NSSavePanel, NSWindow, NSWindowDidExitFullScreenNotification, NSWorkspace, NSWorkspaceDidWakeNotification};
use objc2_foundation::{
    ns_string, NSArray, NSBundle, NSCalendar, NSCalendarIdentifierGregorian, NSCalendarUnit, NSData, NSDataWritingOptions, NSDate, NSDictionary,
    NSError, NSNotification, NSNotificationCenter, NSNotificationName, NSString, NSSystemClockDidChangeNotification, NSSystemTimeZoneDidChangeNotification, NSTimeZone,
    NSURL,
};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNAuthorizationStatus, UNCalendarNotificationTrigger, UNMutableNotificationContent, UNNotification,
    UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse, UNNotificationSettings, UNNotificationSound,
    UNUserNotificationCenter, UNUserNotificationCenterDelegate,
};
use std::collections::{HashMap, HashSet};
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::async_runtime::{block_on, channel, Sender};
use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem as Item, Submenu, WINDOW_SUBMENU_ID};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Builder, Manager, RunEvent, WindowEvent, Wry};
use tempolist_core::{Host, Reminder};

type Error = Box<dyn std::error::Error>;
/// 系统为每个应用最多保留 64 条待发通知，超出的会被丢弃。
const LIMIT: usize = 64;
const NOT_FOUND: i32 = -25300; // errSecItemNotFound
const REFUSED: [i32; 2] = [-128, -25293]; // userCanceledErr、errSecAuthFailed，用户在授权窗口里选了拒绝
/// 正在退出全屏，退出后再隐藏窗口。
static CLOSING: AtomicBool = AtomicBool::new(false);

enum Job {
    Plan(Vec<Reminder>),
    /// 权限或时钟可能变了，用手上的计划重新核对系统队列。
    Check,
    /// 退出前等前面的工作做完。
    Flush(mpsc::Sender<()>),
}
struct Jobs(mpsc::Sender<Job>);
/// 错误带有 true 时本次运行不再重读，否则每次重试都会再弹一次窗。
type Secret = Result<Option<String>, (bool, String)>;
/// 已读到的钥匙串内容，None 表示正在读。更新后签名变了，系统会弹窗询问能否读取，不能让界面一直等用户回答。
#[derive(Default)]
struct Secrets { read: Mutex<HashMap<String, Option<Secret>>>, done: Condvar }
impl Secrets {
    /// 最多等 limit。超时按读不到处理，用户回答后结果留着，再调用 late。
    fn get(self: &Arc<Self>, key: &str, limit: Duration, load: impl FnOnce() -> Secret + Send + 'static, late: impl FnOnce() + Send + 'static) -> Result<Option<String>, String> {
        let mut read = self.read.lock().unwrap();
        if matches!(read.get(key), None | Some(Some(Err((false, _))))) {
            read.insert(key.into(), None);
            let (me, key, start) = (self.clone(), key.to_string(), Instant::now());
            std::thread::spawn(move || {
                let value = load();
                // 等待期间重新登录过的，以新令牌为准
                if let Some(slot @ None) = me.read.lock().unwrap().get_mut(&key) { *slot = Some(value) }
                me.done.notify_all();
                if start.elapsed() > limit { late() }
            });
        }
        let (read, _) = self.done.wait_timeout_while(read, limit, |read| matches!(read.get(key), Some(None))).unwrap();
        read.get(key).cloned().flatten().map_or_else(|| Err("正在等待钥匙串授权".into()), |r| r.map_err(|e| e.1))
    }
}
struct Mac {
    app: AppHandle,
    service: String,
    secrets: Arc<Secrets>,
    jobs: mpsc::Sender<Job>,
}
impl Host for Mac {
    fn secret(&self, key: &str) -> Result<Option<String>, String> {
        let (service, account, app) = (self.service.clone(), key.to_string(), self.app.clone());
        let load = move || match security_framework::passwords::get_generic_password(&service, &account) {
            Ok(value) => String::from_utf8(value).map(Some).map_err(|e| (false, e.to_string())),
            Err(e) if e.code() == NOT_FOUND => Ok(None),
            Err(e) if REFUSED.contains(&e.code()) => Err((true, "没有获准读取钥匙串，重新打开应用后可再次授权".into())),
            Err(e) => Err((false, format!("无法读取钥匙串：{e}"))),
        };
        self.secrets.get(key, Duration::from_secs(1), load, move || if let Some(core) = crate::core(&app) { core.wake() })
    }
    fn set_secret(&self, key: &str, value: Option<&str>) -> Result<(), String> {
        use security_framework::passwords::{delete_generic_password, set_generic_password};
        match value {
            Some(value) => set_generic_password(&self.service, key, value.as_bytes()),
            None => delete_generic_password(&self.service, key).or_else(|e| if e.code() == NOT_FOUND { Ok(()) } else { Err(e) }),
        }
        .map_err(|e| format!("无法写入钥匙串：{e}"))?;
        self.secrets.read.lock().unwrap().insert(key.into(), Some(Ok(value.map(String::from))));
        Ok(())
    }
    fn schedule(&self, plan: &[Reminder]) {
        let _ = self.jobs.send(Job::Plan(plan.to_vec()));
    }
}

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}
/// 不在 .app 里运行时（tauri dev、直接执行二进制）通知中心会抛异常终止进程。
fn center() -> Option<Retained<UNUserNotificationCenter>> {
    let bundle = NSBundle::mainBundle();
    let packaged = bundle.bundleIdentifier().is_some() && bundle.bundlePath().to_string().ends_with(".app");
    packaged.then(UNUserNotificationCenter::currentNotificationCenter)
}
/// 把系统的完成回调转成等待。
async fn ask<T: Send + 'static>(start: impl FnOnce(&UNUserNotificationCenter, Sender<T>)) -> Option<T> {
    let (tx, mut rx) = channel(1);
    start(&*center()?, tx);
    rx.recv().await
}

/// 对照系统队列算出要撤销的 id 和要新增的提醒。文字变了的按同一 id 重新提交，系统会原位替换。
fn diff<'a>(pending: &[(String, String)], shown: &HashSet<String>, plan: &'a [Reminder], now: i64) -> (Vec<String>, Vec<&'a Reminder>) {
    // 过去的一律不补：可能已经响过，也可能正在响。时钟回拨后又变成未来的，靠通知中心里留下的记录排除。
    let next: Vec<_> = plan.iter().filter(|r| r.at > now && !shown.contains(&r.id)).take(LIMIT).collect();
    let keep: HashSet<_> = next.iter().map(|r| r.id.as_str()).chain(plan.iter().filter(|r| r.at <= now).map(|r| r.id.as_str())).collect();
    let remove = pending.iter().filter(|(id, _)| !keep.contains(id.as_str())).map(|(id, _)| id.clone()).collect();
    let add = next.into_iter().filter(|r| !pending.iter().any(|(id, title)| *id == r.id && *title == r.title)).collect();
    (remove, add)
}
fn request(r: &Reminder) -> Retained<UNNotificationRequest> {
    let content = UNMutableNotificationContent::new();
    content.setTitle(&NSString::from_str(&r.title));
    content.setSound(Some(&UNNotificationSound::defaultSound()));
    let info = NSDictionary::from_slices(&[ns_string!("workspace"), ns_string!("task_id")], &[&*NSString::from_str(&r.workspace), &*NSString::from_str(&r.task_id)]);
    // 按 UTC 的绝对时刻触发，之后改时区或校时都不会偏移。
    let calendar = NSCalendar::calendarWithIdentifier(unsafe { NSCalendarIdentifierGregorian }).expect("公历总是可用");
    calendar.setTimeZone(&NSTimeZone::timeZoneForSecondsFromGMT(0));
    let units = NSCalendarUnit::Year | NSCalendarUnit::Month | NSCalendarUnit::Day | NSCalendarUnit::Hour | NSCalendarUnit::Minute | NSCalendarUnit::Second | NSCalendarUnit::TimeZone;
    // 系统只精确到秒，向上取整才不会落到已经过去的一秒。
    let at = NSDate::dateWithTimeIntervalSince1970((r.at as f64 / 1000.0).ceil());
    let trigger = UNCalendarNotificationTrigger::triggerWithDateMatchingComponents_repeats(&calendar.components_fromDate(units, &at), false);
    unsafe { content.setUserInfo(info.cast_unchecked()) };
    UNNotificationRequest::requestWithIdentifier_content_trigger(&NSString::from_str(&r.id), &content, Some(&trigger))
}
async fn apply(plan: &[Reminder]) -> Option<()> {
    let pending = ask(|c, tx| c.getPendingNotificationRequestsWithCompletionHandler(&RcBlock::new(move |list: NonNull<NSArray<UNNotificationRequest>>| {
        let list = unsafe { list.as_ref() }.iter().map(|r| (r.identifier().to_string(), r.content().title().to_string()));
        let _ = tx.try_send(list.collect::<Vec<_>>());
    }))).await?;
    let shown = ask(|c, tx| c.getDeliveredNotificationsWithCompletionHandler(&RcBlock::new(move |list: NonNull<NSArray<UNNotification>>| {
        let _ = tx.try_send(unsafe { list.as_ref() }.iter().map(|n| n.request().identifier().to_string()).collect::<HashSet<_>>());
    }))).await?;
    let (remove, add) = diff(&pending, &shown, plan, now());
    if !remove.is_empty() {
        center()?.removePendingNotificationRequestsWithIdentifiers(&NSArray::from_retained_slice(&remove.iter().map(|id| NSString::from_str(id)).collect::<Vec<_>>()));
    }
    for r in add {
        // 没有权限时系统会拒绝。计划还留着，开启权限后由 Check 补上。
        ask(|c, tx| c.addNotificationRequest_withCompletionHandler(&request(r), Some(&RcBlock::new(move |_: *mut NSError| { let _ = tx.try_send(()); })))).await?;
    }
    Some(())
}
/// 单独的线程按顺序处理，后到的计划总是最后生效，也不占用调用方。
fn work(jobs: mpsc::Receiver<Job>) {
    let mut plan: Vec<Reminder> = vec![];
    loop {
        // shortcut: 完全退出或睡眠期间补不上第 64 条之后的提醒，单日提醒接近 64 条时再改为后台代理补充
        let refill = plan.iter().filter(|r| r.at > now()).nth(LIMIT).map(|_| {
            let half = plan.iter().filter(|r| r.at > now()).nth(LIMIT / 2).map_or(0, |r| r.at - now());
            Duration::from_millis(half.max(1000) as u64)
        });
        let job = match refill {
            Some(wait) => match jobs.recv_timeout(wait) {
                Err(mpsc::RecvTimeoutError::Timeout) => Job::Check,
                Err(_) => return,
                Ok(job) => job,
            },
            None => match jobs.recv() { Ok(job) => job, Err(_) => return },
        };
        match job {
            Job::Flush(done) => { let _ = done.send(()); continue }
            Job::Plan(next) => plan = next,
            Job::Check => {}
        }
        let _ = block_on(apply(&plan));
    }
}

define_class!(
    #[unsafe(super(NSObject))]
    #[ivars = AppHandle]
    struct Clicks;
    unsafe impl NSObjectProtocol for Clicks {}
    unsafe impl UNUserNotificationCenterDelegate for Clicks {
        // 不实现的话，应用在前台时系统不显示横幅。
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn present(&self, _: &UNUserNotificationCenter, _: &UNNotification, done: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>) {
            done.call((UNNotificationPresentationOptions::Banner | UNNotificationPresentationOptions::List | UNNotificationPresentationOptions::Sound,));
        }
        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn click(&self, _: &UNUserNotificationCenter, response: &UNNotificationResponse, done: &DynBlock<dyn Fn()>) {
            let info = response.notification().request().content().userInfo();
            let get = |key: &NSString| info.objectForKey(key).and_then(|v| v.downcast::<NSString>().ok()).map(|v| v.to_string());
            show(self.ivars());
            if let (Some(workspace), Some(task_id)) = (get(ns_string!("workspace")), get(ns_string!("task_id"))) {
                crate::open_task(self.ivars(), OpenedTask { workspace, task_id: Some(task_id), priority: None });
            }
            done.call(());
        }
    }
);

fn show(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else { return };
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}
fn hide(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else { return };
    // 直接隐藏全屏窗口会留下一个黑屏的空间。
    if window.is_fullscreen().unwrap_or(false) {
        CLOSING.store(true, Relaxed);
        let _ = window.set_fullscreen(false);
    } else {
        let _ = window.hide();
    }
}
fn menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let about = AboutMetadata { version: Some(app.package_info().version.to_string()), ..Default::default() };
    let line = || Item::separator(app);
    Menu::with_items(app, &[
        &Submenu::with_items(app, "时序清单", true, &[
            &Item::about(app, Some("关于时序清单"), Some(about))?, &line()?,
            &Item::hide(app, Some("隐藏时序清单"))?, &Item::hide_others(app, Some("隐藏其他"))?, &Item::show_all(app, Some("全部显示"))?, &line()?,
            &Item::quit(app, Some("退出时序清单"))?,
        ])?,
        &Submenu::with_items(app, "编辑", true, &[
            &Item::undo(app, Some("撤销"))?, &Item::redo(app, Some("重做"))?, &line()?,
            &Item::cut(app, Some("剪切"))?, &Item::copy(app, Some("拷贝"))?, &Item::paste(app, Some("粘贴"))?, &Item::select_all(app, Some("全选"))?,
        ])?,
        &Submenu::with_id_and_items(app, WINDOW_SUBMENU_ID, "窗口", true, &[
            &Item::minimize(app, Some("最小化"))?, &Item::maximize(app, Some("缩放"))?, &Item::fullscreen(app, Some("切换全屏幕"))?, &line()?,
            &Item::close_window(app, Some("关闭窗口"))?,
        ])?,
    ])
}
fn open_url(url: &str) {
    if let Some(url) = NSURL::URLWithString(&NSString::from_str(url)) {
        NSWorkspace::sharedWorkspace().openURL(&url);
    }
}

pub fn plugins(builder: Builder<Wry>) -> Builder<Wry> {
    // 只有随包发布的界面能留在窗口里，它可以调用本机命令。新窗口请求也先经过这里。
    let links = tauri::plugin::Builder::<Wry>::new("links").on_navigation(|_, url| {
        let own = url.scheme() == "tauri" || (tauri::is_dev() && url.host_str() == Some("127.0.0.1") && url.port() == Some(5174));
        if !own && matches!(url.scheme(), "http" | "https" | "mailto") { open_url(url.as_str()) }
        own
    });
    builder.menu(menu).plugin(links.build())
}
pub fn host(app: &AppHandle) -> Result<Box<dyn Host>, Error> {
    let (jobs, inbox) = mpsc::channel();
    std::thread::spawn(move || work(inbox));
    app.manage(Jobs(jobs.clone()));
    Ok(Box::new(Mac { app: app.clone(), service: app.config().identifier.clone(), secrets: Arc::default(), jobs }))
}
fn wake(app: &AppHandle) {
    if let Some(core) = crate::core(app) { core.wake() }
    let _ = app.state::<Jobs>().0.send(Job::Check);
}
pub fn setup(app: &AppHandle) -> Result<(), Error> {
    if let Some(center) = center() {
        let clicks: Retained<Clicks> = unsafe { msg_send![super(Clicks::alloc().set_ivars(app.clone())), init] };
        center.setDelegate(Some(ProtocolObject::from_ref(&*clicks)));
        std::mem::forget(clicks); // 通知中心只弱引用它
    }
    let tray = Menu::with_items(app, &[&MenuItem::with_id(app, "open", "打开时序清单", true, None::<&str>)?, &MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?])?;
    TrayIconBuilder::new().icon_templated(tauri::include_image!("icons/tray.png")).tooltip("时序清单").menu(&tray).build(app)?;

    let watch = |center: &NSNotificationCenter, name: &NSNotificationName, run: fn(&AppHandle)| {
        let app = app.clone();
        std::mem::forget(unsafe { center.addObserverForName_object_queue_usingBlock(Some(name), None, None, &RcBlock::new(move |_: NonNull<NSNotification>| run(&app))) });
    };
    let replan = |app: &AppHandle| if let Some(core) = crate::core(app) { core.replan() };
    unsafe {
        watch(&NSWorkspace::sharedWorkspace().notificationCenter(), NSWorkspaceDidWakeNotification, wake);
        watch(&NSNotificationCenter::defaultCenter(), NSSystemTimeZoneDidChangeNotification, replan);
        watch(&NSNotificationCenter::defaultCenter(), NSSystemClockDidChangeNotification, replan);
        watch(&NSNotificationCenter::defaultCenter(), NSWindowDidExitFullScreenNotification, |app| if CLOSING.swap(false, Relaxed) { hide(app) });
    }
    Ok(())
}
pub fn on_event(app: &AppHandle, event: RunEvent) {
    match event {
        RunEvent::WindowEvent { event: WindowEvent::CloseRequested { api, .. }, .. } => {
            api.prevent_close();
            hide(app);
        }
        RunEvent::WindowEvent { event: WindowEvent::Focused(true), .. } => wake(app),
        RunEvent::Reopen { .. } => show(app),
        RunEvent::MenuEvent(e) if e.id() == "open" => show(app),
        RunEvent::MenuEvent(e) if e.id() == "quit" => app.exit(0),
        RunEvent::Exit => {
            let (done, wait) = mpsc::channel();
            let _ = app.state::<Jobs>().0.send(Job::Flush(done));
            let _ = wait.recv_timeout(Duration::from_secs(2));
        }
        _ => {}
    }
}

pub async fn notify_status(_app: &AppHandle) -> Result<NotifyStatus, String> {
    let permission = ask(|c, tx| c.getNotificationSettingsWithCompletionHandler(&RcBlock::new(move |s: NonNull<UNNotificationSettings>| {
        let _ = tx.try_send(match unsafe { s.as_ref() }.authorizationStatus() {
            UNAuthorizationStatus::NotDetermined => Permission::Default,
            UNAuthorizationStatus::Denied => Permission::Denied,
            _ => Permission::Granted,
        });
    }))).await;
    Ok(NotifyStatus { permission: permission.unwrap_or(Permission::Denied), exact: true })
}
pub async fn request_notify(app: &AppHandle) -> Result<NotifyStatus, String> {
    // 用户拒绝也走完成回调，结果以重新读取的状态为准。
    ask(|c, tx| c.requestAuthorizationWithOptions_completionHandler(UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound, &RcBlock::new(move |_: Bool, _: *mut NSError| { let _ = tx.try_send(()); }))).await;
    let _ = app.state::<Jobs>().0.send(Job::Check);
    notify_status(app).await
}
pub async fn open_system_settings(app: &AppHandle, _kind: &str) -> Result<(), String> {
    open_url(&format!("x-apple.systempreferences:com.apple.preference.notifications?id={}", app.config().identifier));
    Ok(())
}
pub async fn save_file(app: &AppHandle, name: String, bytes: Vec<u8>) -> Result<bool, String> {
    let (tx, mut rx) = channel(1);
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let Some(window) = handle.get_webview_window("main").and_then(|w| w.ns_window().ok()) else { return };
        let panel = NSSavePanel::savePanel(MainThreadMarker::new().expect("在主线程运行"));
        panel.setNameFieldStringValue(&NSString::from_str(&name));
        #[allow(deprecated)] // 新接口要求先登记文件类型，这里只需要补全扩展名
        if let Some((_, ext)) = name.rsplit_once('.') { panel.setAllowedFileTypes(Some(&NSArray::from_retained_slice(&[NSString::from_str(ext)]))); }
        let chosen = panel.retain();
        let done = RcBlock::new(move |answer| {
            let saved = match chosen.URL() {
                // 写到临时文件再替换。交给系统做，才不会为同目录的临时文件再弹出文件夹授权。
                Some(url) if answer == NSModalResponseOK => NSData::with_bytes(&bytes).writeToURL_options_error(&url, NSDataWritingOptions::Atomic).map(|_| true).map_err(|e| e.localizedDescription().to_string()),
                _ => Ok(false),
            };
            let _ = tx.try_send(saved);
        });
        panel.beginSheetModalForWindow_completionHandler(unsafe { &*window.cast::<NSWindow>() }, &done);
    }).map_err(|e| e.to_string())?;
    rx.recv().await.unwrap_or_else(|| Err("没有打开保存面板".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn at(id: &str, at: i64) -> Reminder { Reminder { id: id.into(), workspace: "w".into(), task_id: "t".into(), at, title: id.into() } }

    #[test]
    fn 只改动有差别的提醒() {
        let pending = [("留".into(), "留".into()), ("改期前".into(), "x".into()), ("换标题".into(), "旧".into()), ("正在响".into(), "正在响".into())];
        let plan = [at("过期", 1), at("正在响", 10), at("留", 20), at("换标题", 30), at("响过", 40), at("新", 50)];
        let (remove, add) = diff(&pending, &HashSet::from(["响过".into()]), &plan, 10);
        assert_eq!(remove, ["改期前"]);
        assert_eq!(add.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), ["换标题", "新"]);
    }
    #[test]
    fn 超过上限时只排最近的() {
        let plan: Vec<_> = (1..=100).map(|n| at(&n.to_string(), n)).collect();
        let (_, add) = diff(&[], &HashSet::new(), &plan, 10);
        assert_eq!((add.len(), add[0].at, add[LIMIT - 1].at), (LIMIT, 11, 74));
        // 近处新增一条时，要撤掉最远的一条才放得下
        let pending: Vec<_> = plan[10..74].iter().map(|r| (r.id.clone(), r.title.clone())).collect();
        let mut sooner = plan.clone();
        sooner.insert(10, at("插入", 11));
        let (remove, add) = diff(&pending, &HashSet::new(), &sooner, 10);
        assert_eq!((remove, add[0].id.as_str(), add.len()), (vec!["74".to_string()], "插入", 1));
    }
    #[test]
    fn 钥匙串授权不阻塞界面() {
        let all = Arc::new(Secrets::default());
        let (allow, answer) = mpsc::channel();
        let (woke, late) = mpsc::channel();
        let ms = Duration::from_millis;
        let load = move || { answer.recv().unwrap(); Ok(Some("令牌".into())) };
        assert!(all.get("a", ms(20), load, move || woke.send(()).unwrap()).is_err());
        assert!(all.get("a", ms(20), || panic!("不能再弹一次"), || ()).is_err());
        allow.send(()).unwrap();
        late.recv_timeout(ms(1000)).unwrap();
        assert_eq!(all.get("a", ms(20), || panic!("已经读到"), || ()), Ok(Some("令牌".into())));
        // 拒绝后不再询问，其他错误可以重试
        assert!(all.get("b", ms(1000), || Err((true, "拒绝".into())), || ()).is_err());
        assert_eq!(all.get("b", ms(1000), || Ok(None), || ()), Err("拒绝".into()));
        assert!(all.get("c", ms(1000), || Err((false, "锁定".into())), || ()).is_err());
        assert_eq!(all.get("c", ms(1000), || Ok(None), || ()), Ok(None));
    }
    #[test]
    fn 触发时刻按绝对时间() {
        let r = request(&at("a", 4_102_444_800_500)); // 2100-01-01T00:00:00.5Z
        let trigger = r.trigger().unwrap().downcast::<UNCalendarNotificationTrigger>().unwrap();
        assert_eq!(trigger.nextTriggerDate().unwrap().timeIntervalSince1970(), 4_102_444_801.0);
    }
}
