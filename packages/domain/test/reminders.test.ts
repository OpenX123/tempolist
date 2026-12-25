import { describe, expect, it } from 'vitest'
import {
  abandonTask, applyLocal, completeTask, createTask, emptyState, mergeChanges, planReminders, reopenTask, restoreTask, trashTask, updateTask,
} from '../src'
import type { Mutation, State, TaskDraft } from '../src'

const TZ = 'Asia/Shanghai'
const now = new Date('2026-12-25T06:00:00.000Z') // 北京时间 14:00
const run = (s: State, m: Mutation[]): State => mergeChanges(s, applyLocal(s, m))
const one = (draft: Partial<TaskDraft>, timezone = TZ): [State, string] => {
  const m = createTask(emptyState(), { title: '续费', ...draft }, timezone)
  return [run(emptyState(), m), m[0].id]
}
const times = (s: State) => planReminders(s, now).map((r) => r.at)

describe('提醒计划', () => {
  it.each([[null, []], [0, ['07:00']], [5, ['06:55']], [10, ['06:50']], [15, ['06:45']], [30, ['06:30']], [60, ['06:00']]])(
    'NOT-01 15:00 开始、提前 %s 分钟', (remind_before, utc) => {
      const [s] = one({ due_date: '2026-12-25', start_time: '15:00', remind_before })
      expect(times(s)).toEqual(utc.map((t) => `2026-12-25T${t}:00.000Z`))
    })
  it('NOT-01 全天任务只在给出明确时刻后安排', () => {
    expect(times(one({ due_date: '2026-12-26' })[0])).toEqual([])
    expect(times(one({ due_date: '2026-12-26', remind_time: '09:00' })[0])).toEqual(['2026-12-26T01:00:00.000Z'])
  })
  it('按任务自己的时区换算，夏令时前后本地时刻不变', () => {
    expect(times(one({ due_date: '2027-03-13', start_time: '09:00', remind_before: 0 }, 'America/New_York')[0])).toEqual(['2027-03-13T14:00:00.000Z'])
    expect(times(one({ due_date: '2027-03-15', start_time: '09:00', remind_before: 0 }, 'America/New_York')[0])).toEqual(['2027-03-15T13:00:00.000Z'])
  })
  it('NOT-02 改期换键，完成、放弃、删除撤销，重开和恢复只补未来的', () => {
    let [s, id] = one({ due_date: '2026-12-25', start_time: '15:00', remind_before: 0 })
    const [first] = planReminders(s, now)
    expect(first).toEqual({ key: `${id}@2026-12-25T07:00:00.000Z`, task_id: id, at: '2026-12-25T07:00:00.000Z', title: '续费' })
    s = run(s, updateTask(s, id, { start_time: '16:00' }))
    const [moved, ...rest] = planReminders(s, now)
    expect(rest).toEqual([])
    expect(moved.key).toBe(`${id}@2026-12-25T08:00:00.000Z`)
    for (const [off, on] of [[completeTask, reopenTask], [abandonTask, reopenTask], [trashTask, restoreTask]] as const) {
      s = run(s, off(s, id))
      expect(planReminders(s, now)).toEqual([])
      s = run(s, on(s, id))
      expect(planReminders(s, now)).toEqual([moved])
      expect(planReminders(s, new Date('2026-12-25T08:00:01.000Z'))).toEqual([])
    }
  })
  it('按时间先后排列', () => {
    let [s] = one({ title: '晚', due_date: '2026-12-25', start_time: '18:00', remind_before: 0 })
    s = run(s, createTask(s, { title: '早', due_date: '2026-12-25', start_time: '18:00', remind_before: 60 }, TZ))
    expect(planReminders(s, now).map((r) => r.title)).toEqual(['早', '晚'])
  })
})
