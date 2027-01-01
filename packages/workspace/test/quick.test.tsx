// @vitest-environment jsdom
import { addDays, applyLocal, create, createTask, emptyState, mergeChanges, updateTask } from '@tempolist/domain'
import type { Mutation, Schedule, State, Task, TaskDraft } from '@tempolist/domain'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const phone = vi.hoisted(() => {
  const state = { on: false }
  window.matchMedia = ((q: string) => ({ get matches() { return state.on && q.includes('max-width') }, addEventListener() {}, removeEventListener() {} })) as never
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as never
  return state
})
const { AddBar, AddButton, openQuickAdd } = await import('../src/quick/QuickAdd')
const { openDatePicker } = await import('../src/quick/DatePicker')
const { dateLabel, lunarDay, scheduleLabel } = await import('../src/quick/format')
const { PanelHost, ToastHost } = await import('../src/ui')
const { memoryRepo } = await import('../src/dev')
const { setShell } = await import('../src/shell')
const { activate, deactivate, run, useApp } = await import('../src/store')

const tz = 'Asia/Shanghai'
const today = '2026-12-25' // 周五
let state: State
const go = (m: Mutation[]) => { state = mergeChanges(state, applyLocal(state, m)); return m[0].id }
const list = (name: string) => go([create('list', { name, icon: '💼', color: '#5f89fa', sort_order: 0 })])
const tag = (name: string) => go([create('tag', { name, color: '#6589ee', sort_order: Object.keys(state.tag).length })])
const task = (draft: TaskDraft) => go(createTask(state, draft, tz))
async function open(scope: string) {
  const repo = memoryRepo(state)
  await activate(repo)
  useApp.setState({ scope: scope as never })
  render(<><AddBar /><AddButton /><button>外面</button><PanelHost /><ToastHost /></>)
  return repo
}
const user = userEvent.setup()
const bar = () => screen.getByPlaceholderText<HTMLInputElement>(/^添加任务至/)
const title = () => screen.getByPlaceholderText<HTMLInputElement>('准备做什么？')
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const picker = () => within(screen.getAllByRole('dialog').at(-1)!)
const toast = () => screen.getByRole('status').textContent
const saved = (repo: { state: State }): Task[] => Object.values(repo.state.task)

beforeEach(() => {
  phone.on = false
  state = emptyState()
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-25T08:00:00Z') })
})
afterEach(() => { cleanup(); deactivate(); setShell(null); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('桌面单行录入', () => {
  test('ADD-01 六个样本从收集箱提交后落盘字段正确', async () => {
    const product = tag('产品')
    const repo = await open('inbox')
    for (const text of ['明早九点开会', '下周一下午三点交报告', '明天 09:30-10:30 评审', '每周一上午九点例会', '明天 15:00 提前10分钟 复核 #产品', '2月30日查账']) {
      await user.type(bar(), `${text}{Enter}`)
      await waitFor(() => expect(bar().value).toBe(''))
    }
    const rows = saved(repo).map((t) => [t.title, t.due_date, t.start_time, t.end_time, t.remind_before, t.repeat, t.tag_ids, t.list_id])
    expect(rows).toEqual([
      ['开会', '2026-12-26', '09:00', null, 0, null, [], null],
      ['交报告', '2026-12-28', '15:00', null, 0, null, [], null],
      ['评审', '2026-12-26', '09:30', '10:30', 0, null, [], null],
      ['例会', '2026-12-28', '09:00', null, 0, 'weekly', [], null],
      ['复核', '2026-12-26', '15:00', null, 10, null, [product], null],
      ['2月30日查账', null, null, null, null, null, [], null],
    ])
  })

  test('输入时显示识别结果', async () => {
    tag('产品')
    await open('inbox')
    await user.type(bar(), '每周一上午九点例会 #产品')
    expect(screen.getByText('12月28日 09:00 · 每周 · #产品')).toBeTruthy()
    await user.clear(bar())
    await user.type(bar(), '明天 15:00-16:00 提前10分钟 复核')
    expect(screen.getByText('明天 15:00 - 16:00 · 提前 10 分钟')).toBeTruthy()
  })

  test('A01 从今天录入：识别到明天即归明天，手动改期后以手动为准', async () => {
    const repo = await open('today')
    await user.type(bar(), '买菜{Enter}')
    await user.type(bar(), '明天交报告{Enter}')
    await waitFor(() => expect(saved(repo).map((t) => [t.title, t.due_date])).toEqual([['买菜', today], ['交报告', '2026-12-26']]))

    await user.type(bar(), '明天交总结')
    await user.click(button('添加日期与提醒'))
    await user.click(picker().getByRole('button', { name: '12月30日' }))
    await user.click(picker().getByRole('button', { name: '确定' }))
    await user.type(title(), '初稿')
    await user.click(button('保存'))
    await waitFor(() => expect(saved(repo)).toHaveLength(3))
    expect(saved(repo)[2]).toMatchObject({ title: '交总结初稿', due_date: '2026-12-30' })
    expect(repo.commits).toHaveLength(3)
    expect(bar().value).toBe('')
  })

  test('ADD-02 明天、清单、标签入口带默认值，无日期可保留', async () => {
    const work = list('工作项目')
    const [a, b] = [tag('产品'), tag('会议')]
    const repo = await open('tomorrow')
    await user.type(bar(), '甲{Enter}')
    await waitFor(() => expect(saved(repo)).toHaveLength(1))
    act(() => useApp.setState({ scope: `list:${work}` }))
    expect(bar().placeholder).toContain('工作项目')
    await user.type(bar(), '乙{Enter}')
    await waitFor(() => expect(saved(repo)).toHaveLength(2))
    act(() => useApp.setState({ scope: `tag:${a}` }))
    await user.type(bar(), '丙 #会议{Enter}')
    await waitFor(() => expect(saved(repo)).toHaveLength(3))
    expect(saved(repo).map((t) => [t.title, t.due_date, t.list_id, t.tag_ids])).toEqual([
      ['甲', '2026-12-26', null, []], ['乙', null, work, []], ['丙', null, null, [a, b]],
    ])
  })

  test('ADD-02 Shift+Enter 补描述，只创建一条', async () => {
    const repo = await open('today')
    await user.type(bar(), '写方案{Shift>}{Enter}{/Shift}')
    expect(repo.commits).toHaveLength(0)
    expect(title().value).toBe('写方案')
    expect(document.activeElement).toBe(screen.getByPlaceholderText('描述'))
    await user.keyboard('先列提纲')
    await user.click(button('保存'))
    await waitFor(() => expect(saved(repo)).toHaveLength(1))
    expect(saved(repo)[0]).toMatchObject({ title: '写方案', description: '先列提纲', due_date: today })
    expect(bar().value).toBe('')
  })

  test('组字时按 Enter 不提交，空白标题不提交', async () => {
    const repo = await open('today')
    fireEvent.change(bar(), { target: { value: '开会' } })
    fireEvent.keyDown(bar(), { key: 'Enter', isComposing: true })
    fireEvent.keyDown(bar(), { key: 'Enter', keyCode: 229 }) // Safari 选词后的回车
    await user.clear(bar())
    await user.type(bar(), '   {Enter}')
    act(() => openQuickAdd())
    expect(button('保存')).toHaveProperty('disabled', true)
    fireEvent.change(title(), { target: { value: '开会' } })
    fireEvent.keyDown(title(), { key: 'Enter', isComposing: true })
    expect(repo.commits).toHaveLength(0)
    await user.type(title(), '{Enter}')
    await waitFor(() => expect(repo.commits).toHaveLength(1))
  })

  test('LOC-03 保存失败保留草稿，重试只创建一条', async () => {
    const repo = await open('today')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    repo.failNext = true
    await user.type(bar(), '重要的事{Enter}')
    await waitFor(() => expect(toast()).toContain('保存失败'))
    expect(bar().value).toBe('重要的事')
    fireEvent.keyDown(bar(), { key: 'Enter' })
    fireEvent.keyDown(bar(), { key: 'Enter' }) // 连按
    await waitFor(() => expect(bar().value).toBe(''))
    expect(saved(repo).map((t) => t.title)).toEqual(['重要的事'])
  })

  test('起止无效时不写入，草稿留在输入框', async () => {
    const repo = await open('today')
    await user.type(bar(), '明天 22:00-06:00 值班{Enter}')
    await waitFor(() => expect(toast()).toContain('结束时间应晚于开始时间'))
    expect(bar().value).toBe('明天 22:00-06:00 值班')
    expect(repo.commits).toHaveLength(0)
  })
})

describe('录入面板', () => {
  test('M01 手机进入日期面板后取消，草稿仍在，提交一次', async () => {
    phone.on = true
    const repo = await open('today')
    await user.click(button('添加任务'))
    await user.type(title(), '明天买菜')
    await user.type(screen.getByPlaceholderText('描述'), '两斤')
    await user.click(button(/明天/))
    await user.click(picker().getByRole('button', { name: '12月31日' }))
    await user.click(picker().getByRole('button', { name: '关闭日期面板' }))
    expect(title().value).toBe('明天买菜')
    expect(button(/明天/)).toBeTruthy()
    await user.click(button('保存'))
    await waitFor(() => expect(saved(repo)).toHaveLength(1))
    expect(saved(repo)[0]).toMatchObject({ title: '买菜', description: '两斤', due_date: '2026-12-26' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  test('手动选过的清单、优先级、标签优先', async () => {
    const [work, home] = [list('工作项目'), list('个人事务')]
    const [a, b] = [tag('产品'), tag('会议')]
    const repo = await open(`list:${work}`)
    act(() => openQuickAdd({ priority: 1 }, '周会 #产品'))
    await user.click(button('优先级'))
    await user.click(picker().getByRole('button', { name: /高优先级/ }))
    await user.click(button(/工作项目/))
    await user.click(picker().getByRole('button', { name: /个人事务/ }))
    await user.click(button('标签'))
    await user.click(picker().getByRole('button', { name: /产品/ }))
    await user.click(picker().getByRole('button', { name: /会议/ }))
    await user.keyboard('{Escape}')
    await user.click(button('保存'))
    await waitFor(() => expect(saved(repo)).toHaveLength(1))
    expect(saved(repo)[0]).toMatchObject({ title: '周会', priority: 3, list_id: home, tag_ids: [b] })
    expect(a).not.toBe(b)
  })

  test('入口给出的日期时刻不被识别覆盖，只给日期时可补时刻', async () => {
    const repo = await open('inbox')
    act(() => openQuickAdd({ due_date: '2026-12-30', start_time: '10:00', end_time: '11:00' }))
    await user.type(title(), '明天三点开会{Enter}')
    await waitFor(() => expect(saved(repo)).toHaveLength(1))
    act(() => openQuickAdd({ due_date: '2026-12-30' }))
    await user.type(title(), '下午三点评审{Enter}')
    await waitFor(() => expect(saved(repo)).toHaveLength(2))
    act(() => openQuickAdd({ due_date: '2026-12-30' }))
    await user.type(title(), '明天复盘{Enter}')
    await waitFor(() => expect(saved(repo)).toHaveLength(3))
    expect(saved(repo).map((t) => [t.title, t.due_date, t.start_time, t.end_time, t.remind_before])).toEqual([
      ['开会', '2026-12-30', '10:00', '11:00', 0], ['评审', '2026-12-30', '15:00', null, 0], ['复盘', '2026-12-30', null, null, null],
    ])
  })

  test('Esc 逐层关闭并把焦点还给打开前的位置', async () => {
    await open('today')
    button('外面').focus()
    act(() => openQuickAdd())
    expect(document.activeElement).toBe(title())
    await user.keyboard('草稿')
    await user.click(button(/今天/))
    await user.keyboard('{Escape}')
    expect(title().value).toBe('草稿')
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(button('外面'))
  })
})

describe('日期面板', () => {
  const edit = (id: string) => act(() => openDatePicker(useApp.getState().state.task[id],
    (s) => run((now) => updateTask(now, id, s), '已更新日期')))
  const full: TaskDraft = { title: '评审', due_date: today, start_time: '09:00', end_time: '10:00', remind_before: 10, repeat: 'weekly' }
  const schedule = (t: Task): Partial<Schedule> => ({ due_date: t.due_date, start_time: t.start_time, end_time: t.end_time, remind_before: t.remind_before, remind_time: t.remind_time, repeat: t.repeat })
  const setTime = (name: string, value: string) => fireEvent.change(picker().getByLabelText(name), { target: { value } })

  test('DATE-01 无效时段不写入并保留草稿，取消保留原值，清除清空全部排期', async () => {
    const id = task(full)
    const repo = await open('today')
    edit(id)
    for (const [start, end] of [['09:00', ''], ['', '10:00'], ['11:00', '10:00'], ['10:00', '10:00']]) {
      setTime('开始时间', start)
      setTime('结束时间', end)
      await user.click(picker().getByRole('button', { name: '确定' }))
      expect(toast()).toContain('起止时刻')
      act(() => useApp.setState({ toast: null }))
    }
    expect(picker().getByLabelText<HTMLInputElement>('结束时间').value).toBe('10:00')
    await user.keyboard('{Escape}')
    expect(repo.commits).toHaveLength(0)

    edit(id)
    await user.click(picker().getByRole('button', { name: '清除' }))
    await waitFor(() => expect(schedule(repo.state.task[id])).toEqual({ due_date: null, start_time: null, end_time: null, remind_before: null, remind_time: null, repeat: null }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  test('改时刻按当前时区算，只改日期保持任务原时区', async () => {
    const id = task(full)
    state.task[id].timezone = 'America/New_York'
    const repo = await open('today')
    edit(id)
    await user.click(picker().getByRole('button', { name: '明天' }))
    await user.click(picker().getByRole('button', { name: '确定' }))
    await waitFor(() => expect(repo.state.task[id]).toMatchObject({ due_date: addDays(today, 1), timezone: 'America/New_York' }))
    edit(id)
    setTime('开始时间', '08:00')
    await user.click(picker().getByRole('button', { name: '确定' }))
    await waitFor(() => expect(repo.state.task[id]).toMatchObject({ start_time: '08:00', timezone: 'Asia/Shanghai' }))
  })

  test('切到时间段补齐起止，切回日期去掉结束', async () => {
    const id = task({ title: '评审', due_date: today })
    const repo = await open('today')
    edit(id)
    await user.click(picker().getByRole('button', { name: '时间段' }))
    setTime('开始时间', '14:00')
    setTime('结束时间', '15:30')
    await user.selectOptions(picker().getByLabelText('提醒'), '提前 15 分钟')
    await user.selectOptions(picker().getByLabelText('重复'), '工作日')
    await user.click(picker().getByRole('button', { name: '确定' }))
    await waitFor(() => expect(schedule(repo.state.task[id])).toEqual({ due_date: today, start_time: '14:00', end_time: '15:30', remind_before: 15, remind_time: null, repeat: 'weekdays' }))
    edit(id)
    await user.click(picker().getByRole('button', { name: '日期' }))
    await user.click(picker().getByRole('button', { name: '确定' }))
    await waitFor(() => expect(repo.state.task[id]).toMatchObject({ start_time: '14:00', end_time: null, remind_before: 15 }))
  })

  test('新设时刻默认准时，选过“无”后改时刻不再加回', async () => {
    const id = task({ title: '评审', due_date: today })
    const repo = await open('today')
    edit(id)
    setTime('开始时间', '14:00')
    expect(picker().getByLabelText<HTMLSelectElement>('提醒').selectedOptions[0].text).toBe('准时')
    await user.selectOptions(picker().getByLabelText('提醒'), '无')
    setTime('开始时间', '15:00')
    await user.click(picker().getByRole('button', { name: '确定' }))
    await waitFor(() => expect(repo.state.task[id]).toMatchObject({ start_time: '15:00', remind_before: null }))
  })

  test('全天任务选定提醒时刻才写入', async () => {
    const id = task({ title: '交电费', due_date: today })
    const repo = await open('today')
    edit(id)
    await user.selectOptions(picker().getByLabelText('提醒'), '指定时刻')
    await user.click(picker().getByRole('button', { name: '确定' }))
    expect(toast()).toContain('提醒时刻')
    expect(repo.commits).toHaveLength(0)
    setTime('提醒时刻', '08:30')
    await user.click(picker().getByRole('button', { name: '确定' }))
    await waitFor(() => expect(repo.state.task[id]).toMatchObject({ remind_time: '08:30', remind_before: null }))
  })

  test('快捷项与月份切换', async () => {
    const id = task({ title: '评审', due_date: today })
    const repo = await open('today')
    edit(id)
    await user.click(picker().getByRole('button', { name: '下个月' }))
    expect(picker().getByText('2027年1月')).toBeTruthy()
    await user.click(picker().getByRole('button', { name: '2027年1月15日' }))
    await user.click(picker().getByRole('button', { name: '确定' }))
    await waitFor(() => expect(repo.state.task[id].due_date).toBe('2027-01-15'))
    edit(id)
    await user.click(picker().getByRole('button', { name: '今晚' }))
    await user.click(picker().getByRole('button', { name: '确定' }))
    await waitFor(() => expect(repo.state.task[id]).toMatchObject({ due_date: today, start_time: '20:00', remind_before: 0 }))
  })

  test('只改时刻时保留按月重复的原日号', async () => {
    const id = task({ title: '盘点', due_date: '2027-02-28', repeat: 'monthly', repeat_anchor: '2027-01-31' })
    const repo = await open('today')
    edit(id)
    setTime('开始时间', '10:00')
    await user.click(picker().getByRole('button', { name: '确定' }))
    await waitFor(() => expect(repo.state.task[id]).toMatchObject({ start_time: '10:00', repeat_anchor: '2027-01-31' }))
  })

  test('写入失败时面板不关', async () => {
    const id = task({ title: '评审', due_date: today })
    const repo = await open('today')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    edit(id)
    setTime('开始时间', '14:00')
    repo.failNext = true
    await user.click(picker().getByRole('button', { name: '确定' }))
    await waitFor(() => expect(toast()).toContain('保存失败'))
    expect(picker().getByLabelText<HTMLInputElement>('开始时间').value).toBe('14:00')
  })

  test('手机选择提醒时才显示授权入口，授权后仍可完成原来的编辑', async () => {
    phone.on = true
    const requestPermission = vi.fn(async () => 'granted')
    vi.stubGlobal('Notification', { permission: 'default', requestPermission })
    const id = task({ title: '查验提醒', due_date: today })
    await open('today')
    edit(id)
    expect(screen.queryByText('开启浏览器通知')).toBeNull()
    setTime('开始时间', '08:30')
    expect(requestPermission).not.toHaveBeenCalled()
    await user.click(button('开启浏览器通知'))
    expect(requestPermission).toHaveBeenCalledOnce()
    expect(screen.queryByText('开启浏览器通知')).toBeNull()
    await user.click(picker().getByRole('button', { name: '确定' }))
    expect(useApp.getState().state.task[id]).toMatchObject({ start_time: '08:30', remind_before: 0 })
  })

  test('安装版提醒被拒绝时提供设置入口，返回后刷新精确提醒状态', async () => {
    phone.on = true
    const settings = vi.fn(async () => {})
    const read = vi.fn().mockResolvedValue({ permission: 'denied', exact: false })
    setShell({ name: '测试机', limits: '', notifyStatus: read, requestNotify: vi.fn(), openSystemSettings: settings, saveFile: vi.fn(), onOpenTask: vi.fn() })
    const id = task(full)
    await open('today')
    await act(async () => { edit(id) })
    await user.click(button('打开系统通知设置'))
    expect(settings).toHaveBeenCalledWith('notify')
    await user.click(button('允许精确提醒'))
    expect(settings).toHaveBeenCalledWith('exact')
    read.mockResolvedValue({ permission: 'granted', exact: true })
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(screen.queryByLabelText('通知权限')).toBeNull()
    expect(picker().getByLabelText<HTMLInputElement>('开始时间').value).toBe('09:00')
  })

  test('手机月历显示农历', async () => {
    phone.on = true
    const id = task({ title: '评审', due_date: today })
    await open('today')
    edit(id)
    expect(picker().getByRole('button', { name: '12月25日' }).textContent).toBe('25十七')
    expect(picker().getByRole('button', { name: '12月9日' }).textContent).toBe('9十一月')
  })
})

test('日期文字', () => {
  expect([-2, -1, 0, 1, 2, 9].map((n) => dateLabel(addDays(today, n), today))).toEqual(['12月23日', '昨天', '今天', '明天', '12月27日', '2027年1月3日'])
  expect(dateLabel(null, today)).toBe('无日期')
  expect(scheduleLabel({ due_date: today, start_time: '15:00', end_time: '16:00' }, today)).toBe('今天 15:00 - 16:00')
  expect([lunarDay('2026-12-18'), lunarDay('2027-02-06'), lunarDay('2025-07-25')]).toEqual(['初十', '正月', '闰六月'])
})

test('桌面新建跨年时间段，保存提醒与重复，改期保持跨度', async () => {
  const repo = await open('today')
  act(() => openQuickAdd({ due_date: '2026-12-31' }))
  await user.type(title(), '跨年值班')
  const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
  change('结束日期', '2027-01-01')
  change('开始时间', '23:00')
  change('结束时间', '01:30')
  change('重复', 'weekly')
  change('提醒', '10')
  change('开始日期', '2027-01-01')
  expect(screen.getByLabelText<HTMLInputElement>('结束日期').value).toBe('2027-01-02')
  await user.click(button('保存'))
  await waitFor(() => expect(saved(repo)).toHaveLength(1))
  expect(saved(repo)[0]).toMatchObject({
    due_date: '2027-01-01', end_date: '2027-01-02', start_time: '23:00', end_time: '01:30',
    repeat: 'weekly', remind_before: 10,
  })
})
