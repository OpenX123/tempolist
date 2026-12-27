package io.github.openx123.tempolist

import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import java.util.TimeZone

data class Item(val id: String, val title: String, val day: String?, val time: String?, val priority: Int, val order: Double)
/** 小组件里的一行，日期标题或任务。 */
data class Line(val label: String, val task: Item? = null, val late: Boolean = false)

/** 不限天数，另含没有日期的任务。 */
const val ALL = 0
private const val DAY = 86_400_000L
private const val WEEK = "日一二三四五六"
private val utc = TimeZone.getTimeZone("UTC")
private fun format(zone: TimeZone) = SimpleDateFormat("yyyy-MM-dd", Locale.ROOT).apply { timeZone = zone }

/** 某时区此刻的自然日。 */
fun dayOf(at: Long, zone: TimeZone): String = format(zone).format(Date(at))
fun nextMidnight(at: Long, zone: TimeZone): Long = Calendar.getInstance(zone, Locale.ROOT).run {
  timeInMillis = at
  add(Calendar.DATE, 1)
  set(Calendar.HOUR_OF_DAY, 0); set(Calendar.MINUTE, 0); set(Calendar.SECOND, 0); set(Calendar.MILLISECOND, 0)
  timeInMillis
}

private fun until(day: String, today: String) = (format(utc).parse(day)!!.time - format(utc).parse(today)!!.time) / DAY
private val byTime = compareBy<Item, String?>(nullsLast()) { it.day }.thenBy { it.time ?: "" }.thenBy { it.order }.thenBy { it.id }

fun weekOf(day: String): String = "周" + WEEK[Calendar.getInstance(utc, Locale.ROOT).apply { time = format(utc).parse(day)!! }.get(Calendar.DAY_OF_WEEK) - 1]

/** 某优先级的任务。顺序与应用的四象限页一致，见 views.ts 的 sortTasks。 */
fun quadrant(tasks: List<Item>, priority: Int): List<Item> = tasks.filter { it.priority == priority }.sortedWith(compareBy<Item> { it.order }.thenBy { it.id })
/** 今天要做的，含逾期未完成的。 */
fun todo(tasks: List<Item>, today: String): List<Item> = tasks.filter { it.day != null && it.day <= today }.sortedWith(byTime)
/** 没有按天分组时，行尾写哪天或几点。 */
fun sideOf(t: Item, today: String): String {
  val day = t.day ?: return ""
  return when (until(day, today)) {
    0L -> t.time ?: "今天"
    1L -> "明天"
    2L -> "后天"
    else -> day.substring(5).split('-').joinToString("/") { it.trimStart('0') }
  }
}

/** 从今天起 span 天内的任务，按天分组。逾期未完成的始终排在最前，不会因为只看几天而漏掉。 */
fun agenda(tasks: List<Item>, today: String, span: Int): List<Line> {
  val start = format(utc).parse(today)!!.time
  val last = if (span == ALL) null else dayOf(start + (span - 1) * DAY, utc)
  fun label(day: String?): String {
    if (day == null) return "无日期"
    if (day < today) return "已过期"
    val at = format(utc).parse(day)!!.time
    val near = when (at - start) { 0L -> "今天　"; DAY -> "明天　"; 2 * DAY -> "后天　"; else -> "" }
    val date = Calendar.getInstance(utc, Locale.ROOT).apply { timeInMillis = at }
    return "$near${date.get(Calendar.MONTH) + 1}月${date.get(Calendar.DATE)}日 ${weekOf(day)}"
  }
  return tasks.filter { last == null || it.day != null && it.day <= last }
    .sortedWith(byTime)
    .groupBy { label(it.day) }
    .flatMap { (label, group) -> val late = group[0].day.let { it != null && it < today }; listOf(Line(label, late = late)) + group.map { Line(label, it, late) } }
}
