// @vitest-environment jsdom
// 迁移向导、文件恢复和跨站授权，对真实服务端运行。编号对应 docs/04-功能规范/04-迁移与备份.md。
import '../../storage/test/idb'
import type { Login, Server } from '../../sync/test/harness'
import { ENTITY_TYPES, abandonTask, applyLocal, completeTask, create, createTask, emptyState, mergeChanges, newId, trashTask, updateTask } from '@tempolist/domain'
import type { Mutation, State, Task } from '@tempolist/domain'
import { accountKey, createLocalWorkspace, listWorkspaces, openRepo, saveWorkspace, setActiveKey } from '@tempolist/storage'
import type { WorkspaceInfo } from '@tempolist/storage'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { activate, deactivate, run, useApp } from '../src/store'
import TransferConsent, { DataSettings, openMigration } from '../src/transfer'
import { accountTarget, authorizeUrl, outlook, reset, useTransfer, workspaceSource } from '../src/transfer/engine'
import { collect, pack, unpack } from '../src/transfer/package'
import { PanelHost, ToastHost } from '../src/ui'

const TZ = 'Asia/Shanghai'
const user = userEvent.setup()
let server: Server
let sent: string[] = []
/** 返回替换后的响应，抛错则等同断网。 */
let meddle: ((path: string, res: Response) => Response | Promise<Response>) | null = null
let cut: (path: string) => boolean = () => false

// jsdom 的 AbortSignal 不被 Node 的 fetch 接受，改为在外面响应取消。同时补上浏览器跨域必带的 Origin。
const real = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const path = String(input).replace(/^https?:\/\/[^/]+/, '')
  sent.push(`${init?.method} ${path}`)
  if (cut(path)) throw new TypeError('fetch failed')
  const { signal, ...rest } = init ?? {}
  signal?.throwIfAborted()
  const res = await real(input, { ...rest, headers: { ...(init?.headers as Record<string, string>), Origin: location.origin } })
  signal?.throwIfAborted()
  return meddle ? meddle(path, res) : res
}
const go = { to: '' }
const { location: page } = window
vi.stubGlobal('location', {
  get origin() { return page.origin }, get host() { return page.host }, get pathname() { return page.pathname }, get search() { return page.search },
  get hash() { return page.hash }, assign: (url: string) => { go.to = url },
})
const files: Blob[] = []
URL.createObjectURL = (b) => { files.push(b as Blob); return 'blob:x' }
URL.revokeObjectURL = () => {}
HTMLAnchorElement.prototype.click = () => {}
// jsdom 的 Blob 没有 arrayBuffer
Blob.prototype.arrayBuffer ??= function (this: Blob) {
  return new Promise((done) => {
    const reader = new FileReader()
    reader.onload = () => done(reader.result as ArrayBuffer)
    reader.readAsArrayBuffer(this)
  })
}

/** 与同步测试共用 server.py。jsdom 下 import.meta.url 不是文件地址，不能直接用那边的启动函数。 */
async function startServer(): Promise<Pick<Server, 'url' | 'call' | 'stop'>> {
  const cwd = resolve('server')
  const child = spawn('uv', ['run', 'python', resolve('packages/sync/test/server.py')], { cwd, env: { ...process.env, PYTHONPATH: cwd }, stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => JSON.parse((await lines.next()).value!)
  const { port } = await next()
  return {
    url: `http://127.0.0.1:${port}`,
    call: (cmd, args = {}) => { child.stdin.write(JSON.stringify({ cmd, ...args }) + '\n'); return next() },
    stop: () => { child.stdin.end() },
  }
}
beforeAll(async () => { server = await startServer() }, 30_000)
afterAll(() => server.stop())
beforeEach(async () => {
  for (const w of await listWorkspaces()) await saveWorkspace({ ...w, migrated_to: w.migrated_to ?? 'gone', token: null })
  Object.assign(go, { to: '' })
  files.length = 0
  history.replaceState(null, '', '/')
})
afterEach(() => {
  cleanup()
  deactivate()
  reset()
  sent = []
  meddle = null
  cut = () => false
})

let n = 0
async function account(): Promise<WorkspaceInfo> {
  const email = `t${++n}@example.com`
  const r = await server.call<Login>('login', { email, device_id: newId() })
  const info: WorkspaceInfo = {
    key: accountKey(r.instance_id, r.user_id, r.workspace_id), kind: 'account', workspace_id: r.workspace_id, timezone: TZ, created_at: '2026-12-01T00:00:00.000Z',
    server_url: server.url, instance_id: r.instance_id, site_name: '测试站', user: { id: r.user_id, email, name: email, role: 'standard' }, token: r.token, auth: 'ok', migrated_to: null,
  }
  await saveWorkspace(info)
  return info
}
const ask = async (info: WorkspaceInfo, method: string, path: string, body?: unknown) =>
  (await real(server.url + path, { method, headers: { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json()
const put = async (info: WorkspaceInfo, mutations: Mutation[]) => {
  const { results } = await ask(info, 'POST', '/api/v2/operations', { operations: [{ operation_id: newId(), mutations }] })
  expect(results[0].status).toBe('applied')
}
async function remote(info: WorkspaceInfo): Promise<State> {
  let s = emptyState()
  for (let query = ''; ;) {
    const { version, items, next } = await ask(info, 'GET', `/api/v2/snapshot${query}`)
    s = mergeChanges(s, items.map((i: object) => ({ ...i, deleted: false })))
    if (!next) return s
    query = `?version=${version}&page=${encodeURIComponent(next)}`
  }
}
const build = (...steps: ((s: State) => Mutation[])[]): State => steps.reduce((s, step) => mergeChanges(s, applyLocal(s, step(s))), emptyState())
const byTitle = (s: State, title: string) => Object.values(s.task).find((t) => t.title === title)!

/** 规范给定的 20 条：12 未完成、4 已完成、2 已放弃、2 垃圾桶，其一删除前已完成。 */
function local20(): State {
  const work = create('list', { name: '工作', icon: '', color: '#111111', sort_order: 0 })
  const tag = create('tag', { name: '产品', color: '#222222', sort_order: 0 })
  let s = build(() => [work, tag])
  const add = (step: (s: State) => Mutation[]) => { s = mergeChanges(s, applyLocal(s, step(s))) }
  for (let i = 0; i < 20; i++) add((x) => createTask(x, { title: i ? `本地 ${i}` : '同名任务', list_id: work.id, tag_ids: [tag.id], parent_id: i === 2 ? byTitle(x, '本地 1').id : null }, TZ))
  for (const i of [12, 13, 14, 15, 19]) add((x) => completeTask(x, byTitle(x, `本地 ${i}`).id))
  for (const i of [16, 17]) add((x) => abandonTask(x, byTitle(x, `本地 ${i}`).id))
  for (const i of [18, 19]) add((x) => trashTask(x, byTitle(x, `本地 ${i}`).id))
  return s
}
const asCreates = (s: State): Mutation[] => ENTITY_TYPES.flatMap((entity) => Object.values(s[entity]).map(({ id, version: _v, ...changes }) => ({ entity, id, action: 'create', changes }) as Mutation))
async function localWith(state: State): Promise<WorkspaceInfo> {
  const info = await createLocalWorkspace(TZ)
  const repo = await openRepo(info)
  await repo.commit(asCreates(state))
  repo.close()
  await setActiveKey(info.key)
  return info
}
async function remote30(info: WorkspaceInfo): Promise<void> {
  const work = create('list', { name: '工作', icon: '', color: '#333333', sort_order: 0 })
  const s = build(() => [work], ...Array.from({ length: 30 }, (_, i) => (x: State) => createTask(x, { title: i ? `云端 ${i}` : '同名任务', list_id: work.id }, TZ)))
  await put(info, asCreates(s))
}
const open = async (info: WorkspaceInfo) => {
  await activate(await openRepo(info))
  render(<><DataSettings /><PanelHost /><ToastHost /></>)
}
// 预览读取完之前「开始迁移」不可点，点禁用的按钮没有效果，所以等到可用再点
const click = async (name: string | RegExp) => {
  const button = await screen.findByRole<HTMLButtonElement>('button', { name })
  await waitFor(() => expect(button.disabled).toBe(false))
  await user.click(button)
}
const heading = (name: string) => screen.findByRole('heading', { name: new RegExp(name) }, { timeout: 8000 })
const saved = async (key: string) => (await listWorkspaces()).find((w) => w.key === key)!
const uploads = () => sent.filter((s) => /^(PUT|POST) .*\/(imports|operations)/.test(s))

test('IMP-01、02、04 预览取消不上传，确认后 20 加 30 得 50，期间的编辑一并补上', async () => {
  const [cloud, info] = [await account(), await localWith(local20())]
  await remote30(cloud)
  const otherTab = await openRepo(info)
  await open(info)
  await click(/迁入账号或其他站点/)
  await click(new RegExp(cloud.user!.email))
  const dialog = await screen.findByRole('dialog')
  expect(await within(dialog).findByText(/「工作」→「工作（本地）」/)).toBeTruthy()
  expect(dialog.textContent).toContain(cloud.user!.email)
  expect(dialog.textContent).toContain(new URL(server.url).host)
  expect(within(dialog).getByLabelText('将要迁入').textContent).toMatch(/^任务20未完成12已完成4已放弃2垃圾桶2清单1标签1/)
  await click('取消')
  expect(uploads()).toEqual([])
  expect(Object.keys((await remote(cloud)).task)).toHaveLength(30)

  await click(new RegExp(cloud.user!.email))
  await click('开始迁移')
  await heading('核对后完成')
  expect(Object.keys((await remote(cloud)).task)).toHaveLength(30)
  // 上传之后、完成之前继续编辑和新增
  expect(await run((s) => updateTask(s, byTitle(s, '本地 5').id, { title: '迁移期间改过' }))).toBe(true)
  await run((s) => createTask(s, { title: '迁移期间新增' }, TZ))
  await click('完成迁移')
  await heading('迁移完成')

  const after = await remote(cloud)
  expect(Object.keys(after.task)).toHaveLength(51)
  expect(Object.values(after.task).filter((t) => t.title === '同名任务')).toHaveLength(2)
  expect(byTitle(after, '迁移期间改过')).toBeTruthy()
  expect(byTitle(after, '本地 2').parent_id).toBe(byTitle(after, '本地 1').id)
  expect(byTitle(after, '本地 19')).toMatchObject({ status: 'done', deleted_at: expect.any(String) })
  expect(Object.values(after.list).map((l) => l.name).sort()).toEqual(['工作', '工作（本地）'])

  // 切到账号，本地留作只读副本
  expect(useApp.getState().info!.key).toBe(cloud.key)
  expect((await saved(info.key)).migrated_to).toBe(cloud.key)
  expect((await workspaceSource(info).items()).size).toBeGreaterThan(20)
  expect((await screen.findByRole('button', { name: /已迁移的本地副本/ })).textContent).toContain('只读')
  await activate(await openRepo(await saved(info.key)))
  expect(await run((s) => createTask(s, { title: '不该写入' }, TZ))).toBe(false)
  // 迁移前就开着的另一个标签页也不能再写进旧工作区，否则改动会留在没有入口的地方
  await expect(otherTab.commit(createTask(emptyState(), { title: '另一标签页' }, TZ))).rejects.toThrow('已迁入账号')
  otherTab.close()
})

async function toReview(cloud: WorkspaceInfo) {
  await click(/迁入账号或其他站点/)
  await click(new RegExp(cloud.user!.email))
  await click('开始迁移')
  await heading('核对后完成')
}

test('IMP-05 丢失提交回执，重试时核对同一批，不重复提交', async () => {
  const [cloud, info] = [await account(), await localWith(local20())]
  await remote30(cloud)
  await open(info)
  await toReview(cloud)
  meddle = (path, res) => { if (path.endsWith('/commit')) throw new TypeError('连接中断'); return res }
  await click('完成迁移')
  await heading('迁移没有完成')
  expect((await saved(info.key)).migrated_to).toBeNull()
  expect(Object.keys((await remote(cloud)).task)).toHaveLength(50)
  meddle = null
  // 重启应用后从入口继续
  cleanup(); deactivate(); reset()
  sent = []
  await open(await saved(info.key))
  await click(/迁入账号或其他站点/)
  await click('继续迁移')
  await heading('迁移完成')
  expect(sent.filter((s) => s.endsWith('/commit'))).toEqual([])
  expect(Object.keys((await remote(cloud)).task)).toHaveLength(50)
  expect((await saved(info.key)).migrated_to).toBe(cloud.key)
})

test('IMP-05 回执丢失后本地又有改动，补齐这一项才停用本地工作区', async () => {
  const [cloud, info] = [await account(), await localWith(local20())]
  await open(info)
  await toReview(cloud)
  meddle = (path, res) => { if (path.endsWith('/commit')) throw new TypeError('连接中断'); return res }
  await click('完成迁移')
  await heading('迁移没有完成')
  meddle = null
  expect(await run((s) => updateTask(s, byTitle(s, '本地 5').id, { title: '回执丢失后改的' }))).toBe(true)
  await click('重试')
  await heading('核对后完成')
  expect((await saved(info.key)).migrated_to).toBeNull()
  const clash = await screen.findByRole('group', { name: /任务「本地 5」/ })
  await user.click(within(clash).getByRole('button', { name: /使用导入版本/ }))
  await click('完成迁移')
  await heading('迁移完成')
  const after = await remote(cloud)
  expect(Object.keys(after.task)).toHaveLength(20)
  expect(byTitle(after, '回执丢失后改的')).toBeTruthy()
})

test('IMP-05 目标核对不符时保留可编辑的源工作区', async () => {
  const [cloud, info] = [await account(), await localWith(local20())]
  await open(info)
  await toReview(cloud)
  meddle = async (path, res) => (path.endsWith('/commit') ? Response.json({ ...(await res.json()), digest: 'f'.repeat(64) }) : res)
  await click('完成迁移')
  expect((await screen.findByRole('alert')).textContent).toContain('核对结果与本机不一致')
  expect((await saved(info.key)).migrated_to).toBeNull()
  expect(useApp.getState().info!.key).toBe(info.key)
  expect(await run((s) => createTask(s, { title: '仍可编辑' }, TZ))).toBe(true)
})

test('IMP-04 上传中断并重启，从已有进度继续，每项只出现一次', async () => {
  let big = local20()
  for (let i = 0; i < 500; i++) big = mergeChanges(big, applyLocal(big, createTask(big, { title: `更多 ${i}` }, TZ)))
  const [cloud, info] = [await account(), await localWith(big)]
  await open(info)
  cut = (path) => /chunks\/[2-9]/.test(path)
  await click(/迁入账号或其他站点/)
  await click(new RegExp(cloud.user!.email))
  await click('开始迁移')
  await heading('迁移没有完成')
  expect((await remote(cloud)).task).toEqual({})
  cleanup(); deactivate(); reset()
  cut = () => false
  await open(info)
  await run((s) => createTask(s, { title: '中断后新增' }, TZ))
  sent = []
  await click(/迁入账号或其他站点/)
  await click('继续迁移')
  await heading('核对后完成')
  expect(sent.filter((s) => s.startsWith('PUT')).every((s) => !/chunks\/[01]$/.test(s))).toBe(true)
  await click('完成迁移')
  await heading('迁移完成')
  expect(Object.keys((await remote(cloud)).task)).toHaveLength(521)
})

test('IMP-03、12 同 ID 异内容逐项选择，目标又有改动时重新核对', async () => {
  const state = local20()
  const [mine, other] = [byTitle(state, '本地 3'), byTitle(state, '本地 4')]
  const [cloud, info] = [await account(), await localWith(state)]
  const theirs = (t: Task, title: string) => ({ entity: 'task', id: t.id, action: 'create', changes: { ...t, id: undefined, version: undefined, title, list_id: null, tag_ids: [] } }) as unknown as Mutation
  await put(cloud, [theirs(mine, '云端 3'), theirs(other, '云端 4')])
  await open(info)
  await toReview(cloud)
  const finish = await screen.findByRole('button', { name: '完成迁移' })
  expect(finish).toHaveProperty('disabled', true)
  const [a, b] = [await screen.findByRole('group', { name: /云端 3/ }), await screen.findByRole('group', { name: /云端 4/ })]
  expect(a.textContent).toMatch(/标题：云端 3[\s\S]*标题：本地 3/)
  await user.click(within(a).getByRole('button', { name: /保留目标版本/ }))
  expect(finish).toHaveProperty('disabled', true)
  await user.click(within(b).getByRole('button', { name: /使用导入版本/ }))
  // 选好之后，另一台设备改了同一条
  const now = (await remote(cloud)).task[other.id]
  await put(cloud, [{ entity: 'task', id: other.id, action: 'update', base_version: now.version, changes: { title: '另一端的新值', updated_at: now.updated_at }, base: { title: now.title } } as Mutation])
  await user.click(finish)
  expect(await screen.findByText(/请重新核对/)).toBeTruthy()
  expect((await remote(cloud)).task[other.id].title).toBe('另一端的新值')
  expect(await run((s) => updateTask(s, mine.id, { priority: 2 }))).toBe(true)
  await user.click(within(await screen.findByRole('group', { name: /云端 3/ })).getByRole('button', { name: /保留目标版本/ }))
  await user.click(within(await screen.findByRole('group', { name: /另一端的新值/ })).getByRole('button', { name: /保留目标版本/ }))
  await click('完成迁移')
  await heading('迁移完成')
  const after = await remote(cloud)
  expect([after.task[mine.id].title, after.task[other.id].title]).toEqual(['云端 3', '另一端的新值'])
})

test('放弃迁移后目标没有内容，源工作区不变', async () => {
  const [cloud, info] = [await account(), await localWith(local20())]
  await open(info)
  await toReview(cloud)
  await click('放弃')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect((await remote(cloud)).task).toEqual({})
  expect((await saved(info.key)).migrated_to).toBeNull()
  await click(/迁入账号或其他站点/)
  expect(await screen.findByText(/选择迁入哪个账号/)).toBeTruthy()
})

test('IMP-10 空的本地工作区提示没有可迁移的内容', async () => {
  await account()
  await open(await localWith(emptyState()))
  await click(/迁入账号或其他站点/)
  expect(await screen.findByText(/没有可迁移的内容/)).toBeTruthy()
  await user.click(screen.getAllByRole('button', { name: /导出备份/ })[0])
  expect(files).toEqual([])
})

// —— 文件备份 ——

const choose = async (bytes: Uint8Array | Blob, name = 'a.tempolist') =>
  user.upload(screen.getByLabelText('选择备份文件'), new File([bytes as BlobPart], name))

test('IMP-07、08 导出不改源端，恢复到另一个本地工作区，取消不写入，重复恢复不产生副本', async () => {
  const state = local20()
  const info = await localWith(state)
  await open(info)
  await click(/导出备份/)
  expect(files).toHaveLength(1)
  expect(useApp.getState().state).toEqual((await (await openRepo(info)).load()))
  const [backup] = files
  const { items } = await unpack(new Uint8Array(await backup.arrayBuffer()))
  expect(items).toEqual(collect(state))

  cleanup()
  const other = await localWith(build(() => [create('list', { name: '工作', icon: '', color: '#444444', sort_order: 0 })], (s) => createTask(s, { title: '原有', list_id: Object.keys(s.list)[0] }, TZ)))
  await open(other)
  await choose(backup)
  expect(await screen.findByText(/「工作」→「工作（本地）」/)).toBeTruthy()
  await click('取消')
  expect(Object.keys(useApp.getState().state.task)).toHaveLength(1)
  for (let round = 0; round < 2; round++) {
    await choose(backup)
    await click('确认恢复')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const now = useApp.getState().state
    expect(Object.keys(now.task)).toHaveLength(21)
    expect(Object.values(now.list).map((l) => l.name).sort()).toEqual(['工作', '工作（本地）'])
    expect(byTitle(now, '本地 1').list_id).toBe(Object.keys(state.list)[0])
    expect(byTitle(now, '原有').list_id).not.toBe(Object.keys(state.list)[0])
  }
  expect(sent).toEqual([])
})

test('IMP-03 恢复旧备份时同一任务内容不同，逐项选择后写入', async () => {
  const state = local20()
  const info = await localWith(state)
  await open(info)
  const backup = await pack(collect(state), { workspace_id: info.workspace_id, timezone: TZ })
  const id = byTitle(state, '本地 7').id
  await run((s) => updateTask(s, id, { title: '后来改的' }))
  await choose(backup)
  const clash = await screen.findByRole('group', { name: /后来改的/ })
  const confirm = screen.getByRole('button', { name: '确认恢复' })
  expect(confirm).toHaveProperty('disabled', true)
  await user.click(within(clash).getByRole('button', { name: /使用导入版本/ }))
  await user.click(confirm)
  await waitFor(() => expect(useApp.getState().state.task[id].title).toBe('本地 7'))
  expect(Object.keys(useApp.getState().state.task)).toHaveLength(20)
})

test('IMP-11 坏文件说明原因且不写入，换有效文件后可继续', async () => {
  const info = await localWith(emptyState())
  await open(info)
  await choose(new TextEncoder().encode('不是备份'))
  expect((await screen.findByRole('alert')).textContent).toContain('已损坏')
  await click('关闭')
  const empty = await pack(new Map(), { workspace_id: info.workspace_id, timezone: TZ })
  await choose(empty)
  expect(await screen.findByText(/没有可恢复的内容/)).toBeTruthy()
  await click('关闭')
  await choose(await pack(collect(local20()), { workspace_id: newId(), timezone: TZ }))
  await click('确认恢复')
  await waitFor(() => expect(Object.keys(useApp.getState().state.task)).toHaveLength(20))
})

test('文件导入账号走同样的上传和核对，不停用任何工作区', async () => {
  const cloud = await account()
  await remote30(cloud)
  await open(cloud)
  await choose(await pack(collect(local20()), { workspace_id: newId(), timezone: TZ }))
  expect(await screen.findByText(/「工作」→「工作（本地）」/)).toBeTruthy()
  expect(uploads()).toEqual([])
  await click('开始导入')
  await heading('核对后完成')
  await click('完成导入')
  await heading('导入完成')
  expect(Object.keys((await remote(cloud)).task)).toHaveLength(50)
  expect((await saved(cloud.key)).migrated_to).toBeNull()
})

// —— 跨站 ——

/** 目标站点上的确认页。返回带回来源站的地址。 */
async function consent(url: string, cloud: WorkspaceInfo, answer: '允许' | '拒绝'): Promise<URL> {
  cleanup()
  go.to = ''
  const at = new URL(url)
  history.replaceState(null, '', at.pathname + at.search)
  await activate(await openRepo(cloud))
  render(<TransferConsent />)
  expect(screen.getByText(location.origin)).toBeTruthy()
  expect(screen.getByText(cloud.user!.email)).toBeTruthy()
  await click(answer)
  await waitFor(() => expect(go.to).not.toBe(''))
  cleanup()
  return new URL(go.to)
}
const comeBack = async (info: WorkspaceInfo, back: URL) => {
  expect(back.origin).toBe(location.origin)
  history.replaceState(null, '', '/' + back.hash)
  await open(info)
  openMigration()
}

test('IMP-06 拒绝不导入，授权后在源站完成，凭据只用于这一次', async () => {
  const [cloud, info] = [await account(), await localWith(local20())]
  await remote30(cloud)
  let back = await consent(await authorizeUrl(workspaceSource(info), server.url, '测试站'), cloud, '拒绝')
  await comeBack(info, back)
  expect((await screen.findByRole('alert')).textContent).toContain('没有同意')
  expect(location.hash).toBe('')
  cleanup()

  back = await consent(await authorizeUrl(workspaceSource(info), server.url, '测试站'), cloud, '允许')
  // 目标账号不在本机登记，如同真正的另一个站点
  await saveWorkspace({ ...cloud, token: null, auth: 'expired' })
  await comeBack(info, back)
  expect(await screen.findByText(cloud.user!.email)).toBeTruthy()
  expect(uploads().filter((s) => !s.endsWith('/transfer/token'))).toEqual([])
  await click('开始迁移')
  await heading('核对后完成')
  expect(screen.getByText(/「工作」→「工作（本地）」/)).toBeTruthy()
  await click('完成迁移')
  await heading('迁移完成')
  expect(Object.keys((await remote(cloud)).task)).toHaveLength(50)
  expect((await saved(info.key)).migrated_to).toBe(cloud.key)
  expect(await run((s) => createTask(s, { title: '不该写入' }, TZ))).toBe(false)
  expect(screen.getByRole('link', { name: /打开/ }).getAttribute('href')).toBe(server.url)
})

test('IMP-06 对不上的 state 和重复使用的授权码都不导入', async () => {
  const [cloud, info] = [await account(), await localWith(local20())]
  const back = await consent(await authorizeUrl(workspaceSource(info), server.url, '测试站'), cloud, '允许')
  const forged = new URL(back)
  forged.hash = back.hash.replace(/state=[^&]+/, `state=${newId()}`)
  await comeBack(info, forged)
  expect((await screen.findByRole('alert')).textContent).toContain('对不上')
  cleanup()
  await comeBack(info, back)
  expect((await screen.findByRole('alert')).textContent).toContain('对不上')
  expect(uploads()).toEqual([])
})

test('IMP-06 不向明文远端发起迁移授权', async () => {
  const info = await localWith(local20())
  await expect(authorizeUrl(workspaceSource(info), 'http://target.example', '目标站')).rejects.toThrow('HTTPS')
})

test('迁移目标与本机账号的站点不符时不使用账号令牌', async () => {
  const target = accountTarget(await account())
  cut = () => true
  const before = sent.length
  await expect(outlook({ ...target, server: 'https://other.example' }, new Map())).rejects.toMatchObject({ status: 401 })
  expect(sent).toHaveLength(before)
})

test('IMP-06 来源地址无效时不给授权', async () => {
  const cloud = await account()
  await activate(await openRepo(cloud))
  for (const bad of ['javascript:alert(1)', 'http://a.example', 'https://a.example/path', '']) {
    history.replaceState(null, '', `/transfer/authorize?${new URLSearchParams({ source: bad, state: 's', challenge: 'c'.repeat(43) })}`)
    render(<TransferConsent />)
    expect(screen.getByRole('heading', { name: '迁移请求无效' })).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
    cleanup()
  }
  expect(useTransfer.getState().phase).toBe('idle')
})
