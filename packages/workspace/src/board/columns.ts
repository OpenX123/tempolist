import { NO_SCHEDULE, groupTasks } from '@tempolist/domain'
import type { Group, State, Task, TaskDraft, updateTask } from '@tempolist/domain'
import type { DragEvent } from 'react'
import { dateLabel } from '../quick/format'
import { useApp } from '../store'
import { PRIORITIES } from '../tasks/actions'

export function groupTitle(s: State, g: Group, today: string): string {
  if (g.kind === 'pinned') return '已置顶'
  if (g.kind === 'overdue') return '已过期'
  if (g.kind === 'date') return dateLabel(g.value as string | null, today)
  if (g.kind === 'priority') return PRIORITIES[g.value as 0]
  if (g.kind === 'tag') return s.tag[g.value ?? '']?.name ?? '无标签'
  if (g.kind === 'list') return g.value ? `${s.list[g.value]?.icon ?? ''} ${s.list[g.value]?.name ?? ''}`.trim() : '收集箱'
  return '任务'
}

/** 该列代表的字段，用于列内新增。已过期没有确定的日期，不能新增或放入。 */
export function columnDraft(g: Group): Partial<TaskDraft> | null {
  if (g.kind === 'pinned') return { is_pinned: true }
  if (g.kind === 'overdue') return null
  if (g.kind === 'date') return { due_date: g.value as string | null }
  if (g.kind === 'priority') return { priority: g.value as 0 }
  if (g.kind === 'tag') return { tag_ids: g.value ? [g.value as string] : [] }
  if (g.kind === 'list') return { list_id: g.value as string | null }
  return {}
}
/** 拖入该列要改的字段。多标签任务只替换用于归组的首个标签，拖到“无标签”则全部移除。 */
export function columnPatch(s: State, t: Task, g: Group): Parameters<typeof updateTask>[2] | null {
  if (g.kind === 'date' && !g.value) return NO_SCHEDULE
  if (g.kind === 'tag' && g.value) {
    const first = groupTasks(s, [{ ...t, is_pinned: false }], 'tag', 'all', '')[0].value
    return { tag_ids: [g.value as string, ...t.tag_ids.filter((id) => id !== first && id !== g.value)] }
  }
  return g.kind === 'none' ? null : columnDraft(g)
}

/** 放入任务的区域。拖动时 text/plain 为任务 ID，与侧栏一致。 */
export const dropZone = (drop: (task: Task) => void) => ({
  onDragEnter: (e: DragEvent) => e.preventDefault(), // 刚移到新元素就松手时，浏览器只看这一次是否接受
  onDragOver: (e: DragEvent) => { e.preventDefault(); e.currentTarget.classList.add('dropping') },
  onDragLeave: (e: DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.classList.remove('dropping') },
  onDrop: (e: DragEvent) => {
    e.preventDefault()
    e.currentTarget.classList.remove('dropping')
    const task = useApp.getState().state.task[e.dataTransfer.getData('text/plain')]
    if (task) drop(task)
  },
})
