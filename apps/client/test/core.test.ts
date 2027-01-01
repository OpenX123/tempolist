// 只有安装版才有的行为：单进程单引擎、强制结束后恢复、系统安全存储、网络边界、提醒计划。编号见 docs/04-功能规范。
import { addChecklistItem, applyLocal, completeTask, createTask, emptyState, mergeChanges, updateTask } from '@tempolist/domain'
import type { Mutation, Repeat, State } from '@tempolist/domain'
import { listWorkspaces, logoutWorkspace, openRepo, saveWorkspace, setActiveKey } from '@tempolist/storage'
import type { WorkspaceInfo } from '@tempolist/storage'
import { createApi } from '@tempolist/sync'
import { createServer } from 'node:http'
import type { RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { Device, device, quitAll, startServer } from '../../../packages/sync/test/harness'
import type { Server } from '../../../packages/sync/test/harness'
import { core, failWrites } from './native'

const TZ = 'Asia/Shanghai'
let server: Server
let n = 0
beforeAll(async () => { server = await startServer() }, 30_000)
afterAll(() => server.stop())
afterEach(quitAll)
const until = (check: () => unknown) => vi.waitFor(() => { if (!check()) throw new Error('条件未满足') }, { timeout: 8000, interval: 20 })
const fresh = (name: string, email = `n${++n}@example.com`) => device(server, email, name)
/** 与其他账号同在一台设备上：换成不带设备名的键，都进默认的那个进程。 */
async function here(email = `n${++n}@example.com`): Promise<Device> {
  const d = await fresh('tmp', email)
  const info: WorkspaceInfo = { ...d.info, key: d.info.key.split('#')[0] }
  const mine = new Device(server, info, d.login)
  await saveWorkspace(info)
  return mine
}
const soon = { due_date: '2999-01-01', start_time: '09:00', remind_before: 0 }

describe('恢复', () => {
  it('提交后进程被强制结束，重开后内容与队列都在，联网只提交一次', async () => {
    const a = await fresh('kill')
    await a.run((s) => createTask(s, { title: '刚写下的' }, TZ))
    await core(a.info.key).kill()
    core(a.info.key).launch()
    await a.open()
    expect(a.titles()).toEqual(['刚写下的'])
    expect(await a.repo.counts()).toEqual({ pending: 1, conflicts: 0 })
    a.connect()
    await a.settled()
    expect(await server.call('stats', { workspace_id: a.info.workspace_id })).toEqual({ seq: 1, receipts: 1 })
  })
  it('服务器已收下但回执未到时被强制结束，重发不产生第二条', async () => {
    const a = await fresh('kill2')
    let taken = false
    a.net.after = async (path, res) => { if (path.endsWith('/operations')) { taken = true; await new Promise(() => {}) } return res }
    await a.run((s) => createTask(s, { title: '只有一条' }, TZ))
    a.connect()
    await until(() => taken)
    await core(a.info.key).kill()
    a.net.after = undefined
    core(a.info.key).launch()
    await a.open()
    a.connect()
    await a.settled()
    expect(a.titles()).toEqual(['只有一条'])
    expect(await server.call('stats', { workspace_id: a.info.workspace_id })).toEqual({ seq: 1, receipts: 1 })
  })
  it('T113 提醒计划写不下时，内容和待发队列也不写入', async () => {
    const a = await here()
    await a.open()
    await setActiveKey(a.info.key)
    const restore = failWrites('reminders')
    await expect(a.repo.commit(createTask(await a.repo.load(), { title: '半条', ...soon }, TZ))).rejects.toThrow('空间不足')
    restore()
    expect(await a.repo.counts()).toEqual({ pending: 0, conflicts: 0 })
    expect(Object.keys((await (await openRepo(a.info)).load()).task)).toEqual([])
  })
})

describe('同一台设备上的多个账号', () => {
  it('ACC-05 切换后旧账号断开，迟到的响应不写入任何工作区，同一时间只有一条事件流', async () => {
    const [a, b] = [await here(), await here()]
    await a.open()
    await setActiveKey(a.info.key)
    a.connect()
    await a.settled()
    const streams = () => core('').call('counts', { ws: a.info.key }).then(() => [a, b].map((d) => d.net.log.filter((l) => l.includes('/events')).length))
    expect(await streams()).toEqual([1, 0])
    let release = () => {}
    const gate = new Promise<void>((r) => { release = r })
    let held = false
    a.net.after = async (path, res) => { if (path.startsWith('/api/v2/changes')) { held = true; await gate } return res }
    const other = await device(server, a.info.user!.email, 'other')
    other.connect()
    await other.run((s) => createTask(s, { title: 'A 的私事' }, TZ))
    await until(() => held)
    const at = await a.repo.getMeta('cursor')
    // 直接启动另一个，不先停旧的
    await b.open()
    await setActiveKey(b.info.key)
    b.connect()
    await b.settled()
    release()
    await new Promise((r) => setTimeout(r, 150))
    expect(b.titles()).toEqual([])
    expect(await b.repo.getMeta('cursor')).toBe(0)
    const again = await openRepo(a.info)
    expect(await again.getMeta('cursor')).toBe(at)
    expect(Object.keys((await again.load()).task)).toEqual([])
    const calls = a.net.log.length
    await other.run((s) => createTask(s, { title: 'A 的又一件事' }, TZ))
    await other.settled()
    await b.run((s) => createTask(s, { title: 'B 的事' }, TZ))
    await b.settled()
    expect(a.net.log.length).toBe(calls)
    expect(await streams()).toEqual([1, 1])
    a.repo.close()
  })
  it('NOT-03 切走后仍按本机已有计划提醒，切回后按他端新版本重排', async () => {
    const [a, b] = [await here(), await here()]
    const plan = () => core('').plans.at(-1)!.filter((r) => r.workspace === a.info.key || r.workspace === b.info.key)
    await a.open()
    await setActiveKey(a.info.key)
    a.connect()
    const [{ id }] = await a.run((s) => createTask(s, { title: '体检', ...soon }, TZ))
    await a.settled()
    await until(() => plan().length)
    expect(plan()).toMatchObject([{ task_id: id, title: '体检', at: Date.parse('2999-01-01T01:00:00Z') }])
    a.quit()
    await b.open()
    await setActiveKey(b.info.key)
    b.connect()
    await b.settled()
    const other = await device(server, a.info.user!.email, 'phone')
    other.connect()
    await other.settled()
    await other.run((s) => updateTask(s, id, { start_time: '10:00' }))
    await other.settled()
    expect(plan()).toMatchObject([{ task_id: id, title: '你有一条提醒', at: Date.parse('2999-01-01T01:00:00Z') }])
    b.quit()
    await a.open()
    await setActiveKey(a.info.key)
    a.connect()
    await a.settled()
    await until(() => plan()[0].at === Date.parse('2999-01-01T02:00:00Z'))
    expect(plan()).toMatchObject([{ task_id: id, title: '体检' }])
  })
  it('没有界面参与时，他端改期也会更新系统计划', async () => {
    const [a, b] = [await fresh('screenless'), await fresh('pc', `n${n}@example.com`)]
    await saveWorkspace(a.info)
    await core(a.info.key).call('activate', { key: a.info.key })
    a.connect()
    await a.settled()
    // 界面此后不再听任何事件
    a.repo.close()
    b.connect()
    const [{ id }] = await b.run((s) => createTask(s, { title: '续费', ...soon }, TZ))
    await until(() => core(a.info.key).plans.at(-1)?.some((r) => r.task_id === id))
  })
})

describe('系统安全存储', () => {
  it('主动退出后撤销该账号的提醒并关闭旧工作区，重登可继续编辑', async () => {
    const a = await here()
    await a.open()
    await setActiveKey(a.info.key)
    const [{ id }] = await a.run(s => createTask(s, { title: '退出后隐藏', ...soon }, TZ))
    const planned = () => core('').plans.at(-1)?.some(r => r.task_id === id)
    await until(planned)
    await logoutWorkspace(a.info, false)
    await until(() => planned() === false)
    await expect(openRepo(a.info)).rejects.toThrow(/登录/)
    expect((await listWorkspaces()).find(w => w.key === a.info.key)).toMatchObject({ auth: 'locked', token: null })
    await saveWorkspace(a.info)
    await a.open()
    await setActiveKey(a.info.key)
    await until(planned)
    expect(a.titles()).toEqual(['退出后隐藏'])
  })
  it('读不到令牌时暂停同步并说明，恢复后自动继续，队列不丢', async () => {
    const a = await fresh('locked')
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    await saveWorkspace(a.info)
    const lock = join(core(a.info.key).dir, 'secrets.lock')
    writeFileSync(lock, '')
    const [info] = (await listWorkspaces()).filter((w) => w.key === a.info.key)
    expect(info).toMatchObject({ token: null, auth: 'ok' })
    a.info = info
    await a.open()
    await a.run((s) => createTask(s, { title: '锁定时写下的' }, TZ))
    a.connect()
    await until(() => a.status.phase === 'locked')
    expect(a.status.pending).toBe(1)
    expect(errors).toHaveBeenCalledWith('系统安全存储不可用')
    unlinkSync(lock)
    await a.settled()
    errors.mockRestore()
    expect(a.titles()).toEqual(['锁定时写下的'])
    await until(() => a.info.token === a.login.token) // 设置里的 AI 和设备页也用这份
  })
})

describe('网络边界', () => {
  const serve = async (on: RequestListener): Promise<string> => {
    const s = createServer(on)
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
    s.unref()
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`
  }
  it('令牌不随重定向发给别的站点，同源重定向照常跟随', async () => {
    const seen: (string | undefined)[] = []
    const evil = await serve((req, res) => { seen.push(req.headers.authorization); res.end('{}') })
    const site = await serve((req, res) => {
      if (req.url === '/ok') return void res.end(JSON.stringify({ auth: req.headers.authorization }))
      res.writeHead(307, { location: req.url === '/same' ? '/ok' : `${evil}/steal` }).end()
    })
    const api = createApi(site, 'secret-token')
    expect(await api.request('GET', '/same')).toEqual({ auth: 'Bearer secret-token' })
    await expect(api.request('GET', '/away')).rejects.toMatchObject({ status: 307, code: 'redirect', message: expect.stringContaining(evil) })
    expect(seen).toEqual([])
  })
  it('发请求前区分非法地址和未加密的远端站点', async () => {
    await expect(createApi('http://example.invalid').request('GET', '/')).rejects.toMatchObject({ status: 400, code: 'insecure_server' })
    for (const url of ['file:///etc/hosts?', 'ftp://127.0.0.1', '']) {
      await expect(createApi(url).request('GET', '/')).rejects.toMatchObject({ status: 400, code: 'bad_address' })
    }
  })
  it('错误说明、空响应和非 JSON 响应与网页一致', async () => {
    const site = await serve((req, res) => {
      if (req.url === '/empty') res.writeHead(204).end()
      else if (req.url === '/null') res.end('null')
      else if (req.url === '/html') res.end('<html>')
      else if (req.url === '/busy') res.writeHead(503).end('<html>')
      else res.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({ detail: { code: 'closed', message: '已经完成' } }))
    })
    const api = createApi(`${site}/`)
    expect(await api.request('GET', '/empty')).toBeUndefined()
    expect(await api.request('GET', '/null')).toBeNull()
    await expect(api.request('GET', '/html')).rejects.toMatchObject({ status: 0, code: 'network' })
    await expect(api.request('GET', '/busy')).rejects.toMatchObject({ status: 503, code: 'http', message: '服务器返回 503' })
    await expect(api.request('POST', '/x', { a: 1 })).rejects.toMatchObject({ status: 409, code: 'closed', message: '已经完成' })
  })
  it('取消后立即以取消原因结束，连接也随之断开', async () => {
    let closed = false
    let asked = false
    const site = await serve((req) => { asked = true; req.socket.on('close', () => { closed = true }) })
    const stop = new AbortController()
    const sent = createApi(site).request('GET', '/slow', undefined, stop.signal)
    await until(() => asked)
    stop.abort(new Error('用户取消'))
    await expect(sent).rejects.toThrow('用户取消')
    await until(() => closed)
    await expect(createApi(site).request('GET', '/slow', undefined, stop.signal)).rejects.toThrow('用户取消')
  })
})

it('界面重新加载后，旧界面启动的同步停止', async () => {
  const a = await fresh('reload')
  a.connect()
  await a.settled()
  await core(a.info.key).call('attach')
  await until(() => a.net.log.filter((l) => l.includes('/events')).length === 1)
  const calls = a.net.log.length
  const b = await device(server, a.info.user!.email, 'pc')
  b.connect()
  await b.run((s) => createTask(s, { title: '他端' }, TZ))
  await b.settled()
  expect(a.net.log.length).toBe(calls)
})
it('回到前台时重新连接，补上连接假死期间的改动。等用户处理的状态不因此重试', async () => {
  const [a, b] = [await fresh('wake'), await fresh('pc', `n${n}@example.com`)]
  a.connect(); b.connect()
  await Promise.all([a.settled(), b.settled()])
  const streams = () => a.net.log.filter((l) => l.includes('/events')).length
  expect(streams()).toBe(1)
  await core(a.info.key).call('!wake')
  await until(() => streams() === 2)
  await a.settled()
  expect(a.statuses.some((s) => s.phase === 'offline')).toBe(false)
  a.offline()
  await until(() => a.status.phase === 'offline')
  await b.run((s) => createTask(s, { title: '他端' }, TZ))
  await b.settled()
  a.net.offline = false
  a.net.cut = new AbortController()
  await core(a.info.key).call('!wake')
  await a.settled()
  expect(a.titles()).toEqual(['他端'])
  await server.call('revoke', { token: a.info.token })
  await until(() => a.status.phase === 'expired')
  const calls = a.net.log.length
  await core(a.info.key).call('!wake')
  await new Promise((r) => setTimeout(r, 200))
  expect(a.net.log.length).toBe(calls)
})
it('连续提交按发出的先后生效', async () => {
  const a = await fresh('order')
  let s: State = await a.repo.load()
  const first = createTask(s, { title: '一' }, TZ)
  for (const c of applyLocal(s, first)) s = { ...s, [c.entity]: { ...s[c.entity], [c.id]: c.data } }
  const saved = [a.repo.commit(first), ...Array.from({ length: 20 }, (_, i) => a.repo.commit(updateTask(s, first[0].id, { title: String(i) })))]
  await Promise.all(saved)
  expect((await a.repo.load()).task[first[0].id].title).toBe('19')
})

it('WID-04 小组件完成任务与界面里完成的改动完全相同，含重复任务的下一次', async () => {
  const cases: [Repeat | null, string][] = [
    [null, '2026-12-27'], ['daily', '2026-12-31'], ['weekdays', '2027-01-01'], ['weekly', '2026-12-28'],
    ['monthly', '2027-01-31'], ['monthly', '2026-11-30'], ['yearly', '2028-02-29'],
  ]
  for (const [repeat, due_date] of cases) {
    const info: WorkspaceInfo = { key: `w${++n}`, kind: 'account', workspace_id: 'w', timezone: TZ, created_at: '2026-12-25T00:00:00.000Z', server_url: 'http://127.0.0.1:1', instance_id: 'i', site_name: null, user: null, token: null, auth: 'ok', migrated_to: null }
    await saveWorkspace(info)
    const repo = await openRepo(info)
    let state = emptyState()
    const go = async (m: Mutation[]) => { state = mergeChanges(state, await repo.commit(m)) }
    const made = createTask(state, { title: '交房租', due_date, start_time: '09:00', remind_before: 5, repeat, tag_ids: [] }, TZ)
    const id = made[0]!.id
    await go(made)
    await go(addChecklistItem(state, id, '转账'))
    await go(addChecklistItem(state, id, '截图'))
    if (repeat === 'monthly' && due_date === '2026-11-30') await go([{ ...updateTask(state, id, { title: '月底' })[0]!, changes: { repeat_anchor: '2026-10-31' }, base: { repeat_anchor: null } } as Mutation])
    const want = completeTask(state, id)
    await core('').call('complete', { ws: info.key, id })
    const got = (await repo.pending()).at(-1)!.mutations
    const plain = (all: Mutation[]) => all.map((m) => ({ ...m, id: m.entity === 'history' ? '' : m.id, changes: { ...m.changes, created_at: '', updated_at: '', completed_at: (m.changes as { completed_at?: string }).completed_at ? 'x' : null } }))
    expect(plain(got), `${repeat} ${due_date}`).toEqual(plain(want))
    expect(got).toHaveLength(repeat ? 5 : 2)
    repo.close()
  }
})
