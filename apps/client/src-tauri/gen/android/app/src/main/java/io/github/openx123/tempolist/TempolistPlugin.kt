package io.github.openx123.tempolist

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResult
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.edit
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import app.tauri.PermissionState
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import kotlin.concurrent.thread

@InvokeArg class UpdateArgs { lateinit var version: String }
@InvokeArg class ListenArgs { lateinit var channel: Channel }
@InvokeArg class PlanArgs { lateinit var plan: String }
@InvokeArg class WidgetArgs { lateinit var content: String }
@InvokeArg class LogoutArgs { lateinit var key: String; var committed = false }
@InvokeArg class SecretArgs { lateinit var key: String; var value: String? = null }
@InvokeArg class UrlArgs { lateinit var url: String }
@InvokeArg class SettingsArgs { lateinit var kind: String }
@InvokeArg class SaveArgs { lateinit var path: String; lateinit var name: String }

private const val NOTIFY = "notify"
/** 与样式表的断点一致。更宽时用桌面布局，它没有为系统栏留位置。 */
private const val WIDE = 760

/** 应用内插件，由 android.rs 调用。命令和生命周期回调都在主线程。 */
@TauriPlugin(permissions = [Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = NOTIFY)])
class TempolistPlugin(private val activity: Activity) : Plugin(activity) {
  companion object {
    private var channel: Channel? = null
    fun send(type: String, more: JSObject.() -> Unit = {}) { channel?.send(JSObject().apply { put("type", type); more() }) }
  }
  private val context = activity.applicationContext
  private val look = context.getSharedPreferences("look", Activity.MODE_PRIVATE)
  private val secrets by lazy { Secrets(context) }
  private lateinit var web: WebView
  @Volatile private var insets = "0,0"

  @SuppressLint("JavascriptInterface")
  override fun load(webView: WebView) {
    web = webView
    paint(look.getBoolean("dark", false))
    webView.addJavascriptInterface(Page(), "tempolistAndroid")
    fitInsets()
    (activity as AppCompatActivity).onBackPressedDispatcher.addCallback(activity, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() = web.evaluateJavascript("window.tempolistBack?.()") { if (it != "true") activity.moveTaskToBack(true) }
    })
    Reminders.createChannel(context)
    foreground()
  }

  // —— 界面 ——

  /** 只给自己的页面用。android.rs 不允许离开应用页面。 */
  inner class Page {
    @JavascriptInterface fun insets() = insets
    @JavascriptInterface fun dark(yes: Boolean) = activity.runOnUiThread { paint(yes) }
    @JavascriptInterface fun keyboard() { web.post { WindowCompat.getInsetsController(activity.window, web).show(WindowInsetsCompat.Type.ime()) } }
  }
  /** 应用的深浅色可以和系统不同，系统栏图标跟着应用走。记住上次的颜色，下次启动不闪白。 */
  private fun paint(dark: Boolean) {
    look.edit { putBoolean("dark", dark) }
    val back = Color.parseColor(if (dark) "#171a20" else "#f2f4f9")
    activity.window.setBackgroundDrawable(ColorDrawable(back))
    web.setBackgroundColor(back)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) activity.window.isNavigationBarContrastEnforced = false
    WindowCompat.getInsetsController(activity.window, web).run { isAppearanceLightStatusBars = !dark; isAppearanceLightNavigationBars = !dark }
  }
  /** 内容铺满全屏后系统不再替应用避让键盘，旧版 WebView 的 env(safe-area-inset-*) 也不含系统栏，都在这里处理。 */
  private fun fitInsets() {
    val content = activity.findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { v, all ->
      val bars = all.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
      val keyboard = all.getInsets(WindowInsetsCompat.Type.ime()).bottom
      val wide = v.resources.configuration.screenWidthDp > WIDE
      v.setPadding(bars.left, if (wide) bars.top else 0, bars.right, if (keyboard > 0) keyboard else if (wide) bars.bottom else 0)
      val dp = v.resources.displayMetrics.density
      insets = if (wide) "0,0" else "${bars.top / dp},${if (keyboard > 0) 0f else bars.bottom / dp}"
      web.evaluateJavascript("window.tempolistInsets?.()", null)
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(content)
  }

  // —— 前后台与网络 ——

  private var watching = false
  private val network = object : ConnectivityManager.NetworkCallback() {
    override fun onAvailable(network: Network) = send("wake")
  }
  /** 登记网络回调时，若已有网络会立刻回调一次，所以回到前台和恢复联网是同一条路径。离开后注销，后台不被唤醒。 */
  private fun foreground() {
    Reminders.check(context)
    if (watching) return
    watching = true
    context.getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(network)
  }
  override fun onResume(activity: AppCompatActivity) = foreground()
  override fun onStop(activity: AppCompatActivity) {
    if (!watching) return
    watching = false
    context.getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(network)
  }
  override fun onNewIntent(intent: Intent) = opened(intent)
  /** 进程被回收后，系统会带着同一个意图重建界面，记下已处理的那条才不会再次跳转。 */
  private fun opened(intent: Intent) {
    val id = intent.getStringExtra(Reminders.ID) ?: return
    if (channel == null || id == look.getString("opened", null)) return
    look.edit { putString("opened", id) }
    web.requestFocus() // 没有焦点时页面里的输入框也得不到焦点
    send("open") { put("workspace", intent.getStringExtra(Reminders.WORKSPACE).orEmpty()); put("task_id", intent.getStringExtra(Reminders.TASK)); if (intent.hasExtra(PRIORITY)) put(PRIORITY, intent.getIntExtra(PRIORITY, 0)) }
  }
  @Command fun listen(invoke: Invoke) {
    channel = invoke.parseArgs(ListenArgs::class.java).channel
    invoke.resolve()
    opened(activity.intent)
    send("wake")
  }

  // —— 提醒与权限 ——

  @Command fun schedule(invoke: Invoke) {
    Reminders.replace(context, invoke.parseArgs(PlanArgs::class.java).plan)
    invoke.resolve()
  }
  @Command fun beginLogout(invoke: Invoke) = invoke.resolve(JSObject().apply { put("ready", Widgets.beginLogout(context)) })
  @Command fun endLogout(invoke: Invoke) {
    val args = invoke.parseArgs(LogoutArgs::class.java)
    Widgets.endLogout(context, args.key, args.committed)
    invoke.resolve()
  }
  @Command fun widget(invoke: Invoke) {
    Widgets.replace(context, invoke.parseArgs(WidgetArgs::class.java).content)
    invoke.resolve()
  }
  @Command @PermissionCallback fun status(invoke: Invoke) {
    val asked = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
    val state = when {
      Reminders.visible(context) -> "granted"
      // 拒绝一次后系统仍允许再问，仍按未决定处理。拒绝两次或在系统设置中关闭后只能去设置里打开
      asked && getPermissionState(NOTIFY).let { it == PermissionState.PROMPT || it == PermissionState.PROMPT_WITH_RATIONALE } -> "default"
      else -> "denied"
    }
    invoke.resolve(JSObject().apply { put("permission", state); put("exact", Reminders.canBeExact(context)) })
  }
  @Command fun request(invoke: Invoke) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) requestPermissionForAlias(NOTIFY, invoke, "status") else status(invoke)
  }
  @Command fun settings(invoke: Invoke) {
    val self = Uri.fromParts("package", context.packageName, null)
    val intent = when {
      invoke.parseArgs(SettingsArgs::class.java).kind == "exact" && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S -> Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, self)
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.O -> Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
      else -> Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, self)
    }
    activity.startActivity(intent)
    invoke.resolve()
  }

  // —— 凭据、文件与链接 ——

  @Command fun getSecret(invoke: Invoke) = invoke.resolve(JSObject().apply { put("value", secrets.get(invoke.parseArgs(SecretArgs::class.java).key)) })
  @Command fun setSecret(invoke: Invoke) {
    val args = invoke.parseArgs(SecretArgs::class.java)
    secrets.set(args.key, args.value)
    invoke.resolve()
  }
  @Command fun save(invoke: Invoke) {
    val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
      .setType("application/octet-stream").putExtra(Intent.EXTRA_TITLE, invoke.parseArgs(SaveArgs::class.java).name)
    startActivityForResult(invoke, intent, "saved")
  }
  @ActivityCallback fun saved(invoke: Invoke, result: ActivityResult) {
    val to = result.data?.data
    if (result.resultCode != Activity.RESULT_OK || to == null) return invoke.resolve(JSObject().apply { put("saved", false) })
    val from = File(invoke.parseArgs(SaveArgs::class.java).path)
    thread { // 目标可能在网盘上，写入很慢
      try {
        context.contentResolver.openOutputStream(to, "wt")!!.use { out -> from.inputStream().use { it.copyTo(out) } }
        invoke.resolve(JSObject().apply { put("saved", true) })
      } catch (e: Exception) { invoke.reject("文件没有保存成功：${e.message}") }
    }
  }
  @Command fun checkUpdate(invoke: Invoke) {
    thread {
      try {
        val next = AndroidUpdate.latest()
        invoke.resolve(JSObject().apply { if (next != null) put("version", next.version) })
      } catch (e: Exception) { invoke.reject("无法检查更新") }
    }
  }
  @Command fun installUpdate(invoke: Invoke) {
    if (Build.VERSION.SDK_INT >= 26 && !context.packageManager.canRequestPackageInstalls()) {
      try {
        val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + context.packageName))
        startActivityForResult(invoke, intent, "installationPermission")
      } catch (e: Exception) { invoke.reject("请在系统设置中允许时序清单安装应用后重试") }
    } else downloadUpdate(invoke)
  }
  @ActivityCallback fun installationPermission(invoke: Invoke, result: ActivityResult) {
    if (Build.VERSION.SDK_INT >= 26 && !context.packageManager.canRequestPackageInstalls()) {
      invoke.reject("未授予安装权限，已取消更新")
    } else downloadUpdate(invoke)
  }
  private fun downloadUpdate(invoke: Invoke) {
    val version = invoke.parseArgs(UpdateArgs::class.java).version
    thread {
      try {
        val update = AndroidUpdate.latest()
        check(update != null && update.version == version) { "版本已变化，请重新检查" }
        val intent = update.prepare(context)
        activity.runOnUiThread {
          try { activity.startActivity(intent); invoke.resolve() }
          catch (e: Exception) { invoke.reject("无法打开系统安装界面") }
        }
      } catch (e: Exception) { invoke.reject("更新失败：" + e.message) }
    }
  }

  @Command fun browse(invoke: Invoke) {
    try { activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(invoke.parseArgs(UrlArgs::class.java).url))) } catch (e: ActivityNotFoundException) { return invoke.reject("没有可用的浏览器") }
    invoke.resolve()
  }
}
