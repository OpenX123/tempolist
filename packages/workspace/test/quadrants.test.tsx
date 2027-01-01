// @vitest-environment jsdom
import { applyLocal, completeTask, create, createTask, emptyState, mergeChanges, reopenTask } from '@tempolist/domain'
import type { Mutation, State, Task, TaskDraft } from '@tempolist/domain'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const phone = vi.hoisted(() => {
  const state = { on: false }
  window.matchMedia = ((q: string) => ({ get matches() { return state.on && q.includes('max-width') }, addEventListener() {}, removeEventListener() {} })) as never
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as never
  return state
})
const { default: Quadrants } = await import('../src/quadrants/Quadrants')
const { PanelHost, ToastHost, closeTopLayer } = await import('../src/ui')
const { memoryRepo } = await import('../src/dev')
const { activate, deactivate, run, useApp } = await import('../src/store')

const tz = 'Asia/Shanghai'
const today = '2026-12-25'
let state: State
const go = (m: Mutation[]) => { state = mergeChanges(state, applyLocal(state, m)); return m[0].id }
const task = (title: string, more: Partial<TaskDraft> = {}) => go(createTask(state, { title, sort_order: Object.keys(state.task).length, ...more }, tz))
async function open() {
  const repo = memoryRepo(state)
  await activate(repo)
  useApp.setState({ module: 'quadrants' })
  render(<><Quadrants /><PanelHost /><ToastHost /></>)
  return repo
}
const user = userEvent.setup()
const NAMES = ['重要且紧急', '重要不紧急', '不重要但紧急', '不重要不紧急']
const zone = (name: string) => screen.getByRole('region', { name })
const zones = () => NAMES.map((n) => [...zone(n).querySelectorAll('.taskrow .rowtitle > .thin')].map((e) => e.textContent))
const card = (id: string) => document.querySelector(`.taskrow[data-id="${id}"]`)!
const byTitle = (s: State, title: string): Task | undefined => Object.values(s.task).find((t) => t.title === title)
const input = () => screen.getByPlaceholderText('准备做什么？')

beforeEach(() => {
  phone.on = false
  state = emptyState()
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-25T08:00:00Z') })
})
afterEach(() => { cleanup(); deactivate(); vi.useRealTimers() })

test('Q01 每项待办只在一个象限，跨区拖动只改优先级，完成后退出、重开归位', async () => {
  const list = go([create('list', { name: '工作项目', icon: '💼', color: '#5f89fa', sort_order: 0 })])
  const id = task('评审', { priority: 3, list_id: list, due_date: today, start_time: '14:00', end_time: '15:00', remind_before: 10, checklist: ['议程'] })
  task('中', { priority: 2 }); task('低', { priority: 1 }); task('无')
  const finished = task('做完的', { priority: 3 })
  go(completeTask(state, finished))
  const repo = await open()
  expect(zones()).toEqual([['评审'], ['中'], ['低'], ['无']])
  const before = repo.state.task[id]
  const store = new Map<string, string>()
  const dataTransfer = { setData: (k: string, v: string) => store.set(k, v), getData: (k: string) => store.get(k) ?? '', types: ['text/plain'] }
  fireEvent.dragStart(card(id), { dataTransfer })
  fireEvent.dragOver(zone('重要不紧急'), { dataTransfer })
  fireEvent.drop(zone('重要不紧急'), { dataTransfer })
  await waitFor(() => expect(zones()).toEqual([[], ['评审', '中'], ['低'], ['无']]))
  expect(repo.state.task[id]).toEqual({ ...before, priority: 2, updated_at: repo.state.task[id].updated_at })
  await act(() => run((s) => completeTask(s, id)))
  expect(zones()[1]).toEqual(['中'])
  await act(() => run((s) => reopenTask(s, id)))
  expect(zones()[1]).toEqual(['评审', '中'])
})

test('桌面点该区加号，预填对应优先级，日期仍可识别', async () => {
  const repo = await open()
  await user.click(within(zone('不重要但紧急')).getByRole('button', { name: '添加任务' }))
  await user.type(input(), '明天寄快递{Enter}')
  await waitFor(() => expect(byTitle(repo.state, '寄快递')).toMatchObject({ priority: 1, due_date: '2026-12-26', list_id: null }))
})

test('Q01 手机点标题进入单象限，从该象限新增，返回键回到四象限', async () => {
  phone.on = true
  task('评审', { priority: 2 }); task('其他')
  const repo = await open()
  await user.click(screen.getByRole('button', { name: /^Ⅱ/ }))
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('重要不紧急')
  expect(screen.getByText('评审')).toBeTruthy()
  expect(screen.queryByText('其他')).toBeNull()
  await user.click(screen.getByRole('button', { name: '添加任务' }))
  await user.type(input(), '写总结{Enter}')
  await waitFor(() => expect(byTitle(repo.state, '写总结')).toMatchObject({ priority: 2 }))
  act(() => { closeTopLayer() })
  expect(zones()).toEqual([[], ['写总结', '评审'], [], ['其他']])
})

test('手机把加号拖到目标象限创建', async () => {
  phone.on = true
  const repo = await open()
  const fab = screen.getByRole('button', { name: '添加任务，可拖到象限' })
  document.elementFromPoint = () => zone('重要且紧急')
  const drag = (type: 'pointerUp' | 'pointerCancel') => {
    fireEvent.pointerDown(fab, { clientX: 300, clientY: 700, pointerId: 1 })
    fireEvent.pointerMove(fab, { clientX: 100, clientY: 200, pointerId: 1 })
    expect(zone('重要且紧急').className).toContain('dropping')
    fireEvent[type](fab, { clientX: 100, clientY: 200, pointerId: 1 })
    fireEvent.click(fab)
  }
  drag('pointerCancel')
  expect(screen.queryByRole('dialog')).toBeNull()
  drag('pointerUp')
  expect(screen.getAllByRole('dialog')).toHaveLength(1)
  expect(zone('重要且紧急').className).not.toContain('dropping')
  await user.type(input(), '救火{Enter}')
  await waitFor(() => expect(byTitle(repo.state, '救火')).toMatchObject({ priority: 3 }))
  await user.click(fab)
  await user.type(input(), '随手记{Enter}')
  await waitFor(() => expect(byTitle(repo.state, '随手记')).toMatchObject({ priority: 0 }))
})

async function sortBy(label: string) {
  await user.click(screen.getByRole('button', { name: '四象限排序' }))
  await user.click(within(screen.getByRole('dialog')).getByText(label))
}
const undo = () => user.click(screen.getByRole('button', { name: '撤销' }))

test('日期正反序按开始时间排序，同一时刻稳定，无日期始终在末尾，切回手动保留原顺序', async () => {
  task('无日期'); task('午餐', { due_date: today, start_time: '12:00' })
  task('晨读', { due_date: today, start_time: '08:00' })
  task('早餐', { due_date: today, start_time: '08:00' })
  task('明天', { due_date: '2026-12-26' })
  const repo = await open()
  const original = zones()
  await sortBy('日期升序')
  expect(zones()[3]).toEqual(['晨读', '早餐', '午餐', '明天', '无日期'])
  await sortBy('日期降序')
  expect(zones()[3]).toEqual(['明天', '午餐', '晨读', '早餐', '无日期'])
  await sortBy('手动排序')
  expect(zones()).toEqual(original)
  await undo()
  expect(zones()[3][0]).toBe('明天')
  expect(await repo.getMeta('prefs')).toMatchObject({ quadrants: { mode: 'desc' } })
})

test('日期视图同区移动基于可见顺序，撤销还原日期排序，跨区撤销保留日期与清单顺序', async () => {
  task('无日期')
  const first = task('晨读', { due_date: today, start_time: '08:00' })
  task('明天', { due_date: '2026-12-26' })
  const repo = await open()
  const before = repo.state.task[first]
  await sortBy('日期升序')
  fireEvent.keyDown(card(first), { altKey: true, key: 'ArrowDown' })
  expect(zones()[3]).toEqual(['明天', '晨读', '无日期'])
  expect(repo.state.task[first]).toEqual(before)
  expect(screen.getByText('手动排序')).toBeTruthy()
  await undo()
  expect(zones()[3]).toEqual(['晨读', '明天', '无日期'])
  expect(screen.getByText('日期升序')).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '移动 晨读' }))
  await user.click(within(screen.getByRole('dialog')).getByText('重要且紧急'))
  await waitFor(() => expect(zones()[0]).toEqual(['晨读']))
  expect(repo.state.task[first]).toEqual({ ...before, priority: 3, updated_at: repo.state.task[first].updated_at })
  expect(screen.getByText('日期升序')).toBeTruthy()
  await undo()
  await waitFor(() => expect(zones()[3]).toEqual(['晨读', '明天', '无日期']))
  await sortBy('手动排序')
  expect(zones()[3]).toEqual(['无日期', '晨读', '明天'])
})

test('触屏手柄同区拖动与取消，重开工作区保留手动顺序', async () => {
  phone.on = true
  task('先'); task('后')
  const repo = await open()
  document.elementFromPoint = () => zone('不重要不紧急')
  const handle = screen.getByRole('button', { name: '移动 先' })
  for (const action of ['pointerCancel', 'pointerUp'] as const) {
    fireEvent.pointerDown(handle, { clientX: 1, clientY: 1, pointerId: 1 })
    fireEvent.pointerMove(handle, { clientX: 2, clientY: 90, pointerId: 1 })
    fireEvent[action](handle, { clientX: 2, clientY: 90, pointerId: 1 })
    expect(zones()[3]).toEqual(action === 'pointerCancel' ? ['先', '后'] : ['后', '先'])
  }
  await act(async () => { await activate(repo); useApp.setState({ module: 'quadrants' }) })
  expect(zones()[3]).toEqual(['后', '先'])
})
