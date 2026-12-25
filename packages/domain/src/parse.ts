import { addDays, addMonths, fromMinutes, isDay, nextDue, weekday } from './dates'
import type { Repeat, Schedule, Tag } from './types'

export interface Parsed extends Partial<Schedule> { title: string; tag_ids?: string[] }

const N = '(?:\\d{1,2}|[二三]?十[一二三四五六七八九]?|[一二两三四五六七八九])'
// “说明天气”“一周一次”“上周五”都不是要安排的日期。
const DATE = new RegExp(
  '(?:(?<word>大后天|后天|今[天晚]|(?<![说声])明[天早晚])'
  + `|(?<repeat>每天|每?个?工作日|每个?月(?:(?<mday>${N})[日号])?|每年(?:(?<ym>${N})月(?<yd>${N})[日号])?)`
  + '|(?<![上一二两三四五六七八九十\\d])(?<week>每个?|[这本]|下*)(?:周|星期|礼拜)(?<dow>[一二三四五六日天])(?!次)'
  + `|(?:(?<y>\\d{4})年)?(?<m>${N})月(?<d>${N})[日号])`)

const PERIOD = '凌晨|早上|早晨|上午|中午|下午|傍晚|晚上'
const CLOCK = `(?:[点时](?:(?<half>半)|(?<quarter>[一三])刻|整|钟|(?<min>\\d{2}|[二三四五]?十[一二三四五六七八九]?|零[一二三四五六七八九])分?|(?<one>[一二三四五六七八九\\d])分)?|[:：](?<mm>\\d{2})(?!\\d))`
const SEP = '\\s*[-–—~～至到]\\s*'
const START = new RegExp(`(?<p>${PERIOD})?\\s*(?<![\\d.第])(?<h>${N})(?:${CLOCK}|(?=${SEP}${N}[点时]))`)
const END = new RegExp(`^${SEP}(?<p>${PERIOD})?\\s*(?<h>${N})${CLOCK}`)
const ADVANCE = new RegExp(`提前\\s*(?:(?<n>\\d{1,4}|${N})\\s*(?<unit>分钟|个?小时)|半个?小时)`)

const DIGITS = '零一二三四五六七八九'
function num(s: string): number {
  if (/^\d+$/.test(s)) return Number(s)
  const [tens, ones] = s.replace('两', '二').replace('零', '').split('十')
  return ones === undefined ? DIGITS.indexOf(tens) : (tens ? DIGITS.indexOf(tens) : 1) * 10 + (ones ? DIGITS.indexOf(ones) : 0)
}
const pad = (n: number) => String(n).padStart(2, '0')

/** 某时段下的钟点换成当天起的分钟数，超过 24 小时即次日。无效时刻返回 null。 */
function minutes(g: Record<string, string | undefined>, period = g.p): number | null {
  let h = num(g.h!)
  const m = g.half ? 30 : g.quarter ? num(g.quarter) * 15 : num(g.min ?? g.one ?? g.mm ?? '0')
  if (h > 23 || m > 59) return null
  if (period === '下午' && h < 12) h += 12
  else if (period === '中午' && h < 10) h += 12
  else if (period === '凌晨' && h === 12) h = 0
  else if ((period === '晚上' || period === '傍晚') && h <= 12) h += h < 5 ? 24 : 12
  return h * 60 + m
}

const GAP = '\0' // 识别内容抠掉后的占位，最后按原文有无空格决定是否留空

/**
 * 从一行中文输入识别日期、时刻、重复、提醒和已有标签。识别不出时原样作为标题。样本见 PRD 第 06 章。
 * day 为入口自带的日期，只写时刻没写日期时使用。
 */
export function parseQuick(text: string, ctx: { now: { day: string; time: string }; tags: Tag[]; day?: string }): Parsed {
  const raw = text.trim()
  const { day: today, time } = ctx.now
  let rest = raw
  const out: Parsed = { title: raw }
  const cut = (m: RegExpExecArray) => { rest = rest.slice(0, m.index) + GAP + rest.slice(m.index + m[0].length) }

  let due: string | undefined
  let repeat: Repeat | undefined
  let period: string | undefined // “明早”“今晚”里隐含的时段
  let monthDay = 0 // “每月31日”指定的日号
  let later: ((d: string) => string) | undefined // 首次时刻已过时顺延到哪天
  const date = DATE.exec(rest)
  const g = date?.groups
  if (date && g) {
    if (g.word) {
      due = addDays(today, { 今: 0, 明: 1, 后: 2, 大: 3 }[g.word[0]]!)
      period = g.word.endsWith('晚') ? '晚上' : g.word.endsWith('早') ? '早上' : undefined
    } else if (g.dow) {
      const ahead = '一二三四五六日'.indexOf(g.dow.replace('天', '日')) - (weekday(today) + 6) % 7
      const next = g.week.startsWith('下') ? g.week.length : ahead < 0 ? 1 : 0
      due = addDays(today, ahead + next * 7)
      if (g.week.startsWith('每')) repeat = 'weekly'
      later = (d) => addDays(d, 7)
    } else if (g.repeat) {
      const kind: Repeat = g.repeat.endsWith('天') ? 'daily' : g.repeat.endsWith('工作日') ? 'weekdays' : g.repeat.includes('年') ? 'yearly' : 'monthly'
      repeat = kind
      due = today
      const step = kind === 'yearly' ? 12 : 1
      if (g.mday || g.yd) {
        monthDay = num(g.mday ?? g.yd!)
        const month = g.ym ? pad(num(g.ym)) : '01'
        if (!isDay(`2024-${month}-${pad(monthDay)}`)) return out // 按闰年判断，2 月 29 日有效
        due = addMonths(g.ym ? `${today.slice(0, 5)}${month}-01` : today, 0, monthDay)
        if (due < today) due = addMonths(due, step, monthDay)
        later = (d) => addMonths(d, step, monthDay)
      } else {
        if (kind === 'weekdays' && [0, 6].includes(weekday(today))) due = nextDue(today, kind, null)
        later = (d) => nextDue(d, kind, null)
      }
    } else {
      const tail = `-${pad(num(g.m))}-${pad(num(g.d))}`
      due = (g.y ?? today.slice(0, 4)) + tail
      if (!g.y && due < today) due = Number(today.slice(0, 4)) + 1 + tail
      if (!isDay(due)) return out
    }
    cut(date)
  }

  const clock = START.exec(rest)
  const c = clock?.groups
  // “学一点英语”“一时兴起”不是时刻。
  const idiom = !!clock && !!c && !c.p && c.h === '一' && /^一[点时]$/.test(clock[0].trim())
    && (clock[0].includes('时') || /[一-龥]/.test(rest[clock.index - 1] ?? ''))
  let start = clock && c && !idiom ? minutes(c, c.p ?? period) : null
  if (clock && c && start !== null) {
    const day = due ?? ctx.day ?? today
    const passed = (m: number) => day === today && fromMinutes(m) <= time
    // 没写上午下午、又已经过了的钟点，按晚些时候理解。
    if (!c.p && !period && !c.mm && !later && start < 720 && passed(start)) start += 720
    const end = END.exec(rest.slice(clock.index + clock[0].length))
    const e = end?.groups
    let stop = e ? minutes(e, e.p ?? c.p ?? period) : null
    if (stop !== null && stop <= start && stop < 720) stop = stop + 720 > start ? stop + 720 : stop
    if (end && stop !== null) clock[0] += end[0]
    cut(clock)
    if (!due && !ctx.day) later = (d) => addDays(d, 1)
    due = later && passed(start) ? later(day) : day
    if (start >= 1440) due = addDays(due, 1)
    out.start_time = fromMinutes(start % 1440)
    if (stop !== null) out.end_time = fromMinutes(stop % 1440)
    const advance = ADVANCE.exec(rest)
    const a = advance?.groups
    out.remind_before = !a ? 0 : a.n ? num(a.n) * (a.unit === '分钟' ? 1 : 60) : 30
    if (advance) cut(advance)
  }

  const tags = new Set<string>()
  for (const tag of [...ctx.tags].sort((a, b) => b.name.length - a.name.length)) {
    rest = rest.replaceAll('#' + tag.name, (s, at: number) => {
      if (!/^$|[\s\0#，,。]/.test(rest[at + s.length] ?? '')) return s
      tags.add(tag.id)
      return GAP
    })
  }

  if (rest === raw) return out
  if (due) out.due_date = due
  if (repeat) out.repeat = repeat
  if (due && monthDay && Number(due.slice(8)) !== monthDay) out.repeat_anchor = addMonths(due, -1, monthDay)
  if (tags.size) out.tag_ids = [...tags]
  out.title = rest.replace(/\0(?:之前|以前|前(?![台往面]))/g, GAP) // “周五下午五点前交报告”
    .replace(/\s*\0[\s\0]*/g, (s) => (/\s/.test(s) ? ' ' : ''))
    .replace(/^[\s，,。]+|[\s，,。]+$/g, '').replace(/^提醒我/, '').trim() || raw
  return out
}
