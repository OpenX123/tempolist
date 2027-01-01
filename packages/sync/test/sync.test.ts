// 对真实服务端的同步验收。编号见 docs/04-功能规范/03-同步与冲突.md 与 01-站点与工作区.md。
import { api, device, quitAll, startServer } from './harness'
import type { Device, Login, Server } from './harness'
import {
  abandonTask, completeTask, createTask, create, newId, purgeTask, successorId, trashTask, undo, updateTask,
} from '@tempolist/domain'
import type { OpResult } from '@tempolist/domain'
import { listWorkspaces, saveWorkspace } from '@tempolist/storage'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { failWrites, native } from '../../storage/test/idb'
import { ApiError, createApi, startEngine } from '@tempolist/sync'

const TZ = 'Asia/Shanghai'
let server: Server
let n = 0
beforeAll(async () => { server = await startServer() }, 30_000)
afterAll(() => server.stop())
afterEach(quitAll)

const pair = async (): Promise<[Device, Device]> => {
  const email = `u${++n}@example.com`
  return [(await device(server, email, 'phone')), (await device(server, email, 'pc'))]
}
const both = (a: Device, b: Device) => Promise.all([a.settled(), b.settled()])
const until = (check: () => unknown) => vi.waitFor(() => { if (!check()) throw new Error('条件未满足') }, { timeout: 8000, interval: 20 })
const add = async (d: Device, draft: Parameters<typeof createTask>[1]) => (await d.run((s) => createTask(s, draft, TZ)))[0].id
const seq = async (d: Device) => (await server.call<{ seq: number }>('stats', { workspace_id: d.info.workspace_id })).seq
/** 两台设备都已持有同一条任务。 */
async function shared(draft: Parameters<typeof createTask>[1]): Promise<[Device, Device, string]> {
  const [a, b] = await pair()
  a.connect(); b.connect()
  const id = await add(a, draft)
  await both(a, b)
  await until(() => b.view.task[id])
  return [a, b, id]
}

describe('写入与增量', () => {
  it('SYN-01 一端的新增和修改到达另一端，通知只含序号', async () => {
    const [a, b, id] = await shared({ title: '交报告' })
    await a.run((s) => updateTask(s, id, { title: '交终稿', priority: 3 }))
    await until(() => b.view.task[id].title === '交终稿')
    await both(a, b)
    expect(b.view.task[id]).toEqual(a.view.task[id])
    expect(b.status).toMatchObject({ phase: 'idle', pending: 0, conflicts: 0 })
    expect(b.status.last_synced_at).toBeTruthy()
    const res = await fetch(`${server.url}/api/v2/events`, { headers: { Authorization: `Bearer ${a.info.token}` } })
    const first = new TextDecoder().decode((await res.body!.getReader().read()).value)
    expect(JSON.parse(first.replace('data: ', ''))).toEqual({ cursor: await seq(a) })
  })
  it('SYN-03 回执不推进游标，先补齐他端提交', async () => {
    const [a, b, id] = await shared({ title: '起点' })
    const start = await seq(b)
    let release = () => {}
    const gate = new Promise<void>((r) => { release = r })
    b.net.after = async (path, res) => { if (path.startsWith('/api/v2/changes')) await gate; return res }
    b.net.log.length = 0
    await a.run((s) => updateTask(s, id, { description: '他端先提交' }))
    await a.settled()
    await until(() => b.net.log.some((l) => l.includes('/changes')))
    await add(b, { title: '本机操作' })
    // 拉取卡住时回执也不能让游标越过未应用的提交
    const op = (await b.repo.pending())[0]
    const { results } = await api<{ results: OpResult[] }>(b, 'POST', '/api/v2/operations', { operations: [{ operation_id: op.operation_id, mutations: op.mutations }] })
    await b.repo.acknowledge(results)
    expect(results[0].seq).toBe(start + 2)
    expect(await b.repo.getMeta('cursor')).toBe(start)
    expect(b.titles()).toContain('本机操作')
    release()
    await b.settled()
    expect(b.net.log.filter((l) => l.includes('/changes'))[0]).toContain(`after=${start}`)
    expect(b.view.task[id].description).toBe('他端先提交')
    expect(b.titles().filter((t) => t === '本机操作')).toHaveLength(1)
  })
  it('SYN-04 多实体批次应用失败后不留半批，重启补齐且只应用一次', async () => {
    const [a, b] = await pair()
    a.connect(); b.connect()
    await both(a, b)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const start = await seq(b)
    b.offline()
    await a.run((s) => [...createTask(s, { title: '一', checklist: ['x', 'y'] }, TZ), ...createTask(s, { title: '二' }, TZ)])
    await a.settled()
    const restore = failWrites('rows')
    b.online()
    await until(() => errors.mock.calls.length)
    expect(b.titles()).toEqual([])
    expect(await b.repo.getMeta('cursor')).toBe(start)
    restore()
    errors.mockRestore()
    await b.restart()
    expect(b.titles()).toEqual([])
    b.connect()
    await b.settled()
    expect(b.titles()).toEqual(['一', '二'])
    expect(Object.keys(b.view.checklist)).toHaveLength(2)
    expect(b.view).toEqual(a.view)
  })
  it('SYN-05 重复提交只生效一次，同编号不同内容被拒绝', async () => {
    const [a] = await pair()
    const id = await add(a, { title: '只有一条' })
    const op = (await a.repo.pending())[0]
    const body = { operations: [{ operation_id: op.operation_id, mutations: op.mutations }] }
    await Promise.all([1, 2, 3].map(() => api(a, 'POST', '/api/v2/operations', body)))
    a.connect()
    await a.settled()
    expect(a.titles()).toEqual(['只有一条'])
    expect(await server.call('stats', { workspace_id: a.info.workspace_id })).toEqual({ seq: 1, receipts: 1 })
    // 同一编号换了内容再发：服务端拒绝，原结果不变
    const changed = op.mutations.map((m, k) => (k ? m : { ...m, changes: { ...m.changes, title: '换了内容' } }))
    const { results } = await api<{ results: OpResult[] }>(a, 'POST', '/api/v2/operations', { operations: [{ operation_id: op.operation_id, mutations: changed }] })
    expect(results[0]).toMatchObject({ status: 'rejected', error: { code: 'operation_mismatch' } })
    expect(a.view.task[id].title).toBe('只有一条')
    expect(await seq(a)).toBe(1)
  })
  it('SYN-06 两端各自完成重复任务，只有一个后继', async () => {
    const [a, b, id] = await shared({ title: '周报', due_date: '2026-12-25', repeat: 'weekdays', checklist: ['数据'] })
    a.offline()
    await a.run((s) => completeTask(s, id))
    await b.run((s) => completeTask(s, id))
    await b.settled()
    a.online()
    await both(a, b)
    for (const d of [a, b]) {
      expect(Object.keys(d.view.task).sort()).toEqual([id, successorId(id)].sort())
      expect(d.view.task[id].status).toBe('done')
      expect(Object.values(d.view.checklist).filter((c) => c.task_id === successorId(id))).toHaveLength(1)
      expect(Object.values(d.view.history).filter((h) => h.action === 'completed')).toHaveLength(1)
      expect(d.status).toMatchObject({ pending: 0, conflicts: 0 })
    }
    expect(a.view).toEqual(b.view)
  })
  it('撤销在同步之后仍然有效', async () => {
    const [a] = await pair()
    a.connect()
    const tags = [newId(), newId()].sort().reverse()
    await a.run(() => tags.map((id, i) => create('tag', { name: `t${i}`, color: '#6589ee', sort_order: i }, id)))
    const before = a.view
    const m = await a.run((s) => createTask(s, { title: '刚建的', tag_ids: tags }, TZ))
    await a.settled()
    await a.run((s) => undo(before, s, m))
    await a.settled()
    expect(a.titles()).toEqual([])
  })
})

describe('中断、冲突与恢复', () => {
  it('S02 离线新增、改期，重开后仍在，联网后两端只有一项', async () => {
    const [a, b] = await pair()
    b.connect()
    const id = await add(a, { title: '离线新增', due_date: '2026-12-25' })
    await a.run((s) => updateTask(s, id, { due_date: '2026-12-28', start_time: '09:00' }))
    await a.restart()
    expect(a.view.task[id]).toMatchObject({ title: '离线新增', due_date: '2026-12-28', start_time: '09:00' })
    expect(await a.repo.counts()).toMatchObject({ pending: 2 })
    a.connect()
    await both(a, b)
    await until(() => b.titles().length)
    expect(b.titles()).toEqual(['离线新增'])
    expect(b.view.task[id]).toEqual(a.view.task[id])
  })
  it('S03 同字段冲突保留双方候选，选择后两端一致，旧请求不回退', async () => {
    const [a, b, id] = await shared({ title: 'A' })
    a.offline()
    await a.run((s) => updateTask(s, id, { title: 'B', priority: 2 }))
    const old = (await a.repo.pending())[0]
    await b.run((s) => updateTask(s, id, { title: 'C' }))
    await b.settled()
    a.online()
    await until(() => a.status.conflicts === 1)
    await both(a, b)
    const [c] = await a.repo.conflicts()
    expect(c.mutations[0].changes).toMatchObject({ title: 'B' })
    expect(c.conflict.current).toMatchObject({ title: 'C' })
    expect(a.view.task[id]).toMatchObject({ title: 'C', priority: 2 })
    expect(b.view.task[id]).toMatchObject({ title: 'C', priority: 2 })
    await a.repo.resolve(c.id, 'local')
    await until(() => b.view.task[id].title === 'B')
    await both(a, b)
    const { results } = await api<{ results: OpResult[] }>(a, 'POST', '/api/v2/operations', { operations: [{ operation_id: old.operation_id, mutations: old.mutations }] })
    expect(results[0].changes).toEqual([])
    await both(a, b)
    expect([a.view.task[id].title, b.view.task[id].title]).toEqual(['B', 'B'])
    expect(a.status.conflicts).toBe(0)
  })
  it('重复任务与他端放弃冲突，后继不会单独出现，队列继续', async () => {
    const [a, b, id] = await shared({ title: '周报', due_date: '2026-12-25', repeat: 'weekdays', checklist: ['数据'] })
    a.offline()
    await a.run((s) => completeTask(s, id))
    await add(a, { title: '之后的改动' })
    await b.run((s) => abandonTask(s, id))
    await b.settled()
    a.online()
    await both(a, b)
    await until(() => b.titles().includes('之后的改动'))
    expect(b.view.task[successorId(id)]).toBeUndefined()
    expect(b.view.task[id].status).toBe('abandoned')
    expect(Object.values(b.view.history).map((h) => h.action)).not.toContain('completed')
    expect(a.status.conflicts).toBe(1)
    await a.repo.resolve((await a.repo.conflicts())[0].id, 'local')
    await until(() => b.view.task[successorId(id)])
    expect(b.view.task[id].status).toBe('done')
    expect(Object.values(b.view.checklist).filter((c) => c.task_id === successorId(id))).toHaveLength(1)
  })
  it('SYN-07 输入期间收到远端更新，两端不同字段都保留', async () => {
    const [a, b, id] = await shared({ title: 'A' })
    a.net.after = async (path, res) => { if (path.endsWith('/operations')) await new Promise((r) => setTimeout(r, 150)); return res }
    const seen: string[] = []
    a.repo.subscribe((c) => c.forEach((x) => x.id === id && seen.push((x.data as { title: string }).title)))
    await b.run((s) => updateTask(s, id, { priority: 3 }))
    await a.run((s) => updateTask(s, id, { title: '手机' }))
    await a.run((s) => updateTask(s, id, { title: '手机改标题' }))
    await both(a, b)
    await until(() => b.view.task[id].title === '手机改标题')
    expect(a.view.task[id]).toMatchObject({ title: '手机改标题', priority: 3 })
    expect(b.view.task[id]).toEqual(a.view.task[id])
    expect(seen.every((t) => t.startsWith('手机'))).toBe(true)
    expect(a.status.conflicts).toBe(0)
  })
  it('SYN-08 他端移入垃圾桶后的离线编辑另存，不自动重建', async () => {
    const [a, b, id] = await shared({ title: '原任务' })
    a.offline()
    await a.run((s) => updateTask(s, id, { title: '离线编辑' }))
    await b.run((s) => trashTask(s, id))
    await b.settled()
    a.online()
    await until(() => a.status.conflicts === 1)
    await both(a, b)
    for (const d of [a, b]) {
      expect(d.titles()).toEqual([])
      expect(d.view.task[id]).toMatchObject({ title: '原任务' })
    }
    await a.repo.resolve((await a.repo.conflicts())[0].id, 'local')
    await until(() => b.titles().length)
    expect(b.titles()[0]).toContain('离线编辑')
    expect(b.view.task[id].deleted_at).toBeTruthy()
  })
  it('SYN-08 他端彻底删除后仍能恢复离线编辑', async () => {
    const [a, b, id] = await shared({ title: '原任务', description: '正文' })
    a.offline()
    await a.run((s) => updateTask(s, id, { title: '离线编辑' }))
    await b.run((s) => trashTask(s, id))
    await b.run((s) => purgeTask(s, id))
    await b.settled()
    a.online()
    await until(() => a.status.conflicts === 1)
    await both(a, b)
    expect(a.titles()).toEqual([])
    await a.repo.resolve((await a.repo.conflicts())[0].id, 'local')
    await until(() => b.titles().length)
    expect(b.only()).toMatchObject({ description: '正文' })
  })
  it('SYN-09 游标过期时重建快照，待发改动重放，未收到回执的创建不重复', async () => {
    const [a, b, id] = await shared({ title: '共有' })
    a.net.after = async (path, res) => { if (path.endsWith('/operations')) { a.offline(); throw new TypeError('回执丢失') } return res }
    const made = await add(a, { title: '回执丢失的创建' })
    await until(() => a.status.phase === 'offline')
    a.net.after = undefined
    await a.run((s) => updateTask(s, id, { title: '离线改名' }))
    await a.run((s) => updateTask(s, made, { priority: 1 }))
    await b.run((s) => updateTask(s, id, { priority: 2 }))
    await b.settled()
    await server.call('prune', { workspace_id: a.info.workspace_id })
    await a.restart()
    expect(a.titles()).toEqual(['回执丢失的创建', '离线改名'])
    a.net.log.length = 0
    a.online()
    a.connect()
    await both(a, b)
    expect(a.net.log.some((l) => l.includes('/snapshot'))).toBe(true)
    await until(() => b.titles().includes('离线改名'))
    await both(a, b)
    expect(a.titles()).toEqual(['回执丢失的创建', '离线改名'])
    expect(a.view.task[id]).toMatchObject({ title: '离线改名', priority: 2 })
    expect(a.view.task[made].priority).toBe(1)
    expect(a.view.task).toEqual(b.view.task)
    expect(a.status).toMatchObject({ pending: 0, conflicts: 0 })
  })
  it('SYN-10 断线期间的多次提交在恢复后一次追平', async () => {
    const [a, b, id] = await shared({ title: '0' })
    b.offline()
    for (let i = 1; i <= 5; i++) await a.run((s) => updateTask(s, id, { title: String(i) }))
    await a.settled()
    await until(() => b.status.phase === 'offline')
    expect(b.view.task[id].title).toBe('0')
    b.online()
    await b.settled()
    expect(b.view.task[id]).toEqual(a.view.task[id])
  })
  it('整批请求无效时只留下出错的操作，其余照常提交', async () => {
    const [a, b] = await pair()
    await add(a, { title: '前' })
    await a.repo.commit([{ entity: 'list', id: '不是合法编号', action: 'delete' }])
    await add(a, { title: '后' })
    a.connect(); b.connect()
    await both(a, b)
    await until(() => b.titles().length === 2)
    expect(b.titles()).toEqual(['前', '后'].sort())
    expect(a.status.conflicts).toBe(1)
  })
})

describe('身份与工作区', () => {
  it('SYN-02 首次加载显示加载状态，有缓存时直接显示缓存', async () => {
    const [a, b] = await pair()
    await add(a, { title: '已有内容' })
    a.connect()
    await a.settled()
    b.connect()
    await b.settled()
    expect(b.statuses[0].loading).toBe(true)
    expect(b.status.loading).toBe(false)
    expect(b.titles()).toEqual(['已有内容'])
    await b.restart()
    expect(b.titles()).toEqual(['已有内容'])
    b.statuses.length = 0
    b.connect()
    await b.settled()
    expect(b.statuses.every((s) => !s.loading)).toBe(true)
  })
  it('SYN-02 多页快照期间的提交在快照后补齐', async () => {
    const [a, b] = await pair()
    await a.run((s) => Array.from({ length: 600 }, (_, i) => createTask(s, { title: `t${i}` }, TZ)).flat())
    a.connect()
    await a.settled()
    const [gone, edited] = Object.keys(a.view.task).sort().slice(-2)
    let pages = 0
    b.net.after = async (path, res) => {
      if (path.startsWith('/api/v2/snapshot') && ++pages === 1) {
        await a.run((s) => trashTask(s, gone))
        await a.run((s) => purgeTask(s, gone))
        await a.run((s) => updateTask(s, edited, { title: '加载期间改的' }))
        await add(a, { title: '加载期间加的' })
        await a.settled()
      }
      return res
    }
    b.connect()
    await both(a, b)
    expect(pages).toBeGreaterThan(1)
    expect(Object.keys(b.view.task)).toHaveLength(600)
    expect(b.view).toEqual(a.view)
  }, 20_000)
  it('U02 离线新增后切换账号，互不可见，切回后只补传一次', async () => {
    const a = await device(server, `u${++n}@example.com`, 'x')
    const b = await device(server, `u${++n}@example.com`, 'x')
    await add(a, { title: 'A 的私事' })
    a.quit()
    b.connect()
    await add(b, { title: 'B 的任务' })
    await b.settled()
    expect(b.titles()).toEqual(['B 的任务'])
    expect(JSON.stringify(await api(b, 'GET', '/api/v2/changes?after=0'))).not.toContain('私事')
    b.quit()
    for (let i = 0; i < 2; i++) {
      await a.open()
      a.connect()
      await a.settled()
      a.quit()
    }
    expect(await server.call('stats', { workspace_id: a.info.workspace_id })).toEqual({ seq: 1, receipts: 1 })
    await a.open()
    expect(a.titles()).toEqual(['A 的私事'])
  })
  it('ACC-05 停止后迟到的响应不写入任何工作区', async () => {
    const [a, b, id] = await shared({ title: '旧值' })
    let release = () => {}
    const gate = new Promise<void>((r) => { release = r })
    let held = false
    b.net.after = async (path, res) => { if (path.startsWith('/api/v2/changes')) { held = true; await gate } return res }
    await a.run((s) => updateTask(s, id, { title: '新值' }))
    await until(() => held)
    b.engine!.stop()
    const at = await b.repo.getMeta('cursor')
    b.statuses.length = 0
    release()
    await new Promise((r) => setTimeout(r, 100))
    expect(await b.repo.getMeta('cursor')).toBe(at)
    expect(b.view.task[id].title).toBe('旧值')
    expect(b.statuses).toEqual([])
  })
  it('ACC-07 会话失效时暂停并保留队列，原身份恢复后只补传一次', async () => {
    const [a] = await pair()
    await saveWorkspace(a.info)
    a.connect()
    await a.settled()
    a.offline()
    await add(a, { title: '失效前写下的' })
    await server.call('revoke', { token: a.info.token })
    a.online()
    await until(() => a.status.phase === 'expired')
    expect(a.status.pending).toBe(1)
    expect((await listWorkspaces()).find((w) => w.key === a.info.key)?.auth).toBe('expired')
    const calls = a.net.log.length
    await add(a, { title: '失效后写下的' })
    await new Promise((r) => setTimeout(r, 1500))
    expect(a.net.log.length).toBe(calls)
    a.quit()
    const other = await device(server, `u${++n}@example.com`, 'phone')
    other.connect()
    await other.settled()
    expect(other.titles()).toEqual([])
    const again = await server.call<Login>('login', { email: a.info.user!.email, device_id: newId() })
    a.info = { ...a.info, token: again.token, auth: 'ok' }
    await saveWorkspace(a.info)
    await a.open()
    a.connect()
    await a.settled()
    expect(a.titles()).toHaveLength(2)
    expect(await server.call('stats', { workspace_id: a.info.workspace_id })).toEqual({ seq: 2, receipts: 2 })
  })
  it('ACC-06 账号停用后停止同步并保留队列，恢复后继续', async () => {
    const [a] = await pair()
    a.connect()
    await a.settled()
    await server.call('role', { email: a.info.user!.email, role: 'disabled' })
    await until(() => a.status.phase === 'disabled')
    await add(a, { title: '停用期间' })
    expect(await a.repo.counts()).toMatchObject({ pending: 1 })
    await server.call('role', { email: a.info.user!.email, role: 'standard' })
    a.engine!.syncNow()
    await a.settled()
    expect(a.info.auth).toBe('ok')
  })
  it('SYN-12 协议不兼容时提示升级并保留队列', async () => {
    const [a] = await pair()
    await add(a, { title: '待发' })
    a.net.after = async (path, res) => path.endsWith('/capabilities') ? Response.json({ ...(await res.json()), protocol: 9, min_protocol: 9 }) : res
    a.connect()
    await until(() => a.status.phase === 'upgrade')
    expect(a.net.log.some((l) => l.startsWith('POST'))).toBe(false)
    expect(await a.repo.counts()).toMatchObject({ pending: 1 })
  })
  it('同一地址换了实例时要求重新登录，原账号的队列不发出', async () => {
    const [a] = await pair()
    await add(a, { title: '待发' })
    a.net.after = async (path, res) => path.endsWith('/capabilities') ? Response.json({ ...(await res.json()), instance_id: newId() }) : res
    a.connect()
    await until(() => a.status.phase === 'expired')
    expect(a.net.log.some((l) => l.startsWith('POST'))).toBe(false)
    expect(await a.repo.counts()).toMatchObject({ pending: 1 })
  })
  // 安装版只有一个进程、一个引擎，没有标签页之间的接手。对应的保证见 apps/client/test/core.test.ts
  it.skipIf(native)('同一工作区同时只有一个活跃引擎，前一个停止后由下一个接手', async () => {
    const [a] = await pair()
    a.connect()
    await a.settled()
    const second = vi.fn()
    const follower = startEngine(a.repo, second)
    await new Promise((r) => setTimeout(r, 200))
    expect(a.net.log.filter((l) => l.includes('/events'))).toHaveLength(1)
    expect(second.mock.lastCall?.[0]).toMatchObject({ phase: 'idle' })
    a.engine!.stop()
    await until(() => a.net.log.filter((l) => l.includes('/events')).length === 2)
    follower.stop()
  })
})

describe('API 客户端', () => {
  it('错误统一为 ApiError', async () => {
    await expect(createApi(server.url).changes(0)).rejects.toMatchObject({ status: 401, code: 'unauthenticated' })
    await expect(createApi('http://127.0.0.1:9').capabilities()).rejects.toMatchObject({ status: 0, code: 'network' })
    await expect(createApi(server.url).request('GET', '/api/v2/none')).rejects.toBeInstanceOf(ApiError)
  })
})
