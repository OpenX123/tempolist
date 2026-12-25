// 日历的纯计算：可见日期、任务索引、重叠排布与农历。
import { addDays, addMonths, diffDays, toMinutes, weekday } from '@tempolist/domain'
import type { Task } from '@tempolist/domain'

export type Mode = 'day' | 'days' | 'week' | 'weeks' | 'month' | 'year' | 'agenda'
/** 存于 prefs.calendar。只影响看到什么，不写任务。 */
export interface CalPrefs {
  mode: Mode | null // null 为从未选过，按设备取默认：桌面周，手机 3 日
  span: number // 桌面多日 2～7
  weeks: number // 多周 2～6
  weekGrid: boolean // 手机周视图用网格
  dayAxis: boolean // 手机列表用时间轴
  hidden: string[] // 不显示的清单 ID，收集箱为 inbox
  done: boolean
  lunar: boolean
  color: 'list' | 'priority'
  classic: boolean
  checkbox: boolean
  heat: boolean
  pool: 'list' | 'priority' // 待安排的分组
}
export const calDefaults: CalPrefs = {
  mode: null, span: 3, weeks: 3, weekGrid: false, dayAxis: false, hidden: [], done: true, lunar: true, color: 'list',
  classic: false, checkbox: true, heat: false, pool: 'list',
}

export const dayNum = (day: string): number => Number(day.slice(8))
export const monthNum = (day: string): number => Number(day.slice(5, 7))
export const yearOf = (day: string): string => day.slice(0, 4)
export const weekName = (day: string): string => '日一二三四五六'[weekday(day)]
const MONTHS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二']
export const monthName = (day: string): string => MONTHS[monthNum(day) - 1] + '月'
export const firstOfMonth = (day: string): string => day.slice(0, 8) + '01'
export const startOfWeek = (day: string): string => addDays(day, -((weekday(day) + 6) % 7))
export const range = (day: string, n: number): string[] => Array.from({ length: n }, (_, i) => addDays(day, i))
/** ISO 周数，以周四所在年为准。 */
export function weekNo(day: string): number {
  const thursday = addDays(startOfWeek(day), 3)
  return Math.floor(diffDays(thursday, yearOf(thursday) + '-01-01') / 7) + 1
}
export function shiftDate(mode: Mode, day: string, n: number, span: number, mobile: boolean): string {
  if (mode === 'month' || mode === 'year') return addMonths(firstOfMonth(day), n * (mode === 'year' ? 12 : 1))
  return addDays(day, n * (mode === 'day' || (mode === 'agenda' && mobile) ? 1 : mode === 'days' ? span : 7))
}

/** 按计划日建立索引，任务变化时才重建。翻页只取可见日期，与任务总量无关。 */
export function indexByDay(tasks: Record<string, Task>): Map<string, Task[]> {
  const days = new Map<string, Task[]>()
  for (const id in tasks) {
    const t = tasks[id]
    if (!t.due_date || t.deleted_at || t.status === 'abandoned') continue
    const list = days.get(t.due_date)
    if (list) list.push(t)
    else days.set(t.due_date, [t])
  }
  return days
}
export const byTime = (a: Task, b: Task): number => {
  const [x, y] = [a.start_time ?? '', b.start_time ?? '']
  return x < y ? -1 : x > y ? 1 : a.sort_order - b.sort_order
}

const DEFAULT_LENGTH = 45 // 只有开始时刻的任务在时间轴上占的分钟数
export const lengthOf = (t: Pick<Task, 'start_time' | 'end_time'>): number =>
  t.start_time && t.end_time ? toMinutes(t.end_time) - toMinutes(t.start_time) : DEFAULT_LENGTH
export const timeText = (t: { start_time?: string | null; end_time?: string | null }): string =>
  t.start_time ? t.start_time + (t.end_time ? ` - ${t.end_time}` : '') : '全天'

export interface Placed { task: Task; col: number; cols: number }
/** 同时段任务分列。传入须按开始时刻排好。 */
export function layout(tasks: Task[]): Placed[] {
  const out: Placed[] = []
  let cluster: Placed[] = []
  let until: number[] = [] // 各列已占用到的分钟
  const settle = () => { cluster.forEach((p) => (p.cols = until.length)); cluster = []; until = [] }
  for (const task of tasks) {
    const from = toMinutes(task.start_time!)
    if (from >= Math.max(0, ...until)) settle()
    let col = until.findIndex((end) => end <= from)
    if (col < 0) col = until.length
    until[col] = from + Math.max(lengthOf(task), 20) // 过短的块有最小高度，按显示高度判断重叠
    const placed = { task, col, cols: 1 }
    cluster.push(placed)
    out.push(placed)
  }
  settle()
  return out
}

const FESTIVALS: Record<string, string> = { '01-01': '元旦', '05-01': '劳动节', '10-01': '国庆', '12-24': '平安夜', '12-25': '圣诞节' }
// 朔日距零点仅几分钟时 ICU 的历法数据会差一天。以下三个月按天文朔时校正，2070 年前没有其他偏差。
const FIXED_MONTHS = [['2027-02-06', '2027-03-07', '正月'], ['2030-01-04', '2030-02-02', '腊月'], ['2030-02-03', '2030-03-03', '正月']]
const chinese = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', { month: 'long', day: 'numeric', timeZone: 'UTC' })
const lunarCache = new Map<string, string>()
export function lunarOf(day: string): string {
  let text = lunarCache.get(day)
  if (text === undefined) {
    const fixed = FIXED_MONTHS.find(([from, to]) => from <= day && day <= to)
    const parts = fixed ? [] : chinese.formatToParts(new Date(day + 'T12:00:00Z'))
    const part = (type: string) => parts.find((p) => p.type === type)?.value ?? ''
    const n = fixed ? diffDays(day, fixed[0]) + 1 : Number(part('day'))
    text = FESTIVALS[day.slice(5)] ?? (n === 1 ? (fixed?.[2] ?? part('month'))
      : n === 10 ? '初十' : n === 20 ? '二十' : n === 30 ? '三十' : '初十廿'[Math.floor(n / 10)] + '一二三四五六七八九'[(n % 10) - 1])
    lunarCache.set(day, text)
  }
  return text
}
