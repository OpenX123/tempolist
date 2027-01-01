// 迁移流程：上传到暂存区、核对、提交、确认后切换。状态放在组件之外，关闭窗口不打断上传。
import { ENTITY_TYPES, RuleError, applyLocal, mergeChanges, newId } from '@tempolist/domain'
import type { EntityMap, EntityType, Mutation, State } from '@tempolist/domain'
import { accountKey, listWorkspaces, openRepo, saveWorkspace } from '@tempolist/storage'
import type { Repo, WorkspaceInfo } from '@tempolist/storage'
import { ApiError, createApi, serverAddress } from '@tempolist/sync'
import { create } from 'zustand'
import { switchTo } from '../account/session'
import { useApp } from '../store'
import { sha256Bytes } from './hash'
import { check, countItems, digests, itemDigest, keyOf, plan, total } from './merge'
import type { Data, Item, Items, Preview, Take, TaskCounts } from './merge'
import { FORMAT_VERSION, collect, validate } from './package'
import type { Manifest } from './package'

const CHUNK_ITEMS = 200
const CHUNK_CHARS = 400_000

export interface Source {
  info: WorkspaceInfo | null // 为空表示来自备份文件，完成后没有工作区需要切换
  workspace_id: string
  timezone: string
  items(): Promise<Items>
}
export interface Target {
  server: string
  key: string // 目标工作区在本机的键
  site_name: string
  email: string
  grant?: { token: string; job: string } // 跨站授权换来的凭据，只对应一次导入。没有时用本机已登录的会话
}
export interface Pending { target: Target; job: string; digest: string | null } // digest 为已送出提交请求的内容摘要
export interface Report extends Omit<Preview, 'conflicts'> { job_id: string; seq: number; digest: string }

/** uploading 含续传。review 等用户核对。paused 为中断或失败，可重试。 */
export type Phase = 'idle' | 'uploading' | 'review' | 'finishing' | 'paused' | 'done'
interface TransferState {
  phase: Phase
  source: Source | null
  pending: Pending | null
  sent: number
  total: number
  preview: Preview | null
  report: Report | null
  message: string
}
const idle: TransferState = { phase: 'idle', source: null, pending: null, sent: 0, total: 0, preview: null, report: null, message: '' }
export const useTransfer = create<TransferState>(() => idle)
const { getState: get, setState: set } = useTransfer
export const reset = (): void => set(idle)

/** 每次都从磁盘重新读取，包含其他标签页的改动，也不受切换工作区影响。 */
async function withRepo<T>(info: WorkspaceInfo, work: (repo: Repo) => Promise<T>): Promise<T> {
  const repo = await openRepo(info)
  try {
    return await work(repo)
  } finally {
    repo.close()
  }
}
export const workspaceSource = (info: WorkspaceInfo): Source => ({
  info, workspace_id: info.workspace_id, timezone: info.timezone, items: () => withRepo(info, async (r) => collect(await r.load())),
})
export const fileSource = (manifest: Manifest, items: Items): Source => ({ info: null, ...manifest.source, items: async () => items })
export const accountTarget = (w: WorkspaceInfo): Target => ({ server: w.server_url!, key: w.key, site_name: w.site_name!, email: w.user!.email })

/** 可迁出的本地工作区。优先正在使用的，其次有内容的。 */
export async function findSource(): Promise<Source | null> {
  const active = useApp.getState().info?.key
  const locals = (await listWorkspaces()).filter((w) => w.kind === 'local' && !w.migrated_to)
  locals.sort((a, b) => Number(b.key === active) - Number(a.key === active))
  const sources = locals.map(workspaceSource)
  for (const s of sources) if ((await s.items()).size) return s
  return sources[0] ?? null
}
export const unfinished = (source: Source): Promise<Pending | null> =>
  source.info ? withRepo(source.info, async (r) => (await r.getMeta<Pending>('transfer')) ?? null) : Promise.resolve(null)
async function remember(source: Source, pending: Pending | null): Promise<void> {
  if (source.info) await withRepo(source.info, (r) => r.setMeta('transfer', pending))
  if (pending) set({ source, pending })
}

// —— 上传前预览 ——

export interface Outlook { tasks: TaskCounts; renames: Preview['renames'] }
/** 只读取目标账号的数量和清单、标签名称，不上传任何内容。跨站凭据无权读取，返回 null。 */
export async function outlook(target: Target, items: Items): Promise<Outlook | null> {
  if (target.grant) return null
  const r = await (await client(target)).request<{ tasks: TaskCounts; organize: Item[]; seen: Record<string, string> }>('GET', '/api/v2/imports/target')
  const named = new Map([...items].filter(([, i]) => i.entity === 'list' || i.entity === 'tag'))
  const p = plan(new Map(r.organize.map((i) => [keyOf(i), i])), r.seen, named, {})
  return { tasks: r.tasks, renames: Object.entries(p.renames).map(([k, to]) => ({ entity: items.get(k)!.entity, id: items.get(k)!.id, from: items.get(k)!.data.name as string, to })) }
}

// —— 流程 ——

async function client(target: Target) {
  const token = target.grant?.token ?? (await listWorkspaces()).find((w) => w.key === target.key && w.server_url === target.server)?.token
  if (!token) throw new ApiError(401, 'unauthorized', '请重新登录目标站点')
  return createApi(target.server, token)
}
type Call = <T = unknown>(method: string, path: string, body?: unknown) => Promise<T>
let running: AbortController | null = null

async function attempt(phase: Phase, work: (call: Call) => Promise<void>): Promise<void> {
  if (running) return
  const { signal } = (running = new AbortController())
  set({ phase, message: '' })
  const call: Call = async (method, path, body) => (await client(get().pending!.target)).request(method, `/api/v2/imports${path}`, body, signal)
  try {
    await work(call)
  } catch (e) {
    lock(false)
    if (signal.aborted) return
    if (e instanceof ApiError && e.code === 'conflicts') {
      const preview = await call<Preview>('GET', `/${get().pending!.job}/preview`).catch(() => null)
      if (preview) return set({ phase: 'review', preview, message: '两边的内容刚刚有变化，请重新核对' })
    }
    set({ phase: 'paused', message: e instanceof ApiError || e instanceof RuleError ? e.message : '读写本机数据时出错，请重试' })
    if (!(e instanceof ApiError || e instanceof RuleError)) console.error(e)
  } finally {
    if (running?.signal === signal) running = null
  }
}

export async function start(source: Source, target: Target): Promise<void> {
  set({ phase: 'uploading' })
  await remember(source, { target, job: target.grant?.job ?? newId(), digest: null })
  await advance()
}
export async function resume(source: Source, pending: Pending): Promise<void> {
  set({ source, pending })
  await advance()
}

/** 上传或续传，到目标收齐为止，然后给出预览。先问目标状态，已提交过的直接核对，不重复提交。 */
export const advance = (): Promise<void> => attempt('uploading', prepare)
async function prepare(call: Call): Promise<void> {
  const { source, pending } = get() as { source: Source; pending: Pending }
  const manifest = { format_version: FORMAT_VERSION, timezone: source.timezone, counts: countItems(await source.items()) }
  await call('POST', '', { id: pending.job, source_id: source.workspace_id, manifest })
  const at = await call<{ status: string; report: Report | null }>('GET', `/${pending.job}`)
  if (at.status === 'committed') return settle(call, at.report!)
  if (at.status === 'cancelled') return restart(call)
  await push(call)
  set({ preview: await call<Preview>('GET', `/${pending.job}/preview`), phase: 'review' })
}
async function restart(call: Call): Promise<void> {
  const { source, pending } = get() as { source: Source; pending: Pending }
  if (pending.target.grant) {
    await remember(source, null)
    throw new RuleError('reauthorize', '本机又有新的改动，或这次授权已结束。请重新向目标站点授权，把剩余内容补齐')
  }
  await remember(source, { ...pending, job: newId(), digest: null })
  set({ phase: 'uploading' })
  return prepare(call)
}

/** 比对目标已收到的内容，只传缺少和改过的部分。返回时两边一致，期间源端的编辑也已补上。 */
async function push(call: Call): Promise<Items> {
  const { source, pending } = get() as { source: Source; pending: Pending }
  for (;;) {
    const items = await source.items()
    validate(items)
    const { staged, chunks } = await call<{ staged: Record<string, string>; chunks: number[] }>('GET', `/${pending.job}`)
    const mine = digests(items)
    const todo: (Omit<Item, 'data'> & { data: Data | null })[] = [...items.values()].filter((i) => staged[keyOf(i)] !== mine.get(keyOf(i)))
    for (const key of Object.keys(staged)) {
      const at = key.indexOf(':')
      if (!items.has(key)) todo.push({ entity: key.slice(0, at) as EntityType, id: key.slice(at + 1), data: null })
    }
    set({ total: items.size, sent: Math.max(0, items.size - todo.length) })
    if (!todo.length) return items
    let n = (chunks.at(-1) ?? -1) + 1
    while (todo.length) {
      let [size, chars] = [0, 0]
      while (size < Math.min(todo.length, CHUNK_ITEMS) && chars < CHUNK_CHARS) chars += JSON.stringify(todo[size++]).length
      await call('PUT', `/${pending.job}/chunks/${n++}`, { items: todo.splice(0, size) })
      set({ sent: Math.max(0, items.size - todo.length) })
    }
  }
}

/** 用户核对后完成。短暂锁住源工作区，补上最后的改动再提交。 */
export const finish = (choices: Record<string, Take>): Promise<void> => attempt('finishing', async (call) => {
  const { source, pending, preview } = get() as { source: Source; pending: Pending; preview: Preview }
  lock(true)
  const digest = total(await push(call))
  await remember(source, { ...pending, digest })
  const picked = preview.conflicts.map((c) => ({ entity: c.entity, id: c.id, take: choices[keyOf(c)], version: c.current.version }))
  await settle(call, await call<Report>('POST', `/${pending.job}/commit`, { digest, choices: picked }))
})
function lock(on: boolean): void {
  const { info } = useApp.getState()
  const { source, pending } = get()
  if (info && source?.info?.key === info.key) useApp.setState({ info: { ...info, migrated_to: on ? pending!.target.key : null } })
}

/** 用目标读回的内容摘要和数量核对源端。一致才停用本地工作区，不一致时源端保持可编辑。 */
async function settle(call: Call, report: Report): Promise<void> {
  const { source, pending } = get() as { source: Source; pending: Pending }
  if (pending.digest && report.digest !== pending.digest) {
    await remember(source, null)
    throw new RuleError('mismatch', '目标站点的核对结果与本机不一致。本机内容没有改动，可以继续使用，也可以重新迁移')
  }
  const items = await source.items()
  const counts = countItems(items)
  if (total(items) !== report.digest || ENTITY_TYPES.some((e) => counts[e] !== report.counts[e])) {
    lock(false)
    return restart(call) // 提交之后源端又有改动，再走一轮补齐，不能就此停用
  }
  if (source.info) {
    const account = (await listWorkspaces()).find((w) => w.key === pending.target.key && w.token)
    await saveWorkspace({ ...source.info, migrated_to: pending.target.key })
    await remember(source, null)
    if (account) await switchTo(account)
  }
  set({ phase: 'done', report })
}

export async function cancel(): Promise<void> {
  const { source, pending } = get()
  running?.abort()
  running = null
  if (pending) {
    try {
      await (await client(pending.target)).request('DELETE', `/api/v2/imports/${pending.job}`)
    } catch (e) {
      // 目标其实已经完成接收，不能当作没发生过，转去核对结果。
      if (e instanceof ApiError && e.code === 'closed') return advance()
    }
  }
  if (source) await remember(source, null)
  reset()
}

// —— 恢复到本地工作区 ——

export type Picked = Record<string, { take: Take; current: string }> // current 为选择时看到的现状摘要
export function restore(s: State, seen: Record<string, string>, incoming: Items, picked: Picked): Mutation[] {
  const target = collect(s)
  const valid = Object.entries(picked).filter(([k, p]) => target.has(k) && itemDigest(target.get(k)!.data) === p.current)
  const p = plan(target, seen, incoming, Object.fromEntries(valid.map(([k, { take }]) => [k, take])))
  if (Object.keys(p.fields).length) throw new RuleError('conflicts', '内容刚刚有变化，请重新核对冲突项')
  const out: Mutation[] = []
  for (const [key, { entity, id, data }] of incoming) {
    const changes = (key in p.renames ? { ...data, name: p.renames[key] } : data) as Mutation['changes']
    if (p.actions[key] === 'create') out.push({ entity, id, action: 'create', changes })
    if (p.actions[key] === 'replace') {
      const row = s[entity][id] as EntityMap[EntityType]
      const previous = target.get(key)!.data
      const defaults = entity === 'task' ? {
        ...(previous.images || data.images ? { images: [] } : {}),
        ...(previous.end_date || data.end_date ? { end_date: null } : {}),
      } : {}
      out.push({ entity, id, action: 'update', base_version: row.version,
        changes: { ...defaults, ...changes }, base: { ...defaults, ...previous } as Mutation['base'] })
    }
  }
  const problem = check(collect(mergeChanges(s, applyLocal(s, out))))
  if (problem) throw new RuleError(problem.code, `合并后${problem.message}，请调整冲突项的选择`)
  return out
}

// —— 跨站授权 —— 只在目标站登录。本页带走的是 PKCE 摘要，带回的是一次性授权码。

interface Handshake { server: string; site_name: string; state: string; verifier: string }
const base64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** 记下本次请求并返回目标站的授权页地址。 */
export async function authorizeUrl(source: Source, server: string, site_name: string): Promise<string> {
  serverAddress(location.origin)
  if (serverAddress(server).origin !== server) throw new RuleError('bad_address', '请填写目标站点的根地址')
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)))
  const state = newId()
  await withRepo(source.info!, (r) => r.setMeta('handshake', { server, site_name, state, verifier } satisfies Handshake))
  return `${server}/transfer/authorize?${new URLSearchParams({ source: location.origin, state, challenge: base64url(sha256Bytes(verifier)) })}`
}
export async function redeem(source: Source, params: URLSearchParams): Promise<Target> {
  const sent = await withRepo(source.info!, async (r) => {
    const h = await r.getMeta<Handshake>('handshake')
    await r.setMeta('handshake', null)
    return h
  })
  if (!sent || params.get('state') !== sent.state) throw new RuleError('state', '这次授权与本机发起的迁移对不上，没有传输任何内容。请重新发起')
  if (params.has('error')) throw new RuleError('denied', '目标站点上没有同意这次迁移，没有传输任何内容')
  const r = await createApi(sent.server).request<{ token: string; job_id: string; instance_id: string; workspace_id: string; site_name: string; account: { id: string; email: string } }>(
    'POST', '/api/v2/transfer/token', { code: params.get('code'), verifier: sent.verifier })
  return {
    server: sent.server, key: accountKey(r.instance_id, r.account.id, r.workspace_id), site_name: r.site_name, email: r.account.email,
    grant: { token: r.token, job: r.job_id },
  }
}
