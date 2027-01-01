// 账号工作区只把服务端确认过的值写进 rows，界面值由 rows 叠加 outbox 得出。
// 一次提交因此只落一条 outbox 记录，内容与待发操作天然同生共死，冲突出队后也自动回到服务端值。
// 本地工作区没有 outbox，直接写 rows。
import { ENTITY_TYPES, RuleError, applyLocal, emptyState, mergeChanges, newId, nowIso, same } from '@tempolist/domain'
import type { Change, EntityMap, EntityType, Mutation, OpResult, State } from '@tempolist/domain'
import Dexie from 'dexie'
import type { Table } from 'dexie'
import { joins, reapply, rowOf, rowsOf, split } from './conflicts'
import type { OutboxItem, StoredConflict, SyncRepo, WorkspaceInfo } from './index'
import { endSession, getWorkspace } from './registry'

const MAX_MUTATIONS = 2000 // 与服务端单次操作的上限一致
type Row = Pick<Change, 'entity' | 'id' | 'data'>
type Db = Dexie & {
  rows: Table<Row, [EntityType, string]>
  outbox: Table<OutboxItem, number>
  conflicts: Table<StoredConflict, string>
  meta: Table<{ key: string; value: unknown }, string>
}

const overlay = (base: State, outbox: OutboxItem[]): State => {
  const mutations = outbox.flatMap((o) => o.mutations)
  return mutations.length ? mergeChanges(base, applyLocal(base, mutations)) : base
}
const toState = (rows: Row[]): State => {
  const s = emptyState()
  for (const r of rows) (s[r.entity] as Record<string, unknown>)[r.id] = r.data
  return s
}
function diff(from: State, to: State): Change[] {
  const out: Change[] = []
  for (const entity of ENTITY_TYPES) {
    const [a, b] = [from[entity], to[entity]] as Record<string, EntityMap[EntityType]>[]
    if (a === b) continue
    for (const id in b) if (!same(a[id], b[id])) out.push({ entity, id, deleted: false, data: b[id] })
    for (const id in a) if (!b[id]) out.push({ entity, id, deleted: true, data: null })
  }
  return out
}

function workspaceDb(key: string): Db {
  const db = new Dexie(`tempolist:${key}`) as Db
  db.version(1).stores({ rows: '[entity+id]', outbox: '++n, operation_id', conflicts: 'id', meta: 'key' })
  return db
}

const locked = () => new RuleError('locked', '该工作区已锁定，请重新登录')

export async function logoutWorkspace(info: WorkspaceInfo, clear: boolean): Promise<void> {
  await endSession(info, clear, async () => {
    const db = workspaceDb(info.key)
    try {
      await db.transaction('rw', db.tables, async () => {
        if (clear) {
          if (await db.outbox.filter(o => o.seq === null).count() || await db.conflicts.count()) {
            throw new RuleError('unsynced', '仍有未同步内容或未处理冲突，不能清除。可先退出并保留本机内容')
          }
          for (const table of db.tables) await table.clear()
        }
        // 已打开的库仍可能在写入。每次退出都换标记，后续重新登录也不能让旧窗口恢复写入。
        await db.meta.put({ key: 'logout', value: newId() })
      })
    } finally {
      db.close()
    }
  })
}

export async function openRepo(info: WorkspaceInfo): Promise<SyncRepo> {
  const db = workspaceDb(info.key)
  try {
    const mark = (await db.meta.get('logout'))?.value
    if (info.kind === 'account') {
      const saved = await getWorkspace(info.key)
      if (!info.token || (saved ? saved.token !== info.token || saved.server_url !== info.server_url : mark)) throw locked()
    }
    const repo = new WorkspaceRepo(info, db, mark)
    try { await repo.reload() } catch (e) { repo.close(); throw e }
    return repo
  } catch (e) {
    db.close()
    throw e
  }
}

class WorkspaceRepo implements SyncRepo {
  private base = emptyState()
  private view = emptyState()
  private listeners = new Set<(changes: Change[]) => void>()
  private queueListeners = new Set<() => void>()
  private channel?: BroadcastChannel
  private tail: Promise<unknown> = Promise.resolve()
  private stale = false

  constructor(readonly info: WorkspaceInfo, private db: Db, private mark: unknown) {
    // 部分隐私模式允许 IndexedDB，但拒绝跨标签广播。
    try { this.channel = new BroadcastChannel(db.name) } catch { return }
    // shortcut: 其他标签页写入后整库重读，不传增量。单工作区超过数万条、多标签页同时编辑变慢时再改。
    this.channel.onmessage = () => {
      if (this.stale) return
      this.stale = true
      void this.exclusive(() => { this.stale = false; return this.reload() }).then(() => this.heard(), () => {}) // 排队期间已关闭
    }
  }

  /** 写入逐个进行，内存中的值与库始终对应同一次提交。 */
  private exclusive<T>(job: () => Promise<T>): Promise<T> {
    const run = this.tail.then(job)
    this.tail = run.catch(() => {})
    return run
  }
  private async checkSession() {
    if (this.info.kind === 'account' && (await this.db.meta.get('logout'))?.value !== this.mark) throw locked()
  }
  async reload(): Promise<void> {
    const [rows, outbox] = await this.db.transaction('r', this.db.rows, this.db.outbox, this.db.meta, async () => {
      await this.checkSession()
      return Promise.all([this.db.rows.toArray(), this.db.outbox.toArray()])
    })
    this.refresh(toState(rows), outbox)
  }
  private refresh(base: State, outbox: OutboxItem[]): void {
    const next = overlay(base, outbox)
    const changes = diff(this.view, next)
    this.base = base
    this.view = next
    if (changes.length) this.listeners.forEach((l) => l(changes))
  }
  private heard(): void {
    this.queueListeners.forEach((l) => l())
  }
  private announce(): void {
    this.channel?.postMessage(null)
    this.heard()
  }

  async load(): Promise<State> { await this.checkSession(); return this.view }

  commit(mutations: Mutation[]): Promise<Change[]> {
    return this.exclusive(async () => {
      const account = this.info.kind === 'account'
      if (account && mutations.length > MAX_MUTATIONS) throw new RuleError('too_many', '一次改动的内容太多，请分批操作')
      // 迁移可能是在另一个标签页完成的，本页手里的 info 还是旧的，以注册库为准。
      if (!account && (await getWorkspace(this.info.key))?.migrated_to) {
        throw new RuleError('migrated', '这个工作区已迁入账号，请刷新页面后在账号工作区中编辑')
      }
      const changes = await this.db.transaction('rw', this.db.rows, this.db.outbox, this.db.meta, async () => {
        await this.checkSession()
        if (account) {
          await this.enqueue(mutations)
          return applyLocal(this.view, mutations)
        }
        // 其他标签页刚写入的值可能还没通知到，以库中为准。
        const fresh = await this.db.rows.bulkGet(mutations.map((m) => [m.entity, m.id] as [EntityType, string]))
        const now = mergeChanges(this.view, mutations.map(({ entity, id }, i) => ({ entity, id, deleted: !fresh[i], data: fresh[i]?.data ?? null })))
        const out = applyLocal(now, mutations)
        await this.write(out)
        return out
      })
      this.view = mergeChanges(this.view, changes)
      if (!account) this.base = this.view
      this.announce()
      return changes
    })
  }
  private enqueue(mutations: Mutation[]) {
    return this.db.outbox.add({ operation_id: newId(), mutations, created_at: nowIso(), seq: null })
  }
  private async write(changes: Change[]): Promise<void> {
    const last = [...new Map(changes.map((c) => [c.entity + c.id, c])).values()] // 同一实体可能跨批次出现多次，取最后的值
    await this.db.rows.bulkDelete(last.filter((c) => c.deleted).map((c) => [c.entity, c.id] as [EntityType, string]))
    await this.db.rows.bulkPut(last.filter((c) => !c.deleted).map(({ entity, id, data }) => ({ entity, id, data })))
  }

  subscribe(listener: (changes: Change[]) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  onQueue(listener: () => void): () => void {
    this.queueListeners.add(listener)
    return () => { this.queueListeners.delete(listener) }
  }
  async getMeta<T>(key: string): Promise<T | undefined> {
    return this.db.transaction('r', this.db.meta, async () => {
      await this.checkSession()
      return (await this.db.meta.get(key))?.value as T | undefined
    })
  }
  async setMeta(key: string, value: unknown): Promise<void> {
    await this.db.transaction('rw', this.db.meta, async () => {
      await this.checkSession()
      await this.db.meta.put({ key, value })
    })
  }
  close(): void {
    this.listeners.clear()
    this.queueListeners.clear()
    void this.exclusive(async () => { this.channel?.close(); this.db.close() }) // 排队中的提交先落盘
  }

  async pending(): Promise<OutboxItem[]> {
    return this.db.transaction('r', this.db.meta, this.db.outbox, async () => {
      await this.checkSession()
      return (await this.db.outbox.toArray()).filter((o) => o.seq === null)
    })
  }
  async counts(): Promise<{ pending: number; conflicts: number }> {
    const [pending, conflicts] = await Promise.all([this.pending(), this.db.conflicts.count()])
    return { pending: pending.length, conflicts }
  }
  private find(operationId: string) {
    return this.db.outbox.where('operation_id').equals(operationId).first()
  }
  acknowledge(results: OpResult[]): Promise<void> {
    return this.exclusive(async () => {
      const outbox = await this.db.transaction('rw', this.db.outbox, this.db.meta, async () => {
        await this.checkSession()
        const cursor = (await this.getMeta<number>('cursor')) ?? -1
        for (const r of results) {
          const item = await this.find(r.operation_id)
          if (!item) continue
          if (r.seq! <= cursor) await this.db.outbox.delete(item.n!)
          else await this.db.outbox.put({ ...item, seq: r.seq })
        }
        return this.db.outbox.toArray()
      })
      this.refresh(this.base, outbox)
      this.announce()
    })
  }
  setAside(result: OpResult): Promise<void> {
    return this.exclusive(async () => {
      const outbox = await this.db.transaction('rw', this.db.outbox, this.db.conflicts, this.db.meta, async () => {
        await this.checkSession()
        const item = await this.find(result.operation_id)
        if (item) {
          const view = mergeChanges(this.view, (item.local ?? []).filter((c) => !rowOf(this.view, c.entity, c.id)))
          const { held, rest } = split(item.mutations, result, view)
          const known = await this.db.conflicts.toArray()
          for (const h of held) {
            const local = rowsOf(view, h.conflict.entity, h.conflict.id)
            const prior = known.find((p) => joins(p, h.conflict))
            const next: StoredConflict = prior
              ? {
                ...prior, mutations: [...prior.mutations, ...h.mutations], local: [...prior.local, ...local],
                conflict: { ...prior.conflict, fields: [...new Set([...prior.conflict.fields, ...h.conflict.fields])] },
              }
              : { ...h, id: newId(), created_at: nowIso(), local }
            known.splice(prior ? known.indexOf(prior) : known.length, 1, next) // 本次的下一处可能并入同一条
            await this.db.conflicts.put(next)
          }
          if (rest.length) await this.db.outbox.put({ ...item, operation_id: newId(), mutations: rest })
          else await this.db.outbox.delete(item.n!)
        }
        return this.db.outbox.toArray()
      })
      this.refresh(this.base, outbox)
      this.announce()
    })
  }

  applyChanges(after: number, changes: Change[], cursor: number): Promise<void> {
    return this.advance(cursor, async () => {
      if ((await this.getMeta('cursor')) !== after) return null // 另一标签页已应用
      await this.write(changes)
      return mergeChanges(this.base, changes)
    })
  }
  replaceSnapshot(items: Row[], version: number): Promise<void> {
    return this.advance(version, async () => {
      await this.db.rows.clear()
      await this.db.rows.bulkPut(items.map(({ entity, id, data }) => ({ entity, id, data })))
      return toState(items)
    })
  }
  /** 服务端内容、待发队列的整理和游标在同一事务内落盘。 */
  private advance(cursor: number, write: () => Promise<State | null>): Promise<void> {
    return this.exclusive(async () => {
      const done = await this.db.transaction('rw', this.db.rows, this.db.outbox, this.db.meta, async () => {
        await this.checkSession()
        const base = await write()
        if (!base) return null
        const all = await this.db.outbox.toArray()
        const applied = all.filter((o) => o.seq !== null && o.seq <= cursor)
        await this.db.outbox.bulkDelete(applied.map((o) => o.n!))
        const outbox = all.filter((o) => !applied.includes(o))
        const next = overlay(base, outbox)
        for (const item of outbox) {
          // 目标被他端彻底删除后队列里只剩改动片段，趁内容还在先留一份完整的。
          const gone = item.mutations.filter((m) => m.action === 'update' && rowOf(this.view, m.entity, m.id) && !rowOf(next, m.entity, m.id))
          if (!gone.length) continue
          item.local = [...(item.local ?? []), ...gone.flatMap((m) => rowsOf(this.view, m.entity, m.id))]
          await this.db.outbox.put(item)
        }
        await this.db.meta.put({ key: 'cursor', value: cursor })
        return { base, outbox }
      })
      if (!done) return
      this.refresh(done.base, done.outbox)
      this.channel?.postMessage(null)
    })
  }

  async conflicts(): Promise<StoredConflict[]> {
    return this.db.transaction('r', this.db.meta, this.db.conflicts, async () => {
      await this.checkSession()
      return (await this.db.conflicts.toArray()).sort((a, b) => a.created_at.localeCompare(b.created_at))
    })
  }
  resolve(id: string, choice: 'local' | 'remote'): Promise<void> {
    return this.exclusive(async () => {
      const outbox = await this.db.transaction('rw', this.db.outbox, this.db.conflicts, this.db.meta, async () => {
        await this.checkSession()
        const c = await this.db.conflicts.get(id)
        const mutations = c && choice === 'local' ? reapply(c, this.view) : []
        if (mutations.length) await this.enqueue(mutations)
        await this.db.conflicts.delete(id)
        return this.db.outbox.toArray()
      })
      this.refresh(this.base, outbox)
      this.announce()
    })
  }
}
