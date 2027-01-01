import { diffDays } from '@tempolist/domain'

const DAYS = '初一 初二 初三 初四 初五 初六 初七 初八 初九 初十 十一 十二 十三 十四 十五 十六 十七 十八 十九 二十 廿一 廿二 廿三 廿四 廿五 廿六 廿七 廿八 廿九 三十'.split(' ')
// 朔日接近零点，部分 ICU 版本的春节会晚一天。日历与日期选择器共用校正。
const FIXED_MONTHS = [['2027-02-06', '2027-03-07', '正月'], ['2030-01-04', '2030-02-02', '腊月'], ['2030-02-03', '2030-03-03', '正月']]
const cache = new Map<string, string>()
function formatter() {
  try {
    const fmt = new Intl.DateTimeFormat('zh-CN-u-ca-chinese-nu-latn', { month: 'long', day: 'numeric', timeZone: 'UTC' })
    if (fmt.resolvedOptions().calendar === 'chinese') return fmt
  } catch { /* 缺少农历支持的 WebView 仍可使用公历。 */ }
}
const chinese = formatter()

function format(day: string, date: Date) {
  const fixed = FIXED_MONTHS.find(([from, to]) => from <= day && day <= to)
  if (fixed) return day === fixed[0] ? fixed[2] : DAYS[diffDays(day, fixed[0])]
  if (!chinese) return ''
  const parts = chinese.formatToParts(date)
  const part = (type: string) => parts.find((p) => p.type === type)?.value.trim() ?? ''
  // 不同系统可能给出中文日名、带日后缀的数字或空字段，先归一化再查表。
  const value = part('day').normalize('NFKC').replace(/日$/, '')
  const n = /^\d{1,2}$/.test(value) ? Number(value) : DAYS.indexOf(value) + 1
  if (n !== 1) return DAYS[n - 1] ?? ''
  const month = part('month')
  return /^闰?(?:正|冬|腊|十[一二]?|[一二三四五六七八九]|[1-9]|1[0-2])月$/.test(month) ? month : ''
}

export function lunarDay(day: string): string {
  const cached = cache.get(day)
  if (cached !== undefined) return cached
  const date = new Date(day + 'T12:00:00Z')
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) return ''
  try {
    const result = format(day, date)
    if (cache.size >= 1024) cache.clear()
    cache.set(day, result)
    return result
  } catch { return '' }
}
