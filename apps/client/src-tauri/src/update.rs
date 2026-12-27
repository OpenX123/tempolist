//! Release server is independent of the user's sync workspace. The webview can
//! confirm a version but cannot supply a URL, signing key or installer bytes.
use tauri::AppHandle;
#[cfg(not(target_os = "android"))]
use tauri_plugin_updater::UpdaterExt;

#[cfg(target_os = "windows")]
const TARGET: (&str, &str, &str) = (
    "windows-x64",
    "exe",
    include_str!("../updates/tempolist-windows-x64.key.pub"),
);
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
const TARGET: (&str, &str, &str) = (
    "macos-aarch64",
    "app.tar.gz",
    include_str!("../updates/tempolist-macos-aarch64.key.pub"),
);
#[cfg(all(target_os = "macos", target_arch = "x86_64"))]
const TARGET: (&str, &str, &str) = (
    "macos-x64",
    "app.tar.gz",
    include_str!("../updates/tempolist-macos-x64.key.pub"),
);

#[cfg(not(target_os = "android"))]
async fn latest(app: &AppHandle) -> Result<Option<tauri_plugin_updater::Update>, String> {
    let (platform, ext, key) = TARGET;
    let root = format!("https://todo.hk.artai.top/download/tempolist-{platform}");
    let updater = app
        .updater_builder()
        .pubkey(key.trim())
        .endpoints(vec![format!("{root}.json").parse().unwrap()])
        .map_err(|e| e.to_string())?
        .configure_client(|c| {
            c.redirect(reqwest::redirect::Policy::none())
                .connect_timeout(std::time::Duration::from_secs(10))
        })
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|e| e.to_string())?;
    let found = updater
        .check()
        .await
        .map_err(|_| "检查更新失败，请检查网络后重试")?;
    if found
        .as_ref()
        .is_some_and(|u| u.download_url.as_str() != format!("{root}.{ext}"))
    {
        return Err("更新包地址与当前平台不匹配".into());
    }
    Ok(found)
}

#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<Option<String>, String> {
    #[cfg(target_os = "android")]
    {
        let info =
            crate::platform::call::<serde_json::Value>(&app, "checkUpdate", serde_json::json!({}))
                .await?;
        Ok(info["version"].as_str().map(str::to_owned))
    }
    #[cfg(not(target_os = "android"))]
    Ok(latest(&app).await?.map(|u| u.version))
}

#[tauri::command]
pub async fn install_update(app: AppHandle, version: String) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        crate::platform::call::<serde_json::Value>(
            &app,
            "installUpdate",
            serde_json::json!({"version":version}),
        )
        .await
        .map(drop)
    }
    #[cfg(not(target_os = "android"))]
    {
        let update = latest(&app)
            .await?
            .filter(|u| u.version == version)
            .ok_or("版本已变化，请重新检查")?;
        let bytes = update
            .download(|_, _| {}, || {})
            .await
            .map_err(|_| "下载或签名校验失败，未安装更新")?;
        update
            .install(bytes)
            .map_err(|_| "安装失败，请退出应用后重试或从官网下载")?;
        #[cfg(target_os = "macos")]
        app.restart();
        #[cfg(windows)]
        Ok(())
    }
}
