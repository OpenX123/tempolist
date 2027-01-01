import { isActive, sortTasks, undo, updateTask } from '@tempolist/domain'
import type { Priority, State } from '@tempolist/domain'
import { notify, run, setPrefs, useApp } from '../store'

export const sortLabels = { manual: '手动排序', asc: '日期升序', desc: '日期降序' }
export type SortMode = keyof typeof sortLabels
interface Order { mode: SortMode; ids: string[] }
declare module '../store' {
  interface Prefs { quadrants?: Order }
}

export const initialOrder: Order = { mode: 'manual', ids: [] }

// 新任务仍按清单默认顺序进入，已有手动位置不能被清单排序或完成状态改写。
function manualTasks(state: State, order: Order) {
  const all = sortTasks(Object.values(state.task), 'default')
  if (!order.ids.length) return all
  const rank = new Map(order.ids.map((id, i) => [id, i]))
  return all.sort((a, b) => (rank.get(a.id) ?? -1) - (rank.get(b.id) ?? -1))
}

export function orderedTasks(state: State, order: Order) {
  const active = manualTasks(state, order).filter(isActive)
  if (order.mode === 'manual') return active
  const direction = order.mode === 'asc' ? 1 : -1
  return active.sort((a, b) => {
    if (!a.due_date || !b.due_date) return Number(!a.due_date) - Number(!b.due_date)
    return direction * (a.due_date.localeCompare(b.due_date) || (a.start_time ?? '').localeCompare(b.start_time ?? ''))
  })
}

export function setOrder(mode: SortMode) {
  const { repo, prefs } = useApp.getState()
  const previous = prefs.quadrants ?? initialOrder
  if (previous.mode === mode) return
  setPrefs({ quadrants: { ...previous, mode } })
  notify('已切换为' + sortLabels[mode], () => {
    if (useApp.getState().repo === repo) setPrefs({ quadrants: previous })
  })
}

export async function moveTask(id: string, to: Priority, position?: number) {
  const { state, repo, prefs } = useApp.getState()
  const task = state.task[id]
  if (!task || !isActive(task)) return false
  const previous = prefs.quadrants ?? initialOrder
  const cross = task.priority !== to
  const items = orderedTasks(state, previous).filter(t => t.priority === to)
  let next = previous
  if (!cross || (previous.mode === 'manual' && position !== undefined)) {
    const at = position ?? items.length
    if (!cross && (at === items.indexOf(task) || at < 0 || at >= items.length)) return false
    const rest = items.filter(t => t !== task)
    // 在日期视图内拖动时，把可见顺序写入当前象限的槽位，其他象限仍保留原顺序。
    const visible = new Set(items)
    let cursor = 0
    const ids = manualTasks(state, previous)
      .map(t => visible.has(t) ? items[cursor++].id : t.id)
      .filter(key => key !== id)
    const index = rest[at] ? ids.indexOf(rest[at].id) : rest.length ? ids.indexOf(rest[rest.length - 1].id) + 1 : ids.length
    ids.splice(index, 0, id)
    next = { mode: 'manual', ids }
  }
  const changes = cross ? updateTask(state, id, { priority: to }) : []
  if (cross && !(await run(changes))) return false
  if (useApp.getState().repo !== repo) return false
  if (next !== previous) setPrefs({ quadrants: next })
  notify(cross ? '已更新优先级' : previous.mode === 'manual' ? '已调整任务顺序' : '已切回手动排序，日期未改', async () => {
    if (useApp.getState().repo !== repo) return
    if (cross && !(await run(now => undo(state, now, changes)))) return
    if (useApp.getState().repo === repo && useApp.getState().prefs.quadrants === next) setPrefs({ quadrants: previous })
  })
  return true
}
