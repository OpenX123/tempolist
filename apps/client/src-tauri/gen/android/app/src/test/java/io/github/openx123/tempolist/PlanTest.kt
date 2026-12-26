package io.github.openx123.tempolist

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

private const val T = 1_800_000_000_000L
private const val MIN = 60_000L

class PlanTest {
  private fun r(id: String, at: Long) = Reminder(id, "w", "t", at, id)
  private fun ids(plan: List<Reminder>, shown: Map<String, Long>, now: Long) = due(plan, shown, now).map { it.id }

  @Test fun `到点只展示一次，未到点的不展示`() {
    val plan = listOf(r("a", T), r("b", T), r("c", T + MIN))
    assertEquals(emptyList<String>(), ids(plan, emptyMap(), T - 1))
    assertEquals(listOf("a", "b"), ids(plan, emptyMap(), T))
    val shown = remember(emptyMap(), due(plan, emptyMap(), T), T)
    assertEquals(emptyList<String>(), ids(plan, shown, T + 1))
    assertEquals(listOf("c"), ids(plan, shown, T + MIN))
  }
  @Test fun `同一编号在计划里重复也只展示一次`() = assertEquals(listOf("a"), ids(listOf(r("a", T), r("a", T)), emptyMap(), T))
  @Test fun `普通闹钟在一小时窗口末尾才响时仍展示，过期很久的不补发`() {
    assertEquals(listOf("a"), ids(listOf(r("a", T)), emptyMap(), T + 61 * MIN))
    assertEquals(listOf("a"), ids(listOf(r("a", T)), emptyMap(), T + LATE - 1))
    assertEquals(emptyList<String>(), ids(listOf(r("a", T)), emptyMap(), T + LATE))
  }
  @Test fun `下一次醒来只看未来`() {
    assertEquals(T + MIN, nextAt(listOf(r("a", T), r("c", T + 2 * MIN), r("b", T + MIN)), T))
    assertNull(nextAt(listOf(r("a", T)), T))
    assertNull(nextAt(emptyList(), T))
  }
  @Test fun `系统时间往回调不会让展示过的再响`() {
    val plan = listOf(r("a", T))
    var shown = remember(emptyMap(), plan, T)
    shown = remember(shown, listOf(r("b", T + 2 * LATE)), T + 2 * LATE)
    assertEquals(emptyList<String>(), ids(plan, shown, T))
  }
  @Test fun `展示记录过一周后清理`() = assertEquals(setOf("b"), remember(mapOf("a" to T), listOf(r("b", T + 8 * 1440 * MIN)), T + 8 * 1440 * MIN).keys)
}
