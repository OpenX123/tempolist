// 日历的纯计算：可见日期、任务索引、重叠排布与农历。
import { addDays, addMonths, diffDays, toMinutes, weekday } from '@tempolist/domain'
import type { Task } from '@tempolist/domain'
import { lunarDay } from './lunar'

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
  holiday: boolean
  future: boolean
  zoom: number
  layout: 'A' | 'B' | 'C'
  phoneList: boolean
  sparseAgenda: boolean
  color: 'list' | 'priority'
  classic: boolean
  checkbox: boolean
  heat: boolean
  pool: 'list' | 'priority' // 待安排的分组
}
export const calDefaults: CalPrefs = {
  mode: null, span: 3, weeks: 3, weekGrid: false, dayAxis: false, hidden: [], done: true, lunar: true, color: 'list',
  holiday: true, future: true, zoom: 100, layout: 'A', phoneList: false, sparseAgenda: false,
  classic: false, checkbox: true, heat: true, pool: 'list',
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

export type CalendarTask = Task & { preview?: true; carry?: boolean; continues?: boolean }

/** 日期片段只负责显示，原任务始终由 id 从仓库重新读取。24:00 不会写入任务。 */
export function segment<T extends Pick<Task, 'due_date' | 'end_date' | 'start_time' | 'end_time'>>(
  task: T, day: string,
): (T & { carry?: boolean; continues?: boolean }) | undefined {
  const { due_date, end_date, start_time, end_time } = task
  if (!due_date || day < due_date || day > (end_date ?? due_date)) return
  if (!end_date || end_date === due_date) return task
  if (day === end_date && end_time === '00:00') return
  const carry = day !== due_date
  const continues = day < end_date
  return {
    ...task, carry, continues,
    start_time: start_time && carry ? '00:00' : start_time,
    end_time: end_time && continues ? '24:00' : end_time,
  }
}

/** 单日任务直接查表。跨日任务只切分请求的日期，避免一次分配整年的时间块。 */
export function indexByDay(tasks: Record<string, Task>) {
  const days = new Map<string, CalendarTask[]>()
  const spans: Task[] = []
  for (const id in tasks) {
    const t = tasks[id]
    if (!t.due_date || t.deleted_at || t.status === 'abandoned') continue
    if (t.end_date && t.end_date > t.due_date) {
      spans.push(t)
      continue
    }
    const list = days.get(t.due_date)
    if (list) list.push(t)
    else days.set(t.due_date, [t])
  }
  return {
    get(day: string) {
      const list = days.get(day)
      if (!spans.length) return list
      const result = list ? list.slice() : []
      for (const task of spans) {
        const event = segment(task, day)
        if (event) result.push(event)
      }
      return result
    },
  }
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
export function lunarOf(day: string): string {
  return FESTIVALS[day.slice(5)] ?? lunarDay(day)
}

// 找到不晚于可见日的最近一次计划，短月后依旧按原始锚点计算。
function latestOccurrence(t: Task, day: string): string | undefined {
  const due = t.due_date
  if (!due || due >= day || !t.repeat || t.deleted_at || t.status !== 'todo') return
  if (t.repeat === 'daily') return day
  if (t.repeat === 'weekdays') {
    const w = weekday(day)
    return w === 6 ? addDays(day, -1) : w === 0 ? addDays(day, -2) : day
  }
  if (t.repeat === 'weekly') return addDays(day, -((weekday(day) - weekday(due) + 7) % 7))
  const months = (Number(yearOf(day)) - Number(yearOf(due))) * 12 + monthNum(day) - monthNum(due)
  const step = t.repeat === 'yearly' ? 12 : 1
  const delta = months - months % step
  const anchor = dayNum(t.repeat_anchor ?? due)
  const latest = addMonths(due, delta, anchor)
  return latest > day ? addMonths(due, delta - step, anchor) : latest
}

export function previewOnDay(t: Task, day: string, preceding = false): CalendarTask | undefined {
  const due = t.due_date
  if (!due) return
  const next = latestOccurrence(t, preceding ? addDays(day, -1) : day)
  if (!next || next <= due) return
  if (t.end_date && day <= t.end_date && next !== day) return
  const end = t.end_date ? addDays(next, diffDays(t.end_date, due)) : null
  const event = segment({ ...t, due_date: next, end_date: end }, day)
  return event ? { ...event, preview: true } : undefined
}

/** 节日可以单独显示。闰正月不算春节，除夕取下一天为正月初一的日期。 */
export function calendarLabel(day: string, prefs: Pick<CalPrefs, 'lunar' | 'holiday'>): string {
  if (prefs.holiday) {
    const fixed = FESTIVALS[day.slice(5)]
    if (fixed) return fixed === '国庆' ? '国庆节' : fixed
    if (monthNum(day) <= 3) {
      const name = lunarDay(day)
      const isNewYear = (d: string) => /^(正|一|1)月$/.test(lunarDay(d))
      if (isNewYear(day)) return '春节'
      if ((name === '廿九' || name === '三十') && isNewYear(addDays(day, 1))) return '除夕'
      if (name === '十五' && isNewYear(addDays(day, -14))) return '元宵节'
    }
  }
  return prefs.lunar ? lunarDay(day) : ''
}
