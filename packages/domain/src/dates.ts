import type { Repeat } from './types'

/** 默认时区。设备时区只在用户选择后采用。 */
export const DEFAULT_ZONE = 'Asia/Shanghai'

const pad = (n: number) => String(n).padStart(2, '0')
const utc = (day: string) => new Date(day + 'T00:00:00Z')
const fmt = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`

const formats = new Map<string, Intl.DateTimeFormat>()
/** 某时区此刻的自然日和时刻。 */
export function localNow(timezone: string, at: Date = new Date()): { day: string; time: string } {
  let f = formats.get(timezone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    })
    formats.set(timezone, f)
  }
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]))
  return { day: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` }
}
/** 某时区的本地日期时刻对应的 UTC 瞬间。用于提醒排程。 */
export function toInstant(day: string, time: string, timezone: string): Date {
  const wall = Date.parse(`${day}T${time}:00Z`)
  let t = wall
  for (let i = 0; i < 2; i++) {
    const l = localNow(timezone, new Date(t))
    t += wall - Date.parse(`${l.day}T${l.time}:00Z`)
  }
  return new Date(t)
}
export function addDays(day: string, n: number): string {
  const d = utc(day)
  d.setUTCDate(d.getUTCDate() + n)
  return fmt(d)
}
/** 按月平移，日号取 anchorDay，超出当月天数时落到月末。 */
export function addMonths(day: string, n: number, anchorDay = Number(day.slice(8))): string {
  const d = utc(day.slice(0, 8) + '01')
  d.setUTCMonth(d.getUTCMonth() + n)
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
  d.setUTCDate(Math.min(anchorDay, last))
  return fmt(d)
}
export const diffDays = (a: string, b: string): number => Math.round((utc(a).getTime() - utc(b).getTime()) / 86_400_000)
/** 0 为周日。 */
export const weekday = (day: string): number => utc(day).getUTCDay()
export const isDay = (s: string): boolean => /^\d{4}-\d\d-\d\d$/.test(s) && !Number.isNaN(utc(s).getTime()) && fmt(utc(s)) === s
export const isTime = (s: string): boolean => /^([01]\d|2[0-3]):[0-5]\d$/.test(s)
export const toMinutes = (t: string): number => Number(t.slice(0, 2)) * 60 + Number(t.slice(3))
export const fromMinutes = (m: number): string => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`

/** 以本次计划日推算下一次，不跳过已错过的日期。 */
export function nextDue(due: string, repeat: Repeat, anchor: string | null): string {
  const anchorDay = Number((anchor ?? due).slice(8))
  if (repeat === 'daily') return addDays(due, 1)
  if (repeat === 'weekly') return addDays(due, 7)
  if (repeat === 'monthly') return addMonths(due, 1, anchorDay)
  if (repeat === 'yearly') return addMonths(due, 12, anchorDay)
  let next = addDays(due, 1)
  while ([0, 6].includes(weekday(next))) next = addDays(next, 1)
  return next
}
