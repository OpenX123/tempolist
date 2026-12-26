import { failWrites } from './idb'
import {
  completeTask, createTask, create, mergeChanges, newId, remove, successorId, trashTask, update, updateTask, addComment, updateChecklistItem,
} from '@tempolist/domain'
import type { Change, Mutation, OpResult, ServerConflict, State, Task } from '@tempolist/domain'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  accountKey, createLocalWorkspace, deviceId, getActiveKey, listWorkspaces, openRepo, saveWorkspace, setActiveKey, setAuth,
} from '@tempolist/storage'
import type { SyncRepo, WorkspaceInfo } from '@tempolist/storage'

const TZ = 'Asia/Shanghai'
const account = (key = newId()): WorkspaceInfo => ({
  key, kind: 'account', workspace_id: key, timezone: TZ, created_at: '2026-12-25T00:00:00.000Z', server_url: '', instance_id: 'i', site_name: '站点',
  user: { id: 'u', email: 'a@example.com', name: 'A', role: 'standard' }, token: 't1', auth: 'ok', migrated_to: null,
})
const opened: SyncRepo[] = []
const open = async (info: WorkspaceInfo) => { const r = await openRepo(info); opened.push(r); return r }
const run = async (r: SyncRepo, f: (s: State) => Mutation[]) => r.commit(f(await r.load()))
const task = async (r: SyncRepo, id: string) => (await r.load()).task[id] as Task | undefined
const result = (operation_id: string, r: Partial<OpResult>): OpResult => ({ operation_id, status: 'applied', seq: null, changes: [], conflicts: [], error: null, ...r })
const clash = (c: Partial<ServerConflict> & { id: string }): ServerConflict => ({ entity: 'task', reason: 'field', fields: [], current: null, ...c })
const server = (row: Task, patch: Partial<Task>): Change => ({ entity: 'task', id: row.id, deleted: false, data: { ...row, ...patch } })

/** 一条已与服务端一致的任务，游标为 1。 */
async function synced(draft: Parameters<typeof createTask>[1], info = account()) {
  const repo = await open(info)
  const rows = await run(repo, (s) => createTask(s, draft, TZ))
  await repo.acknowledge([result((await repo.pending())[0].operation_id, { seq: 1 })])
  await repo.replaceSnapshot(rows.map((c) => ({ ...c, data: { ...c.data!, version: 1 } })), 1)
  return { repo, id: rows[0].id, row: (await task(repo, rows[0].id))! }
}
const op = async (r: SyncRepo, i = 0) => (await r.pending())[i].operation_id

afterEach(() => { opened.splice(0).forEach((r) => r.close()) })

describe('工作区注册库', () => {
  it('记住工作区、活动项和设备标识', async () => {
    const local = await createLocalWorkspace('Asia/Tokyo')
    expect(local).toMatchObject({ kind: 'local', timezone: 'Asia/Tokyo', token: null })
    const info = account(accountKey('i', 'u', 'w'))
    await saveWorkspace(info)
    await saveWorkspace({ ...info, site_name: '改名' })
    expect((await listWorkspaces()).map((w) => [w.key, w.site_name])).toEqual(expect.arrayContaining([[local.key, null], ['i/u/w', '改名']]))
    expect(await getActiveKey()).toBeNull()
    await setActiveKey(info.key)
    expect(await getActiveKey()).toBe('i/u/w')
    expect(await deviceId()).toBe(await deviceId())
  })
  it('旧令牌的失效不影响重新登录后的身份', async () => {
    const info = account()
    await saveWorkspace({ ...info, token: 't2' })
    await setAuth({ ...info, token: 't1' }, 'expired')
    expect((await listWorkspaces()).find((w) => w.key === info.key)).toMatchObject({ token: 't2', auth: 'ok' })
    await setAuth({ ...info, token: 't2' }, 'disabled')
    expect((await listWorkspaces()).find((w) => w.key === info.key)?.auth).toBe('disabled')
  })
})

describe('落盘', () => {
  it('LOC-01 重开后内容仍在，本地工作区没有待发队列', async () => {
    const info = await createLocalWorkspace(TZ)
    const repo = await open(info)
    const [{ id }] = await run(repo, (s) => createTask(s, { title: '每日', due_date: '2026-12-25', repeat: 'daily' }, TZ))
    await run(repo, (s) => completeTask(s, id))
    repo.close()
    const again = await open(info)
    expect((await task(again, id))?.status).toBe('done')
    expect((await task(again, successorId(id)))?.due_date).toBe('2026-12-26')
    expect(await again.pending()).toEqual([])
  })
  it('S02 账号工作区的待发改动随内容一起保留', async () => {
    const info = account()
    const repo = await open(info)
    const [{ id }] = await run(repo, (s) => createTask(s, { title: 'A' }, TZ))
    await run(repo, (s) => updateTask(s, id, { title: 'B' }))
    repo.close()
    const again = await open(info)
    expect((await task(again, id))?.title).toBe('B')
    expect((await again.pending()).map((o) => o.mutations[0].action)).toEqual(['create', 'update'])
  })
  it.each(['account', 'local'] as const)('LOC-03 %s 空间不足时抛错且不留半条，重试只有一条', async (kind) => {
    const info = kind === 'account' ? account() : await createLocalWorkspace(TZ)
    const repo = await open(info)
    const draft = createTask(await repo.load(), { title: '写不下', checklist: ['一'] }, TZ)
    const restore = failWrites(kind === 'account' ? 'outbox' : 'rows')
    await expect(repo.commit(draft)).rejects.toThrow()
    restore()
    expect(Object.keys((await repo.load()).task)).toEqual([])
    await repo.commit(draft)
    repo.close()
    const again = await open(info)
    expect(Object.keys((await again.load()).task)).toHaveLength(1)
    expect(await again.pending()).toHaveLength(kind === 'account' ? 1 : 0)
  })
  it('切换时关闭不会丢掉刚提交的改动', async () => {
    const info = account()
    const repo = await open(info)
    const saving = repo.commit(createTask(await repo.load(), { title: '最后一笔' }, TZ))
    repo.close()
    await saving
    expect(Object.values((await (await open(info)).load()).task).map((t) => t.title)).toEqual(['最后一笔'])
    await expect(repo.commit([])).rejects.toThrow()
  })
  it('同一工作区的其他标签页收到变化，自己不重复收到', async () => {
    const info = account()
    const [one, two] = [await open(info), await open(info)]
    const [mine, theirs, queue] = [vi.fn(), vi.fn(), vi.fn()]
    one.subscribe(mine)
    two.subscribe(theirs)
    two.onQueue(queue)
    const [{ id }] = await run(one, (s) => createTask(s, { title: '共享' }, TZ))
    await vi.waitFor(() => expect(theirs).toHaveBeenCalled())
    expect(theirs.mock.calls[0][0].map((c: Change) => c.id)).toContain(id)
    expect((await task(two, id))?.title).toBe('共享')
    await vi.waitFor(() => expect(queue).toHaveBeenCalled())
    expect(mine).not.toHaveBeenCalled()
  })
})

describe('增量与本机改动', () => {
  it('SYN-07 远端更新到达时，待发字段保持本机输入，其余取远端', async () => {
    const { repo, id, row } = await synced({ title: 'A' })
    const heard = vi.fn()
    repo.subscribe(heard)
    await run(repo, (s) => updateTask(s, id, { title: '正在输入' }))
    await repo.applyChanges(1, [server(row, { title: 'A', priority: 3, version: 2 })], 2)
    expect(await task(repo, id)).toMatchObject({ title: '正在输入', priority: 3, version: 2 })
    expect(heard.mock.calls.flat(2).map((c: Change) => (c.data as Task).title)).toEqual(['正在输入'])
  })
  it('标签按增减叠加，不抹掉他端新加的标签', async () => {
    const [a, b, c] = [newId(), newId(), newId()]
    const { repo, id, row } = await synced({ title: 'A', tag_ids: [a] })
    await run(repo, (s) => updateTask(s, id, { tag_ids: [a, b] }))
    await repo.applyChanges(1, [server(row, { tag_ids: [a, c], version: 2 })], 2)
    expect([...(await task(repo, id))!.tag_ids].sort()).toEqual([a, b, c].sort())
  })
  it('SYN-03 回执只确认待发操作，拉到对应序号前保留本机值且不动游标', async () => {
    const { repo, id, row } = await synced({ title: 'A' })
    await run(repo, (s) => updateTask(s, id, { title: 'B' }))
    await repo.acknowledge([result(await op(repo), { seq: 3 })])
    expect(await repo.counts()).toEqual({ pending: 0, conflicts: 0 })
    expect(await repo.getMeta('cursor')).toBe(1)
    await repo.applyChanges(1, [server(row, { priority: 2, version: 2 })], 2)
    expect(await task(repo, id)).toMatchObject({ title: 'B', priority: 2 })
    await repo.applyChanges(2, [server(row, { title: 'B', priority: 2, version: 3 })], 3)
    expect(await task(repo, id)).toMatchObject({ title: 'B', priority: 2, version: 3 })
  })
  it('SYN-04 应用中途失败时内容和游标都不变，重试后整批只应用一次', async () => {
    const { repo, id, row } = await synced({ title: 'A' })
    const other = create('task', { ...row, title: '同批新增' })
    const batch: Change[] = [server(row, { title: 'C', version: 2 }), { entity: 'task', id: other.id, deleted: false, data: { ...row, id: other.id, title: '同批新增' } }]
    const restore = failWrites('meta')
    await expect(repo.applyChanges(1, batch, 2)).rejects.toThrow()
    restore()
    const again = await open(repo.info)
    for (const r of [repo, again]) {
      expect((await task(r, id))?.title).toBe('A')
      expect(Object.keys((await r.load()).task)).toHaveLength(1)
      expect(await r.getMeta('cursor')).toBe(1)
    }
    await repo.applyChanges(1, batch, 2)
    await repo.applyChanges(1, [server(row, { title: '迟到的旧批次' })], 2)
    expect((await task(repo, id))?.title).toBe('C')
    expect(await repo.getMeta('cursor')).toBe(2)
  })
  it('SYN-09 重建快照保留待发改动', async () => {
    const { repo, id, row } = await synced({ title: 'A' })
    await run(repo, (s) => updateTask(s, id, { title: 'B' }))
    await run(repo, (s) => createTask(s, { title: '离线新增' }, TZ))
    await repo.replaceSnapshot([{ entity: 'task', id, data: { ...row, priority: 1, version: 9 } }], 40)
    expect(await task(repo, id)).toMatchObject({ title: 'B', priority: 1, version: 9 })
    expect(Object.values((await repo.load()).task).map((t) => t.title).sort()).toEqual(['B', '离线新增'])
    expect(await repo.counts()).toEqual({ pending: 2, conflicts: 0 })
  })
})

describe('冲突', () => {
  it('S03 冲突字段单独留存，互不相关的改动换新编号继续提交', async () => {
    const { repo, id, row } = await synced({ title: 'A' })
    await run(repo, (s) => updateTask(s, id, { title: 'B', priority: 2 }))
    const old = await op(repo)
    await repo.applyChanges(1, [server(row, { title: 'C', version: 2 })], 2)
    await repo.setAside(result(old, { status: 'conflict', conflicts: [clash({ id, fields: ['title'], current: { ...row, title: 'C', version: 2 } })] }))
    const [rest] = await repo.pending()
    expect(rest.operation_id).not.toBe(old)
    expect(rest.mutations).toHaveLength(1)
    expect(Object.keys(rest.mutations[0].changes!).sort()).toEqual(['priority', 'updated_at'])
    expect(await task(repo, id)).toMatchObject({ title: 'C', priority: 2 })
    const [c] = await repo.conflicts()
    expect(c.mutations[0].changes).toMatchObject({ title: 'B' })
    await repo.resolve(c.id, 'local')
    expect((await task(repo, id))?.title).toBe('B')
    expect((await repo.pending())[1].mutations[0]).toMatchObject({ base_version: 2, base: { title: 'C' }, changes: { title: 'B' } })
    expect(await repo.conflicts()).toEqual([])
  })
  it('采用云端时丢弃本机候选', async () => {
    const { repo, id, row } = await synced({ title: 'A' })
    await run(repo, (s) => updateTask(s, id, { title: 'B' }))
    await repo.applyChanges(1, [server(row, { title: 'C', version: 2 })], 2)
    await repo.setAside(result(await op(repo), { status: 'conflict', conflicts: [clash({ id, fields: ['title'] })] }))
    await repo.resolve((await repo.conflicts())[0].id, 'remote')
    expect((await task(repo, id))?.title).toBe('C')
    expect(await repo.counts()).toEqual({ pending: 0, conflicts: 0 })
  })
  it('同一字段的后续改动并入同一条，保留最后的内容', async () => {
    const { repo, id, row } = await synced({ title: 'A' })
    await run(repo, (s) => updateTask(s, id, { title: 'B' }))
    await run(repo, (s) => updateTask(s, id, { title: 'B2' }))
    await repo.applyChanges(1, [server(row, { title: 'C', version: 2 })], 2)
    for (let i = 0; i < 2; i++) await repo.setAside(result(await op(repo), { status: 'conflict', conflicts: [clash({ id, fields: ['title'] })] }))
    expect(await repo.conflicts()).toHaveLength(1)
    await repo.resolve((await repo.conflicts())[0].id, 'local')
    expect((await task(repo, id))?.title).toBe('B2')
  })
  it('一次操作的多处冲突并入同一条时都保留', async () => {
    const repo = await open(account())
    await repo.replaceSnapshot([], 1)
    const made = await run(repo, (s) => [...createTask(s, { title: '甲' }, TZ), ...createTask(s, { title: '乙' }, TZ)])
    const ids = made.filter((c) => c.entity === 'task').map((c) => c.id)
    await run(repo, (s) => ids.flatMap((id) => updateTask(s, id, { priority: 3 })))
    await repo.setAside(result(await op(repo), { status: 'rejected', error: { code: 'invalid', message: '改动无效' } }))
    await repo.setAside(result(await op(repo), { status: 'conflict', conflicts: ids.map((id) => clash({ id, reason: 'missing' })) }))
    const list = await repo.conflicts()
    expect(list).toHaveLength(1)
    await repo.resolve(list[0].id, 'local')
    expect(Object.values((await repo.load()).task).map((t) => t.priority)).toEqual([3, 3])
  })
  it('重复任务的状态冲突连同后继、检查项和历史一起留下，批量中的其他任务照常提交', async () => {
    const { repo, id, row } = await synced({ title: '周报', due_date: '2026-12-25', repeat: 'weekdays', checklist: ['数据'] })
    const [other] = await run(repo, (s) => createTask(s, { title: '另一项' }, TZ))
    await run(repo, (s) => [...completeTask(s, id), ...completeTask(s, other.id)])
    const next = successorId(id)
    await run(repo, (s) => updateTask(s, next, { title: '改了后继' }))
    await repo.applyChanges(1, [server(row, { status: 'abandoned', version: 2 })], 2)
    await repo.setAside(result(await op(repo, 1), { status: 'conflict', conflicts: [clash({ id, fields: ['status'] })] }))
    const rest = (await repo.pending())[1]
    expect(rest.mutations.map((m) => [m.entity, m.entity === 'history' ? (m.changes as { task_id: string }).task_id : m.id])).toEqual([['task', other.id], ['history', other.id]])
    const state = await repo.load()
    expect(state.task[id].status).toBe('abandoned')
    expect(state.task[next]).toBeUndefined()
    expect(Object.values(state.checklist).map((c) => c.task_id)).toEqual([id])
    // 后继只在冲突里，对它的后续编辑也归到同一条
    await repo.setAside(result(await op(repo, 2), { status: 'conflict', conflicts: [clash({ id: next, reason: 'missing' })] }))
    expect(await repo.conflicts()).toHaveLength(1)
    await repo.resolve((await repo.conflicts())[0].id, 'local')
    const after = await repo.load()
    expect(after.task[id].status).toBe('done')
    expect(after.task[next]).toMatchObject({ title: '改了后继', due_date: '2026-12-28' })
    expect(Object.values(after.checklist).filter((c) => c.task_id === next)).toHaveLength(1)
  })
  it('SYN-08 垃圾桶中的任务不复活，本机编辑可恢复为新任务', async () => {
    const { repo, id, row } = await synced({ title: 'A', checklist: ['一', '二'] })
    const item = Object.keys((await repo.load()).checklist)[0]
    await run(repo, (s) => [...updateTask(s, id, { title: '离线编辑' }), ...updateChecklistItem(s, item, { title: '改过' })])
    await repo.applyChanges(1, [server(row, { deleted_at: '2026-12-25T01:00:00.000Z', version: 2 })], 2)
    await repo.setAside(result(await op(repo), { status: 'conflict', conflicts: [clash({ id, reason: 'deleted', fields: ['title'] })] }))
    expect(await repo.pending()).toEqual([])
    expect(await task(repo, id)).toMatchObject({ title: 'A', deleted_at: '2026-12-25T01:00:00.000Z' })
    const [c] = await repo.conflicts()
    expect(c.local.find((x) => x.id === id)?.data).toMatchObject({ title: '离线编辑' })
    await repo.resolve(c.id, 'local')
    const state = await repo.load()
    const copy = Object.values(state.task).find((t) => t.id !== id)!
    expect(copy).toMatchObject({ deleted_at: null, status: 'todo' })
    expect(copy.title).toContain('离线编辑')
    expect(Object.values(state.checklist).filter((x) => x.task_id === copy.id).map((x) => x.title).sort()).toEqual(['二', '改过'].sort())
    expect(state.task[id].deleted_at).not.toBeNull()
  })
  it('他端彻底删除先到达时，完整内容和离线评论仍可恢复', async () => {
    const { repo, id } = await synced({ title: 'A', description: '很长的正文' })
    await run(repo, (s) => updateTask(s, id, { priority: 3 }))
    await run(repo, (s) => addComment(s, id, '离线评论'))
    await repo.applyChanges(1, [{ entity: 'task', id, deleted: true, data: null }], 2)
    expect(await task(repo, id)).toBeUndefined()
    for (let i = 0; i < 2; i++) await repo.setAside(result(await op(repo), { status: 'conflict', conflicts: [clash({ id, reason: 'missing' })] }))
    const list = await repo.conflicts()
    expect(list).toHaveLength(1)
    await repo.resolve(list[0].id, 'local')
    const state = await repo.load()
    const [copy] = Object.values(state.task)
    expect(copy).toMatchObject({ description: '很长的正文', priority: 3 })
    expect(copy.id).not.toBe(id)
    expect(Object.values(state.comment)).toMatchObject([{ task_id: copy.id, body: '离线评论' }])
  })
  it('服务端拒绝的操作进入冲突，本机回到服务端值', async () => {
    const { repo, id } = await synced({ title: 'A' })
    await run(repo, (s) => updateTask(s, id, { title: '不合规' }))
    await repo.setAside(result(await op(repo), { status: 'rejected', error: { code: 'invalid', message: '改动无效' } }))
    expect((await task(repo, id))?.title).toBe('A')
    expect(await repo.conflicts()).toMatchObject([{ message: '改动无效', conflict: { id } }])
    expect(await repo.pending()).toEqual([])
  })
  it('他端清单被删时本机仍可恢复改动过的清单', async () => {
    const repo = await open(account())
    const list = create('list', { name: '工作', icon: '', color: '#6589ee', sort_order: 0 })
    await repo.replaceSnapshot([{ entity: 'list', id: list.id, data: { ...(list.changes as object), id: list.id, version: 1 } as never }], 1)
    await run(repo, (s) => [update('list', s.list[list.id], { name: '新名' })])
    await repo.applyChanges(1, [{ entity: 'list', id: list.id, deleted: true, data: null }], 2)
    await repo.setAside(result(await op(repo), { status: 'conflict', conflicts: [clash({ id: list.id, entity: 'list', reason: 'missing' })] }))
    await repo.resolve((await repo.conflicts())[0].id, 'local')
    expect(Object.values((await repo.load()).list)).toMatchObject([{ name: '新名' }])
  })
  it('收回未改动后继的操作跳过时，后继重新出现', async () => {
    const { repo, row } = await synced({ title: '后继' })
    await run(repo, () => [{ ...remove('task', row), if_untouched: true }])
    expect(await task(repo, row.id)).toBeUndefined()
    await repo.acknowledge([result(await op(repo), { seq: 1 })])
    expect((await task(repo, row.id))?.title).toBe('后继')
  })
})

it('移入垃圾桶后的通知内容与重新读取一致', async () => {
  const { repo, id, row } = await synced({ title: 'A' })
  let mirror = await repo.load()
  repo.subscribe((c) => { mirror = mergeChanges(mirror, c) })
  mirror = mergeChanges(mirror, await run(repo, (s) => trashTask(s, id)))
  await repo.applyChanges(1, [server(row, { title: 'Z', version: 2 })], 2)
  expect(mirror).toEqual(await repo.load())
})
