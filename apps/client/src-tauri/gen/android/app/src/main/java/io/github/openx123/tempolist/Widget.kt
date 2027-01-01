package io.github.openx123.tempolist

import android.app.Activity
import android.app.AlarmManager
import android.app.PendingIntent
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.text.SpannableString
import android.text.style.StrikethroughSpan
import android.text.style.StyleSpan
import android.util.AtomicFile
import android.util.Log
import android.view.View
import android.widget.RemoteViews
import android.widget.RemoteViewsService
import android.widget.Toast
import androidx.core.content.edit
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.TimeZone
import java.util.UUID
import kotlin.concurrent.thread

private const val SPAN = "span"
private const val REFRESH = "refresh"
private const val JOB = 1
private const val PUSH = 2
private const val EXPIRED = "登录已失效，请打开应用重新登录"
private class InsecureServer : Exception()
private const val EVERY = 15 * 60_000L // 系统允许的最短间隔
private const val CHECK = "check"
const val PRIORITY = "priority"
private const val UNDO = 4_000L // 点了完成后可以反悔的时间
// 高度不到这么多 dp 时用矮的布局。各家桌面两行高 150～230，三行高 240～350，拉动大小时才会越过界线
private const val TALL = 200 // 默认三行的
private const val SHORT = 280 // 默认两行的
private val SPANS = listOf(Triple(3, R.id.span3, "3日"), Triple(7, R.id.span7, "7日"), Triple(ALL, R.id.spanAll, "全部"))
private class Zone(val priority: Int, val title: String, val name: Int, val add: Int, val list: Int, val empty: Int)
private val ZONES = listOf(
  Zone(3, "重要且紧急", R.id.name3, R.id.add3, R.id.list3, R.id.empty3), Zone(2, "重要不紧急", R.id.name2, R.id.add2, R.id.list2, R.id.empty2),
  Zone(1, "不重要但紧急", R.id.name1, R.id.add1, R.id.list1, R.id.empty1), Zone(0, "不重要不紧急", R.id.name0, R.id.add0, R.id.list0, R.id.empty0),
)

/** 见 android.rs。会读写数据库，在后台线程调用。 */
object Native {
  init { System.loadLibrary("tempolist_lib") }
  /** pages 是取回后还没进数据库的改动，见 Widgets.merge。 */
  external fun complete(dir: String, workspace: String, id: String, pages: String): String
}

/** 系统切换深浅色时小组件不会重画，所以交资源编号而不是颜色值。Android 12 之前做不到，等下次刷新才变。 */
private fun RemoteViews.color(c: Context, view: Int, method: String, color: Int) =
  if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) setColor(view, method, color) else setInt(view, method, c.getColor(color))

/**
 * 桌面小组件的内容和刷新。内容由核心整份交来，格式见 store.rs 的 widget。应用不在时按游标向服务器补拉，只改这份内容，不碰本机数据库。
 * 补拉走系统网络库，与核心使用相同的站点限制。
 */
object Widgets { // 持有本对象的锁时不能重画：系统会当场回调下面的 WidgetList，而它也要读内容
  private fun file(c: Context) = AtomicFile(File(c.filesDir, "widget.json"))
  private fun prefs(c: Context) = c.getSharedPreferences("widget", Context.MODE_PRIVATE)

  /** 没有工作区、还没打开过应用时为空。 */
  @Synchronized fun read(c: Context): JSONObject? = try { JSONObject(String(file(c).readFully())) } catch (e: Exception) { null }
  @Synchronized private fun write(c: Context, content: String) {
    val f = file(c)
    val out = f.startWrite()
    try { out.write(content.toByteArray()); f.finishWrite(out) } catch (e: Exception) { f.failWrite(out); throw e }
  }
  fun replace(c: Context, content: String) {
    write(c, content)
    redraw(c)
  }

  fun span(c: Context, id: Int) = prefs(c).getInt("$id", 3)
  fun setSpan(c: Context, id: Int, span: Int) = prefs(c).edit { putInt("$id", span) }
  fun forget(c: Context, ids: IntArray) = prefs(c).edit { ids.forEach { remove("$it") } }
  fun zone(content: JSONObject?): TimeZone = content?.optString("zone").let { if (it == "system") TimeZone.getDefault() else TimeZone.getTimeZone(it ?: "Asia/Shanghai") }
  private fun rows(content: JSONObject?): List<JSONObject> = content?.optJSONArray("tasks")?.let { all -> List(all.length()) { all.getJSONObject(it) } }.orEmpty()
  fun items(content: JSONObject?): List<Item> {
    return rows(content).map {
      Item(it.getString("id"), it.getString("title"), it.text("due_date"), it.text("start_time"), it.optInt("priority"), it.optDouble("sort_order", 0.0))
    }
  }
  private fun JSONObject.text(key: String): String? = if (isNull(key)) null else getString(key)

  /** 重画全部小组件，并安排换日时再画一次。桌面上没有小组件时什么也不做。 */
  fun redraw(c: Context) {
    val all = AppWidgetManager.getInstance(c)
    val kinds = listOf<Pair<Class<*>, (Int) -> RemoteViews>>(
      TaskWidget::class.java to { id -> if (height(c, all, id, 300) < TALL) short(c, id) else tall(c, id) },
      ShortWidget::class.java to { id -> if (height(c, all, id, 150) < SHORT) short(c, id) else tall(c, id) },
      QuadWidget::class.java to { id -> quad(c, id, height(c, all, id, 300) < TALL) },
      QuadShortWidget::class.java to { id -> quad(c, id, height(c, all, id, 150) < SHORT) },
      TodayWidget::class.java to { id -> today(c, id) },
      AddWidget::class.java to { _ -> RemoteViews(c.packageName, R.layout.widget_add).apply { setOnClickPendingIntent(android.R.id.background, add(c)) } },
    ).map { (kind, draw) -> all.getAppWidgetIds(ComponentName(c, kind)) to draw }
    val ids = kinds.flatMap { it.first.asList() }.toIntArray()
    if (ids.isEmpty()) return stop(c)
    kinds.forEach { (ids, draw) -> ids.forEach { all.updateAppWidget(it, draw(it)) } }
    (ZONES.map { it.list } + R.id.list).forEach { all.notifyAppWidgetViewDataChanged(ids, it) }
    val midnight = PendingIntent.getBroadcast(c, 2, Intent(c, ReminderReceiver::class.java), IMMUTABLE)
    val now = System.currentTimeMillis()
    // 不为它唤醒手机，亮屏时补上
    c.getSystemService(AlarmManager::class.java).setWindow(AlarmManager.RTC, nextMidnight(now, zone(read(c))), 600_000, midnight)
    val jobs = c.getSystemService(JobScheduler::class.java)
    if (jobs.getPendingJob(JOB) == null) jobs.schedule(JobInfo.Builder(JOB, ComponentName(c, WidgetJob::class.java))
      .setPeriodic(EVERY).setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setPersisted(true).build())
  }
  private fun stop(c: Context) = c.getSystemService(JobScheduler::class.java).cancel(JOB)

  /** 当前方向下的高度。桌面没有告知时按这种小组件的默认大小算。 */
  private fun height(c: Context, all: AppWidgetManager, id: Int, usual: Int): Int {
    val upright = c.resources.configuration.orientation != Configuration.ORIENTATION_LANDSCAPE
    val key = if (upright) AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT else AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT
    return all.getAppWidgetOptions(id).getInt(key).takeIf { it > 0 } ?: usual
  }
  private fun today(content: JSONObject?) = dayOf(System.currentTimeMillis(), zone(content))

  private fun tall(c: Context, id: Int) = RemoteViews(c.packageName, R.layout.widget).apply {
    val now = span(c, id)
    for ((span, view, name) in SPANS) {
      val on = span == now
      setInt(view, "setBackgroundResource", if (on) R.drawable.widget_chip else 0)
      color(c, view, "setTextColor", if (on) R.color.widget_blue else R.color.widget_muted)
      setContentDescription(view, if (on) "$name，已选" else name)
      setOnClickPendingIntent(view, tell(c, id, "$SPAN:$span"))
    }
    list(c, id, now, "tall")
  }
  private fun short(c: Context, id: Int) = RemoteViews(c.packageName, R.layout.widget_short).apply {
    val content = read(c)
    val now = span(c, id)
    val day = today(content)
    val at = SPANS.indexOfFirst { it.first == now }
    setTextViewText(R.id.date, day.substring(8).trimStart('0'))
    setTextViewText(R.id.total, "${weekOf(day)} · ${agenda(items(content), day, now).count { it.task != null }} 项")
    setTextViewText(R.id.span, SPANS[at].third)
    setContentDescription(R.id.span, "范围：${SPANS[at].third}，点按切换")
    setOnClickPendingIntent(R.id.span, tell(c, id, "$SPAN:${SPANS[(at + 1) % SPANS.size].first}"))
    list(c, id, now, "short")
  }
  private fun RemoteViews.list(c: Context, id: Int, span: Int, kind: String) {
    setOnClickPendingIntent(R.id.refresh, tell(c, id, REFRESH))
    setOnClickPendingIntent(R.id.add, add(c))
    fill(c, "$kind/$id", R.id.list, R.id.empty, if (span == ALL) "没有未完成的任务" else "近 $span 日没有任务")
  }
  private fun quad(c: Context, id: Int, short: Boolean) = RemoteViews(c.packageName, R.layout.widget_quad).apply {
    val all = items(read(c))
    // 矮的没有顶栏，改在每格里添加
    setViewVisibility(R.id.top, if (short) View.GONE else View.VISIBLE)
    val pad = (6 * c.resources.displayMetrics.density).toInt()
    setViewPadding(android.R.id.background, pad, if (short) pad else 0, pad, pad)
    setOnClickPendingIntent(R.id.refresh, tell(c, id, REFRESH))
    setOnClickPendingIntent(R.id.add, add(c, 0))
    for (z in ZONES) {
      setTextViewText(z.name, SpannableString("${z.title}  ${quadrant(all, z.priority).size}").apply { setSpan(StyleSpan(Typeface.BOLD), 0, z.title.length, 0) })
      setViewVisibility(z.add, if (short) View.VISIBLE else View.GONE)
      setOnClickPendingIntent(z.add, add(c, z.priority))
      fill(c, "quad/$id/${z.priority}", z.list, z.empty, "没有任务")
    }
  }
  private fun today(c: Context, id: Int) = RemoteViews(c.packageName, R.layout.widget_today).apply {
    val content = read(c)
    val day = today(content)
    setTextViewText(R.id.count, "${todo(items(content), day).size}")
    setTextViewText(R.id.date, "${day.substring(5).split('-').joinToString("月") { it.trimStart('0') }}日 ${weekOf(day)}")
    setOnClickPendingIntent(R.id.top, home(c))
    setOnClickPendingIntent(R.id.add, add(c))
    fill(c, "today/$id", R.id.list, R.id.empty, "今天没有任务")
  }
  /** 接上列表。data 参与比较，每个列表要各不相同，否则会共用同一份内容。 */
  private fun RemoteViews.fill(c: Context, path: String, list: Int, empty: Int, none: String) {
    setTextViewText(empty, if (read(c)?.has("ws") == true) none else "请先打开时序清单")
    setOnClickPendingIntent(empty, home(c))
    setRemoteAdapter(list, Intent(c, WidgetList::class.java).setData(Uri.parse("widget:$path")))
    setEmptyView(list, empty)
    setPendingIntentTemplate(list, open(c, "task", if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0))
  }
  private fun home(c: Context) = PendingIntent.getActivity(c, 0, Intent(c, MainActivity::class.java), IMMUTABLE)
  private fun add(c: Context, priority: Int? = null) = open(c, "add:$priority") { priority?.let { putExtra(PRIORITY, it) } }
  private fun tell(c: Context, id: Int, action: String) = PendingIntent.getBroadcast(c, id, Intent(c, TaskWidget::class.java).setAction(action).putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id), IMMUTABLE)
  private fun open(c: Context, action: String, flag: Int = PendingIntent.FLAG_IMMUTABLE, more: Intent.() -> Unit = {}) =
    PendingIntent.getActivity(c, 0, Intent(c, WidgetActivity::class.java).setAction(action).apply(more), PendingIntent.FLAG_UPDATE_CURRENT or flag)

  // —— 勾选完成 ——

  /** 点了完成、还能反悔的任务，值为点的时刻。 */
  fun marks(c: Context): Map<String, Long> = JSONObject(prefs(c).getString("marks", "{}")!!).let { all -> all.keys().asSequence().associateWith { all.getLong(it) } }
  private fun setMarks(c: Context, marks: Map<String, Long>) = prefs(c).edit(commit = true) { putString("marks", JSONObject(marks).toString()) }
  // 撤回期的 marks 只有这一份，且没有工作区标识。等它们写入数据库，再让核心检查待发队列。
  private var leaving = false
  @Synchronized fun beginLogout(c: Context): Boolean {
    if (leaving || marks(c).isNotEmpty()) return false
    leaving = true
    return true
  }
  fun endLogout(c: Context, key: String, committed: Boolean) {
    synchronized(this) {
      leaving = false
      if (!committed) return
      // unsent 只来自 Native.complete 读出的 SQLite 待发副本，其他工作区的副本不动。
      if (read(c)?.optString("ws") == key) file(c).delete()
      val queue = prefs(c).getString("unsent", null)
      if (queue != null && JSONObject(queue).optString("ws") == key) prefs(c).edit(commit = true) { remove("unsent") }
    }
    redraw(c)
  }
  /** 先只做标记，过几秒没有反悔才真正完成。再点一次就是反悔。 */
  fun toggle(c: Context, id: String) {
    synchronized(this) {
      if (leaving || read(c) == null) return
      val marks = marks(c)
      setMarks(c, if (id in marks) marks - id else marks + (id to System.currentTimeMillis()))
    }
    redraw(c)
    Handler(c.mainLooper).postDelayed({ thread { if (settle(c)) { redraw(c); send(c) } } }, UNDO + 100)
  }
  /** 应用不在前台几秒后就会断网，上传交给系统任务。没有网络时会等到恢复。 */
  private fun send(c: Context) {
    val job = JobInfo.Builder(PUSH, ComponentName(c, WidgetJob::class.java)).setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) job.setExpedited(true)
    c.getSystemService(JobScheduler::class.java).schedule(job.build())
  }
  /** 取出过了反悔时间的，写进数据库。进程中途被杀时留着标记，下次补拉时再处理。返回有没有处理，有就要重画。 */
  @Synchronized private fun settle(c: Context): Boolean {
    val (due, wait) = marks(c).entries.partition { it.value !in System.currentTimeMillis() - UNDO..System.currentTimeMillis() }
    val ws = read(c)?.optString("ws").orEmpty()
    if (due.isEmpty()) return false
    val shown = items(read(c)).map { it.id }.toSet()
    for ((id) in due) {
      if (id !in shown) continue // 已在别处完成，或换了账号
      val done = JSONObject(Native.complete(c.dataDir.path, ws, id, read(c)!!.optJSONArray("pages")?.toString() ?: "[]"))
      if (done.has("error")) {
        Log.w("tempolist", "没有完成：${done.getString("error")}")
        Handler(c.mainLooper).post { Toast.makeText(c, "没有完成，请打开应用重试", Toast.LENGTH_SHORT).show() }
        continue
      }
      done.optJSONArray("unsent")?.let { prefs(c).edit(commit = true) { putString("unsent", JSONObject().put("ws", ws).put("all", it).toString()) } }
      // 应用在运行时，内容和提醒随后由它的核心更新，这里先去掉这一条，免得闪回未完成
      val content = done.optJSONObject("content") ?: read(c)!!.apply { put("tasks", JSONArray(rows(this).filter { it.getString("id") != id })) }
      write(c, content.toString())
      done.optJSONArray("plan")?.let { plan -> Handler(c.mainLooper).post { Reminders.replace(c, plan.toString()) } }
    }
    setMarks(c, wait.associate { it.key to it.value })
    return true
  }
  fun unsent(c: Context) = prefs(c).contains("unsent")
  /**
   * 上传还没送达的操作。数据库里的待发队列不动，应用下次打开会以同样的编号再送一次，服务器只认一次。
   * 有冲突时后面的可能依赖它，全部留给应用处理。返回给用户看的问题，没有问题时为空。
   */
  private fun push(c: Context): String? {
    val text = prefs(c).getString("unsent", null) ?: return null
    val saved = JSONObject(text)
    val all = saved.getJSONArray("all")
    for (i in 0 until all.length()) {
      val (code, body) = request(c, saved.getString("ws"), "/operations", all.getString(i)) ?: break
      if (code == 401) return EXPIRED
      if (code >= 500 || code == 429) return "服务器暂时没有响应"
      if (code != 200 || JSONObject(body).getJSONArray("results").getJSONObject(0).getString("status") !in listOf("applied", "duplicate")) break
    }
    // 上传期间又完成了别的，就接着送
    synchronized(this) { if (prefs(c).getString("unsent", null) == text) { prefs(c).edit(commit = true) { remove("unsent") }; return null } }
    return push(c)
  }
  /** 发一个请求，连不上时抛出。没有服务器或令牌时为空。 */
  private fun request(c: Context, ws: String, path: String, body: String? = null): Pair<Int, String>? {
    val content = read(c)?.takeIf { it.optString("ws") == ws } ?: return null
    val server = content.text("server") ?: return null
    val url = URL("${server.trimEnd('/')}/api/v2$path")
    val local = url.protocol == "http" && url.host in listOf("localhost", "127.0.0.1", "[::1]")
    if (url.userInfo != null || '\\' in server || (url.protocol != "https" && !local)) throw InsecureServer()
    val token = Secrets(c).get(ws) ?: return 401 to ""
    val link = url.openConnection() as HttpURLConnection
    try {
      link.connectTimeout = 8_000
      link.readTimeout = 8_000
      link.instanceFollowRedirects = false // 令牌不能跟着重定向交给别的站点
      link.setRequestProperty("Authorization", "Bearer $token")
      link.setRequestProperty("User-Agent", "tempolist")
      if (body != null) {
        link.doOutput = true
        link.setRequestProperty("Content-Type", "application/json")
        link.outputStream.use { it.write(body.toByteArray()) }
      }
      val code = link.responseCode
      return code to if (code == 200) link.inputStream.bufferedReader().readText() else ""
    } finally { link.disconnect() }
  }

  /** 送出小组件里完成的任务，再取回其他设备的改动。返回给用户看的结果。在后台线程调用。 */
  fun pull(c: Context): String {
    try {
      if (settle(c)) redraw(c)
      push(c)?.let { return it }
      while (true) {
        val content = read(c) ?: return "请先打开时序清单"
        val after = content.optLong("cursor")
        val (code, body) = request(c, content.getString("ws"), "/changes?after=$after") ?: return "已更新"
        if (code == 401) return EXPIRED
        if (code != 200) return "没有更新，请打开应用同步"
        val page = JSONObject(body)
        if (page.getLong("cursor") != after) merge(c, content, page)
        if (!page.getBoolean("has_more")) return "已更新"
      }
    } catch (_: InsecureServer) {
      return "请打开应用，使用 HTTPS 地址重新登录"
    } catch (e: Exception) {
      Log.w("tempolist", "小组件没有更新", e)
      return "连接不上服务器"
    } finally { redraw(c) }
  }
  /** 等待期间核心交来了新内容时，以核心的为准。 */
  @Synchronized private fun merge(c: Context, before: JSONObject, page: JSONObject) {
    val now = read(c) ?: return
    if (now.optString("ws") != before.getString("ws") || now.optLong("cursor", -1) != before.getLong("cursor")) return
    val old = now.getJSONArray("tasks")
    val tasks = (0 until old.length()).map { old.getJSONObject(it) }.associateByTo(LinkedHashMap()) { it.getString("id") }
    val batches = page.getJSONArray("batches")
    val all = JSONArray()
    for (i in 0 until batches.length()) {
      val changes = batches.getJSONObject(i).getJSONArray("changes")
      for (j in 0 until changes.length()) {
        val change = changes.getJSONObject(j)
        all.put(change)
        if (change.getString("entity") != "task") continue
        val id = change.getString("id")
        val task = change.optJSONObject("data")
        if (task == null || task.getString("status") != "todo" || !task.isNull("deleted_at")) tasks.remove(id) else tasks[id] = task.put("id", id)
      }
    }
    // 这些改动数据库里还没有，在小组件上完成任务时要先补进去。核心下次交来整份内容时清掉
    val pages = (now.optJSONArray("pages") ?: JSONArray()).put(JSONObject().put("after", now.getLong("cursor")).put("cursor", page.getLong("cursor")).put("changes", all))
    write(c, now.put("tasks", JSONArray(tasks.values)).put("cursor", page.getLong("cursor")).put("pages", pages).toString())
  }
}

/** 列表。其余几种只是默认大小或内容不同，画法见 Widgets.redraw。 */
open class TaskWidget : AppWidgetProvider() {
  override fun onUpdate(c: Context, all: AppWidgetManager, ids: IntArray) = Widgets.redraw(c)
  override fun onDeleted(c: Context, ids: IntArray) = Widgets.forget(c, ids)
  override fun onAppWidgetOptionsChanged(c: Context, all: AppWidgetManager, id: Int, options: Bundle) = Widgets.redraw(c)
  override fun onDisabled(c: Context) = Widgets.redraw(c)
  override fun onReceive(c: Context, intent: Intent) {
    val action = intent.action.orEmpty()
    if (action.startsWith("$SPAN:")) {
      Widgets.setSpan(c, intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, 0), action.substringAfter(':').toInt())
      Widgets.redraw(c)
    } else if (action == REFRESH) {
      val done = goAsync()
      thread {
        val result = Widgets.pull(c)
        Handler(c.mainLooper).post { Toast.makeText(c.applicationContext, result, Toast.LENGTH_SHORT).show(); done.finish() }
      }
    } else super.onReceive(c, intent)
  }
}

class ShortWidget : TaskWidget()
class QuadWidget : TaskWidget()
class QuadShortWidget : TaskWidget()
class TodayWidget : TaskWidget()
class AddWidget : TaskWidget()

/** 每隔一段时间补拉一次。何时执行由系统决定，省电状态下会推迟。 */
class WidgetJob : JobService() {
  override fun onStartJob(params: JobParameters): Boolean {
    thread { Widgets.pull(this); jobFinished(params, params.jobId == PUSH && Widgets.unsent(this)) }
    return true
  }
  override fun onStopJob(params: JobParameters) = false
}

class WidgetList : RemoteViewsService() {
  override fun onGetViewFactory(intent: Intent) = object : RemoteViewsFactory {
    private val c = applicationContext
    private val path = intent.data!!.schemeSpecificPart.split('/') // 种类、小组件编号、优先级
    private val id = path[1].toInt()
    private var lines = emptyList<Line>()
    private var marks = emptyMap<String, Long>()
    private var workspace = ""
    private var today = ""
    private var row = R.layout.widget_item
    override fun onCreate() {}
    override fun onDestroy() {}
    override fun onDataSetChanged() {
      val content = Widgets.read(c)
      val items = Widgets.items(content)
      workspace = content?.optString("ws").orEmpty()
      today = dayOf(System.currentTimeMillis(), Widgets.zone(content))
      marks = Widgets.marks(c)
      lines = when (path[0]) {
        "quad" -> quadrant(items, path[2].toInt()).map { Line("", it) }
        "today" -> todo(items, today).map { Line("", it) }
        else -> agenda(items, today, Widgets.span(c, id))
      }
      row = when (path[0]) { "tall" -> R.layout.widget_task; "short" -> R.layout.widget_task_short; else -> R.layout.widget_item }
    }
    override fun getCount() = lines.size
    override fun getViewAt(at: Int): RemoteViews? {
      val line = lines.getOrNull(at) ?: return null
      val task = line.task ?: return RemoteViews(c.packageName, R.layout.widget_day).apply {
        setTextViewText(R.id.day, line.label)
        color(c, R.id.day, "setTextColor", if (line.late) R.color.widget_red else R.color.widget_muted)
      }
      val late = task.day != null && task.day < today
      val target = Intent().putExtra(Reminders.WORKSPACE, workspace).putExtra(Reminders.TASK, task.id)
      return RemoteViews(c.packageName, row).apply {
        val list = row != R.layout.widget_item // 只有列表能勾选
        val marked = list && task.id in marks
        val side = when { marked -> "撤销"; list && !late -> task.time.orEmpty(); else -> sideOf(task, today) }
        setTextViewText(R.id.title, if (marked) SpannableString(task.title).apply { setSpan(StrikethroughSpan(), 0, length, 0) } else task.title)
        setTextViewText(R.id.time, side)
        setViewVisibility(R.id.time, if (side.isEmpty()) View.GONE else View.VISIBLE)
        color(c, R.id.title, "setTextColor", if (marked) R.color.widget_muted else R.color.widget_text)
        color(c, R.id.time, "setTextColor", if (marked) R.color.widget_blue else if (late) R.color.widget_red else R.color.widget_muted)
        if (list) {
          setImageViewResource(R.id.check, if (marked) R.drawable.widget_checked else R.drawable.widget_unchecked)
          color(c, R.id.check, "setColorFilter", COLORS.getOrElse(task.priority) { COLORS[0] })
          setContentDescription(R.id.check, if (marked) "撤销完成 ${task.title}" else "完成 ${task.title}")
          setOnClickFillInIntent(R.id.check, Intent(target).putExtra(CHECK, true))
        }
        setOnClickFillInIntent(R.id.task, if (marked) Intent(target).putExtra(CHECK, true) else target)
      }
    }
    override fun getLoadingView(): RemoteViews? = null
    override fun getViewTypeCount() = 2
    override fun getItemId(at: Int) = lines.getOrNull(at).hashCode().toLong()
    override fun hasStableIds() = false
  }
}
private val COLORS = listOf(R.color.widget_line, R.color.widget_blue, R.color.widget_orange, R.color.widget_red)

/** 小组件点击的中转。每次点击给一个新编号，应用才能分清是新点的还是系统重建界面时带回来的旧意图。 */
class WidgetActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (intent.getBooleanExtra(CHECK, false)) Widgets.toggle(applicationContext, intent.getStringExtra(Reminders.TASK).orEmpty())
    else startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).putExtras(intent).putExtra(Reminders.ID, UUID.randomUUID().toString()))
    finish()
  }
}
