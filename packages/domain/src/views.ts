// 同一批任务的不同看法。只读，不产生改动。
import { addDays } from './dates'
import type { Criteria, State, Task } from './types'

/** 任务模块的入口。清单、标签、过滤器带各自 ID。 */
export type Scope =
  | 'today' | 'tomorrow' | 'week' | 'inbox' | 'all' | 'done' | 'abandoned' | 'trash'
  | `list:${string}` | `tag:${string}` | `filter:${string}`

export const isActive = (t: Task): boolean => t.status === 'todo' && !t.deleted_at
export const scopeId = (scope: Scope): string => scope.slice(scope.indexOf(':') + 1)
export const isStatusScope = (scope: Scope): boolean => scope === 'done' || scope === 'abandoned' || scope === 'trash'

function covers(t: Task, day: string): boolean {
  return !!t.due_date && t.due_date <= day && (t.end_date ?? t.due_date) >= day
}

export function matches(t: Task, c: Criteria, today: string): boolean {
  return (c.list_id === null || (c.list_id === 'inbox' ? t.list_id === null : t.list_id === c.list_id))
    && (c.tag_id === null || t.tag_ids.includes(c.tag_id))
    && (c.priority === null || t.priority === c.priority)
    && (c.date === null || covers(t, addDays(today, c.date === 'today' ? 0 : 1)))
}
export function inScope(s: State, t: Task, scope: Scope, today: string): boolean {
  if (scope === 'trash') return !!t.deleted_at
  if (t.deleted_at) return false
  if (scope === 'done') return t.status === 'done'
  if (scope === 'abandoned') return t.status === 'abandoned'
  if (t.status === 'abandoned') return false
  if (scope === 'all') return true
  if (scope === 'inbox') return !t.list_id
  if (scope === 'today') return covers(t, today) || (t.status === 'todo' && !!t.due_date && t.due_date < today)
  if (scope === 'tomorrow') return covers(t, addDays(today, 1))
  if (scope === 'week') return !!t.due_date && (t.end_date ?? t.due_date) >= today && t.due_date <= addDays(today, 6)
  const id = scopeId(scope)
  if (scope.startsWith('list:')) return t.list_id === id
  if (scope.startsWith('tag:')) return t.tag_ids.includes(id)
  const f = s.filter[id]
  return !!f && matches(t, f.criteria, today)
}
/** 侧栏数字。普通视图数未完成，状态视图数该状态。 */
export function countIn(s: State, scope: Scope, today: string): number {
  let n = 0
  for (const id in s.task) {
    const t = s.task[id]
    if (inScope(s, t, scope, today) && (isStatusScope(scope) || t.status === 'todo')) n++
  }
  return n
}

export type GroupBy = 'none' | 'list' | 'date' | 'priority' | 'tag'
export type SortBy = 'default' | 'priority' | 'date' | 'created' | 'title'
export interface Group { key: string; kind: 'pinned' | 'overdue' | 'date' | 'priority' | 'tag' | 'list' | 'none'; value: string | number | null; tasks: Task[] }

const byText = (a: string | null, b: string | null) => (a ?? 'z').localeCompare(b ?? 'z')
const bySort: Record<SortBy, (a: Task, b: Task) => number> = {
  default: () => 0,
  priority: (a, b) => b.priority - a.priority,
  date: (a, b) => byText(a.due_date, b.due_date) || byText(a.start_time ?? '00:00', b.start_time ?? '00:00'),
  created: (a, b) => b.created_at.localeCompare(a.created_at),
  title: (a, b) => a.title.localeCompare(b.title, 'zh'),
}
export const sortTasks = (tasks: Task[], by: SortBy): Task[] =>
  [...tasks].sort((a, b) => bySort[by](a, b) || a.sort_order - b.sort_order || a.id.localeCompare(b.id))

/** 分组。组内保持传入顺序，置顶和逾期单列在最前。多标签任务归入首个标签。 */
export function groupTasks(s: State, tasks: Task[], by: GroupBy, scope: Scope, today: string): Group[] {
  const groups = new Map<string, Group>()
  const tagOrder = (id: string) => s.tag[id]?.sort_order ?? 0
  for (const t of tasks) {
    let kind: Group['kind'] = 'none'
    let value: Group['value'] = null
    if (t.is_pinned) kind = 'pinned'
    else if (scope === 'today' && t.due_date && (t.end_date ?? t.due_date) < today) kind = 'overdue'
    else if (scope === 'week' || by === 'date') [kind, value] = ['date', t.due_date]
    else if (by === 'priority') [kind, value] = ['priority', t.priority]
    else if (by === 'tag') [kind, value] = ['tag', [...t.tag_ids].sort((a, b) => tagOrder(a) - tagOrder(b) || a.localeCompare(b))[0] ?? null]
    else if (by === 'list' && !scope.startsWith('list:') && scope !== 'inbox') [kind, value] = ['list', t.list_id]
    const key = `${kind}:${value ?? ''}`
    let g = groups.get(key)
    if (!g) groups.set(key, (g = { key, kind, value, tasks: [] }))
    g.tasks.push(t)
  }
  const rank = (g: Group) => (g.kind === 'pinned' ? 0 : g.kind === 'overdue' ? 1 : 2)
  const order = (g: Group): number =>
    g.kind === 'priority' ? -(g.value as number)
    : g.kind === 'list' ? (g.value ? (s.list[g.value]?.sort_order ?? 0) : -1e9)
    : g.kind === 'tag' ? (g.value ? tagOrder(g.value as string) : 1e9) : 0
  return [...groups.values()].sort((a, b) => rank(a) - rank(b)
    || (a.kind === 'date' ? byText(a.value as string, b.value as string) : order(a) - order(b)))
}

/** 展示用进度。有检查项时按勾选比例，否则取手动值。 */
export function progressOf(t: Task, items: { is_done: boolean }[]): number {
  if (t.status === 'done') return 100
  return items.length ? Math.round((items.filter((i) => i.is_done).length / items.length) * 100) : t.progress
}

export interface Suggestions { rescheduled: Task[]; soon: Task[]; stale: Task[]; recent: Task[] }
/** 今天的推荐。按顺序判定，每项最多进入一组。 */
export function suggest(s: State, today: string, now: Date = new Date()): Suggestions {
  const out: Suggestions = { rescheduled: [], soon: [], stale: [], recent: [] }
  const age = (t: Task) => (now.getTime() - Date.parse(t.created_at)) / 86_400_000
  for (const t of sortTasks(Object.values(s.task), 'created')) {
    if (!isActive(t) || t.repeat || t.due_date === today) continue
    if (t.reschedule_count >= 2) out.rescheduled.push(t)
    else if (t.due_date && t.due_date > today && t.due_date <= addDays(today, 2)) out.soon.push(t)
    else if (age(t) >= 7) out.stale.push(t)
    else if (!t.due_date) out.recent.push(t)
  }
  return out
}
