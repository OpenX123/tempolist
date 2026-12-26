package io.github.openx123.tempolist

data class Reminder(val id: String, val workspace: String, val task: String, val at: Long, val title: String)

/** 迟到多久内仍展示。普通闹钟的窗口最长一小时，手机空闲时常在窗口末尾才响，所以要比一小时宽。更早的视为过期，不补发。 */
const val LATE = 7_200_000L
/** 已展示记录保留一周。只留 LATE 那么久的话，把系统时间往回调会让同一条再响一次。 */
private const val KEEP = 7 * 86_400_000L

/** 到点、没过期、没展示过的提醒。 */
fun due(plan: List<Reminder>, shown: Map<String, Long>, now: Long): List<Reminder> =
  plan.filter { it.at <= now && it.at > now - LATE && it.id !in shown }.distinctBy { it.id }

/** 下一次该醒来的时刻。 */
fun nextAt(plan: List<Reminder>, now: Long): Long? = plan.map { it.at }.filter { it > now }.minOrNull()

fun remember(shown: Map<String, Long>, fired: List<Reminder>, now: Long): Map<String, Long> =
  shown.filterValues { it > now - KEEP } + fired.associate { it.id to it.at }
