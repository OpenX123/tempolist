package io.github.openx123.tempolist

import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.edit
import org.json.JSONArray
import org.json.JSONObject

private const val CHANNEL = "reminders"
const val IMMUTABLE = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE

/** 本机排程。计划存在私有配置中，重启等情况下不用打开界面就能重新安排。只在主线程调用。 */
object Reminders {
  const val WORKSPACE = "workspace"
  const val TASK = "task"
  const val ID = "reminder"

  private fun prefs(c: Context) = c.getSharedPreferences("reminders", Context.MODE_PRIVATE)
  private fun plan(c: Context): List<Reminder> {
    val rows = JSONArray(prefs(c).getString("plan", "[]"))
    return List(rows.length()) { rows.getJSONObject(it) }
      .map { Reminder(it.getString("id"), it.getString("workspace"), it.getString("task_id"), it.getLong("at"), it.getString("title")) }
  }
  private fun shown(c: Context): Map<String, Long> {
    val saved = JSONObject(prefs(c).getString("shown", "{}")!!)
    return saved.keys().asSequence().associateWith { saved.getLong(it) }
  }

  private var received = false
  /**
   * 整份替换。核心会保留它交出过、刚到点且仍有效的提醒，已完成或改期的不会再响。
   * 进程刚启动时它还不知道以前交出过什么，所以第一次先按旧计划核对。
   */
  fun replace(c: Context, plan: String) {
    if (!received) fire(c)
    received = true
    prefs(c).edit(commit = true) { putString("plan", plan) }
    check(c)
  }
  /** 展示到点的，再安排下一次。重复调用无副作用。 */
  fun check(c: Context) {
    fire(c)
    arm(c)
  }

  private fun fire(c: Context) {
    val now = System.currentTimeMillis()
    val shown = shown(c)
    val due = due(plan(c), shown, now)
    if (due.isEmpty()) return
    // 先展示再登记。中途被杀时同一条会用同一个标签再发一次，只是覆盖，不会漏掉。
    due.forEach { show(c, it) }
    prefs(c).edit(commit = true) { putString("shown", JSONObject(remember(shown, due, now)).toString()) }
  }

  /**
   * 只安排下一个时刻，响后再排后面的，不受每个应用 500 个闹钟的上限约束。
   * 收回精确闹钟权限时，系统会删掉精确闹钟并结束进程，且不通知应用，因此同一时刻总留一个普通闹钟兜底。
   */
  private fun arm(c: Context) {
    val alarms = c.getSystemService(AlarmManager::class.java)
    val inexact = alarm(c, 0)
    val exact = alarm(c, 1)
    val at = nextAt(plan(c), System.currentTimeMillis())
    if (at == null) {
      alarms.cancel(inexact)
      alarms.cancel(exact)
      return
    }
    alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, inexact)
    if (canBeExact(c)) alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, exact)
  }
  private fun alarm(c: Context, code: Int) = PendingIntent.getBroadcast(c, code, Intent(c, ReminderReceiver::class.java), IMMUTABLE)
  fun canBeExact(c: Context): Boolean =
    Build.VERSION.SDK_INT < Build.VERSION_CODES.S || c.getSystemService(AlarmManager::class.java).canScheduleExactAlarms()

  fun createChannel(c: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    c.getSystemService(NotificationManager::class.java)
      .createNotificationChannel(NotificationChannel(CHANNEL, "任务提醒", NotificationManager.IMPORTANCE_HIGH))
  }
  /** 应用的通知开关和「任务提醒」类别都没被关掉。 */
  fun visible(c: Context): Boolean = NotificationManagerCompat.from(c).run {
    areNotificationsEnabled() && getNotificationChannel(CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE
  }

  @SuppressLint("MissingPermission") // 没有权限时系统直接丢弃，规则和计划都不受影响
  private fun show(c: Context, r: Reminder) {
    createChannel(c)
    // action 参与 PendingIntent 的比较，不同提醒才不会共用同一份附加数据
    val open = Intent(c, MainActivity::class.java).setAction("open:${r.id}").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      .putExtra(ID, r.id).putExtra(WORKSPACE, r.workspace).putExtra(TASK, r.task)
    fun build(text: String) = NotificationCompat.Builder(c, CHANNEL).setSmallIcon(R.drawable.ic_notification).setColor(0xff4c73f9.toInt())
      .setContentTitle(text).setWhen(r.at).setShowWhen(true)
    val notification = build(r.title)
      .setCategory(NotificationCompat.CATEGORY_REMINDER).setPriority(NotificationCompat.PRIORITY_HIGH).setDefaults(Notification.DEFAULT_ALL)
      .setAutoCancel(true).setOnlyAlertOnce(true)
      .setContentIntent(PendingIntent.getActivity(c, 0, open, IMMUTABLE))
      // 锁屏是否显示标题由系统的「敏感通知」设置决定，不显示时换成这份
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setPublicVersion(build("有一项任务提醒").build())
      .build()
    NotificationManagerCompat.from(c).notify(r.id, 0, notification)
  }
}

/** 闹钟响起，以及重启、升级、改时间或时区、获得精确闹钟权限、小组件换日，都是同一件事：核对一遍。 */
class ReminderReceiver : BroadcastReceiver() {
  override fun onReceive(c: Context, intent: Intent) {
    Reminders.check(c)
    Widgets.redraw(c)
    if (intent.action == Intent.ACTION_TIMEZONE_CHANGED) TempolistPlugin.send("replan")
  }
}
