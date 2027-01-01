// @vitest-environment jsdom
import '../../storage/test/idb'
import { createTask, create, newId, trashTask, updateTask } from '@tempolist/domain'
import type { Change, OpResult, ServerConflict, Task } from '@tempolist/domain'
import { createLocalWorkspace, openRepo } from '@tempolist/storage'
import type { SyncRepo, WorkspaceInfo } from '@tempolist/storage'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
})
const { FirstLoad, SyncButton, openSyncCenter, startSync } = await import('../src/sync')
const { activate, deactivate, run, useApp } = await import('../src/store')
const { PanelHost, ToastHost } = await import('../src/ui')

const TZ = 'Asia/Shanghai'
const user = userEvent.setup()
const info = (): WorkspaceInfo => ({
  key: newId(), kind: 'account', workspace_id: 'w', timezone: TZ, created_at: '2026-12-25T00:00:00.000Z', server_url: 'https://sync.test', instance_id: 'i',
  site_name: '站点', user: { id: 'u', email: 'a@example.com', name: 'A', role: 'standard' }, token: 't', auth: 'ok', migrated_to: null,
})
const result = (operation_id: string, r: Partial<OpResult>): OpResult => ({ operation_id, status: 'conflict', seq: null, changes: [], conflicts: [], error: null, ...r })
const clash = (c: Partial<ServerConflict> & { id: string }): ServerConflict => ({ entity: 'task', reason: 'field', fields: [], current: null, ...c })
const text = (el: HTMLElement) => el.textContent ?? ''

let stop = () => {}
let network: ReturnType<typeof vi.fn<typeof fetch>>
beforeEach(() => {
  network = vi.fn<typeof fetch>(async () => { throw new TypeError('fetch failed') })
  vi.stubGlobal('fetch', network)
})
afterEach(() => {
  stop()
  stop = () => {}
  cleanup()
  act(() => deactivate())
  vi.unstubAllGlobals()
})

/** 打开账号工作区，含一条已同步的任务。远端随后改动并给出冲突。 */
async function conflicted(edit: Partial<Task>, remote: Partial<Task> | null, c: Partial<ServerConflict>, r: Partial<OpResult> = {}) {
  const repo = await openRepo(info())
  const list = create('list', { name: '工作', icon: '', color: '#6589ee', sort_order: 0 }, newId())
  const m = createTask(await repo.load(), { title: 'A', due_date: '2026-12-25', start_time: '09:00', checklist: ['检查一'] }, TZ)
  const id = m[0].id
  const items = [...m, list].map((x) => ({ entity: x.entity, id: x.id, data: { ...x.changes, id: x.id, version: 1 } as unknown as Task }))
  await repo.replaceSnapshot(items, 1)
  const row = (await repo.load()).task[id]
  await repo.commit(updateTask(await repo.load(), id, edit))
  await repo.applyChanges(1, [{ entity: 'task', id, deleted: !remote, data: remote && { ...row, ...remote, version: 2 } } as Change], 2)
  await repo.setAside(result((await repo.pending())[0].operation_id, { conflicts: r.status === 'rejected' ? [] : [clash({ id, ...c })], ...r }))
  await activate(repo)
  stop = startSync(repo)
  render(<><SyncButton /><PanelHost /><ToastHost /></>)
  await waitFor(() => expect(useApp.getState().sync.conflicts).toBe(1))
  return { repo, id, list: list.id }
}
const openCenter = async () => {
  await user.click(screen.getByRole('button', { name: /^同步/ }))
  return within(await screen.findByRole('dialog'))
}

describe('同步中心', () => {
  it('S03 并排展示本机与云端内容，选择本机后重新提交', async () => {
    const { repo, id } = await conflicted({ title: '本机标题' }, { title: '云端标题' }, { fields: ['title'] })
    const center = await openCenter()
    expect(text(await center.findByRole('group', { name: '本机' }))).toContain('本机标题')
    expect(text(center.getByRole('group', { name: '云端' }))).toContain('云端标题')
    await user.click(center.getByRole('button', { name: '保留本机' }))
    await waitFor(() => expect(useApp.getState().state.task[id].title).toBe('本机标题'))
    await waitFor(() => expect(center.queryByRole('group', { name: '本机' })).toBeNull())
    expect(await repo.counts()).toEqual({ pending: 1, conflicts: 0 })
    await waitFor(() => expect(center.getByText(/1 项待同步/)).toBeTruthy())
  })
  it('采用云端后本机候选消失', async () => {
    const { repo, id } = await conflicted({ due_date: '2026-12-28', start_time: '10:00' }, { due_date: '2026-12-26' }, { fields: ['due_date', 'start_time', 'end_time', 'timezone', 'remind_before', 'remind_time', 'repeat', 'repeat_anchor'] })
    const center = await openCenter()
    expect(text(await center.findByRole('group', { name: '本机' }))).toContain('10:00')
    expect(center.getAllByText('日期与提醒')).toHaveLength(2)
    await user.click(center.getByRole('button', { name: '采用云端' }))
    await waitFor(async () => expect(await repo.counts()).toEqual({ pending: 0, conflicts: 0 }))
    expect(useApp.getState().state.task[id].due_date).toBe('2026-12-26')
  })
  it('SYN-08 任务已被删除时可查看本机内容并恢复为新任务', async () => {
    const { id } = await conflicted({ title: '离线编辑', description: '离线正文' }, null, { reason: 'missing' })
    const center = await openCenter()
    const mine = text(await center.findByRole('group', { name: '本机' }))
    expect(mine).toContain('离线编辑')
    expect(mine).toContain('离线正文')
    expect(mine).toContain('检查一')
    expect(text(center.getByRole('group', { name: '云端' }))).toContain('彻底删除')
    await user.click(center.getByRole('button', { name: '恢复为新任务' }))
    await waitFor(() => expect(Object.values(useApp.getState().state.task).map((t) => t.description)).toEqual(['离线正文']))
    expect(useApp.getState().state.task[id]).toBeUndefined()
  })
  it('服务端拒绝时显示原因', async () => {
    await conflicted({ title: '不合规' }, { priority: 1 }, {}, { status: 'rejected', error: { code: 'depth', message: '子任务最多五级' } })
    const center = await openCenter()
    expect(await center.findByText(/子任务最多五级/)).toBeTruthy()
    expect(center.getByRole('button', { name: '再次提交' })).toBeTruthy()
  })
  it('离线时提示待同步数量，立即同步会重试', async () => {
    const { repo } = await conflicted({ title: 'B' }, { title: 'C' }, { fields: ['title'] })
    await act(async () => { await run((s) => createTask(s, { title: '离线新增' }, TZ)) })
    const center = await openCenter()
    await waitFor(() => expect(center.getByText(/离线/)).toBeTruthy())
    expect(center.getByText(/1 项待同步/)).toBeTruthy()
    const calls = network.mock.calls.length
    await user.click(center.getByRole('button', { name: '立即同步' }))
    await waitFor(() => expect(network.mock.calls.length).toBeGreaterThan(calls))
    expect(await repo.counts()).toMatchObject({ pending: 1 })
  })
  it('登录失效时引导重新登录，队列保留', async () => {
    network.mockImplementation(async () => Response.json({ detail: { code: 'unauthenticated', message: '登录已失效' } }, { status: 401 }))
    const { repo } = await conflicted({ title: 'B' }, { title: 'C' }, { fields: ['title'] })
    await act(async () => { await run((s) => createTask(s, { title: '还没发出' }, TZ)) })
    const center = await openCenter()
    expect(await center.findByText('登录已失效，请重新登录')).toBeTruthy()
    expect(await repo.counts()).toMatchObject({ pending: 1 })
  })
})

it('本地工作区不联网，也不显示同步按钮', async () => {
  const repo = await openRepo(await createLocalWorkspace(TZ))
  await activate(repo)
  stop = startSync(repo)
  render(<><SyncButton /><PanelHost /></>)
  expect(screen.queryByRole('button')).toBeNull()
  act(() => openSyncCenter())
  expect(await screen.findByText('仅保存在此设备')).toBeTruthy()
  await act(async () => { await run((s) => createTask(s, { title: 'x' }, TZ)) })
  expect(network).not.toHaveBeenCalled()
})
it('ACC-05 切换后旧工作区的状态不写入新工作区', async () => {
  const [a, b] = [await openRepo(info()) as SyncRepo, await openRepo(info())]
  let fail = (_: Error) => {}
  network.mockImplementation(() => new Promise((_, reject) => { fail = reject }))
  await activate(a)
  const stopA = startSync(a)
  await waitFor(() => expect(network).toHaveBeenCalled())
  await activate(b)
  const before = useApp.getState().sync
  fail(new TypeError('late'))
  await new Promise((r) => setTimeout(r, 50))
  expect(useApp.getState().sync).toBe(before)
  stopA()
})
it('旧 HTTP 站点暂停联网，保留本机内容和待发操作', async () => {
  const repo = await openRepo({ ...info(), server_url: 'http://sync.test' }) as SyncRepo
  await repo.commit(createTask(await repo.load(), { title: '离线任务' }, TZ))
  await activate(repo)
  stop = startSync(repo)
  render(<><SyncButton /><PanelHost /></>)
  await screen.findByRole('button', { name: /HTTPS/ })
  const center = await openCenter()
  await user.click(center.getByRole('button', { name: '连接 HTTPS 站点' }))
  await screen.findByLabelText('服务器地址')
  expect(network).not.toHaveBeenCalled()
  expect(await repo.pending()).toHaveLength(1)
  expect(Object.values((await repo.load()).task)[0].title).toBe('离线任务')
})

it('SYN-10 恢复联网时立即重试，不等退避到期', async () => {
  const repo = await openRepo(info())
  await activate(repo)
  stop = startSync(repo)
  await waitFor(() => expect(useApp.getState().sync.phase).toBe('offline'))
  const calls = network.mock.calls.length
  window.dispatchEvent(new Event('online'))
  await waitFor(() => expect(network.mock.calls.length).toBeGreaterThan(calls), { timeout: 250, interval: 10 })
})
it('首次加载且连不上时说明原因', async () => {
  const repo = await openRepo(info())
  await activate(repo)
  stop = startSync(repo)
  render(<FirstLoad />)
  await waitFor(() => expect(useApp.getState().sync.loading).toBe(true))
  expect(await screen.findByText(/连不上服务器/)).toBeTruthy()
})
it('任务在垃圾桶时说明云端状态', async () => {
  const { repo, id } = await conflicted({ title: 'B' }, { deleted_at: '2026-12-25T01:00:00.000Z' }, { reason: 'deleted', fields: ['title'] })
  const center = await openCenter()
  expect(text(await center.findByRole('group', { name: '云端' }))).toContain('垃圾桶')
  expect(trashTask(await repo.load(), id)).toEqual([])
})
