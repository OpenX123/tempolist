# 时序清单客户端

Tauri 2 外壳。界面来自 `packages/workspace`，存储、同步和提醒计划在 `src-tauri/core`，平台能力在 `src-tauri/src`。

## 应用更新

从 0.1.1 起，前台启动约 6 秒后检查更新，成功后一天内不重复自动检查。长时间打开时每小时判断一次，回到前台也会检查是否到期。在设置里选择「检查更新」可随时重查。自动检查失败不会打断本地使用。固定更新源为 https://todo.hk.artai.top/download/，与工作区无关。

桌面版选择「更新并重启」后才下载，按平台和 CPU 使用不同的更新公钥验证版本和签名。安卓选择「下载并安装」，必要时授予本应用安装权限，再由系统确认。选「稍后」不下载安装。已安装 0.1.0 的用户需先从官网手动更新一次。自行发行前请将更新源、签名公钥与发布脚本换成自己的配置，避免连接官方更新源。

## Windows x64 测试版

Windows 10 或 11，需 WebView2。使用当前用户安装，在系统托盘菜单中可重新打开窗口或退出。令牌保存在 Windows 凭据管理器，关闭主窗口后继续运行，退出或休眠时不提醒。安装包没有 Authenticode 签名。

在安装了 Visual Studio C++ 生成工具、Rust MSVC、Node.js 24 和 pnpm 的 Windows 上，仓库根目录执行 `pnpm install --frozen-lockfile`，然后在 `apps/client` 运行 `pnpm tauri build --bundles nsis --ci`。也可以手动触发 [Windows installer](../../.github/workflows/windows.yml)，成功后从该次运行下载 windows-x64 构建产物。

## macOS

**准备**　macOS 12 或更高版本，Xcode 命令行工具，Node.js 与 pnpm，rustup。首次使用时安装两种架构：

```sh
pnpm install
rustup target add aarch64-apple-darwin x86_64-apple-darwin
```

Homebrew 安装的 rustup 不在默认路径中，先执行 `export PATH=/opt/homebrew/opt/rustup/bin:$PATH`。

**开发**　在 `apps/client` 下运行 `pnpm tauri dev`。这样启动的进程没有应用包，系统不允许它发通知，其他功能可用。要试提醒，请构建后从「应用程序」文件夹打开。

开发版和安装版共用数据目录与钥匙串条目。不想动到自己的数据时换一个标识：

```sh
pnpm tauri dev --config '{"identifier":"io.github.openx123.tempolist.dev"}'
```

**构建**　在 `apps/client` 下按架构分别构建：

```sh
CI=true pnpm tauri build --target aarch64-apple-darwin   # Apple 芯片
CI=true pnpm tauri build --target x86_64-apple-darwin    # Intel
```

`CI=true` 跳过用访达排列 DMG 窗口图标的步骤，不需要授权控制访达。产物在 `src-tauri/target/<架构>/release/bundle/` 下的 `macos/时序清单.app` 和 `dmg/`。

**数据位置**　任务在 `~/Library/Application Support/io.github.openx123.tempolist/`，登录令牌只在「登录」钥匙串中。

**已知限制**

- 目前只有临时签名，没有 Developer ID，也没有公证。从网络下载的 DMG 首次打开会被拦下，需在「系统设置 › 隐私与安全性」中选择「仍要打开」。
- 临时签名每次构建都不同。更新后首次读取登录令牌时，系统会询问是否允许访问钥匙串，选择「始终允许」即可。未允许时本机内容照常可用，只是不同步，重新打开应用会再次询问。
- 系统不允许从临时目录运行的应用发通知，请先拖入「应用程序」。
- 系统最多保留 64 条待发提醒。应用运行时会陆续补上后面的，完全退出后只有最近的 64 条会响。
- 完全退出后收不到其他设备的改动，已安排的提醒仍按退出前的时间响。

## Android

**准备**　JDK 17，Android SDK（Platform 36、Build Tools、Platform Tools、Command-line Tools），NDK 28.2.13676358，Node.js 与 pnpm，rustup。

```sh
pnpm install
rustup target add aarch64-linux-android
export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home
export ANDROID_HOME=$HOME/Library/Android/sdk
export NDK_HOME=$ANDROID_HOME/ndk/28.2.13676358
```

路径按自己的安装位置改。原生工程在 `src-tauri/gen/android`，已纳入仓库，不要重新执行 `tauri android init`。

**开发**　连接手机或启动模拟器后，在 `apps/client` 下运行 `pnpm tauri android dev`。

**签名**　密钥由你自己生成和保管，放在仓库以外并做好备份。丢失后无法覆盖更新，只能卸载重装，本机未同步的改动会一起删除。

```sh
keytool -genkeypair -v -keystore ~/tempolist-release.jks -alias tempolist -keyalg RSA -keysize 4096 -validity 10000
```

再新建 `src-tauri/gen/android/key.properties`，它已被 git 忽略。没有这个文件时，构建出的是不能安装的未签名包：

```properties
storeFile=/绝对路径/tempolist-release.jks
storePassword=密钥库密码
keyAlias=tempolist
keyPassword=密钥密码
```

**构建**　在 `apps/client` 下运行：

```sh
pnpm tauri android build --apk --target aarch64 --split-per-abi
```

产物是 `src-tauri/gen/android/app/build/outputs/apk/arm64/release/app-arm64-release.apk`。每次发布前调高 `src-tauri/tauri.conf.json` 中的 `version`，版本更低的包装不上。

**安装**　运行 `adb install -r <APK>`，或把 APK 传到手机上打开，按提示允许安装未知应用。需要 Android 7.0 或更高版本的 arm64 手机。第一次设提醒时会请求通知权限。精确闹钟需要在「设置 › 通知中心」中另外允许。

**桌面小组件**　长按桌面空白处，进入「小组件」（有的系统叫「微件」，小米桌面在列表底部的「安卓小部件」里），找到「时序清单」拖到桌面。点任务打开详情，点「＋」添加任务，除快捷添加外长按可调大小。深浅色跟随系统。

| 名称 | 大小 | 用途 |
| --- | --- | --- |
| 任务列表 | 4×3 | 切换 3 日、7 日和全部，逾期的始终在最前。点方框完成任务 |
| 任务列表（矮） | 4×2 | 同上，按钮在左边，点范围依次切换 |
| 四象限 | 4×3，可拉到 4×4 | 与应用的四象限页一致，每格可单独滑动 |
| 四象限（矮） | 4×2 | 同上，每格有自己的「＋」，添加到该格。没有刷新按钮 |
| 今日待办 | 2×2 | 今天要做的和已逾期的，带数量 |
| 快捷添加 | 1×1 | 直接打开录入面板 |

点方框后 4 秒内再点一次可以撤销，之后才真正完成。重复任务会生成下一次，提醒随之取消。断网时先存在本机，联网后自动上传。

应用运行时，改动立即显示到小组件。应用不在时，系统大约每 15 分钟补拉一次其他设备的改动，省电状态下更久。点刷新按钮立即补拉。补拉到的任务不会更新本机提醒，打开应用或在小组件上完成任务时才一并更新。零点换日最多推迟 10 分钟。

**已知限制**

- 四象限和今日待办小组件不能直接勾选，点任务进入详情后完成。
- 正式版的小组件不连接 `http://` 服务器，这类服务器的改动和勾选在打开应用后同步。
- 在系统设置中「强行停止」应用后，系统会取消全部提醒，重新打开应用后恢复。
- 手机重启后要先解锁一次，提醒才会恢复。
- 小米等系统可能限制后台应用，请在系统设置中允许自启动，并把省电策略设为「无限制」。
- 没有精确闹钟权限时，提醒可能晚几分钟到一小时以上，省电状态下更久。
- 应用不在前台时不同步。其他设备的改动要等下次打开才会更新本机提醒。
- 只信任系统自带的公共证书机构，自签名或私有机构签发的 HTTPS 证书连不上。
- 应用数据不参与系统的云备份和换机迁移，换手机后重新登录同步。
