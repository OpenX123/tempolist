import {
  SCHEDULE, abandonTask, addDays, completeTask, depthOf, reopenTask, scopeId, trashTask, updateTask,
} from '@tempolist/domain'
import type { Priority, Schedule, Scope, State, Task } from '@tempolist/domain'
import { openDatePicker } from '../quick/DatePicker'
import { openQuickAdd } from '../quick/QuickAdd'
import { notify, run, select, useApp } from '../store'

export const PRIORITIES: Record<Priority, string> = ['无优先级', '低优先级', '中优先级', '高优先级']
const SCOPES: Partial<Record<Scope, string>> = {
  today: '今天', tomorrow: '明天', week: '最近7天', inbox: '收集箱', all: '所有', done: '已完成', abandoned: '已放弃', trash: '垃圾桶',
}
/** 清单、标签、过滤器被删除后返回 undefined。 */
export const scopeEntity = (s: State, scope: Scope) =>
  scope.startsWith('list:') ? s.list[scopeId(scope)] : scope.startsWith('tag:') ? s.tag[scopeId(scope)] : s.filter[scopeId(scope)]
export const scopeName = (s: State, scope: Scope): string => SCOPES[scope] ?? scopeEntity(s, scope)?.name ?? ''

const counts = new WeakMap<State['checklist'], Map<string, [done: number, all: number]>>()
/** 行内的检查项比例，如“1/4”，没有检查项时为空。索引随检查项表的引用缓存，长列表不必逐行遍历全表。 */
export function checkRatio(items: State['checklist'], taskId: string): string {
  let index = counts.get(items)
  if (!index) {
    counts.set(items, (index = new Map()))
    for (const c of Object.values(items)) {
      const [done, all] = index.get(c.task_id) ?? [0, 0]
      index.set(c.task_id, [done + (c.is_done ? 1 : 0), all + 1])
    }
  }
  return index.get(taskId)?.join('/') ?? ''
}

type Patch = Parameters<typeof updateTask>[2]
export const patchTask = (id: string, patch: Patch, undo?: string): Promise<boolean> => run((s) => updateTask(s, id, patch), undo)

export function toggleTask({ id, status, deleted_at }: Task): void {
  if (deleted_at) return
  const open = status === 'todo'
  void run((s) => (open ? completeTask : reopenTask)(s, id), open ? '已完成任务' : '已重新开始')
}
export const togglePin = ({ id, is_pinned }: Task): void =>
  void patchTask(id, { is_pinned: !is_pinned }, is_pinned ? '已取消置顶' : '已置顶')
export async function trash(id: string): Promise<void> {
  if (await run((s) => trashTask(s, id), '已移到垃圾桶') && useApp.getState().selectedId === id) select(null)
}
export async function toggleAbandon({ id, status }: Task): Promise<void> {
  const back = status === 'abandoned'
  if (await run((s) => (back ? reopenTask : abandonTask)(s, id), back ? '已重新开始' : '已放弃任务') && !back && useApp.getState().selectedId === id) select(null)
}
export function editDate(task: Task, anchor?: Element | DOMRect): void {
  const value = Object.fromEntries(SCHEDULE.map((k) => [k, task[k]])) as unknown as Schedule
  openDatePicker(value, (s) => patchTask(task.id, s), anchor)
}
export function addSubtask({ id, list_id, due_date }: Task): void {
  if (depthOf(useApp.getState().state, id) >= 5) return notify('子任务最多五级')
  openQuickAdd({ parent_id: id, list_id, due_date })
}

/** 拖到侧栏入口。只改该入口代表的字段，返回 null 表示入口不接受任务。 */
export function dropPatch(scope: Scope, task: Task | undefined, today: string): Patch | null {
  if (scope === 'today' || scope === 'tomorrow') return { due_date: addDays(today, scope === 'today' ? 0 : 1) }
  if (scope === 'inbox') return { list_id: null }
  if (scope.startsWith('list:')) return { list_id: scopeId(scope) }
  if (scope.startsWith('tag:')) return { tag_ids: [...new Set([...(task?.tag_ids ?? []), scopeId(scope)])] }
  return null
}

/** 当前列表从上到下的任务。长列表只渲染可见行，连选和方向键不能从 DOM 推断顺序。 */
export const listing: { ids: string[]; anchor: string | null } = { ids: [], anchor: null }

export function openTask(id: string): void {
  listing.anchor = id
  select(id)
}
/** 点选切换一项，range 为从上次点选处连选。 */
export function pickTask(id: string, range: boolean): void {
  const { multi, selectedId } = useApp.getState()
  const [from, to] = [listing.ids.indexOf(listing.anchor ?? ''), listing.ids.indexOf(id)]
  let next = multi ?? (selectedId ? [selectedId] : [])
  if (range && from >= 0 && to >= 0) next = listing.ids.slice(Math.min(from, to), Math.max(from, to) + 1)
  else {
    next = next.includes(id) ? next.filter((x) => x !== id) : [...next, id]
    listing.anchor = id
  }
  useApp.setState({ multi: next.length ? next : null, selectedId: null })
}
export function moveSelection(step: 1 | -1): void {
  const at = listing.ids.indexOf(useApp.getState().selectedId ?? '')
  const id = listing.ids[at < 0 ? (step > 0 ? 0 : -1) : at + step]
  if (id) openTask(id)
}
