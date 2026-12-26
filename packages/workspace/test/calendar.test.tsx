// @vitest-environment jsdom
import { applyLocal, completeTask, create, createTask, emptyState, mergeChanges, abandonTask, trashTask } from '@tempolist/domain'
import type { Mutation, State, TaskDraft } from '@tempolist/domain'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Calendar from '../src/calendar/Calendar'
import { timeDrop } from '../src/calendar/drag'
import { indexByDay, layout, lunarOf, shiftDate, weekNo } from '../src/calendar/model'
import { memoryRepo } from '../src/dev'
import type { MemoryRepo } from '../src/dev'
import { openQuickAdd } from '../src/quick/QuickAdd'
import { activate, useApp } from '../src/store'
import { closeTopLayer } from '../src/ui'

const media = vi.hoisted(() => {
  const m = { matches: false, addEventListener() {}, removeEventListener() {} }
  globalThis.matchMedia = (() => m) as never
  return m
})
vi.mock('../src/quick/QuickAdd', () => ({ openQuickAdd: vi.fn() }))

const TZ = 'Asia/Shanghai'
const HOUR = 72 // 时间轴每小时像素
let repo: MemoryRepo
let s: State
const go = (m: Mutation[]) => { s = mergeChanges(s, applyLocal(s, m)); return m[0].id }
const add = (title: string, draft: Partial<TaskDraft> = {}) => go(createTask(s, { title, ...draft }, TZ))
const show = async (mobile = false) => {
  media.matches = mobile
  repo = memoryRepo(s)
  await activate(repo)
  useApp.setState({ module: 'calendar' })
  return render(<Calendar />)
}
const task = (id: string) => useApp.getState().state.task[id]
const plan = (id: string) => { const t = task(id); return [t.due_date, t.start_time, t.end_time] }
const block = (id: string) => document.querySelector<HTMLElement>(`[data-caltask="${id}"]`)
const click = (name: string | RegExp, box: HTMLElement = document.body) => fireEvent.click(within(box).getAllByRole('button', { name })[0])
const view = (name: string) => { click('切换视图'); click(new RegExp(`^${name}`), document.querySelector<HTMLElement>('.cal-pop')!) }

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-21T14:00:00+08:00') }) // 周一
  s = emptyState()
  vi.mocked(openQuickAdd).mockClear()
  Element.prototype.setPointerCapture = vi.fn()
  // 每列宽 100，时间轴从 y=0 起，全天区在 y<0，x≥1000 为日历外。
  const index = (el: Element) => [...el.parentElement!.querySelectorAll('.cal-col')].indexOf(el)
  Element.prototype.getBoundingClientRect = function () {
    if (this.classList.contains('cal-col')) return new DOMRect(index(this) * 100, 0, 100, 24 * HOUR)
    if (this.classList.contains('cal-item')) return new DOMRect(0, parseFloat((this as HTMLElement).style.top), 100, parseFloat((this as HTMLElement).style.height))
    return new DOMRect(0, 0, 1280, 800)
  }
  document.elementFromPoint = (x, y) => (x >= 1000 ? null : document.querySelectorAll(y < 0 ? '.cal-cell' : '.cal-col, .cal-daycell')[Math.floor(x / 100)] ?? null)
})
afterEach(() => { cleanup(); vi.useRealTimers() })

const at = (day: number, hour: number) => ({ clientX: day * 100 + 50, clientY: hour * HOUR })
const pointer = (type: string, target: Element, where: { clientX: number; clientY: number }, pointerType = 'mouse') =>
  act(async () => { fireEvent(target, new PointerEvent(type, { bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerId: 1, pointerType, ...where })) })
const drag = async (target: Element, from: ReturnType<typeof at>, to: ReturnType<typeof at>, touch = false) => {
  const kind = touch ? 'touch' : 'mouse'
  await pointer('pointerdown', target, from, kind)
  if (touch) act(() => { vi.advanceTimersByTime(400) })
  await pointer('pointermove', target, { clientX: from.clientX + 8, clientY: from.clientY }, kind)
  await pointer('pointermove', target, to, kind)
}
const drop = (target: Element, to: ReturnType<typeof at>, touch = false) => pointer('pointerup', target, to, touch ? 'touch' : 'mouse')

describe('拖动计算', () => {
  const t = { start_time: '10:00', end_time: '11:00' }
  const day = '2026-12-24'
  it('C02 移动按 15 分钟对齐并保留时长，落在一天之内', () => {
    expect(timeDrop(day, { at: 14 * 60 + 26, hold: 20, task: t })).toEqual({ due_date: day, start_time: '14:00', end_time: '15:00' })
    expect(timeDrop(day, { at: 2000, task: t })).toEqual({ due_date: day, start_time: '22:45', end_time: '23:45' })
    expect(timeDrop(day, { at: -90, task: t })).toEqual({ due_date: day, start_time: '00:00', end_time: '01:00' })
    expect(timeDrop(day, { at: 603, task: { start_time: null, end_time: null } })).toEqual({ due_date: day, start_time: '10:00', end_time: null })
  })
  it('CAL-02 拖起止边缘不产生负时长', () => {
    const edge = (e: 'start' | 'end', m: number, task = t) => { const d = timeDrop(day, { at: m, edge: e, task }); return [d.start_time, d.end_time] }
    expect(edge('start', 9 * 60)).toEqual(['09:00', '11:00'])
    expect(edge('start', 15 * 60)).toEqual(['10:45', '11:00'])
    expect(edge('end', 12 * 60 + 4)).toEqual(['10:00', '12:00'])
    expect(edge('end', 0)).toEqual(['10:00', '10:15'])
    expect(edge('end', 1500)).toEqual(['10:00', '23:59'])
    expect(edge('start', 60, { start_time: '00:05', end_time: '00:10' })).toEqual(['00:00', '00:10'])
  })
  it('CAL-02 拖出区间不分方向，单点给一小时', () => {
    const range = (from: number, to: number, least?: number) => { const d = timeDrop(day, { at: to, from, least }); return [d.start_time, d.end_time] }
    expect(range(600, 690)).toEqual(['10:00', '11:30'])
    expect(range(690, 600)).toEqual(['10:00', '11:30'])
    expect(range(605, 605, 60)).toEqual(['10:00', '11:00'])
    expect(range(1439, 1439, 60)).toEqual(['23:45', '23:59'])
  })
})

describe('日期与排布', () => {
  it('重叠任务分列并排，不重叠的各占整列', () => {
    for (const [title, start_time, end_time] of [['甲', '09:00', '11:00'], ['乙', '10:00', '10:30'], ['丙', '10:45', '11:30'], ['丁', '11:30', null]]) add(title!, { due_date: '2026-12-21', start_time, end_time })
    const day = indexByDay(s.task).get('2026-12-21')!.sort((a, b) => a.start_time!.localeCompare(b.start_time!))
    expect(layout(day).map((p) => [p.task.title, p.col, p.cols])).toEqual([['甲', 0, 2], ['乙', 1, 2], ['丙', 1, 2], ['丁', 0, 1]])
  })
  it('农历用当日日名，每月初一显示月名，并修正浏览器历法数据的两处错日', () => {
    expect(['2026-12-09', '2026-12-26', '2025-07-25', '2026-12-25', '2027-02-05', '2027-02-06', '2027-03-07', '2027-03-08', '2030-02-02', '2030-02-03', '2030-03-04'].map(lunarOf))
      .toEqual(['十一月', '十八', '闰六月', '圣诞节', '廿九', '正月', '三十', '二月', '三十', '正月', '二月'])
  })
  it('周数与翻页步长', () => {
    expect([weekNo('2026-12-31'), weekNo('2027-01-04')]).toEqual([53, 1])
    const next = (mode: Parameters<typeof shiftDate>[0], n = 3) => shiftDate(mode, '2026-12-31', 1, n, false)
    expect([next('day'), next('days', 5), next('week'), next('weeks'), next('month'), next('year'), next('agenda')])
      .toEqual(['2027-01-01', '2027-01-05', '2027-01-07', '2027-01-07', '2027-01-01', '2027-12-01', '2027-01-07'])
    expect(shiftDate('agenda', '2026-12-31', -1, 3, true)).toBe('2026-12-30')
  })
})

describe('视图与显示范围', () => {
  it('CAL-01 桌面默认周，逐一切换全部视图，任务不变', async () => {
    const id = add('评审', { due_date: '2026-12-23', start_time: '14:00', end_time: '15:00' })
    add('浇水', { due_date: '2026-12-23' })
    await show()
    expect(document.querySelectorAll('.cal-col')).toHaveLength(7)
    expect(within(document.querySelectorAll<HTMLElement>('.cal-cell')[2]).getByText('浇水')).toBeTruthy()
    expect(block(id)!.closest('.cal-col')).toBe(document.querySelectorAll('.cal-col')[2])
    view('日'); expect(document.querySelectorAll('.cal-col')).toHaveLength(1)
    for (const n of [2, 7]) { view('多日'); click(`${n} 日`); expect(document.querySelectorAll('.cal-col')).toHaveLength(n) }
    for (const n of [2, 6]) { view('多周'); click(`${n} 周`); expect(document.querySelectorAll('.cal-daycell')).toHaveLength(n * 7) }
    view('月'); expect(document.querySelectorAll('.cal-daycell')).toHaveLength(35)
    view('年'); expect(document.querySelectorAll('.cal-mini')).toHaveLength(12)
    view('日程'); expect(document.querySelectorAll('.cal-agenda-day')).toHaveLength(2)
    expect(repo.commits).toEqual([])
    expect(repo.state.task).toBe(s.task)
  })
  it('CAL-01 手机默认 3 日，周可换网格，列表可换时间轴，左右滑动翻页，点日期进入当日再返回', async () => {
    add('评审', { due_date: '2026-12-21', start_time: '14:00', end_time: '15:00' })
    await show(true)
    const heads = () => [...document.querySelectorAll('.cal-datehead b')].map((b) => b.textContent)
    expect(heads()).toEqual(['21', '22', '23'])
    const col = document.querySelector('.cal-col')!
    await pointer('pointerdown', col, { clientX: 200, clientY: 300 }, 'touch')
    await pointer('pointermove', col, { clientX: 100, clientY: 305 }, 'touch')
    await pointer('pointerup', col, { clientX: 100, clientY: 305 }, 'touch')
    expect(heads()).toEqual(['24', '25', '26'])
    act(() => { vi.advanceTimersByTime(60) }) // 手势后紧跟的 click 会被忽略
    click('今天'); expect(heads()).toEqual(['21', '22', '23'])
    click('2026-12-22'); expect(heads()).toEqual(['22'])
    click('返回上一视图'); expect(heads()).toEqual(['21', '22', '23'])
    click('2026-12-22'); expect(heads()).toEqual(['22'])
    click('更多选项')
    act(() => { closeTopLayer() }); expect(document.querySelector('.cal-pop')).toBeNull() // 系统返回先关菜单，再回上一视图
    act(() => { closeTopLayer() }); expect(heads()).toEqual(['21', '22', '23'])
    expect(closeTopLayer()).toBe(false)
    view('周'); expect(document.querySelectorAll('.cal-col')).toHaveLength(7)
    click('切换周视图样式'); expect(document.querySelectorAll('.cal-gridday')).toHaveLength(7)
    view('列表'); expect(document.querySelectorAll('.cal-lrow')).toHaveLength(1)
    click('切换列表时间轴'); expect(document.querySelectorAll('.cal-agrow')).toHaveLength(1)
    view('月'); expect(document.querySelectorAll('.cal-daycell')).toHaveLength(35)
    view('年'); expect(document.querySelectorAll('.cal-mini')).toHaveLength(12)
    expect(repo.commits).toEqual([])
  })
  it('CAL-01 农历、配色、热力图按设置显示，视图与设置存为本机偏好', async () => {
    const list = go([create('list', { name: '工作', icon: '💼', color: '#112233', sort_order: 0 })])
    const id = add('评审', { due_date: '2026-12-21', start_time: '14:00', list_id: list, priority: 3 })
    const reply = add('回信', { due_date: '2026-12-22' })
    go(completeTask(s, reply))
    const { unmount } = await show()
    expect(block(id)!.style.getPropertyValue('--tint')).toBe('#112233')
    expect(document.querySelector('.cal-datehead small')!.textContent).toBe('十三')
    click('更多选项'); click('显示设置')
    click('显示农历'); click('按优先级')
    expect(block(id)!.style.getPropertyValue('--tint')).toBe('#ef6162')
    expect(document.querySelector('.cal-datehead small')!.textContent).toBe('')
    click('样式'); click('年视图热力图')
    fireEvent.keyDown(document, { key: 'Escape' })
    view('年')
    expect(screen.getAllByTitle('2026-12-22')[0].className).toContain('cal-level1')
    unmount()
    render(<Calendar />)
    expect(document.querySelectorAll('.cal-year .cal-mini')).toHaveLength(12)
    expect(await repo.getMeta('prefs')).toMatchObject({ calendar: { mode: 'year', lunar: false, color: 'priority', heat: true } })
    expect(repo.commits).toEqual([])
  })
  it('C01 隐藏清单和已完成只影响可见性，垃圾桶和已放弃始终不显示', async () => {
    const list = go([create('list', { name: '工作', icon: '💼', color: '#112233', sort_order: 0 })])
    const work = add('评审', { due_date: '2026-12-23', list_id: list })
    const home = add('取快递', { due_date: '2026-12-23' })
    const done = add('回信', { due_date: '2026-12-23' }); go(completeTask(s, done))
    const gone = [add('删掉的', { due_date: '2026-12-23' }), add('放弃的', { due_date: '2026-12-23' })]
    go(trashTask(s, gone[0])); go(abandonTask(s, gone[1]))
    await show()
    const seen = () => [work, home, done, ...gone].map((id) => !!block(id))
    expect(seen()).toEqual([true, true, true, false, false])
    click('更多选项'); click('显示范围'); click('工作')
    expect(seen()).toEqual([false, true, true, false, false])
    view('月'); expect(seen()).toEqual([false, true, true, false, false])
    click('更多选项'); click('显示范围'); click('收集箱')
    expect(seen()).toEqual([false, false, false, false, false])
    click('所有'); expect(seen()).toEqual([true, true, true, false, false])
    click('显示范围'); click('显示设置'); click('显示已完成')
    expect(seen()).toEqual([true, true, false, false, false])
    expect(repo.commits).toEqual([])
    expect(repo.state.task).toBe(s.task)
  })
  it('一万条任务只渲染可见区间', async () => {
    const row = s.task[add('样本')]
    s.task = Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => {
      const day = new Date(Date.UTC(2026, 0, 1 + (i % 1000))).toISOString().slice(0, 10)
      return [`t${i}`, { ...row, id: `t${i}`, due_date: day, start_time: i % 2 ? '10:00' : null }]
    }))
    await show()
    expect(document.querySelectorAll('[data-caltask]')).toHaveLength(70)
    click('下一页')
    expect(document.querySelectorAll('[data-caltask]')).toHaveLength(70)
  })
})

describe('排期与拖动', () => {
  it('C02 从待安排拖入，改时段，跨天移动保留时长，Esc 不写入', async () => {
    const id = add('续费')
    add('取快递', { due_date: '2026-12-22' })
    await show()
    click('更多选项'); click('安排任务')
    const pool = document.querySelector<HTMLElement>('.cal-schedule')!
    expect(within(pool).queryByText('取快递')).toBeNull()
    await drag(within(pool).getByRole('button', { name: '续费' }), at(9, 1), at(2, 10.05))
    expect(document.querySelectorAll('.cal-col')[2].className).toContain('cal-hitting')
    expect(document.querySelector('.cal-ghost')!.textContent).toMatch(/续费.*12-23.*10:00/)
    expect(repo.commits).toHaveLength(0)
    await drop(pool, at(2, 10.05))
    expect(plan(id)).toEqual(['2026-12-23', '10:00', null])
    expect(within(pool).queryByText('续费')).toBeNull()
    expect(repo.commits).toHaveLength(1)

    await drag(block(id)!.querySelector('[data-edge=end]')!, at(2, 10.75), at(2, 11))
    await drop(block(id)!, at(2, 11))
    expect(plan(id)).toEqual(['2026-12-23', '10:00', '11:00'])

    await drag(block(id)!, at(2, 10.5), at(3, 14.5))
    await drop(block(id)!, at(3, 14.5))
    expect(plan(id)).toEqual(['2026-12-24', '14:00', '15:00'])
    expect(repo.commits).toHaveLength(3)

    await drag(block(id)!, at(3, 14.5), at(1, 8))
    expect(document.querySelector('.cal-ghost')).toBeTruthy()
    act(() => { fireEvent.keyDown(document, { key: 'Escape' }) })
    expect(document.querySelector('.cal-ghost')).toBeNull()
    await drop(block(id)!, at(1, 8))
    fireEvent.click(block(id)!)
    expect(plan(id)).toEqual(['2026-12-24', '14:00', '15:00'])
    expect(repo.commits).toHaveLength(3)
    expect(useApp.getState().selectedId).toBeNull()
    expect(openQuickAdd).not.toHaveBeenCalled()
    expect(document.querySelector('.cal-schedule')).toBeTruthy()
  })
  it('拖到新时刻按当前时区算，只换日期保持任务原时区', async () => {
    const id = add('越洋会议', { due_date: '2026-12-22', start_time: '10:00' })
    s.task[id].timezone = 'America/New_York'
    await show()
    await drag(block(id)!, at(1, 10.2), at(2, 10.2))
    await drop(block(id)!, at(2, 10.2))
    expect([...plan(id), task(id).timezone]).toEqual(['2026-12-23', '10:00', null, 'America/New_York'])
    await drag(block(id)!, at(2, 10.2), at(2, 14.2))
    await drop(block(id)!, at(2, 14.2))
    expect([...plan(id), task(id).timezone]).toEqual(['2026-12-23', '14:00', null, 'Asia/Shanghai'])
  })
  it('全天与定时互转，拖出日历不改动，写入失败保持原样', async () => {
    const id = add('浇水', { due_date: '2026-12-21', remind_time: '09:00' })
    await show()
    await drag(block(id)!, at(0, -1), at(1, 9))
    await drop(block(id)!, at(1, 9))
    expect(plan(id)).toEqual(['2026-12-22', '09:00', null])
    await drag(block(id)!, at(1, 9.2), at(4, -1))
    await drop(block(id)!, at(4, -1))
    expect(plan(id)).toEqual(['2026-12-25', null, null])
    await drag(block(id)!, at(4, -1), at(11, 9))
    await drop(block(id)!, at(11, 9))
    await drag(block(id)!, at(4, -1), at(4, -1))
    await drop(block(id)!, at(4, -1))
    expect(repo.commits).toHaveLength(2)
    repo.failNext = true
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await drag(block(id)!, at(4, -1), at(1, 9))
    await drop(block(id)!, at(1, 9))
    expect(plan(id)).toEqual(['2026-12-25', null, null])
    expect(document.querySelector('.cal-ghost, .cal-dragging')).toBeNull()
  })
  it('CAL-02 点空白或拖出区间只打开草稿，取消时不打开', async () => {
    await show()
    const col = document.querySelectorAll('.cal-col')[2]
    await drag(col, at(2, 9), at(2, 10.5)); await drop(col, at(2, 10.5))
    expect(openQuickAdd).toHaveBeenLastCalledWith({ due_date: '2026-12-23', start_time: '09:00', end_time: '10:30' })
    await pointer('pointerdown', col, at(2, 16)); await drop(col, at(2, 16))
    expect(openQuickAdd).toHaveBeenLastCalledWith({ due_date: '2026-12-23', start_time: '16:00', end_time: '17:00' })
    await drag(col, at(2, 9), at(2, 10.5))
    act(() => { fireEvent.keyDown(document, { key: 'Escape' }) })
    await drop(col, at(2, 10.5))
    expect(openQuickAdd).toHaveBeenCalledTimes(2)
    expect(repo.commits).toHaveLength(0)
  })
  it('CAL-02 重叠任务可分别打开', async () => {
    const ids = [add('甲', { due_date: '2026-12-21', start_time: '09:00', end_time: '10:00' }), add('乙', { due_date: '2026-12-21', start_time: '09:30', end_time: '10:30' })]
    await show()
    for (const id of ids) { fireEvent.click(block(id)!); expect(useApp.getState().selectedId).toBe(id) }
    expect(ids.map((id) => block(id)!.style.left)).toEqual(['calc(0% + 2px)', 'calc(50% + 2px)'])
    expect(openQuickAdd).not.toHaveBeenCalled()
  })
  it('CAL-02 手机长按后才拖动，选中后用控制点调整，取消手势恢复原样', async () => {
    const id = add('评审', { due_date: '2026-12-21', start_time: '14:00', end_time: '15:00' })
    await show(true)
    const col = document.querySelectorAll('.cal-col')[1]
    await pointer('pointerdown', col, at(1, 9), 'touch')
    await pointer('pointermove', col, at(1, 10), 'touch')
    act(() => { vi.advanceTimersByTime(400) })
    await pointer('pointerup', col, at(1, 10), 'touch')
    await pointer('pointerdown', col, at(1, 9), 'touch'); await pointer('pointerup', col, at(1, 9), 'touch')
    expect(openQuickAdd).not.toHaveBeenCalled()
    await drag(col, at(1, 9), at(1, 10), true); await drop(col, at(1, 10), true)
    expect(openQuickAdd).toHaveBeenLastCalledWith({ due_date: '2026-12-22', start_time: '09:00', end_time: '10:00' })

    await pointer('pointerdown', block(id)!, at(0, 14.5), 'touch')
    act(() => { vi.advanceTimersByTime(400) })
    await pointer('pointerup', block(id)!, at(0, 14.5), 'touch')
    expect(block(id)!.className).toContain('cal-selected')
    expect(useApp.getState().selectedId).toBeNull()
    const grip = block(id)!.querySelector('[data-edge=end]')!
    await pointer('pointerdown', grip, at(0, 15), 'touch')
    await pointer('pointermove', grip, at(0, 16), 'touch')
    await pointer('pointercancel', grip, at(0, 16), 'touch')
    expect(repo.commits).toHaveLength(0)
    await pointer('pointerdown', grip, at(0, 15), 'touch')
    await pointer('pointermove', grip, at(0, 16), 'touch')
    await pointer('pointerup', grip, at(0, 16), 'touch')
    expect(plan(id)).toEqual(['2026-12-21', '14:00', '16:00'])
    await drag(block(id)!, at(0, 14.5), at(1, 9.5), true); await drop(block(id)!, at(1, 9.5), true)
    expect(plan(id)).toEqual(['2026-12-22', '09:00', '11:00'])
    expect(repo.commits).toHaveLength(2)
  })
})
