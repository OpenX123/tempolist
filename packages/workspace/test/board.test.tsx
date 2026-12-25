// @vitest-environment jsdom
import { addDays, applyLocal, completeTask, create, createTask, emptyState, mergeChanges, trashTask, updateTask } from '@tempolist/domain'
import type { GroupBy, Mutation, State, Task, TaskDraft } from '@tempolist/domain'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const phone = vi.hoisted(() => {
  const state = { on: false }
  window.matchMedia = ((q: string) => ({ get matches() { return state.on && q.includes('max-width') }, addEventListener() {}, removeEventListener() {} })) as never
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as never
  return state
})
const { default: Board } = await import('../src/board/Board')
const { default: Timeline } = await import('../src/board/Timeline')
const { openSuggestions } = await import('../src/board/Suggestions')
const { openFilterForm } = await import('../src/board/filters')
const { PanelHost, ToastHost } = await import('../src/ui')
const { memoryRepo } = await import('../src/dev')
const { activate, deactivate, useApp } = await import('../src/store')

const tz = 'Asia/Shanghai'
const today = '2026-12-25' // 周五
let state: State
const go = (m: Mutation[]) => { state = mergeChanges(state, applyLocal(state, m)); return m[0].id }
const list = (name: string) => go([create('list', { name, icon: '💼', color: '#5f89fa', sort_order: Object.keys(state.list).length })])
const tag = (name: string) => go([create('tag', { name, color: '#6589ee', sort_order: Object.keys(state.tag).length })])
const done = (title: string, more: Partial<TaskDraft> = {}) => { const id = task(title, more); go(completeTask(state, id)); return id }
const task = (title: string, more: Partial<TaskDraft> = {}) => go(createTask(state, { title, sort_order: Object.keys(state.task).length, ...more }, tz))
async function open(view: ReactNode, scope: string, groupBy: GroupBy = 'list') {
  const repo = memoryRepo(state)
  await activate(repo)
  useApp.setState({ scope: scope as never, prefs: { ...useApp.getState().prefs, groupBy } })
  render(<>{view}<PanelHost /><ToastHost /></>)
  return repo
}
const user = userEvent.setup()
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const panel = () => within(screen.getAllByRole('dialog').at(-1)!)
const column = (name: string) => screen.getByRole('region', { name })
const columns = () => screen.getAllByRole('region').map((c) => [c.getAttribute('aria-label'), [...c.querySelectorAll('.taskrow .rowtitle > .thin')].map((e) => e.textContent)])
function drag(from: Element, to: Element) {
  const store = new Map<string, string>()
  const dataTransfer = { setData: (k: string, v: string) => store.set(k, v), getData: (k: string) => store.get(k) ?? '', types: ['text/plain'] }
  fireEvent.dragStart(from, { dataTransfer })
  fireEvent.dragOver(to, { dataTransfer })
  fireEvent.drop(to, { dataTransfer })
}
/** 除更新时间外，两次之间变了哪些字段。 */
const changed = (a: Task, b: Task) => (Object.keys(b) as (keyof Task)[]).filter((k) => k !== 'updated_at' && JSON.stringify(a[k]) !== JSON.stringify(b[k]))

beforeEach(() => {
  phone.on = false
  state = emptyState()
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-25T08:00:00Z') })
})
afterEach(() => { cleanup(); deactivate(); vi.useRealTimers() })

describe('VIEW-01 看板', () => {
  const card = (id: string) => document.querySelector(`.taskrow[data-id="${id}"]`)!
  test('只含待办，按优先级成列，拖动只改优先级', async () => {
    const work = list('工作项目')
    const [t1] = [tag('产品')]
    const a = task('评审', { priority: 3, list_id: work, tag_ids: [t1], due_date: today, start_time: '10:00', end_time: '11:00', remind_before: 5 })
    task('打扫', { priority: 1 })
    done('已做完', { priority: 1 })
    const repo = await open(<Board />, 'all', 'priority')
    expect(columns()).toEqual([['高优先级', ['评审']], ['低优先级', ['打扫']]])
    const before = repo.state.task[a]
    drag(card(a), column('高优先级'))
    expect(repo.commits).toHaveLength(0)
    drag(card(a), column('低优先级'))
    await waitFor(() => expect(columns()).toEqual([['低优先级', ['评审', '打扫']]]))
    expect(changed(before, repo.state.task[a])).toEqual(['priority'])
    await user.click(button('撤销'))
    await waitFor(() => expect(repo.state.task[a].priority).toBe(3))
  })

  test('多标签归入首个标签，拖动时只替换首个', async () => {
    const [a, b, c] = [tag('产品'), tag('会议'), tag('阅读')]
    const id = task('评审', { tag_ids: [c, b] })
    const other = task('立项', { tag_ids: [a] })
    const repo = await open(<Board />, 'all', 'tag')
    expect(columns()).toEqual([['产品', ['立项']], ['会议', ['评审']]])
    drag(card(id), column('产品'))
    await waitFor(() => expect(columns()).toEqual([['产品', ['评审', '立项']]]))
    expect([...repo.state.task[id].tag_ids].sort()).toEqual([a, c].sort())
    expect(repo.state.task[other].tag_ids).toEqual([a])
  })

  test('按清单、日期拖动只改对应字段，拖到无日期清空排期', async () => {
    const work = list('工作项目')
    const id = task('评审', { due_date: today, start_time: '10:00', end_time: '11:00', remind_before: 0 })
    task('立项', { list_id: work, due_date: '2026-12-28' })
    task('备忘')
    const repo = await open(<Board />, 'all', 'list')
    const first = repo.state.task[id]
    drag(card(id), column('💼 工作项目'))
    await waitFor(() => expect(repo.state.task[id].list_id).toBe(work))
    expect(changed(first, repo.state.task[id])).toEqual(['list_id'])
    act(() => useApp.setState({ prefs: { ...useApp.getState().prefs, groupBy: 'date' } }))
    expect(columns().map((c) => c[0])).toEqual(['今天', '12月28日', '无日期'])
    drag(card(id), column('12月28日'))
    await waitFor(() => expect(repo.state.task[id]).toMatchObject({ due_date: '2026-12-28', start_time: '10:00', end_time: '11:00' }))
    drag(card(id), column('无日期'))
    await waitFor(() => expect(repo.state.task[id]).toMatchObject({ due_date: null, start_time: null, end_time: null, remind_before: null }))
  })

  test('列内新增预填该列字段', async () => {
    task('评审', { priority: 2 })
    const repo = await open(<Board />, 'today', 'priority')
    expect(screen.queryAllByRole('region')).toHaveLength(0)
    act(() => useApp.setState({ scope: 'all' }))
    await user.click(within(column('中优先级')).getAllByRole('button', { name: '添加任务' })[0])
    await user.type(screen.getByPlaceholderText('准备做什么？'), '明天立项{Enter}')
    await waitFor(() => expect(Object.values(repo.state.task).find((t) => t.title === '立项')).toMatchObject({ priority: 2, due_date: '2026-12-26' }))
  })

  test('手机用分组标签切列，滑动后标签跟随', async () => {
    phone.on = true
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(340)
    task('评审', { priority: 3 })
    task('打扫', { priority: 1 })
    const repo = await open(<Board />, 'all', 'priority')
    const tabs = () => screen.getAllByRole('tab').map((t) => [t.textContent, t.getAttribute('aria-selected')])
    expect(tabs()).toEqual([['高优先级 1', 'true'], ['低优先级 1', 'false']])
    await user.click(screen.getByRole('tab', { name: /低优先级/ }))
    expect(tabs()[1][1]).toBe('true')
    const board = document.querySelector('.board')!
    board.scrollLeft = 0
    fireEvent.scroll(board)
    expect(tabs()[0][1]).toBe('true')
    expect(repo.commits).toHaveLength(0)
  })
})

describe('V01 时间线', () => {
  const heads = () => screen.getAllByRole('columnheader').map((e) => e.textContent)
  test('连续 7 天，前后翻 7 天，点今天回到本周期', async () => {
    const work = list('工作项目')
    task('评审', { list_id: work, due_date: today })
    await open(<Timeline />, `list:${work}`)
    const now = heads()
    expect(now).toEqual(['周五　25', '周六　26', '周日　27', '周一　28', '周二　29', '周三　30', '周四　31'])
    await user.click(button('下一周'))
    expect(screen.getByText('1月1日 – 1月7日')).toBeTruthy()
    await user.click(button('今天'))
    await user.click(button('上一周'))
    expect(heads()[0]).toBe('周五　18')
    await user.click(button('今天'))
    expect(heads()).toEqual(now)
  })

  test('点格子或拖动只改日期，点表头带日期新增', async () => {
    const work = list('工作项目')
    const id = task('评审', { list_id: work, due_date: today, start_time: '10:00', end_time: '11:00', priority: 2 })
    task('别的清单', { due_date: today })
    const repo = await open(<Timeline />, `list:${work}`)
    expect(screen.queryByText('别的清单')).toBeNull()
    const before = repo.state.task[id]
    await user.click(button('把「评审」改到 12月28日'))
    await waitFor(() => expect(repo.state.task[id].due_date).toBe('2026-12-28'))
    expect(changed(before, repo.state.task[id])).toEqual(['due_date', 'reschedule_count'])
    drag(screen.getByTitle('评审'), button('把「评审」改到 12月30日'))
    await waitFor(() => expect(repo.state.task[id]).toMatchObject({ due_date: '2026-12-30', start_time: '10:00', end_time: '11:00' }))
    await user.click(screen.getByTitle('评审'))
    expect(useApp.getState().selectedId).toBe(id)
    await user.click(screen.getByRole('button', { name: '在 12月27日添加任务' }))
    await user.type(screen.getByPlaceholderText('准备做什么？'), '立项{Enter}')
    await waitFor(() => expect(Object.values(repo.state.task).find((t) => t.title === '立项')).toMatchObject({ list_id: work, due_date: '2026-12-27' }))
  })
})

test('VIEW-02 推荐分四组且不重复，加入今天只改原任务日期', async () => {
  const old = (id: string, days: number) => {
    state = mergeChanges(state, [{ entity: 'task', id, deleted: false, data: { ...state.task[id], created_at: `${addDays(today, -days)}T00:00:00.000Z` } }])
    return id
  }
  const moved = old(task('改了两次', { due_date: addDays(today, 1) }), 9)
  for (const n of [2, 1]) go(updateTask(state, moved, { due_date: addDays(today, n) }))
  old(task('后天的事', { due_date: addDays(today, 2) }), 9)
  old(task('放了很久'), 8)
  const fresh = task('刚记下', { priority: 2 })
  task('今天的事', { due_date: today })
  task('每天的事', { due_date: addDays(today, 1), repeat: 'daily' })
  done('做完的')
  const thrown = task('扔掉的')
  go(trashTask(state, thrown))
  const repo = await open(<button onClick={(e) => openSuggestions(e.currentTarget)}>灯泡</button>, 'today')
  await user.click(button('灯泡'))
  const groups = () => [...document.querySelectorAll('.recommended section')].map((s) => [s.querySelector('h3')!.textContent, [...s.querySelectorAll('.rec span')].map((e) => e.firstChild!.textContent)])
  expect(groups()).toEqual([['最近添加', ['刚记下']], ['多次修改时间', ['改了两次']], ['长期未完成', ['放了很久']], ['即将到来', ['后天的事']]])
  const before = repo.state.task[fresh]
  await user.click(button('把「刚记下」加入今天'))
  await waitFor(() => expect(groups()).toHaveLength(3))
  expect(changed(before, repo.state.task[fresh])).toEqual(['due_date'])
  expect(repo.state.task[fresh].due_date).toBe(today)
  expect(Object.keys(repo.state.task)).toHaveLength(8)
})

test('VIEW-02 手机可查看今日计划', async () => {
  phone.on = true
  task('今天的事', { due_date: today, start_time: '18:00' })
  task('昨天没做完', { due_date: addDays(today, -1) })
  task('明天的事', { due_date: addDays(today, 1) })
  await open(<button onClick={(e) => openSuggestions(e.currentTarget)}>灯泡</button>, 'today')
  await user.click(button('灯泡'))
  await user.click(button('今日计划'))
  const plan = panel()
  expect(plan.getByText('今天的事')).toBeTruthy()
  expect(plan.getByText('昨天没做完')).toBeTruthy()
  expect(plan.queryByText('明天的事')).toBeNull()
})

test('LIST-02 组合条件保存为过滤器，可编辑和删除', async () => {
  const work = list('工作项目')
  const a = tag('产品')
  const repo = await open(null, 'today')
  act(() => openFilterForm())
  await user.type(panel().getByLabelText('名称'), '重要的工作')
  await user.selectOptions(panel().getByLabelText('清单'), '工作项目')
  await user.selectOptions(panel().getByLabelText('优先级'), '高优先级')
  await user.selectOptions(panel().getByLabelText('标签'), '产品')
  await user.selectOptions(panel().getByLabelText('日期'), '今天')
  await user.click(panel().getByRole('button', { name: '保存' }))
  await waitFor(() => expect(Object.values(repo.state.filter)).toHaveLength(1))
  const [f] = Object.values(repo.state.filter)
  expect(f).toMatchObject({ name: '重要的工作', criteria: { list_id: work, tag_id: a, priority: 3, date: 'today' } })
  expect(useApp.getState().scope).toBe(`filter:${f.id}`)
  expect(screen.queryByRole('dialog')).toBeNull()

  act(() => openFilterForm(f.id))
  expect(panel().getByLabelText<HTMLInputElement>('名称').value).toBe('重要的工作')
  await user.selectOptions(panel().getByLabelText('清单'), '收集箱')
  await user.selectOptions(panel().getByLabelText('优先级'), '无优先级')
  await user.selectOptions(panel().getByLabelText('标签'), '全部')
  await user.selectOptions(panel().getByLabelText('日期'), '明天')
  repo.failNext = true
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await user.click(panel().getByRole('button', { name: '保存' }))
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain('保存失败'))
  await user.click(panel().getByRole('button', { name: '保存' }))
  await waitFor(() => expect(repo.state.filter[f.id].criteria).toEqual({ list_id: 'inbox', tag_id: null, priority: 0, date: 'tomorrow' }))

  act(() => openFilterForm(f.id))
  await user.click(panel().getByRole('button', { name: '删除' }))
  await waitFor(() => expect(Object.values(repo.state.filter)).toHaveLength(0))
  await user.click(button('撤销'))
  await waitFor(() => expect(repo.state.filter[f.id].name).toBe('重要的工作'))
})

test('过滤器名称为空不能保存', async () => {
  const repo = await open(null, 'today')
  act(() => openFilterForm())
  await user.type(panel().getByLabelText('名称'), '  ')
  await user.click(panel().getByRole('button', { name: '保存' }))
  expect(repo.commits).toHaveLength(0)
  expect(screen.getByRole('dialog')).toBeTruthy()
})
