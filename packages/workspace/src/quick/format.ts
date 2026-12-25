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
export function scheduleLabel(s: Pick<Schedule, 'due_date' | 'start_time' | 'end_time'>, today: string): string {
  return dateLabel(s.due_date, today) + (s.start_time ? ` ${s.start_time}` : '') + (s.end_time ? ` - ${s.end_time}` : '')
}
export const remindLabel = (minutes: number): string =>
  minutes === 0 ? '准时' : minutes % 60 ? `提前 ${minutes} 分钟` : `提前 ${minutes / 60} 小时`

const lunar = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', { month: 'short', day: 'numeric', timeZone: 'UTC' })
/** 农历日。每月初一显示月名。 */
export function lunarDay(day: string): string {
  const parts = lunar.formatToParts(new Date(day + 'T00:00:00Z'))
  const d = Number(parts.find((p) => p.type === 'day')?.value)
  if (d === 1) return parts.find((p) => p.type === 'month')!.value
  return d === 10 ? '初十' : d === 20 ? '二十' : d === 30 ? '三十' : ['初', '十', '廿'][Math.floor(d / 10)] + '十一二三四五六七八九'[d % 10]
}
