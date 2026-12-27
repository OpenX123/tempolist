package io.github.openx123.tempolist

import org.junit.Assert.assertEquals
import org.junit.Test
import java.util.TimeZone

class AgendaTest {
  private fun t(title: String, day: String?, time: String? = null, order: Double = 0.0) = Item(title, title, day, time, 0, order)
  private fun show(span: Int, vararg tasks: Item) = agenda(tasks.toList(), "2026-12-30", span).map { it.task?.title ?: "[${it.label}]" }

  @Test fun `近三日含今天，跨年也对，逾期排在最前`() = assertEquals(
    listOf("[已过期]", "旧", "[今天　12月30日 周三]", "全天", "早", "晚", "[后天　1月1日 周五]", "元旦"),
    show(3, t("晚", "2026-12-30", "18:00"), t("元旦", "2027-01-01"), t("早", "2026-12-30", "09:00"), t("第四天", "2027-01-02"), t("旧", "2026-12-01"), t("全天", "2026-12-30"), t("没日期", null)),
  )
  @Test fun `七日到第七天为止，全部另含更晚的和无日期的`() {
    val tasks = arrayOf(t("没日期", null), t("第八天", "2027-01-06"), t("第七天", "2027-01-05"))
    assertEquals(listOf("[1月5日 周二]", "第七天"), show(7, *tasks))
    assertEquals(listOf("[1月5日 周二]", "第七天", "[1月6日 周三]", "第八天", "[无日期]", "没日期"), show(ALL, *tasks))
  }
  @Test fun `同一天内按应用中的顺序`() = assertEquals(listOf("[明天　12月31日 周四]", "一", "二"), show(3, t("二", "2026-12-31", order = 2.0), t("一", "2026-12-31", order = 1.0)))
  @Test fun `四象限按优先级分，格内按应用中的顺序，与日期无关`() {
    val tasks = listOf(t("后", "2026-12-01", order = 2.0), t("前", null, order = 1.0), t("高", null).copy(priority = 3), t("同序乙", null, order = 3.0), t("同序丙", null, order = 3.0))
    assertEquals(listOf("前", "后", "同序丙", "同序乙"), quadrant(tasks, 0).map { it.title })
    assertEquals(listOf("高"), quadrant(tasks, 3).map { it.title })
    assertEquals(emptyList<Item>(), quadrant(tasks, 1))
    assertEquals(tasks.size, (0..3).sumOf { quadrant(tasks, it).size })
  }
  @Test fun `今日待办含逾期的，不含以后和无日期的`() =
    assertEquals(listOf("旧", "全天", "早"), todo(listOf(t("明天", "2026-12-31"), t("没日期", null), t("早", "2026-12-30", "09:00"), t("全天", "2026-12-30"), t("旧", "2026-12-01")), "2026-12-30").map { it.title })
  @Test fun `行尾的日期写法`() {
    fun side(day: String?, time: String? = null) = sideOf(t("x", day, time), "2026-12-30")
    assertEquals(listOf("12/1", "今天", "09:00", "明天", "后天", "1/16", ""), listOf(side("2026-12-01", "08:00"), side("2026-12-30"), side("2026-12-30", "09:00"), side("2026-12-31", "10:00"), side("2027-01-01"), side("2027-01-16"), side(null)))
  }
  @Test fun `今天和换日时刻按所选时区算`() {
    val at = 1_798_646_400_000L // 2026-12-30T16:00:00Z
    assertEquals("2026-12-31", dayOf(at, TimeZone.getTimeZone("Asia/Shanghai")))
    assertEquals("2026-12-30", dayOf(at, TimeZone.getTimeZone("America/Chicago")))
    assertEquals(at + 86_400_000L, nextMidnight(at, TimeZone.getTimeZone("Asia/Shanghai")))
    assertEquals(at + 14 * 3_600_000L, nextMidnight(at, TimeZone.getTimeZone("America/Chicago")))
  }
}
