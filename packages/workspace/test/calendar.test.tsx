// @vitest-environment jsdom
import { applyLocal, completeTask, create, createTask, emptyState, mergeChanges, abandonTask, trashTask } from '@tempolist/domain'
import type { Mutation, State, TaskDraft } from '@tempolist/domain'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Calendar, { CalendarSidebar } from '../src/calendar/Calendar'
import { timeDrop } from '../src/calendar/drag'
import { calendarLabel, indexByDay, layout, lunarOf, previewOnDay, shiftDate, weekNo } from '../src/calendar/model'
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
// 时间轴随视口、偏好和缩放变化，模拟指针与网格必须共享渲染后的坐标系。
const hourHeight = () => parseFloat(document.querySelector<HTMLElement>('.cal-time')!.style.getPropertyValue('--calh'))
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
    if (this.classList.contains('cal-col')) return new DOMRect(index(this) * 100, 0, 100, 24 * hourHeight())
    if (this.classList.contains('cal-item')) return new DOMRect(0, parseFloat((this as HTMLElement).style.top), 100, parseFloat((this as HTMLElement).style.height))
    return new DOMRect(0, 0, 1280, 800)
  }
  document.elementFromPoint = (x, y) => (x >= 1000 ? null : document.querySelectorAll(y < 0 ? '.cal-cell' : '.cal-col, .cal-daycell')[Math.floor(x / 100)] ?? null)
})
afterEach(() => { cleanup(); vi.useRealTimers() })

const at = (day: number, hour: number) => ({ clientX: day * 100 + 50, clientY: hour * hourHeight() })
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
  it('共用侧栏的日期、清单过滤和主视图保持同步，折叠后仍保留选择', async () => {
    const id = add('旅行', { due_date: '2027-01-02' })
    const calendar = await show()
    const side = render(<CalendarSidebar />)
    click('2027-01-02', side.container)
    expect(block(id)).toBeTruthy()
    const current = () => calendar.container.querySelector('[aria-label="2027-01-02"] small')
    expect(current()?.textContent).toBe('廿五')
    click('收集箱', side.container)
    expect(block(id)).toBeNull()
    side.unmount()
    expect(current()?.textContent).toBe('廿五')
    const again = render(<CalendarSidebar />)
    click('所有', again.container)
    expect(block(id)).toBeTruthy()
    view('月')
    expect(current()?.textContent).toBe('廿五')
    view('日程')
    expect(current()?.textContent).toBe('廿五')
    expect(calendar.container.textContent).not.toMatch(/NaN|undefined/)
  })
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
    view('日程'); expect(document.querySelectorAll('.cal-agenda-day')).toHaveLength(14)
    click('显示设置'); click('仅列出有任务的日期')
    expect(document.querySelectorAll('.cal-agenda-day')).toHaveLength(2)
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
    click('显示设置')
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
    click('显示设置')
    click('显示农历'); click('按优先级')
    expect(block(id)!.style.getPropertyValue('--tint')).toBe('#ef6162')
    expect(document.querySelector('.cal-datehead small')!.textContent).toBe('')
    click('样式'); click('年视图热力图')
    expect(useApp.getState().prefs.calendar.heat).toBe(false)
    click('年视图热力图')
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
    click('显示设置'); click('显示范围'); click('工作')
    expect(seen()).toEqual([false, true, true, false, false])
    view('月'); expect(seen()).toEqual([false, true, true, false, false])
    click('显示设置'); click('显示范围'); click('收集箱')
    expect(seen()).toEqual([false, false, false, false, false])
    click('所有'); expect(seen()).toEqual([true, true, true, false, false])
    click('显示范围'); click('显示已完成')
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
    click('显示设置'); click('安排任务')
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
    expect(ids.map((id) => block(id)!.style.left)).toEqual(['calc(0% + 3px)', 'calc(50% + 3px)'])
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

describe('日历布局、缩放与重复预览', () => {
  it('可独立关闭农历和节日，自动识别除夕到元宵', () => {
    const dates = ['2026-02-16', '2026-02-17', '2027-02-05', '2027-02-06', '2027-02-20']
    expect(dates.map(d => calendarLabel(d, { holiday: true, lunar: false }))).toEqual(['除夕','春节','除夕','春节','元宵节'])
    expect(calendarLabel('2027-02-06', { holiday: false, lunar: true })).toBe('正月')
    expect(calendarLabel('2027-01-01', { holiday: false, lunar: false })).toBe('')
  })
  it('按真实锚点预览每月重复，短月之后恢复月末', () => {
    const id = add('对账', { due_date: '2026-12-31', repeat: 'monthly' })
    const row = s.task[id]
    expect(['2026-12-31','2027-01-31','2027-02-28','2027-03-28','2027-03-31'].map(day => !!previewOnDay(row, day))).toEqual([false,true,true,false,true])
  })
  it('预览不写任务，不允许拖动伪造下一项，关闭后只保留当前待办', async () => {
    const id = add('早会', { due_date: '2026-12-21', repeat: 'daily', start_time: '09:00' })
    await show()
    const preview = document.querySelector<HTMLElement>('[data-preview]')!
    expect(document.querySelectorAll('[data-preview]')).toHaveLength(6)
    await drag(preview, at(1, 9.25), at(2, 10.25))
    await drop(preview, at(2, 10.25))
    expect(repo.commits).toHaveLength(0)
    click('显示设置'); click('未来重复安排')
    expect(document.querySelector('[data-preview]')).toBeNull()
    expect(block(id)).toBeTruthy()
  })
  it('布局比较、缩放和外部切换视图不改动任务，缩放后拖动按网格对齐', async () => {
    const id = add('评审', { due_date: '2026-12-21', start_time: '14:00', end_time: '15:00' })
    await show()
    fireEvent.keyDown(document, { altKey: true, key: 'p' })
    for (const label of ['B · 浮层','C · 专注','A · 三栏']) {
      click(label)
      expect(document.querySelector('.cal-stage')?.classList.contains('cal-layout-' + label[0])).toBe(true)
    }
    click('隐藏对比栏')
    const before = hourHeight()
    click('显示设置'); click('增加时间轴')
    expect(hourHeight()).toBeGreaterThan(before)
    fireEvent.keyDown(document, { key: 'Escape' })
    act(() => useApp.setState(({ prefs }) => ({ prefs: { ...prefs, calendar: { ...prefs.calendar, mode: 'month' } } })))
    expect(document.querySelectorAll('.cal-daycell')).toHaveLength(35)
    fireEvent.keyDown(document, { key: 'w' })
    fireEvent.keyDown(document, { key: 'ArrowRight' })
    expect(block(id)).toBeNull()
    fireEvent.keyDown(document, { key: 't' })
    expect(repo.commits).toHaveLength(0)
    await drag(block(id)!, at(0, 14.5), at(1, 9.5))
    await drop(block(id)!, at(1, 9.5))
    expect(plan(id)).toEqual(['2026-12-22','09:00','10:00'])
  })
})

describe('跨日任务', () => {
  it('跨年时间段按日切分，午夜结束不占次日，全天任务包含末日', () => {
    const id = add('跨年值班', { due_date: '2026-12-31', end_date: '2027-01-02', start_time: '23:00', end_time: '01:00' })
    const midnight = add('跨年倒计时', { due_date: '2026-12-31', end_date: '2027-01-01', start_time: '23:30', end_time: '00:00' })
    const holiday = add('假期', { due_date: '2026-12-31', end_date: '2027-01-02' })
    const day = indexByDay(s.task)
    const hours = (d: string) => day.get(d)?.filter(t => t.start_time).map(t => [t.id, t.start_time, t.end_time])
    expect(hours('2026-12-31')).toEqual([[id, '23:00', '24:00'], [midnight, '23:30', '24:00']])
    expect(hours('2027-01-01')).toEqual([[id, '00:00', '24:00']])
    expect(hours('2027-01-02')).toEqual([[id, '00:00', '01:00']])
    expect(day.get('2027-01-02')?.map(t => t.id)).toContain(holiday)
    expect(day.get('2027-01-03')).toHaveLength(0)
    expect(s.task[id]).toMatchObject({ start_time: '23:00', end_time: '01:00' })
  })
  it('续段参与次日分列，从续段平移保留时长，可落回同日', async () => {
    const id = add('夜班', { due_date: '2026-12-21', end_date: '2026-12-22', start_time: '23:00', end_time: '01:00' })
    const conflict = add('冲突', { due_date: '2026-12-22', start_time: '00:15', end_time: '00:45' })
    await show()
    const parts = document.querySelectorAll<HTMLElement>(`[data-caltask="${id}"]`)
    expect(parts).toHaveLength(2)
    expect(parts[1].style.width).toBe(block(conflict)!.style.width)
    expect(parts[1].style.left).not.toBe(block(conflict)!.style.left)
    expect(parts[0].querySelector('[data-edge=end]')).toBeNull()
    expect(parts[1].querySelector('[data-edge=start]')).toBeNull()
    await drag(parts[1], at(1, .5), at(3, .5))
    await drop(parts[1], at(3, .5))
    expect(task(id)).toMatchObject({ due_date: '2026-12-23', end_date: '2026-12-24', start_time: '23:00', end_time: '01:00' })
    await drag(block(id)!, at(2, 23.5), at(3, 9.5))
    await drop(block(id)!, at(3, 9.5))
    expect(task(id)).toMatchObject({ due_date: '2026-12-24', end_date: null, start_time: '09:00', end_time: '11:00' })
    expect(repo.commits).toHaveLength(2)
  })
  it('夜间每日重复在同一天保留前晚续段和当日开始段', async () => {
    const id = add('夜班', { due_date: '2026-12-21', end_date: '2026-12-22', start_time: '23:00', end_time: '01:00', repeat: 'daily' })
    await show()
    const parts = (day: number) => document.querySelectorAll('.cal-col')[day].querySelectorAll(`[data-caltask="${id}"]`)
    expect(parts(0)).toHaveLength(1)
    expect(parts(1)).toHaveLength(2)
    expect(parts(1)[0].hasAttribute('data-preview')).toBe(false)
    expect(parts(2)).toHaveLength(2)
    expect(parts(2)[0].hasAttribute('data-carry')).toBe(true)
    expect(parts(2)[1].hasAttribute('data-continues')).toBe(true)
    expect(repo.commits).toHaveLength(0)
  })
  it('前后双向跨列框选都创建正确的跨日草稿', async () => {
    await show()
    const cols = document.querySelectorAll('.cal-col')
    for (const [a, b] of [[0, 1], [1, 0]]) {
      const from = at(a, a ? 1 : 23), to = at(b, b ? 1 : 23)
      await drag(cols[a], from, to)
      expect(document.querySelectorAll('.cal-preview')).toHaveLength(2)
      await drop(cols[a], to)
      expect(openQuickAdd).toHaveBeenLastCalledWith({ due_date: '2026-12-21', end_date: '2026-12-22', start_time: '23:00', end_time: '01:00' })
    }
    expect(repo.commits).toHaveLength(0)
  })
})
