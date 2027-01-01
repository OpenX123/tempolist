import { nowIso } from '@tempolist/domain'
import type { Mutation, OpResult } from '@tempolist/domain'
import { setAuth } from '@tempolist/storage'
import type { OutboxItem, SyncRepo } from '@tempolist/storage'
import { ApiError, createApi } from './api'
import { localStatus } from './status'
import type { SyncStatus } from './status'

const PROTOCOL = 1
const BATCH = 100
const MAX_WAIT = 30_000

export interface Engine {
  /** 立即核对一次。暂停或断线等待中则马上重试。 */
  syncNow(): void
  stop(): void
}

/** 可以放进同一个请求的操作。后面的改动依赖前面写过的实体时留到下一次，等前面的冲突先有结论。 */
function independent(items: OutboxItem[], limit: number): OutboxItem[] {
  const written = new Set<string>()
  const out: OutboxItem[] = []
  const refs = (m: Mutation) => {
    const c = (m.changes ?? {}) as Record<string, string | string[] | undefined>
    return [m.id, c.task_id, c.list_id, c.parent_id, c.prev_id, c.tag_ids].flat()
  }
  for (const item of items.slice(0, limit)) {
    if (item.mutations.some((m) => refs(m).some((id) => written.has(id!)))) break
    item.mutations.forEach((m) => written.add(m.id))
    out.push(item)
  }
  return out
}
function phaseOf(e: unknown): SyncStatus['phase'] {
  if (!(e instanceof ApiError)) return 'offline'
  if (e.status === 401) return 'expired'
  return e.code === 'disabled' || e.code === 'upgrade' || e.code === 'insecure_server' ? e.code : 'offline'
}

/**
 * 为一个账号工作区启动同步。同一工作区的多个标签页中只有一个真正联网，其余转述它的状态。
 * shortcut: 持有同步的标签页若被系统整页冻结，其他标签页会一直等它。需要支持 iOS 多标签页时改为前台接管。
 */
export function startEngine(repo: SyncRepo, onStatus: (s: SyncStatus) => void): Engine {
  const { info } = repo
  const api = createApi(info.server_url ?? '', info.token)
  const stopped = new AbortController()
  const channel = new BroadcastChannel(`tempolist-sync:${info.key}`)
  let status: SyncStatus = { ...localStatus, phase: 'syncing' }
  let leader = false
  let conn: { signal: AbortSignal; fail(e: unknown): void } | null = null // 非空表示已连上
  let running: Promise<void> | null = null
  let again = false
  let failures = 0
  let acked: number | undefined
  let wake = () => {}

  const show = (patch: Partial<SyncStatus>) => {
    if (stopped.signal.aborted) return
    status = { ...status, ...patch }
    if (leader) channel.postMessage(status)
    onStatus(status)
  }
  const pause = (ms?: number) => new Promise<void>((resolve) => {
    const timer = ms === undefined ? undefined : setTimeout(resolve, ms)
    wake = () => { clearTimeout(timer); resolve() }
  })

  async function push(signal: AbortSignal): Promise<void> {
    let limit = BATCH
    for (;;) {
      const batch = independent(await repo.pending(), limit)
      if (!batch.length) return
      let results: OpResult[]
      try {
        results = (await api.operations(batch.map(({ operation_id, mutations }) => ({ operation_id, mutations })), signal)).results
      } catch (e) {
        if (!(e instanceof ApiError) || (e.status !== 422 && e.status !== 413)) throw e
        // 整个请求被拒时不知道错在哪一个，改为逐个发送。
        if (batch.length > 1) { limit = 1; continue }
        results = [{ operation_id: batch[0].operation_id, status: 'rejected', seq: null, changes: [], conflicts: [], error: { code: e.code, message: e.message } }]
      }
      const failed = results.filter((r) => r.status === 'conflict' || r.status === 'rejected')
      await repo.acknowledge(results.filter((r) => !failed.includes(r)))
      if (!failed.length) continue
      await pull(signal) // 先取得云端现值再撤下本机改动，界面不会闪回更早的内容
      for (const r of failed) await repo.setAside(r)
    }
  }

  async function snapshot(signal: AbortSignal): Promise<number> {
    const items = []
    let page = await api.snapshot(undefined, signal)
    items.push(...page.items)
    while (page.next) {
      page = await api.snapshot({ version: page.version, page: page.next }, signal)
      items.push(...page.items)
    }
    await repo.replaceSnapshot(items, page.version)
    return page.version
  }

  async function pull(signal: AbortSignal): Promise<void> {
    let after = await repo.getMeta<number>('cursor')
    let rebuilt = after === undefined
    after ??= await snapshot(signal)
    for (;;) {
      try {
        const page = await api.changes(after, signal)
        if (page.cursor !== after) await repo.applyChanges(after, page.batches.flatMap((b) => b.changes), page.cursor)
        after = page.cursor
        if (!page.has_more) break
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 410 || rebuilt) throw e
        rebuilt = true
        after = await snapshot(signal)
      }
    }
    if (acked !== after) await api.ack(after, signal)
    acked = after
  }

  /** 推送再拉取。进行中再次调用时，结束前会多跑一轮。 */
  function sync(): Promise<void> {
    again = true
    return running ??= (async () => {
      const { signal, fail } = conn!
      try {
        while (again) {
          again = false
          show({ phase: 'syncing' })
          await push(signal)
          await pull(signal)
          const last_synced_at = nowIso()
          await repo.setMeta('last_synced_at', last_synced_at)
          show({ ...(await repo.counts()), last_synced_at, loading: false })
        }
        show({ phase: 'idle' })
      } catch (e) {
        fail(e)
        throw e
      } finally {
        running = null
      }
    })()
  }
  const kick = () => { if (conn) sync().catch(() => {}) } // 失败经 conn.fail 交给主循环处理

  async function connect(signal: AbortSignal, fail: (e: unknown) => void): Promise<never> {
    show({ phase: 'syncing' })
    const caps = await api.capabilities(signal)
    if (caps.min_protocol > PROTOCOL || caps.protocol < PROTOCOL) throw new ApiError(0, 'upgrade', '当前版本与服务器不兼容')
    // 同一地址换了实例，原账号的队列不能发给它。
    if (caps.instance_id !== info.instance_id) throw new ApiError(401, 'instance_changed', '服务器已更换，请重新登录')
    conn = { signal, fail }
    await sync()
    if (info.auth !== 'ok') await setAuth(info, 'ok')
    failures = 0
    // 首个事件就是当前序号，核对与订阅之间的提交由它补上。
    for await (const cursor of api.events(signal)) if (cursor !== await repo.getMeta('cursor')) kick()
    throw new ApiError(0, 'network', '连接已断开')
  }

  async function lead(): Promise<void> {
    leader = true
    while (!stopped.signal.aborted) {
      const link = new AbortController()
      try {
        await connect(AbortSignal.any([stopped.signal, link.signal]), (e) => link.abort(e))
      } catch (e) {
        conn = null
        const cause = link.signal.aborted ? link.signal.reason : e
        link.abort()
        await (running as Promise<void> | null)?.catch(() => {})
        if (stopped.signal.aborted) return
        if (!(cause instanceof ApiError)) console.error(cause)
        const phase = phaseOf(cause)
        if (phase === 'expired' || phase === 'disabled') await setAuth(info, phase)
        show({ phase })
        // 断线退避重试。身份失效、停用和版本不兼容要等用户处理。
        await (phase === 'offline' ? pause(Math.min(MAX_WAIT, 1000 * 2 ** failures++) * (0.5 + Math.random() / 2)) : pause())
      }
    }
  }

  const syncNow = () => {
    if (!leader) channel.postMessage('sync')
    else if (conn) kick()
    else wake()
  }
  channel.onmessage = ({ data }: MessageEvent<SyncStatus | 'sync' | 'hello'>) => {
    if (data === 'sync') leader && syncNow()
    else if (data === 'hello') leader && channel.postMessage(status)
    else if (!leader) show(data)
  }
  const release = repo.onQueue(() => {
    repo.counts().then((c) => { show(c); if (c.pending) kick() }, () => {}) // 工作区已关闭
  })
  const foreground = () => {
    if (!document.hidden && (status.phase === 'idle' || status.phase === 'offline')) syncNow()
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', foreground)
    window.addEventListener('online', foreground)
  }

  void (async () => {
    const [cursor, last_synced_at, counts] = await Promise.all([repo.getMeta('cursor'), repo.getMeta<string>('last_synced_at'), repo.counts()])
    show({ ...counts, last_synced_at: last_synced_at ?? null, loading: cursor === undefined })
    if (stopped.signal.aborted) return
    channel.postMessage('hello')
    // 不支持 navigator.locks 时各标签页各自同步，由操作编号和游标校验保证不重复。
    const locks = globalThis.navigator?.locks as LockManager | undefined
    await (locks ? locks.request(`tempolist-sync:${info.key}`, { signal: stopped.signal }, lead) : lead())
  })().catch((e) => { if (!stopped.signal.aborted) console.error(e) })

  return {
    syncNow,
    stop() {
      stopped.abort()
      wake()
      release()
      channel.close()
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', foreground)
        window.removeEventListener('online', foreground)
      }
    },
  }
}
