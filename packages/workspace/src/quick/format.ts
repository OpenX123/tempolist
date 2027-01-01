import { addDays } from '@tempolist/domain'
import type { Repeat, Schedule } from '@tempolist/domain'

export const REPEATS: Record<Repeat, string> = { daily: '每天', weekdays: '工作日', weekly: '每周', monthly: '每月', yearly: '每年' }

/** “今天 15:00”“12月28日”，跨年带年份。 */
export function dateLabel(day: string | null, today: string): string {
  if (!day) return '无日期'
  if (day === today) return '今天'
  if (day === addDays(today, 1)) return '明天'
  if (day === addDays(today, -1)) return '昨天'
  return fullDate(day, today)
}
/** 始终给出月日，跨年带年份。 */
export function fullDate(day: string, today: string): string {
  const [y, m, d] = day.split('-').map(Number)
  return `${day.slice(0, 4) === today.slice(0, 4) ? '' : `${y}年`}${m}月${d}日`
}
export function scheduleLabel(s: Pick<Schedule, 'due_date' | 'end_date' | 'start_time' | 'end_time'>, today: string): string {
  return dateLabel(s.due_date, today) + (s.start_time ? ` ${s.start_time}` : '') + (s.end_date ? ' – ' + dateLabel(s.end_date, today) : '') + (s.end_time ? (s.end_date ? ' ' : ' - ') + s.end_time : '')
}
export const remindLabel = (minutes: number): string =>
  minutes === 0 ? '准时' : minutes % 60 ? `提前 ${minutes} 分钟` : `提前 ${minutes / 60} 小时`

export { lunarDay } from '../calendar/lunar'
