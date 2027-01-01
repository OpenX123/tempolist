// 用户意图 → 一组原子改动。所有界面入口都走这里，服务端 MCP 的对应实现是 server/app/tasks/rules.py。
import { addDays, diffDays, nextDue } from './dates'
import { newId, nowIso, successorId, successorItemId } from './ids'
import { SCHEDULE, emptyState } from './types'
import type {
  Change, ChecklistItem, EntityMap, EntityType, HistoryAction, Mutation, Schedule, State, Task,
} from './types'

export class RuleError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}
type Data<K extends EntityType> = Omit<EntityMap[K], 'id' | 'version' | 'created_at' | 'updated_at'>
export type TaskDraft = Partial<Data<'task'>> & { title: string; checklist?: string[] }

const MAX_DEPTH = 5
const taskDefaults = (timezone: string): Data<'task'> => ({
  list_id: null, parent_id: null, title: '', description: '', status: 'todo', priority: 0, progress: 0, is_pinned: false,
  is_example: false, due_date: null, start_time: null, end_time: null, timezone, remind_before: null, remind_time: null,
  repeat: null, repeat_anchor: null, series_id: null, prev_id: null, reschedule_count: 0, tag_ids: [], sort_order: 0,
  completed_at: null, deleted_at: null,
})
export const NO_SCHEDULE: Omit<Schedule, 'timezone'> = {
  due_date: null, start_time: null, end_time: null, remind_before: null, remind_time: null, repeat: null, repeat_anchor: null,
}

export function create<K extends EntityType>(entity: K, data: Data<K>, id = newId(), at = nowIso(), if_absent = false): Mutation<K> {
  const changes = { ...data, created_at: at, updated_at: at } as unknown as Mutation<K>['changes']
  return { entity, id, action: 'create', changes, ...(if_absent && { if_absent }) }
}
export function update<K extends EntityType>(entity: K, row: EntityMap[K], changes: Partial<Data<K>>, at = nowIso()): Mutation<K> {
  const base = Object.fromEntries(Object.keys(changes).map((k) => [k, k === 'end_date' ? (row as Task).end_date ?? null : row[k as keyof typeof row]])) as Mutation<K>['base']
  return { entity, id: row.id, action: 'update', base_version: row.version, changes: { ...changes, updated_at: at } as Mutation<K>['changes'], base }
}
export const remove = (entity: EntityType, row: { id: string; version: number }): Mutation =>
  ({ entity, id: row.id, action: 'delete', base_version: row.version })

const history = (task_id: string, action: HistoryAction, detail: Record<string, unknown>, at: string): Mutation =>
  create('history', { task_id, action, detail }, newId(), at, true)
const get = (s: State, id: string): Task => {
  const t = s.task[id]
  if (!t) throw new RuleError('missing', '任务不存在')
  return t
}
export const checklistOf = (s: State, taskId: string): ChecklistItem[] =>
  Object.values(s.checklist).filter((c) => c.task_id === taskId).sort((a, b) => a.sort_order - b.sort_order || a.created_at.localeCompare(b.created_at))
export const childrenOf = (s: State, taskId: string): Task[] => Object.values(s.task).filter((t) => t.parent_id === taskId)

/** 校验并补全一份排期。界面提交前调用同一函数，得到可直接展示的提示。 */
export function checkSchedule(s: Schedule): Schedule {
  if (s.end_date && (!s.due_date || s.end_date <= s.due_date || addDays(s.end_date, 0) !== s.end_date)) throw new RuleError('range', '结束日期应晚于开始日期')
  if (s.end_date && s.start_time && !s.end_time) throw new RuleError('range', '跨日任务请填写结束时间')
  if (s.end_time && !(s.start_time && (s.end_date || s.end_time > s.start_time))) throw new RuleError('range', '请填写有效的起止时刻，结束时间应晚于开始时间')
  if (s.start_time && !s.due_date) throw new RuleError('range', '有时刻的任务需要日期')
  if (!s.due_date) return { ...NO_SCHEDULE, timezone: s.timezone }
  return {
    ...s,
    remind_before: s.start_time ? s.remind_before : null,
    remind_time: s.start_time ? null : s.remind_time,
    repeat_anchor: s.repeat ? (s.repeat_anchor ?? s.due_date) : null,
  }
}

export function depthOf(s: State, id: string | null): number {
  let n = 0
  for (let at = id ? s.task[id] : undefined; at && n <= MAX_DEPTH; at = at.parent_id ? s.task[at.parent_id] : undefined) n++
  return n
}
const heightOf = (s: State, id: string): number => 1 + Math.max(0, ...childrenOf(s, id).map((c) => heightOf(s, c.id)))
function checkParent(s: State, id: string, parent: string | null) {
  if (!parent) return
  for (let at: string | null = parent; at; at = s.task[at]?.parent_id ?? null) {
    if (at === id) throw new RuleError('cycle', '不能把任务移到它自己的下级')
  }
  if (depthOf(s, parent) + (s.task[id] ? heightOf(s, id) : 1) > MAX_DEPTH) throw new RuleError('depth', '子任务最多五级')
}

export function createTask(s: State, draft: TaskDraft, timezone: string): Mutation[] {
  const at = nowIso()
  const { checklist = [], ...rest } = draft
  const title = rest.title.trim()
  if (!title) throw new RuleError('title', '请填写任务名称')
  const id = newId()
  const data = { ...taskDefaults(timezone), sort_order: topOrder(s), ...rest, title }
  Object.assign(data, checkSchedule(data))
  checkParent(s, id, data.parent_id)
  return [
    create('task', data, id, at),
    ...checklist.map((t, i) => create('checklist', { task_id: id, title: t, is_done: false, sort_order: i }, newId(), at)),
    history(id, 'created', {}, at),
  ]
}
const topOrder = (s: State): number => {
  let min = 0
  for (const id in s.task) min = Math.min(min, s.task[id].sort_order)
  return min - 1
}
/** 子任务初始沿用父项的清单和日期。 */
export function createSubtask(s: State, parentId: string, title: string, timezone: string): Mutation[] {
  const p = get(s, parentId)
  return createTask(s, { title, parent_id: p.id, list_id: p.list_id, due_date: p.due_date }, timezone)
}

/** 修改普通字段与排期。状态、进度、垃圾桶各有专用命令。 */
export function updateTask(s: State, id: string, patch: Partial<Omit<Data<'task'>, 'status' | 'progress' | 'deleted_at' | 'completed_at'>>): Mutation[] {
  const t = get(s, id)
  const at = nowIso()
  const next: Partial<Data<'task'>> = { ...patch }
  if (next.title !== undefined && !next.title.trim()) throw new RuleError('title', '请填写任务名称')
  if (next.parent_id !== undefined) checkParent(s, id, next.parent_id)
  const out: Mutation[] = []
  if (SCHEDULE.some((k) => k in patch)) {
    const before = Object.fromEntries(SCHEDULE.map((k) => [k, t[k]])) as unknown as Schedule
    const moved = 'due_date' in patch && patch.due_date !== t.due_date
    const merged = { ...before, ...patch } as Schedule
    if (!merged.due_date) merged.end_date = null
    else if (moved && t.due_date && t.end_date && !('end_date' in patch)) {
      merged.end_date = addDays(merged.due_date, diffDays(t.end_date, t.due_date))
    }
    if (!('repeat_anchor' in patch) && (moved || merged.repeat !== t.repeat)) merged.repeat_anchor = null
    Object.assign(next, checkSchedule(Object.fromEntries(SCHEDULE.map((k) => [k, merged[k]])) as unknown as Schedule))
    if (t.end_date && !next.end_date) next.end_date = null
    else if (!t.end_date && !next.end_date) delete next.end_date
    if (moved && t.due_date && next.due_date) next.reschedule_count = t.reschedule_count + 1
    if ((next.end_date ?? null) !== (t.end_date ?? null) || next.due_date !== t.due_date || next.start_time !== t.start_time || next.end_time !== t.end_time) {
      const range = (r: Partial<Schedule>) => [r.due_date, r.start_time, r.end_time, ...(t.end_date || next.end_date ? [r.end_date ?? null] : [])]
      out.push(history(id, 'rescheduled', { from: range(t), to: range(next) }, at))
    }
  }
  return [update('task', next.images && !t.images ? { ...t, images: [] } : t, next, at), ...out]
}

/** 完成一次。重复任务在同一操作内生成唯一的下一项。 */
export function completeTask(s: State, id: string): Mutation[] {
  const t = get(s, id)
  if (t.status === 'done') return []
  const at = nowIso()
  const out: Mutation[] = [update('task', t, { status: 'done', completed_at: at }, at), history(id, 'completed', {}, at)]
  const nextId = successorId(id)
  if (t.repeat && t.due_date && !s.task[nextId]) {
    const { id: _id, version: _v, created_at: _c, updated_at: _u, ...data } = t
    const due = nextDue(t.due_date, t.repeat, t.repeat_anchor)
    out.push(create('task', {
      ...data, status: 'todo', progress: 0, completed_at: null, deleted_at: null, reschedule_count: 0,
      due_date: due, ...(t.end_date && { end_date: addDays(due, diffDays(t.end_date, t.due_date)) }),
      series_id: t.series_id ?? t.id, prev_id: t.id,
    }, nextId, at, true))
    for (const c of checklistOf(s, id)) {
      out.push(create('checklist', { task_id: nextId, title: c.title, is_done: false, sort_order: c.sort_order }, successorItemId(nextId, c.id), at, true))
    }
  }
  return out
}
export const isUntouched = (s: State, t: Task): boolean =>
  t.status === 'todo' && !t.deleted_at && t.updated_at === t.created_at && childrenOf(s, t.id).length === 0

/** 重开已完成或已放弃的任务。自动生成的下一项从未改动时一并收回，否则保留。 */
export function reopenTask(s: State, id: string): Mutation[] {
  const t = get(s, id)
  if (t.status === 'todo') return []
  const at = nowIso()
  const out: Mutation[] = [
    update('task', t, { status: 'todo', completed_at: null, ...(t.progress === 100 && { progress: 0 }) }, at),
    history(id, 'reopened', {}, at),
  ]
  const next = s.task[successorId(id)]
  if (t.status === 'done' && next && isUntouched(s, next)) out.push({ ...remove('task', next), if_untouched: true })
  return out
}
export function abandonTask(s: State, id: string): Mutation[] {
  const t = get(s, id)
  if (t.status === 'abandoned') return []
  const at = nowIso()
  return [update('task', t, { status: 'abandoned', completed_at: null }, at), history(id, 'abandoned', {}, at)]
}
export function trashTask(s: State, id: string): Mutation[] {
  const t = get(s, id)
  if (t.deleted_at) return []
  const at = nowIso()
  return [update('task', t, { deleted_at: at }, at), history(id, 'trashed', {}, at)]
}
export function restoreTask(s: State, id: string): Mutation[] {
  const t = get(s, id)
  if (!t.deleted_at) return []
  const at = nowIso()
  return [update('task', t, { deleted_at: null }, at), history(id, 'restored', {}, at)]
}
/** 彻底删除，仅限垃圾桶。界面负责二次确认。 */
export function purgeTask(s: State, id: string): Mutation[] {
  const t = get(s, id)
  if (!t.deleted_at) throw new RuleError('not_trashed', '只能彻底删除垃圾桶中的任务')
  return [remove('task', t)]
}

export function setProgress(s: State, id: string, progress: number): Mutation[] {
  const t = get(s, id)
  if (checklistOf(s, id).length) throw new RuleError('checklist', '有检查事项时进度按勾选比例计算')
  if (progress >= 100) {
    const [done, ...rest] = completeTask(s, id)
    return done ? [{ ...done, changes: { ...done.changes, progress: 100 }, base: { ...done.base, progress: t.progress } } as Mutation, ...rest] : []
  }
  const value = Math.max(0, Math.round(progress / 5) * 5)
  const first = t.status === 'done' ? reopenTask(s, id) : []
  if (first.length) return [{ ...first[0], changes: { ...first[0].changes, progress: value }, base: { ...first[0].base, progress: t.progress } } as Mutation, ...first.slice(1)]
  return [update('task', t, { progress: value })]
}

/** 检查项的任何改动都会更新所属任务的 updated_at，后继是否被改动过据此判断。 */
const touch = (t: Task, at: string): Mutation => update('task', t, {}, at)
export function addChecklistItem(s: State, taskId: string, title: string, reopen = true): Mutation[] {
  const t = get(s, taskId)
  if (!title.trim()) throw new RuleError('title', '请填写检查事项')
  const at = nowIso()
  const items = checklistOf(s, taskId)
  const item = create('checklist', { task_id: taskId, title: title.trim(), is_done: false, sort_order: (items.at(-1)?.sort_order ?? -1) + 1 }, newId(), at)
  return [item, ...(reopen && t.status === 'done' ? reopenTask(s, taskId) : [touch(t, at)])]
}
export function updateChecklistItem(s: State, itemId: string, patch: { title?: string; is_done?: boolean }, linked = true): Mutation[] {
  const item = s.checklist[itemId]
  if (!item) throw new RuleError('missing', '检查事项不存在')
  const t = get(s, item.task_id)
  const at = nowIso()
  const m = update('checklist', item, patch, at)
  if (!linked || patch.is_done === undefined) return [m, touch(t, at)]
  const rest = checklistOf(s, t.id).filter((c) => c.id !== itemId)
  if (patch.is_done && rest.every((c) => c.is_done) && t.status === 'todo') return [m, ...completeTask(s, t.id)]
  if (!patch.is_done && t.status === 'done') return [m, ...reopenTask(s, t.id)]
  return [m, touch(t, at)]
}
export function removeChecklistItem(s: State, itemId: string): Mutation[] {
  const item = s.checklist[itemId]
  return item ? [remove('checklist', item), touch(get(s, item.task_id), nowIso())] : []
}
export function addComment(s: State, taskId: string, body: string): Mutation[] {
  const at = nowIso()
  if (!body.trim()) throw new RuleError('body', '请填写评论')
  return [create('comment', { task_id: taskId, body: body.trim() }, newId(), at), touch(get(s, taskId), at)]
}
/** 副本独立于原任务，带检查项，不带重复链、评论和子任务。 */
export function duplicateTask(s: State, id: string): Mutation[] {
  const t = get(s, id)
  const at = nowIso()
  const copy = newId()
  const { id: _id, version: _v, created_at: _c, updated_at: _u, ...data } = t
  return [
    create('task', { ...data, title: `${t.title}（副本）`, status: 'todo', completed_at: null, deleted_at: null, series_id: null, prev_id: null, reschedule_count: 0, sort_order: topOrder(s) }, copy, at),
    ...checklistOf(s, id).map((c) => create('checklist', { task_id: copy, title: c.title, is_done: c.is_done, sort_order: c.sort_order }, newId(), at)),
    history(copy, 'created', { copy_of: id }, at),
  ]
}

/** 依次对多个任务执行同一命令，合成一个原子操作。 */
export function each(s: State, ids: string[], command: (s: State, id: string) => Mutation[]): Mutation[] {
  return ids.flatMap((id) => command(s, id))
}

/** 标签按增减合并。待发改动叠加到他端新值上时，不抹掉他端加的标签。 */
function mergeTags(row: EntityMap[EntityType], m: Mutation): { tag_ids?: string[] } {
  const { tag_ids: next } = (m.changes ?? {}) as Partial<Task>
  const { tag_ids: base } = (m.base ?? {}) as Partial<Task>
  if (!next || !base) return {}
  const kept = (row as Task).tag_ids.filter((t) => next.includes(t) || !base.includes(t))
  return { tag_ids: [...new Set([...kept, ...next.filter((t) => !base.includes(t))])] }
}
/** 本地应用改动，返回受影响实体的新值。规则与 server/app/sync/service.py 的 apply 一致，不改动传入的 state。 */
export function applyLocal(s: State, mutations: Mutation[]): Change[] {
  const out = new Map<string, Change>()
  const work = { get: (e: EntityType, id: string) => { const c = out.get(e + id); return c ? c.data : (s[e][id] ?? null) } }
  const put = (entity: EntityType, id: string, data: EntityMap[EntityType] | null) => out.set(entity + id, { entity, id, deleted: !data, data })
  const all = <K extends EntityType>(e: K): EntityMap[K][] => {
    const ids = new Set([...Object.keys(s[e]), ...[...out.values()].filter((c) => c.entity === e).map((c) => c.id)])
    return [...ids].map((id) => work.get(e, id) as EntityMap[K] | null).filter((x) => x !== null)
  }
  for (const m of mutations) {
    const row = work.get(m.entity, m.id)
    if (m.action === 'create') {
      if (!row) put(m.entity, m.id, { ...m.changes, id: m.id, version: 0 } as EntityMap[EntityType])
    } else if (m.action === 'update') {
      if (row) put(m.entity, m.id, { ...row, ...m.changes, ...mergeTags(row, m) } as EntityMap[EntityType])
    } else if (row) {
      put(m.entity, m.id, null)
      if (m.entity === 'task') {
        for (const e of ['checklist', 'comment', 'history'] as const) for (const c of all(e)) if (c.task_id === m.id) put(e, c.id, null)
        for (const t of all('task')) if (t.parent_id === m.id) put('task', t.id, { ...t, parent_id: null })
      } else if (m.entity === 'list') {
        for (const t of all('task')) if (t.list_id === m.id) put('task', t.id, { ...t, list_id: null })
        for (const f of all('filter')) if (f.criteria.list_id === m.id) put('filter', f.id, null)
      } else if (m.entity === 'tag') {
        for (const t of all('task')) if (t.tag_ids.includes(m.id)) put('task', t.id, { ...t, tag_ids: t.tag_ids.filter((x) => x !== m.id) })
        for (const f of all('filter')) if (f.criteria.tag_id === m.id) put('filter', f.id, null)
      }
    }
  }
  return [...out.values()]
}
/** 把实体变化并入 state，返回新对象。未变的实体类型保持原引用，便于按引用判断是否重绘。 */
export function mergeChanges(s: State, changes: Change[]): State {
  const next = { ...s }
  const copied = new Set<EntityType>()
  for (const c of changes) {
    if (!copied.has(c.entity)) {
      next[c.entity] = { ...next[c.entity] } as never
      copied.add(c.entity)
    }
    const table = next[c.entity] as Record<string, unknown>
    if (c.deleted) delete table[c.id]
    else table[c.id] = c.data
  }
  return next
}

/** 按内容比较。服务端返回的键序和标签顺序与本机不同，两者都不算改动。 */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && JSON.stringify([...a].sort()) === JSON.stringify([...b].sort())
  const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>]
  return Object.keys(x).length === Object.keys(y).length && Object.keys(x).every((k) => same(x[k], y[k]))
}
/** 撤销一次操作。只回退此后没有被别处改过的字段，其余保留现值。before 为操作前的 state。 */
export function undo(before: State, now: State, mutations: Mutation[]): Mutation[] {
  const at = nowIso()
  const out: Mutation[] = []
  const wanted = mergeChanges(before, applyLocal(before, mutations))
  for (const c of applyLocal(before, mutations)) {
    const old = before[c.entity][c.id] as EntityMap[EntityType] | undefined
    const cur = now[c.entity][c.id] as EntityMap[EntityType] | undefined
    if (c.entity === 'history') continue
    if (!old) {
      // 旧任务省略空图片列表，同步返回的空数组与之等价。
      const defaults = c.entity === 'task' ? { images: [], end_date: null } : {}
      if (cur && same({ ...defaults, ...cur, version: 0 }, { ...defaults, ...wanted[c.entity][c.id], version: 0 })) out.push(remove(c.entity, cur))
    } else if (c.deleted) {
      const { id, version: _v, created_at, updated_at: _u, ...data } = old
      if (!cur) out.push({ ...create(c.entity, data as never, id, at), changes: { ...data, created_at, updated_at: at } as never })
    } else if (cur) {
      const aim = c.data as unknown as Record<string, unknown>
      const was: Record<string, unknown> = c.entity === 'task' ? { images: [], end_date: null, ...old } : { ...old }
      const is = cur as unknown as Record<string, unknown>
      let keys = Object.keys(aim).filter((k) => !['id', 'version', 'updated_at', 'created_at'].includes(k) && !same(aim[k], was[k]))
      const sched = keys.filter((k) => (SCHEDULE as readonly string[]).includes(k))
      const drop = new Set(keys.filter((k) => !same(is[k], aim[k])))
      if (sched.some((k) => drop.has(k))) sched.forEach((k) => drop.add(k))
      keys = keys.filter((k) => !drop.has(k))
      if (keys.some((k) => (SCHEDULE as readonly string[]).includes(k))) keys = [...new Set([...keys, ...(c.entity === 'task' ? SCHEDULE : [])])]
      if (!was.end_date && !is.end_date) keys = keys.filter(k => k !== 'end_date')
      if (keys.length) out.push(update(c.entity, cur as never, Object.fromEntries(keys.map((k) => [k, was[k]])) as never, at))
    }
  }
  // 先恢复被删的实体，再改引用它们的字段。
  const rank = { create: 0, update: 1, delete: 2 }
  return out.sort((a, b) => rank[a.action] - rank[b.action])
}

export { emptyState }
