// 安装版的存储。数据库、待发队列和提醒计划都在 Rust（apps/client/src-tauri/core），这里转发调用，并留一份界面用的内容。
import { DEFAULT_ZONE, RuleError, mergeChanges, newId } from '@tempolist/domain'
import type { Change, Mutation, OpResult, State } from '@tempolist/domain'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { reapply } from './conflicts'
import type { OutboxItem, StoredConflict, SyncRepo, WorkspaceInfo } from './index'
import { localInfo } from './info'

export type * from './index'
export { accountKey } from './info'

export interface CallError { code: string; message: string; status: number }
export type CoreEvent =
  | { type: 'changes'; ws: string; from: string | null; rev: number; changes: Change[]; more: boolean } // from 为提交编号，null 表示来自同步
  | { type: 'queue'; ws: string }
  | { type: 'logout'; ws: string }
  | { type: 'status'; engine: string; status: unknown }
  | { type: 'error'; message: string }

const listeners = new Set<(e: CoreEvent) => void>()
export function onCore(listener: (e: CoreEvent) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
let ready: Promise<unknown> | undefined
/** 直接调用，失败时抛出 CallError。首次调用前先接上事件，之后的变化才不会漏。 */
export async function send<T>(cmd: string, args: object = {}): Promise<T> {
  await (ready ??= listen<CoreEvent>('core', ({ payload }) => {
    if (payload.type === 'error') console.error(payload.message)
    listeners.forEach((l) => l(payload))
  }).then(() => invoke('call', { cmd: 'attach', args: {} })))
  return invoke<T>('call', { cmd, args })
}
const RULES = ['too_many', 'migrated', 'secret', 'locked', 'unsynced', 'session_changed'] // 这几种的说明可以直接给用户看
let tail: Promise<unknown> = Promise.resolve()
/** 依次执行。Tauri 不保证先发出的调用先处理，而后一次改动常依赖前一次。 */
export function call<T = void>(cmd: string, args?: object): Promise<T> {
  const run = tail.then(() => send<T>(cmd, args)).catch((e: CallError) => {
    throw RULES.includes(e.code) ? new RuleError(e.code, e.message) : new Error(e.message ?? String(e))
  })
  tail = run.catch(() => {})
  return run
}

export const listWorkspaces = (): Promise<WorkspaceInfo[]> => call('workspaces')
export const saveWorkspace = (info: WorkspaceInfo): Promise<void> => call('save_workspace', { info })
export async function logoutWorkspace(info: WorkspaceInfo, clear: boolean): Promise<void> {
  await call('logout_workspace', { ws: info.key, token: info.token, clear })
  // 核心已锁定数据库，界面持有的旧副本也要失效，即使马上又登录同一个账号。
  listeners.forEach(l => l({ type: 'logout', ws: info.key }))
}
export const saveTimezone = (info: WorkspaceInfo, timezone: string): Promise<void> =>
  call('save_timezone', { ws: info.key, token: info.token, timezone })
export const getActiveKey = (): Promise<string | null> => call('active')
export const setActiveKey = (key: string | null): Promise<void> => call('activate', { key })
export const deviceId = (): Promise<string> => call('device_id')
export async function createLocalWorkspace(timezone = DEFAULT_ZONE): Promise<WorkspaceInfo> {
  const info = localInfo(timezone)
  await saveWorkspace(info)
  return info
}
export async function setAuth(info: WorkspaceInfo, auth: WorkspaceInfo['auth']): Promise<void> {
  info.auth = auth
  await call('set_auth', { ws: info.key, token: info.token, auth })
}

export async function openRepo(info: WorkspaceInfo): Promise<SyncRepo> {
  let repo: NativeRepo | undefined
  const early: CoreEvent[] = []
  const release = onCore((e) => { if (repo) repo.on(e); else early.push(e) })
  try {
    const { state, rev } = await call<{ state: State; rev: number }>('open', { info })
    repo = new NativeRepo(info, state, rev, release)
    early.forEach((e) => repo!.on(e))
    return repo
  } catch (e) {
    release()
    throw e
  }
}

class NativeRepo implements SyncRepo {
  private listeners = new Set<(changes: Change[]) => void>()
  private queueListeners = new Set<() => void>()
  private waiting = new Map<string, (changes: Change[]) => void>()
  private parts: Change[] = []
  private last: Promise<unknown> = Promise.resolve()
  private closed = false
  private locked = false

  constructor(readonly info: WorkspaceInfo, private view: State, private rev: number, private release: () => void) {}

  /** 变化一律以事件送达，自己的提交也不例外。事件先后有保证，与调用的返回之间则没有，混用会让旧值盖掉新值。 */
  on(e: CoreEvent): void {
    if (e.type === 'logout' && e.ws === this.info.key) this.locked = true
    if (e.type === 'queue' && e.ws === this.info.key) this.queueListeners.forEach((l) => l())
    if (e.type !== 'changes' || e.ws !== this.info.key || e.rev <= this.rev) return // 打开时读到的内容已包含更早的变化
    this.parts.push(...e.changes)
    if (e.more) return
    const changes = this.parts
    this.parts = []
    this.rev = e.rev
    this.view = mergeChanges(this.view, changes)
    const mine = e.from && this.waiting.get(e.from)
    if (mine) mine(changes)
    else if (changes.length) this.listeners.forEach((l) => l(changes))
  }
  private call<T = void>(cmd: string, args: object = {}): Promise<T> {
    if (this.locked) return Promise.reject(new RuleError('locked', '该工作区已锁定，请重新登录'))
    return this.closed ? Promise.reject(new Error('工作区已关闭')) : call<T>(cmd, { ws: this.info.key, ...args })
  }

  async load(): Promise<State> {
    if (this.locked) throw new RuleError('locked', '该工作区已锁定，请重新登录')
    return this.view
  }
  commit(mutations: Mutation[]): Promise<Change[]> {
    const id = newId()
    const changes = new Promise<Change[]>((resolve) => this.waiting.set(id, resolve))
    const run = this.call('commit', { id, mutations }).then(() => changes).finally(() => this.waiting.delete(id))
    this.last = run.catch(() => {})
    return run
  }
  subscribe(listener: (changes: Change[]) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  onQueue(listener: () => void): () => void {
    this.queueListeners.add(listener)
    return () => { this.queueListeners.delete(listener) }
  }
  getMeta<T>(key: string): Promise<T | undefined> { return this.call<[T] | null>('meta', { key }).then((v) => v?.[0]) }
  setMeta(key: string, value: unknown): Promise<void> { return this.call('set_meta', { key, value }) }
  close(): void {
    if (this.closed) return
    this.listeners.clear()
    this.queueListeners.clear()
    void Promise.all([this.call('close').catch(() => {}), this.last]).then(this.release) // 已发出的提交还在等它的结果
    this.closed = true
  }

  pending(): Promise<OutboxItem[]> { return this.call('pending') }
  counts(): Promise<{ pending: number; conflicts: number }> { return this.call('counts') }
  acknowledge(results: OpResult[]): Promise<void> { return this.call('acknowledge', { results }) }
  setAside(result: OpResult): Promise<void> { return this.call('set_aside', { result }) }
  applyChanges(after: number, changes: Change[], cursor: number): Promise<void> { return this.call('apply_changes', { after, changes, cursor }) }
  replaceSnapshot(items: Pick<Change, 'entity' | 'id' | 'data'>[], version: number): Promise<void> { return this.call('replace_snapshot', { items, version }) }
  conflicts(): Promise<StoredConflict[]> { return this.call('conflicts') }
  async resolve(id: string, choice: 'local' | 'remote'): Promise<void> {
    const c = choice === 'local' && (await this.conflicts()).find((x) => x.id === id)
    await this.call('resolve', { id, mutations: c ? reapply(c, this.view) : [] })
  }
}
