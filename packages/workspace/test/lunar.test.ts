import { describe, expect, it, vi } from 'vitest'
import { lunarOf } from '../src/calendar/model'
import { lunarDay } from '../src/quick/format'

describe('清单和日历使用同一农历日', () => {
  it('兼容桌面格式化器返回的中文日名，缺失或越界时不拼接异常值', () => {
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts')
    try {
      for (const [day, value, expected] of [
        ['2025-04-02', '初五', '初五'], ['2025-04-03', '6日', '初六'],
        ['2025-04-04', '', ''], ['2025-04-05', 'NaN', ''], ['2025-04-06', '31', ''],
      ]) {
        spy.mockReturnValue([{ type: 'day', value }])
        expect(lunarOf(day)).toBe(expected)
      }
      spy.mockImplementation(() => { throw new RangeError() })
      expect(lunarDay('2025-04-07')).toBe('')
    } finally { spy.mockRestore() }
  })
  it('2026 至 2027 跨年和春节前后各日准确，节日覆盖限日历', () => {
    for (const [day, label] of [
      ['2026-01-13', '廿五'], ['2026-02-16', '廿九'], ['2026-02-17', '正月'], ['2026-02-18', '初二'],
      ['2026-12-28', '二十'], ['2026-12-31', '廿三'], ['2027-01-02', '廿五'], ['2027-01-03', '廿六'],
      ['2027-02-02', '廿六'], ['2027-02-03', '廿七'], ['2027-02-04', '廿八'], ['2027-02-05', '廿九'],
      ['2027-02-06', '正月'], ['2027-02-07', '初二'], ['2027-03-07', '三十'], ['2027-03-08', '二月'],
    ]) {
      expect(lunarOf(day), day).toBe(label)
      expect(lunarDay(day), day).toBe(label)
    }
    expect(lunarOf('2027-01-01')).toBe('元旦')
    expect(lunarDay('2027-01-01')).toBe('廿四')
    expect(lunarOf('2027-02-29')).toBe('')
    expect(lunarOf('invalid')).toBe('')
  })
})
