// 由任务推出提醒计划。计划不落库，任务变化后整份重算。
import { toInstant } from './dates'
import type { State, Task } from './types'
import { isActive } from './views'

export interface Reminder { key: string; task_id: string; at: string; title: string }

// 时区换算较慢。任务改动后是新对象，按引用缓存即可让每次重算只处理改过的任务。
const instants = new WeakMap<Task, string | null>()
function instantOf(t: Task): string | null {
  let at = instants.get(t)
  if (at === undefined) {
    const time = t.start_time ? (t.remind_before === null ? null : t.start_time) : t.remind_time
    at = t.due_date && time
      ? new Date(toInstant(t.due_date, time, t.timezone).getTime() - (t.start_time ? t.remind_before! : 0) * 60_000).toISOString()
      : null
    instants.set(t, at)
  }
  return at
}
/** from 起的提醒，按时间排列。早于 from 的不再补发。key 用于同一设备去重。 */
export function planReminders(s: State, from: Date = new Date()): Reminder[] {
  const since = from.toISOString()
  const out: Reminder[] = []
  for (const id in s.task) {
    const t = s.task[id]
    const at = isActive(t) ? instantOf(t) : null
    if (at && at >= since) out.push({ key: `${id}@${at}`, task_id: id, at, title: t.title })
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
}
