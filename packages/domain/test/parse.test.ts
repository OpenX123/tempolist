import { describe, expect, it } from 'vitest'
import { parseQuick } from '../src'
import type { Parsed, Tag } from '../src'

const tag = (id: string, name: string): Tag => ({ id, name, color: '#000', sort_order: 0, version: 0, created_at: '', updated_at: '' })
const TAGS = [tag('t1', '产品'), tag('t2', '产品经理'), tag('t3', '会议')]
const FRI = { day: '2026-12-25', time: '16:00' } // 周五
const p = (text: string, now = FRI, day?: string): Parsed => parseQuick(text, { now, tags: TAGS, day })

describe('ADD-01 PRD 第 06 章样本', () => {
  it.each<[string, Parsed]>([
    ['明早九点开会', { title: '开会', due_date: '2026-12-26', start_time: '09:00', remind_before: 0 }],
    ['下周一下午三点交报告', { title: '交报告', due_date: '2026-12-28', start_time: '15:00', remind_before: 0 }],
    ['明天 09:30-10:30 评审', { title: '评审', due_date: '2026-12-26', start_time: '09:30', end_time: '10:30', remind_before: 0 }],
    ['每周一上午九点例会', { title: '例会', due_date: '2026-12-28', start_time: '09:00', remind_before: 0, repeat: 'weekly' }],
    ['明天 15:00 提前10分钟 复核 #产品', { title: '复核', due_date: '2026-12-26', start_time: '15:00', remind_before: 10, tag_ids: ['t1'] }],
    ['2月30日查账', { title: '2月30日查账' }],
  ])('%s', (text, want) => expect(p(text)).toEqual(want))
})

describe('日期', () => {
  it.each([
    ['今天买菜', '2026-12-25', '买菜'],
    ['后天买菜', '2026-12-27', '买菜'],
    ['明晚聚餐', '2026-12-26', '聚餐'],
    ['今晚上课', '2026-12-25', '上课'],
    ['周五复盘', '2026-12-25', '复盘'],
    ['周三复盘', '2026-12-30', '复盘'],
    ['这周日复盘', '2026-12-27', '复盘'],
    ['下周五复盘', '2027-01-01', '复盘'],
    ['下周日复盘', '2027-01-03', '复盘'],
    ['1月3日体检', '2027-01-03', '体检'],
    ['12月31号体检', '2026-12-31', '体检'],
    ['和小王明天吃饭', '2026-12-26', '和小王吃饭'],
    ['提醒我明天交电费。', '2026-12-26', '交电费'],
    ['周一前交报告', '2026-12-28', '交报告'],
    ['周一之前交报告', '2026-12-28', '交报告'],
  ])('%s → %s', (text, due_date, title) => expect(p(text)).toEqual({ title, due_date }))
  it('下周按自然周计算，周一和周日输入也不跳错', () => {
    expect(p('下周一开会', { day: '2026-12-28', time: '08:00' }).due_date).toBe('2027-01-04')
    expect(p('下周一开会', { day: '2026-12-27', time: '08:00' }).due_date).toBe('2026-12-28')
  })
  it.each(['说明天气情况', '一周一次体检', '整理上周五的纪要', '13月1日', '普通标题。', '学一点英语', '注意第三点', '阅读 2 小时', '提前10分钟到场'])(
    '不误识别：%s', (text) => expect(p(text)).toEqual({ title: text }))
})

describe('重复', () => {
  it.each<[string, Partial<Parsed>]>([
    ['每天喝水', { title: '喝水', due_date: '2026-12-25', repeat: 'daily' }],
    ['工作日打卡', { title: '打卡', due_date: '2026-12-25', repeat: 'weekdays' }],
    ['每月5号交房租', { title: '交房租', due_date: '2027-01-05', repeat: 'monthly' }],
    ['每月对账', { title: '对账', due_date: '2026-12-25', repeat: 'monthly' }],
    ['每年3月5日植树', { title: '植树', due_date: '2027-03-05', repeat: 'yearly' }],
    ['每年体检', { title: '体检', due_date: '2026-12-25', repeat: 'yearly' }],
  ])('%s', (text, want) => expect(p(text)).toEqual(want))
  it('首次时刻已过则从下一次开始', () => {
    expect(p('每天八点吃药')).toMatchObject({ due_date: '2026-12-26', start_time: '08:00' })
    expect(p('工作日 09:00 打卡')).toMatchObject({ due_date: '2026-12-28' })
    expect(p('每周五九点周会')).toMatchObject({ due_date: '2027-01-01' })
  })
  it('周末输入工作日，首次为周一', () =>
    expect(p('工作日打卡', { day: '2026-12-26', time: '08:00' }).due_date).toBe('2026-12-28'))
  it('短月先落月末，之后回到原日号', () =>
    expect(p('每月31日盘点', { day: '2027-02-10', time: '08:00' })).toMatchObject({ due_date: '2027-02-28', repeat_anchor: '2027-01-31' }))
})

describe('时刻与提醒', () => {
  it.each([
    ['明天八点半开会', '08:30'], ['明天下午3点20分开会', '15:20'], ['明天二十一点开会', '21:00'], ['明天上午十点十五开会', '10:15'],
    ['明天中午十二点开会', '12:00'], ['明天中午一点开会', '13:00'], ['明天凌晨两点开会', '02:00'], ['明晚8点开会', '20:00'], ['明天下午 3:05 开会', '15:05'],
    ['明天九点整开会', '09:00'], ['明天三点钟开会', '03:00'],
  ])('%s → %s', (text, start_time) =>
    expect(p(text)).toEqual({ title: '开会', due_date: '2026-12-26', start_time, remind_before: 0 }))
  it('晚上十二点是次日零点', () => expect(p('今晚十二点抢票')).toMatchObject({ due_date: '2026-12-26', start_time: '00:00', title: '抢票' }))
  it('区间沿用前面的上午下午', () => {
    expect(p('明天下午三点到五点开会')).toMatchObject({ start_time: '15:00', end_time: '17:00', title: '开会' })
    expect(p('明天上午十一点到一点开会')).toMatchObject({ start_time: '11:00', end_time: '13:00' })
    expect(p('明天下午3-5点开会')).toMatchObject({ start_time: '15:00', end_time: '17:00', title: '开会' })
  })
  it('结束早于开始时照实返回，由提交校验提示', () =>
    expect(p('明天 22:00-06:00 值班')).toMatchObject({ start_time: '22:00', end_time: '06:00' }))
  it('“几点前”不把“前”留在标题里', () => expect(p('周一下午五点前交报告')).toMatchObject({ start_time: '17:00', title: '交报告' }))
  it('提前 1 小时', () => expect(p('明天九点提前1小时开会')).toMatchObject({ remind_before: 60, title: '开会' }))
  it('只写时刻：今天还没到就用今天，已过则明天，入口带日期时用入口日期', () => {
    expect(p('18:00 取快递')).toMatchObject({ due_date: '2026-12-25', start_time: '18:00' })
    expect(p('九点取快递')).toMatchObject({ due_date: '2026-12-25', start_time: '21:00' })
    expect(p('09:00 取快递')).toMatchObject({ due_date: '2026-12-26', start_time: '09:00' })
    expect(p('九点取快递', FRI, '2026-12-30')).toMatchObject({ due_date: '2026-12-30', start_time: '09:00' })
  })
})

describe('标签与标题', () => {
  it('只认已有标签，按完整名称匹配', () => {
    expect(p('写周报 #产品经理 #会议')).toEqual({ title: '写周报', tag_ids: ['t2', 't3'] })
    expect(p('写周报 #产品线')).toEqual({ title: '写周报 #产品线' })
  })
  it('去掉识别内容后为空则保留原文', () =>
    expect(p('明天九点')).toMatchObject({ title: '明天九点', due_date: '2026-12-26', start_time: '09:00' }))
})
