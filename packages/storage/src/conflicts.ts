// 冲突的拆分与重新提交。纯函数。
import {
  RuleError, applyLocal, create, duplicateTask, mergeChanges, newId, nowIso, successorId, update,
} from '@tempolist/domain'
import type { Change, EntityMap, EntityType, HistoryAction, Mutation, OpResult, ServerConflict, State, Task } from '@tempolist/domain'
import type { StoredConflict } from './index'

type Fields = Record<string, unknown>
export const rowOf = (s: State, entity: EntityType, id: string): EntityMap[EntityType] | undefined => s[entity][id]
/** 实体的完整内容。任务带上检查项。 */
export function rowsOf(s: State, entity: EntityType, id: string): Change[] {
  const row = rowOf(s, entity, id)
  const items = entity === 'task' ? Object.values(s.checklist).filter((c) => c.task_id === id) : []
  return [
    ...(row ? [{ entity, id, deleted: false, data: row }] : []),
    ...items.map((data) => ({ entity: 'checklist' as const, id: data.id, deleted: false, data })),
  ]
}

const HISTORY_FIELD: Partial<Record<HistoryAction, string>> = {
  completed: 'status', reopened: 'status', abandoned: 'status', rescheduled: 'due_date', trashed: 'deleted_at', restored: 'deleted_at',
}
/** 随主字段派生的值。主字段留在冲突里时一起留下。 */
const FOLLOWS: Record<string, string> = { completed_at: 'status', progress: 'status', reschedule_count: 'due_date' }
const pick = (from: Fields | undefined, keys: string[]): Fields => Object.fromEntries(keys.filter((k) => from && k in from).map((k) => [k, from![k]]))

/** 把一次更新按字段切成冲突部分和其余部分。 */
function cut(m: Mutation, hit: Set<string>): [Mutation, Mutation] {
  const keys = Object.keys(m.changes ?? {}).filter((k) => k !== 'updated_at')
  const held = keys.filter((k) => hit.has(k) || hit.has(FOLLOWS[k]))
  const part = (ks: string[]): Mutation => ({ ...m, changes: pick(m.changes, [...ks, 'updated_at']), base: pick(m.base, ks) })
  return [part(held), part(keys.filter((k) => !held.includes(k)))]
}
const isTouch = (m: Mutation) => m.action === 'update' && Object.keys(m.changes ?? {}).every((k) => k === 'updated_at')

/** 从操作中取出与冲突相关的改动。view 用来查检查项和评论属于哪个任务。 */
export function split(mutations: Mutation[], result: OpResult, view: State): { held: Pick<StoredConflict, 'conflict' | 'mutations' | 'message'>[]; rest: Mutation[] } {
  const whole = (): ReturnType<typeof split> => {
    const [m] = mutations
    const conflict: ServerConflict = result.conflicts[0]
      ?? { entity: m.entity, id: m.id, reason: 'field', fields: Object.keys(m.base ?? {}), current: null }
    return { held: [{ conflict, mutations, message: result.error?.message ?? null }], rest: [] }
  }
  if (result.status === 'rejected') return whole()

  const taskOf = (m: Mutation): string | undefined =>
    (m.changes as { task_id?: string } | undefined)?.task_id ?? (rowOf(view, m.entity, m.id) as { task_id?: string } | undefined)?.task_id
  const held: ReturnType<typeof split>['held'] = []
  let rest = mutations
  // 任务先处理，随附的检查项和评论归到任务名下，不再单列。
  for (const c of [...result.conflicts].sort((a, b) => Number(b.entity === 'task') - Number(a.entity === 'task'))) {
    const entire = c.reason !== 'field'
    const hit = new Set(c.fields)
    // 完成重复任务生成的后继依附于状态。状态未定时后继不能单独出现。
    const next = c.entity === 'task' && (entire || hit.has('status')) ? successorId(c.id) : null
    const taken: Mutation[] = []
    const kept: Mutation[] = []
    for (const m of rest) {
      const owner = taskOf(m)
      const historyField = m.entity === 'history' ? HISTORY_FIELD[(m.changes as { action?: HistoryAction }).action!] : undefined
      if (m.entity === c.entity && m.id === c.id) {
        if (entire || m.action !== 'update') taken.push(m)
        else {
          const [a, b] = cut(m, hit)
          if (!isTouch(a)) taken.push(a)
          kept.push(b)
        }
      } else if (c.entity === 'task' && (
        (entire && owner === c.id) || (owner === c.id && !!historyField && hit.has(historyField))
        || (next !== null && ((m.entity === 'task' && m.id === next) || owner === next))
      )) taken.push(m)
      else kept.push(m)
    }
    // 检查项等随附改动仍要提交时，才保留对任务更新时间的改动。
    rest = kept.some((m) => taskOf(m) === c.id) ? kept : kept.filter((m) => !(m.id === c.id && isTouch(m)))
    if (taken.length) held.push({ conflict: c, mutations: taken, message: null })
  }
  // 冲突不在本操作内时无从拆分，整体留存，避免原样重发形成死循环。
  if (!held.length) return whole()
  return { held, rest: rest.every(isTouch) ? [] : rest }
}

/** 新冲突是否应并入已有的一条：目标只存在于那条冲突里，或是同一处内容的后续改动。 */
export function joins(prior: StoredConflict, c: ServerConflict): boolean {
  if (prior.mutations.some((m) => m.action === 'create' && m.entity === c.entity && m.id === c.id)) return true
  const p = prior.conflict
  return p.entity === c.entity && p.id === c.id && p.reason === c.reason && (c.reason !== 'field' || p.fields.some((f) => c.fields.includes(f)))
}

/** 保留本机：把留存的改动改写成以现值为原始值的新改动。 */
export function reapply(c: StoredConflict, now: State): Mutation[] {
  const { entity, id, reason } = c.conflict
  const made = c.mutations.some((m) => m.action === 'create' && m.entity === entity && m.id === id)
  if (!made && (reason === 'deleted' || reason === 'missing' || !rowOf(now, entity, id))) return asNew(c, now)
  const at = nowIso()
  let s = now
  return c.mutations.flatMap((m) => {
    const row = rowOf(s, m.entity, m.id)
    let next = m
    if (m.action === 'update') {
      if (!row) return []
      const { tag_ids, ...base } = (m.base ?? {}) as Fields // 标签保留原始集合，服务端据此算增减
      next = {
        ...m, base_version: row.version, changes: { ...m.changes, updated_at: at },
        base: { ...pick(row as unknown as Fields, Object.keys(base)), ...(tag_ids ? { tag_ids } : {}) } as Mutation['base'],
      }
    } else if (m.action === 'create' && row && !m.if_absent) {
      const { created_at: _c, updated_at: _u, ...data } = m.changes as Fields
      next = update(m.entity, row, data as never, at)
    }
    s = mergeChanges(s, applyLocal(s, [next]))
    return [next]
  })
}

/** 原内容已被删除。以新 ID 建副本，原项保持删除状态。 */
function asNew(c: StoredConflict, now: State): Mutation[] {
  const { entity, id } = c.conflict
  const mine = mergeChanges(now, c.local)
  const row = rowOf(mine, entity, id)
  if (!row) throw new RuleError('missing', '找不到可恢复的内容')
  if (entity !== 'task') {
    const { id: _id, version: _v, created_at: _c, updated_at: _u, ...data } = row
    return [create(entity, data as never)]
  }
  // 清单、标签可能也已被删，先清掉失效的引用。
  const t = row as Task
  const task = { ...t, list_id: t.list_id && now.list[t.list_id] ? t.list_id : null, parent_id: t.parent_id && now.task[t.parent_id] ? t.parent_id : null, tag_ids: t.tag_ids.filter((x) => now.tag[x]) }
  const out = duplicateTask({ ...mine, task: { ...mine.task, [id]: task } }, id)
  const comments = c.mutations.filter((m) => m.entity === 'comment' && m.action === 'create')
  return [...out, ...comments.map((m) => ({ ...m, id: newId(), changes: { ...m.changes, task_id: out[0].id } }) as Mutation)]
}
