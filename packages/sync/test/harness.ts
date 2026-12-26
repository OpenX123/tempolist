/// <reference types="node" />
// 真实服务端加若干台「设备」。每台设备有独立的 IndexedDB、会话和可单独切断的网络。
import { relay } from '../../storage/test/idb'
import { mergeChanges, newId } from '@tempolist/domain'
import type { Mutation, State, Task } from '@tempolist/domain'
import { accountKey, openRepo } from '@tempolist/storage'
import type { SyncRepo, WorkspaceInfo } from '@tempolist/storage'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { vi } from 'vitest'
import { localStatus, startEngine } from '@tempolist/sync'
import type { Engine, SyncStatus } from '@tempolist/sync'

export interface Login { token: string; user_id: string; workspace_id: string; instance_id: string }
export interface Server { url: string; call<T = Record<string, never>>(cmd: string, args?: object): Promise<T>; stop(): void }

export async function startServer(): Promise<Server> {
  const cwd = fileURLToPath(new URL('../../../server', import.meta.url))
  const script = fileURLToPath(new URL('./server.py', import.meta.url))
  const child = spawn('uv', ['run', 'python', script], { cwd, env: { ...process.env, PYTHONPATH: cwd }, stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => {
    const { value, done } = await lines.next()
    if (done) throw new Error('测试服务端已退出')
    return JSON.parse(value)
  }
  const { port } = await next()
  let tail: Promise<unknown> = Promise.resolve()
  return {
    url: `http://127.0.0.1:${port}`,
    call(cmd, args = {}) {
      const run = tail.then(() => { child.stdin.write(JSON.stringify({ cmd, ...args }) + '\n'); return next() })
      tail = run.catch(() => {})
      return run
    },
    stop() { child.stdin.end() },
  }
}

interface Net {
  offline: boolean
  cut: AbortController
  log: string[]
  /** 返回后才把响应交给设备。用于迟到或丢失的响应。 */
  after?: (path: string, res: Response) => Promise<Response>
}
const nets = new Map<string, Net>()
const real = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const net = nets.get(new Headers(init?.headers).get('authorization') ?? '')
  if (!net) return real(input, init)
  if (net.offline) throw new TypeError('fetch failed')
  const path = String(input).replace(/^https?:\/\/[^/]+/, '')
  net.log.push(`${init?.method ?? 'GET'} ${path}`)
  const res = await real(input, { ...init, signal: AbortSignal.any([net.cut.signal, ...(init?.signal ? [init.signal] : [])]) })
  return net.after ? net.after(path, res) : res
}

export class Device {
  repo!: SyncRepo
  view!: State
  engine: Engine | null = null
  status: SyncStatus = localStatus
  statuses: SyncStatus[] = []
  net: Net = { offline: false, cut: new AbortController(), log: [] }
  constructor(readonly server: Server, public info: WorkspaceInfo, public login: Login) {
    nets.set(`Bearer ${login.token}`, this.net)
  }
  async open(): Promise<this> {
    this.repo = await openRepo(this.info)
    this.view = await this.repo.load()
    this.repo.subscribe((c) => { this.view = mergeChanges(this.view, c) })
    return this
  }
  async run(command: (s: State) => Mutation[]): Promise<Mutation[]> {
    const m = command(this.view)
    const changes = await this.repo.commit(m)
    this.view = mergeChanges(this.view, changes) // 等待期间可能收到过他端的变化，不能用提交前的值
    return m
  }
  connect(): this {
    this.engine = startEngine(this.repo, (s) => { this.status = s; this.statuses.push(s) })
    return this
  }
  offline(): void {
    this.net.offline = true
    this.net.cut.abort(new TypeError('network lost'))
  }
  online(): void {
    this.net.offline = false
    this.net.cut = new AbortController()
    this.engine?.syncNow()
  }
  /** 等到队列清空，并应用了服务端全部提交。 */
  async settled(): Promise<void> {
    await vi.waitFor(async () => {
      const { seq } = await this.server.call<{ seq: number }>('stats', { workspace_id: this.info.workspace_id })
      const at = await this.repo.getMeta('cursor')
      if (this.status.phase !== 'idle' || this.status.pending || at !== seq) throw new Error(`未同步完：${JSON.stringify(this.status)} ${at}/${seq}`)
    }, { timeout: 8000, interval: 30 })
  }
  quit(): void {
    this.engine?.stop()
    this.engine = null
    this.repo.close()
  }
  /** 关闭应用再打开。 */
  async restart(): Promise<this> {
    this.quit()
    return this.open()
  }
  titles(): string[] { return Object.values(this.view.task).filter((t) => !t.deleted_at).map((t) => t.title).sort() }
  only(): Task { return Object.values(this.view.task)[0] }
}

const devices: Device[] = []
export async function device(server: Server, email: string, name: string): Promise<Device> {
  const login = await server.call<Login>('login', { email, device_id: newId() })
  const info: WorkspaceInfo = {
    // 同一进程里模拟多台设备，键加后缀即得到各自独立的库
    key: `${accountKey(login.instance_id, login.user_id, login.workspace_id)}#${name}`, kind: 'account', workspace_id: login.workspace_id,
    timezone: 'Asia/Shanghai', created_at: '2026-12-25T00:00:00.000Z', server_url: await relay(server.url), instance_id: login.instance_id, site_name: '测试站',
    user: { id: login.user_id, email, name: email, role: 'standard' }, token: login.token, auth: 'ok', migrated_to: null,
  }
  const d = await new Device(server, info, login).open()
  devices.push(d)
  return d
}
export const quitAll = (): void => devices.splice(0).forEach((d) => d.quit())
export async function api<T>(d: Device, method: string, path: string, body?: unknown): Promise<T> {
  const res = await real(d.server.url + path, { method, headers: { Authorization: `Bearer ${d.info.token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
  return res.json() as Promise<T>
}
