// @vitest-environment jsdom
import { addDays, applyLocal, completeTask, create, createSubtask, createTask, emptyState, localNow, mergeChanges } from '@tempolist/domain'
import type { Change, Mutation, State, Task, TaskDraft } from '@tempolist/domain'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

// jsdom 没有的浏览器能力。必须先于界面模块执行。
const screenSize = vi.hoisted(() => {
  const size = { width: 1280, listeners: new Set<() => void>() }
  window.matchMedia = ((query: string) => ({
    get matches() {
      const max = /max-width:\s*(\d+)/.exec(query), min = /min-width:\s*(\d+)/.exec(query)
      return !!(max || min) && (!max || size.width <= +max[1]) && (!min || size.width >= +min[1])
    },
    addEventListener: (_: string, cb: () => void) => size.listeners.add(cb),
    removeEventListener: (_: string, cb: () => void) => size.listeners.delete(cb),
  })) as unknown as typeof window.matchMedia
  Element.prototype.scrollIntoView = (() => Promise.resolve()) as unknown as Element['scrollIntoView'] // 新版 Chrome 返回 Promise
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  return size
})
const { Workspace } = await import('../src/App')
const { memoryRepo } = await import('../src/dev')
const { activate, deactivate, useApp } = await import('../src/store')

const tz = 'Asia/Shanghai'
const today = localNow(tz).day
const resize = (width: number) => act(() => { screenSize.width = width; screenSize.listeners.forEach((l) => l()) })

function build() {
  let state: State = emptyState()
  const go = (m: Mutation[]) => { state = mergeChanges(state, applyLocal(state, m)); return m[0].id }
  return {
    get state() { return state },
    go,
    list: (name: string) => go([create('list', { name, icon: '💼', color: '#5f89fa', sort_order: Object.keys(state.list).length })]),
    tag: (name: string) => go([create('tag', { name, color: '#6589ee', sort_order: Object.keys(state.tag).length })]),
    // 逐项靠后排，列表顺序与书写顺序一致。
    task: (title: string, more: Partial<TaskDraft> = {}) =>
      go(createTask(state, { title, due_date: today, sort_order: Object.keys(state.task).length, ...more }, tz)),
  }
}
async function open(state: State) {
  const repo = memoryRepo(state)
  await activate(repo)
  useApp.setState({ prefs: { ...useApp.getState().prefs, groupBy: 'none' } })
  render(<Workspace />)
  return repo
}

const user = userEvent.setup()
const sidebar = () => within(screen.getByRole('complementary', { name: '清单栏' }))
const goTo = async (name: string) => {
  const match = { name: new RegExp(`^${name}`) }
  const entry = sidebar().queryByRole('button', match)
  if (entry) return user.click(entry)
  await user.click(sidebar().getByRole('button', { name: '标签与筛选' }))
  await user.click(within(screen.getByRole('dialog')).getByRole('button', match))
}
const list = () => within(document.querySelector<HTMLElement>('.taskscroll')!)
const row = (title: string) => list().getByText(title).closest<HTMLElement>('.taskrow')!
const rows = () => [...document.querySelectorAll('.taskscroll .taskrow .rowtitle .thin')].map((e) => e.textContent)
const titleBox = () => screen.getByPlaceholderText<HTMLTextAreaElement>('任务名称')
const noteBox = () => screen.getByPlaceholderText<HTMLTextAreaElement>('描述')
const toast = () => document.querySelector<HTMLElement>('#notify')! // 进度滑块的 output 也是 status 角色
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const menu = async (title: string, item: string) => {
  fireEvent.contextMenu(row(title), { clientX: 300, clientY: 200 })
  await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: item }))
}
const rename = async (text: string) => { await user.clear(titleBox()); await user.type(titleBox(), text) }


beforeEach(() => { screenSize.width = 1280 })
afterEach(() => { cleanup(); deactivate(); screenSize.listeners.clear(); vi.useRealTimers() })

test('W01 切换任务时把描述写回原任务，窄窗关闭详情后列表可用，勾选不打开详情', async () => {
  const w = build()
  const a = w.task('任务 A', { description: 'A 的描述' })
  const b = w.task('任务 B')
  const repo = await open(w.state)
  const before = repo.state.task[a]

  await user.click(row('任务 A'))
  expect(noteBox().value).toBe('A 的描述')
  await user.click(row('任务 B'))
  await user.type(noteBox(), '只属于 B')
  await user.click(row('任务 A')) // 不等自动保存
  expect(noteBox().value).toBe('A 的描述')
  await waitFor(() => expect(repo.state.task[b].description).toBe('只属于 B'))
  expect(repo.state.task[a]).toEqual(before)

  resize(960)
  await user.click(row('任务 B'))
  expect(noteBox().value).toBe('只属于 B')
  await user.click(button('关闭详情'))
  expect(screen.queryByPlaceholderText('任务名称')).toBeNull()
  await user.click(button('完成 任务 A'))
  await waitFor(() => expect(repo.state.task[a].status).toBe('done'))
  expect(screen.queryByPlaceholderText('任务名称')).toBeNull()
})

test('键盘直接换任务时，未保存的输入也只写回原任务', async () => {
  const w = build()
  const a = w.task('任务 A')
  const b = w.task('任务 B')
  const repo = await open(w.state)
  await user.click(row('任务 A'))
  await rename('改过的 A')
  act(() => useApp.setState({ selectedId: b })) // 不经过失焦
  await waitFor(() => expect(repo.state.task[a].title).toBe('改过的 A'))
  expect(titleBox().value).toBe('任务 B')
  expect(repo.state.task[b].title).toBe('任务 B')
})

test('UI-01 N、方向键、? 与 Esc，选词回车不提交，逐层关闭并恢复焦点', async () => {
  const w = build()
  const a = w.task('任务 A')
  w.task('任务 B')
  const repo = await open(w.state)

  await user.keyboard('{ArrowDown}')
  expect(titleBox().value).toBe('任务 A')
  await user.keyboard('{ArrowDown}')
  expect(titleBox().value).toBe('任务 B')
  await user.keyboard('{ArrowUp}')
  expect(titleBox().value).toBe('任务 A')

  await user.click(button('添加检查事项'))
  const input = screen.getByPlaceholderText('添加检查事项')
  expect(document.activeElement).toBe(input)
  fireEvent.compositionStart(input)
  fireEvent.change(input, { target: { value: 'n第一步' } })
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
  expect(Object.keys(repo.state.checklist)).toHaveLength(0)
  fireEvent.compositionEnd(input)
  fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(Object.values(repo.state.checklist).map((c) => c.title)).toEqual(['n第一步']))
  expect(screen.queryByRole('dialog')).toBeNull() // 输入框内的 N 不触发新建

  row('任务 A').focus()
  await user.keyboard('?')
  expect((await screen.findByRole('dialog')).textContent).toContain('快捷键')
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(titleBox().value).toBe('任务 A')
  expect(document.activeElement).toBe(row('任务 A'))
  await user.keyboard('n')
  expect(await screen.findByPlaceholderText('准备做什么？')).toBeTruthy()
  await user.keyboard('{Escape}')
  expect(titleBox().value).toBe('任务 A')
  expect(document.activeElement).toBe(row('任务 A'))
  await user.keyboard('{Escape}')
  expect(screen.queryByPlaceholderText('任务名称')).toBeNull()
  expect(repo.state.task[a].title).toBe('任务 A')
})

const swipe = (el: HTMLElement, dx: number, dy = 0) => {
  fireEvent.pointerDown(el, { clientX: 200, clientY: 200, pointerId: 1 })
  for (const p of [0.3, 0.7, 1]) fireEvent.pointerMove(el, { clientX: 200 + dx * p, clientY: 200 + dy * p, pointerId: 1 })
  fireEvent.pointerUp(el, { clientX: 200 + dx, clientY: 200 + dy, pointerId: 1 })
  fireEvent.click(el)
}
async function longPress(el: HTMLElement) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  fireEvent.pointerDown(el, { clientX: 200, clientY: 200, pointerId: 1 })
  act(() => { vi.advanceTimersByTime(600) })
  vi.useRealTimers()
  fireEvent.pointerUp(el, { clientX: 200, clientY: 200, pointerId: 1 })
  fireEvent.click(el)
}

test('UI-02 手机抽屉、滑动与长按多选都不改任务', async () => {
  const w = build()
  const work = w.list('工作项目')
  w.task('任务 A')
  w.task('任务 B', { list_id: work })
  const repo = await open(w.state)
  resize(390)
  const actions = (title: string) => within(row(title).closest<HTMLElement>('.swipe')!)

  swipe(row('任务 A'), 90)
  expect(actions('任务 A').getByRole('button', { name: '置顶' })).toBeTruthy()
  expect(actions('任务 A').getByRole('button', { name: '完成' })).toBeTruthy()
  expect(actions('任务 A').queryByRole('button', { name: '删除' })).toBeNull()
  swipe(row('任务 B'), -120)
  for (const name of ['移动', '删除', '日期']) expect(actions('任务 B').getByRole('button', { name })).toBeTruthy()
  expect(actions('任务 A').queryByRole('button', { name: '置顶' })).toBeNull() // 只留一行展开
  swipe(row('任务 A'), 12, 160)
  expect(actions('任务 A').queryByRole('button', { name: '置顶' })).toBeNull()
  expect(screen.queryByText(/^选中/)).toBeNull()

  await longPress(row('任务 A'))
  expect(screen.getByText('选中 1 项')).toBeTruthy()
  await user.click(row('任务 B'))
  expect(screen.getByText('选中 2 项')).toBeTruthy()
  await user.click(button('完成选择'))
  expect(screen.queryByText(/^选中/)).toBeNull()

  await user.click(button('切换清单栏'))
  await goTo('工作项目')
  expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('工作项目')
  expect(screen.queryByRole('complementary')).toBeNull()
  expect(rows()).toEqual(['任务 B'])
  expect(repo.commits).toHaveLength(0)

  swipe(row('任务 B'), 90)
  await user.click(actions('任务 B').getByRole('button', { name: '置顶' }))
  await waitFor(() => expect(Object.values(repo.state.task).find((t) => t.title === '任务 B')!.is_pinned).toBe(true))
})

test('L01 同一任务在各入口一致，移除一个标签不影响另一个', async () => {
  const w = build()
  const work = w.list('工作项目')
  const [t1, t2] = [w.tag('产品'), w.tag('会议')]
  const id = w.task('交付报告', { list_id: work, tag_ids: [t1, t2] })
  const repo = await open(w.state)
  await goTo('产品')
  await user.click(row('交付报告'))
  await rename('交付报告终稿')
  for (const entry of ['今天', '会议', '工作项目']) {
    await goTo(entry)
    expect((await list().findByText('交付报告终稿')).closest('.taskrow')!.getAttribute('data-id')).toBe(id)
  }
  await menu('交付报告终稿', '标签')
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '产品' }))
  await user.keyboard('{Escape}')
  await waitFor(() => expect(repo.state.task[id].tag_ids).toEqual([t2]))
  await goTo('产品')
  expect(rows()).toEqual([])
  await goTo('会议')
  expect(rows()).toHaveLength(1)
  expect(Object.keys(repo.state.task)).toEqual([id])
})

test('T01 批量移入垃圾桶一次撤销，恢复沿用原状态', async () => {
  const w = build()
  const [a, b] = [w.task('任务 A'), w.task('任务 B')]
  const c = w.task('任务 C')
  w.go(completeTask(w.state, c))
  const repo = await open(w.state)
  const third = repo.state.task[c]

  await user.keyboard('{Control>}')
  await user.click(row('任务 A'))
  await user.click(row('任务 B'))
  await user.keyboard('{/Control}')
  expect(screen.getByText('已选 2 项')).toBeTruthy()
  await user.click(button('移到垃圾桶'))
  await waitFor(() => expect(toast().textContent).toContain('2 项'))
  expect(rows()).toEqual([])
  expect(repo.state.task[a].deleted_at && repo.state.task[b].deleted_at).toBeTruthy()
  await user.click(button('撤销'))
  await waitFor(() => expect(rows()).toEqual(['任务 A', '任务 B']))
  expect(repo.state.task[c]).toEqual(third)

  await goTo('已完成')
  await menu('任务 C', '删除')
  await goTo('垃圾桶')
  await user.click(await list().findByText('任务 C'))
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '恢复任务' }))
  await waitFor(() => expect(repo.state.task[c]).toMatchObject({ status: 'done', deleted_at: null }))
})

test('TASK-01 描述、评论、置顶、移动、副本、放弃与重开互不影响', async () => {
  const w = build()
  const work = w.list('工作项目')
  const tag = w.tag('产品')
  const id = w.task('评审', { start_time: '14:00', end_time: '15:00', remind_before: 0, tag_ids: [tag], checklist: ['一', '二'] })
  const child = w.go(createSubtask(w.state, id, '准备材料', tz))
  const repo = await open(w.state)
  const at = () => repo.state.task[id]
  const kept = { start_time: '14:00', end_time: '15:00', remind_before: 0, tag_ids: [tag], due_date: today }

  await user.click(row('评审'))
  await user.type(noteBox(), '带上数据')
  await user.click(button('评论'))
  await user.type(screen.getByPlaceholderText('写下评论'), '先看结论{Enter}')
  expect(await screen.findByText('先看结论')).toBeTruthy()
  await waitFor(() => expect(at()).toMatchObject({ ...kept, description: '带上数据' }))
  await menu('评审', '置顶')
  await screen.findByText('已置顶', { selector: 'b' })
  await menu('评审', '移动到')
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: /工作项目/ }))
  await waitFor(() => expect(at()).toMatchObject({ ...kept, list_id: work, is_pinned: true }))

  await menu('评审', '创建副本')
  await user.click(await list().findByText('评审（副本）'))
  await rename('另一场评审')
  await waitFor(() => expect(Object.values(repo.state.task).some((t) => t.title === '另一场评审' && t.id !== id)).toBe(true))
  expect(at().title).toBe('评审')

  await user.click(within(row('准备材料')).getByRole('button', { name: /^完成/ }))
  await waitFor(() => expect(repo.state.task[child].status).toBe('done'))
  expect(within(row('评审')).getByText('0/2')).toBeTruthy()

  await menu('评审', '放弃')
  await waitFor(() => expect(rows()).not.toContain('评审'))
  await goTo('已放弃')
  await menu('评审', '重新开始')
  await waitFor(() => expect(at()).toMatchObject({ ...kept, status: 'todo', list_id: work, is_pinned: true, description: '带上数据' }))
  await goTo('工作项目')
  expect(rows()).toContain('评审')
})

test('TASK-02 桌面多选改期、移动、完成，撤销只回退可安全恢复的字段', async () => {
  const w = build()
  const work = w.list('工作项目')
  const ids = ['一', '二', '三', '四'].map((t) => w.task(`任务${t}`, { due_date: addDays(today, 1) }))
  const repo = await open(w.state)
  const at = (i: number): Task => repo.state.task[ids[i]]
  await goTo('明天')

  await user.keyboard('{Meta>}')
  await user.click(row('任务一'))
  await user.keyboard('{/Meta}{Shift>}')
  await user.click(row('任务三'))
  await user.keyboard('{/Shift}')
  expect(screen.getByText('已选 3 项')).toBeTruthy()
  await user.click(button('改到今天'))
  await waitFor(() => expect(toast().textContent).toContain('3 项'))
  expect(rows()).toEqual(['任务四'])
  expect(repo.commits).toHaveLength(1)

  // 他端把第二项又改到后天，撤销不能覆盖它。
  const later: Change = { entity: 'task', id: ids[1], deleted: false, data: { ...at(1), due_date: addDays(today, 2) } }
  act(() => repo.push([later]))
  await user.click(button('撤销'))
  await waitFor(() => expect(at(0).due_date).toBe(addDays(today, 1)))
  expect([at(1).due_date, at(2).due_date]).toEqual([addDays(today, 2), addDays(today, 1)])

  await user.keyboard('{Control>}')
  await user.click(row('任务一'))
  await user.click(row('任务四'))
  await user.keyboard('{/Control}')
  await user.click(button('移动'))
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: /工作项目/ }))
  await waitFor(() => expect([at(0).list_id, at(2).list_id, at(3).list_id]).toEqual([work, null, work]))

  resize(390)
  await longPress(row('任务三'))
  await user.click(row('任务四'))
  await user.click(button('完成'))
  await waitFor(() => expect(toast().textContent).toContain('2 项'))
  expect([at(0).status, at(2).status, at(3).status]).toEqual(['todo', 'done', 'done'])
})

test('TASK-03 只有垃圾桶能彻底删除，先取消再确认', async () => {
  const w = build()
  const id = w.task('任务 A')
  const repo = await open(w.state)
  fireEvent.contextMenu(row('任务 A'), { clientX: 1, clientY: 1 })
  expect(within(screen.getByRole('dialog')).queryByRole('button', { name: '彻底删除' })).toBeNull()
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' }))
  await waitFor(() => expect(rows()).toEqual([]))
  await goTo('垃圾桶')
  await menu('任务 A', '彻底删除')
  expect(screen.getByRole('dialog').textContent).toContain('无法撤销')
  await user.click(button('取消'))
  expect(repo.state.task[id]).toBeTruthy()
  await menu('任务 A', '彻底删除')
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '彻底删除' }))
  await waitFor(() => expect(repo.state.task[id]).toBeUndefined())
  expect(rows()).toEqual([])
})

test('D01 检查项决定进度，无检查项时滑块到 100% 完成', async () => {
  const w = build()
  const a = w.task('任务 A', { checklist: ['第一步', '第二步'] })
  const b = w.task('任务 B')
  const repo = await open(w.state)
  await user.click(row('任务 A'))
  expect(screen.queryByRole('slider')).toBeNull()
  await user.click(button('勾选 第一步'))
  await waitFor(() => expect(within(row('任务 A')).getByText('1/2')).toBeTruthy())
  await user.click(button('勾选 第二步'))
  await waitFor(() => expect(repo.state.task[a].status).toBe('done'))
  await user.click(button('取消勾选 第一步'))
  await waitFor(() => expect(repo.state.task[a].status).toBe('todo'))
  expect(within(row('任务 A')).getByText('1/2')).toBeTruthy()

  await user.click(row('任务 B'))
  fireEvent.change(screen.getByRole('slider'), { target: { value: '55' } })
  await waitFor(() => expect(repo.state.task[b]).toMatchObject({ progress: 55, status: 'todo' }))
  fireEvent.change(screen.getByRole('slider'), { target: { value: '100' } })
  await waitFor(() => expect(repo.state.task[b]).toMatchObject({ progress: 100, status: 'done' }))
})

test('任务时区与当前时区不同时，详情标明是哪里的时刻', async () => {
  const w = build()
  const away = w.task('越洋会议', { start_time: '10:00' })
  w.task('本地会议', { start_time: '11:00' })
  w.state.task[away].timezone = 'America/New_York'
  await open(w.state)
  await user.click(row('越洋会议'))
  expect(button(/10:00（纽约时间）/)).toBeTruthy()
  await user.click(row('本地会议'))
  expect(screen.queryByText(/时间）/)).toBeNull()
})

test('D02 子任务继承清单和日期，超过五级时拒绝，可回到父项', async () => {
  const w = build()
  const work = w.list('工作项目')
  const root = w.task('第一级', { list_id: work, due_date: addDays(today, 3) })
  let at = root
  for (const t of ['第二级', '第三级', '第四级']) at = w.go(createSubtask(w.state, at, t, tz))
  const repo = await open(w.state)
  await goTo('工作项目')
  await user.click(row('第四级'))
  await user.click(button('添加子任务'))
  await user.type(await screen.findByPlaceholderText('准备做什么？'), '第五级{Enter}')
  await waitFor(() => expect(Object.values(repo.state.task).find((t) => t.title === '第五级'))
    .toMatchObject({ parent_id: at, list_id: work, due_date: addDays(today, 3) }))
  await user.click(row('第五级'))
  await user.click(button('添加子任务'))
  await waitFor(() => expect(toast().textContent).toContain('最多五级'))
  expect(Object.keys(repo.state.task)).toHaveLength(5)
  await user.click(button(/^父任务 第四级/))
  expect(titleBox().value).toBe('第四级')
})

test('LOC-03 保存失败保留文本，恢复后只写一次', async () => {
  const w = build()
  const id = w.task('任务 A')
  const other = w.task('任务 B')
  const repo = await open(w.state)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await user.click(row('任务 A'))

  repo.failNext = true
  await user.click(button('添加检查事项'))
  await user.type(screen.getByPlaceholderText('添加检查事项'), '第一步{Enter}')
  await waitFor(() => expect(toast().textContent).toContain('保存失败'))
  expect(screen.getByPlaceholderText<HTMLInputElement>('添加检查事项').value).toBe('第一步')
  expect(repo.commits).toHaveLength(0)
  await user.type(screen.getByPlaceholderText('添加检查事项'), '{Enter}')
  await waitFor(() => expect(Object.values(repo.state.checklist)).toHaveLength(1))

  repo.failNext = true
  await user.type(noteBox(), '很长的描述')
  await user.click(row('任务 B')) // 切走时保存失败
  await waitFor(() => expect(toast().textContent).toContain('保存失败'))
  expect(repo.state.task[id].description).toBe('')
  expect(noteBox().value).toBe('')
  await user.click(row('任务 A'))
  expect(noteBox().value).toBe('很长的描述')
  await waitFor(() => expect(repo.state.task[id].description).toBe('很长的描述'))
  expect(repo.state.task[other].description).toBe('')
  expect(Object.values(repo.state.checklist)).toHaveLength(1)
})

test('输入后立刻关闭或切走页面，停顿前的文字也会落盘', async () => {
  const w = build()
  const id = w.task('任务 A')
  const repo = await open(w.state)
  await user.click(row('任务 A'))
  await user.type(noteBox(), '刚打的字')
  expect(repo.state.task[id].description).toBe('')
  window.dispatchEvent(new Event('pagehide'))
  await act(async () => {})
  expect(repo.state.task[id].description).toBe('刚打的字')
})

test('输入期间到达的他端改动不覆盖草稿，不同字段都保留', async () => {
  const w = build()
  const id = w.task('任务 A')
  const repo = await open(w.state)
  await user.click(row('任务 A'))
  await user.click(titleBox())
  await user.type(titleBox(), '，草稿')
  titleBox().setSelectionRange(2, 2)
  act(() => repo.push([{ entity: 'task', id, deleted: false, data: { ...repo.state.task[id], title: '他端标题', priority: 3, version: 7 } }]))
  expect(titleBox().value).toBe('任务 A，草稿')
  expect(titleBox().selectionStart).toBe(2)
  await waitFor(() => expect(repo.state.task[id]).toMatchObject({ title: '任务 A，草稿', priority: 3 }))
  // 基准仍是开始输入时的版本，服务端据此能发现同字段冲突，不会静默覆盖。
  expect(repo.commits.at(-1)![0]).toMatchObject({ base_version: 0, base: { title: '任务 A' } })
})

test('新建、改名和删除清单，任务移回收集箱并可撤销', async () => {
  const w = build()
  const work = w.list('工作项目')
  const id = w.task('任务 A', { list_id: work })
  const repo = await open(w.state)
  await user.click(sidebar().getAllByRole('button', { name: '添加清单' })[0])
  await user.type(screen.getByPlaceholderText('清单名称'), '读书{Enter}')
  await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('读书'))

  await goTo('工作项目')
  await user.click(button('更多选项'))
  await user.click(button('编辑清单'))
  await user.clear(screen.getByPlaceholderText('清单名称'))
  await user.type(screen.getByPlaceholderText('清单名称'), '本职工作{Enter}')
  await waitFor(() => expect(repo.state.list[work].name).toBe('本职工作'))
  expect(repo.state.task[id].list_id).toBe(work)

  await user.click(button('更多选项'))
  await user.click(button('编辑清单'))
  await user.click(button('删除清单'))
  expect(screen.getAllByRole('dialog').at(-1)!.textContent).toMatch(/1 项任务.*收集箱/)
  await user.click(within(screen.getAllByRole('dialog').at(-1)!).getByRole('button', { name: '删除' }))
  await waitFor(() => expect(repo.state.list[work]).toBeUndefined())
  expect(repo.state.task[id].list_id).toBeNull()
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('收集箱')
  await user.click(button('撤销'))
  await waitFor(() => expect(repo.state.task[id].list_id).toBe(work))
})

test('时间线只在自建清单出现，视图按清单记住', async () => {
  const w = build()
  const work = w.list('工作项目')
  w.task('任务 A', { list_id: work })
  await open(w.state)
  await user.click(button('更多选项'))
  expect(screen.queryByRole('button', { name: '时间线' })).toBeNull()
  await user.keyboard('{Escape}')
  await goTo('工作项目')
  await user.click(button('更多选项'))
  expect(button('时间线')).toBeTruthy()
  await user.click(button('看板'))
  await waitFor(() => expect(document.querySelector('.board .taskrow')).toBeTruthy())
  await goTo('今天')
  expect(rows()).toEqual(['任务 A'])
  await goTo('工作项目')
  await waitFor(() => expect(document.querySelector('.board .taskrow')).toBeTruthy())
})

test('拖到侧栏清单、日期入口只改对应字段', async () => {
  const w = build()
  const work = w.list('工作项目')
  const id = w.task('任务 A', { start_time: '09:00' })
  const repo = await open(w.state)
  const store = new Map<string, string>()
  const dataTransfer = { setData: (k: string, v: string) => store.set(k, v), getData: (k: string) => store.get(k) ?? '', types: ['text/plain'] }
  const drop = (name: string) => {
    fireEvent.dragStart(row('任务 A'), { dataTransfer })
    const to = sidebar().getByRole('button', { name: new RegExp(`^${name}`) })
    fireEvent.dragOver(to, { dataTransfer })
    fireEvent.drop(to, { dataTransfer })
  }
  drop('工作项目')
  await waitFor(() => expect(repo.state.task[id]).toMatchObject({ list_id: work, due_date: today, start_time: '09:00' }))
  drop('明天')
  await waitFor(() => expect(repo.state.task[id]).toMatchObject({ list_id: work, due_date: addDays(today, 1), start_time: '09:00' }))
})

test('一万条任务只渲染可见行，滚动不丢键盘焦点', async () => {
  const w = build()
  const state = w.state
  for (let i = 0; i < 10_000; i++) {
    const [m] = createTask(emptyState(), { title: `任务 ${i}`, due_date: today, sort_order: i }, tz)
    state.task[m.id] = { ...m.changes, id: m.id, version: 0 } as Task
  }
  const repo = await open(state)
  const count = () => document.querySelectorAll('.taskrow').length
  expect(count()).toBeGreaterThan(10)
  expect(count()).toBeLessThan(80)
  expect(sidebar().getByRole('button', { name: /^今天/ }).textContent).toContain('10000')

  button('完成 任务 1').focus()
  const scroller = document.querySelector('.taskscroll')!
  scroller.scrollTop = 200_000
  fireEvent.scroll(scroller)
  await waitFor(() => expect(rows()).not.toContain('任务 5'))
  expect(count()).toBeLessThan(80)
  expect(document.activeElement).toBe(button('完成 任务 1'))
  await user.keyboard('{Enter}')
  await waitFor(() => expect(Object.values(repo.state.task).find((t) => t.title === '任务 1')!.status).toBe('done'))
  await waitFor(() => expect(sidebar().getByRole('button', { name: /^今天/ }).textContent).toContain('9999'))
})

test('详情预告唯一检查项的完成和重开联动，两次操作均可撤销', async () => {
  const w = build()
  const id = w.task('评审', { checklist: ['确认'] })
  const repo = await open(w.state)
  await user.click(row('评审'))
  expect(screen.getByText('全部勾选会自动完成任务。')).toBeTruthy()
  await user.click(button('勾选 确认'))
  await waitFor(() => expect(repo.state.task[id].status).toBe('done'))
  expect(screen.getByText('取消勾选会重新开启任务。')).toBeTruthy()
  await user.click(button('撤销'))
  await waitFor(() => expect(repo.state.task[id].status).toBe('todo'))
  await user.click(button('勾选 确认'))
  await user.click(button('取消勾选 确认'))
  await waitFor(() => expect(repo.state.task[id].status).toBe('todo'))
  await user.click(button('撤销'))
  await waitFor(() => expect(repo.state.task[id].status).toBe('done'))
  expect(button('取消勾选 确认')).toBeTruthy()
})

test('详情明确子任务独立，完成唯一子任务后父任务仍待办', async () => {
  const w = build()
  const id = w.task('评审')
  const child = w.go(createSubtask(w.state, id, '材料', tz))
  const repo = await open(w.state)
  await user.click(row('评审'))
  expect(screen.getByText('子任务独立完成，不影响父任务。')).toBeTruthy()
  const detail = within(screen.getByRole('region', { name: '任务详情' }))
  await user.click(detail.getByRole('button', { name: '完成 材料' }))
  await waitFor(() => expect(repo.state.task[child].status).toBe('done'))
  expect(repo.state.task[id].status).toBe('todo')
})

test('检查项完成每日重复任务后撤销，收回未改动的下一次任务', async () => {
  const w = build()
  const id = w.task('日检', { checklist: ['登记'], repeat: 'daily' })
  const repo = await open(w.state)
  await user.click(row('日检'))
  expect(screen.getByText('全部勾选会完成本次任务并生成下一次待办。')).toBeTruthy()
  await user.click(button('勾选 登记'))
  await waitFor(() => expect(Object.values(repo.state.task).find(t => t.prev_id === id))
    .toMatchObject({ due_date: addDays(today, 1), status: 'todo' }))
  await user.click(button('撤销'))
  await waitFor(() => expect(repo.state.task[id].status).toBe('todo'))
  expect(Object.keys(repo.state.task)).toEqual([id])
  expect(button('勾选 登记')).toBeTruthy()
})

test('图片配额不足时提示联系管理员，保留重试入口', async () => {
  const sync = await import('@tempolist/sync')
  const upload = vi.spyOn(sync, 'imageRequest').mockRejectedValue(new sync.ApiError(409, 'image_quota', 'quota'))
  try {
    const w = build()
    w.task('图片已满')
    const repo = await open(w.state)
    act(() => useApp.setState({ info: { ...repo.info, kind: 'account', token: 'test', server_url: 'https://example.test' } }))
    await user.click(row('图片已满'))
    fireEvent.paste(noteBox(), { clipboardData: { files: [new File(['abc'], 'image.png', { type: 'image/png' })] } })
    await screen.findByText(/图片存储空间不足，请联系管理员/)
    expect(button('重试')).toBeTruthy()
  } finally {
    upload.mockRestore()
  }
})

test('描述粘贴本地图片，重开详情保留，移除后能撤销', async () => {
  const w = build()
  const id = w.task('带图片的任务')
  const repo = await open(w.state)
  await user.click(row('带图片的任务'))
  const png = new File(['abc'], 'image.png', { type: 'image/png' })
  fireEvent.paste(noteBox(), { clipboardData: { files: [png] } })
  await screen.findByAltText('预览描述图片')
  const [ref] = (await repo.load()).task[id].images!
  expect(ref.id).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  expect(await repo.getMeta('image:' + ref.id)).toBe('data:image/png;base64,YWJj')
  act(() => useApp.setState({ selectedId: null }))
  await user.click(row('带图片的任务'))
  await screen.findByAltText('预览描述图片')
  await user.click(button('移除图片'))
  await waitFor(() => expect(useApp.getState().state.task[id].images).toEqual([]))
  await user.click(within(toast()).getByText('撤销'))
  await screen.findByAltText('预览描述图片')
})

test('单任务可关闭检查项联动，完成检查项不会生成下一次重复任务', async () => {
  const w = build()
  const id = w.task('校对日程', { checklist: ['登记'], repeat: 'daily' })
  const repo = await open(w.state)
  await user.click(row('校对日程'))
  await user.click(within(screen.getByLabelText('任务详情')).getByRole('button', {name: '更多操作'}))
  await user.click(button('检查项联动'))
  await user.click(button('独立完成任务'))
  await user.click(button('勾选 登记'))
  await waitFor(() => expect(Object.values(repo.state.checklist)[0].is_done).toBe(true))
  expect(repo.state.task[id].status).toBe('todo')
  expect(Object.keys(repo.state.task)).toEqual([id])
  await user.click(within(screen.getByLabelText('任务详情')).getByRole('button', {name: '更多操作'}))
  await user.click(button('检查项联动'))
  await user.click(button('跟随工作区（开启）'))
  await user.click(button('取消勾选 登记'))
  await user.click(button('勾选 登记'))
  await waitFor(() => expect(repo.state.task[id].status).toBe('done'))
  await user.type(screen.getByLabelText('新检查事项'), '检查{Enter}')
  await waitFor(() => expect(Object.values(repo.state.checklist).some(c => c.title === '检查')).toBe(true))
  expect(repo.state.task[id].status).toBe('done')
})

test('命令菜单支持搜索检查项，选择后打开所属任务并切换日历视图', async () => {
  const w = build()
  w.task('版本发布', { checklist: ['核对说明'] })
  await open(w.state)
  await user.keyboard('{Control>}k{/Control}')
  await user.type(screen.getByLabelText('搜索任务或命令'), '核对说明{Enter}')
  expect(titleBox().value).toBe('版本发布')
  fireEvent.keyDown(document.body, { key: 'f', metaKey: true })
  await user.type(screen.getByLabelText('搜索任务或命令'), '月视图{Enter}')
  expect(useApp.getState().module).toBe('calendar')
  expect(useApp.getState().prefs.calendar.mode).toBe('month')
})
