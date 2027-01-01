import { describe, expect, it } from 'vitest'
import fixtures from '../../../tests/contract/recurrence.json'
import {
  addChecklistItem, applyLocal, checklistOf, completeTask, createSubtask, createTask, duplicateTask, each, emptyState, inScope,
  localNow, mergeChanges, nextDue, purgeTask, reopenTask, restoreTask, setProgress, sortTasks, successorId, successorItemId, suggest,
  toInstant, trashTask, undo, updateChecklistItem, updateTask,
} from '../src'
import type { Mutation, Repeat, State, Task } from '../src'

const TZ = 'Asia/Shanghai'
const run = (s: State, m: Mutation[]): State => mergeChanges(s, applyLocal(s, m))
const only = (s: State): Task => Object.values(s.task)[0]
const add = (s: State, draft: Parameters<typeof createTask>[1]): [State, Task] => {
  const m = createTask(s, draft, TZ)
  const next = run(s, m)
  return [next, next.task[m[0].id]]
}

describe('重复推算与服务端共用样本', () => {
  it.each(fixtures.next_due)('$due $repeat → $next', (c) => {
    expect(nextDue(c.due, c.repeat as Repeat, c.anchor)).toBe(c.next)
  })
  it('后继 ID 可跨端复算', () => {
    for (const c of fixtures.ids) {
      expect(successorId(c.task)).toBe(c.next)
      expect(successorItemId(c.next, c.item)).toBe(c.next_item)
    }
  })
})

describe('完成与重开', () => {
  it('R01 周五的工作日任务只生成一个周一后继，未改动时重开收回', () => {
    let [s, t] = add(emptyState(), { title: '周报', due_date: '2026-12-25', repeat: 'weekdays', checklist: ['数据', '结论'] })
    s = run(s, completeTask(s, t.id))
    const next = s.task[successorId(t.id)]
    expect(next).toMatchObject({ due_date: '2026-12-28', status: 'todo', prev_id: t.id, series_id: t.id })
    expect(checklistOf(s, next.id).map((c) => [c.title, c.is_done])).toEqual([['数据', false], ['结论', false]])
    expect(completeTask(s, t.id)).toEqual([])
    s = run(s, reopenTask(s, t.id))
    expect(Object.keys(s.task)).toEqual([t.id])
    expect(checklistOf(s, next.id)).toEqual([])
  })
  it('R01 后继改过或添过子任务后保留，再次完成不重复生成', () => {
    for (const edit of [
      (s: State, id: string) => updateTask(s, id, { title: '改了' }),
      (s: State, id: string) => createSubtask(s, id, '准备', TZ),
      (s: State, id: string) => addChecklistItem(s, id, '补一项'),
    ]) {
      let [s, t] = add(emptyState(), { title: '周报', due_date: '2026-12-25', repeat: 'weekdays' })
      s = run(s, completeTask(s, t.id))
      s = run(s, edit(s, successorId(t.id)))
      const count = Object.keys(s.task).length
      s = run(s, reopenTask(s, t.id))
      s = run(s, completeTask(s, t.id))
      expect(Object.keys(s.task)).toHaveLength(count)
    }
  })
  it('D01 勾完检查项即完成，取消一项回到未完成', () => {
    let [s, t] = add(emptyState(), { title: '发布', checklist: ['一', '二'] })
    const [a, b] = checklistOf(s, t.id)
    s = run(s, updateChecklistItem(s, a.id, { is_done: true }))
    expect(s.task[t.id].status).toBe('todo')
    s = run(s, updateChecklistItem(s, b.id, { is_done: true }))
    expect(s.task[t.id].status).toBe('done')
    s = run(s, updateChecklistItem(s, b.id, { is_done: false }))
    expect(s.task[t.id]).toMatchObject({ status: 'todo', completed_at: null })
  })
  it('D01 进度按 5% 调节，到 100 走完成规则', () => {
    let [s, t] = add(emptyState(), { title: '写稿', due_date: '2026-12-25', repeat: 'daily' })
    s = run(s, setProgress(s, t.id, 53))
    expect(s.task[t.id].progress).toBe(55)
    s = run(s, setProgress(s, t.id, 100))
    expect(s.task[t.id]).toMatchObject({ status: 'done', progress: 100 })
    expect(s.task[successorId(t.id)].progress).toBe(0)
  })
  it('T01 已完成任务删除后恢复仍为已完成', () => {
    let [s, t] = add(emptyState(), { title: 'x' })
    s = run(s, completeTask(s, t.id))
    expect(() => purgeTask(s, t.id)).toThrow('垃圾桶')
    s = run(s, restoreTask(run(s, trashTask(s, t.id)), t.id))
    expect(s.task[t.id]).toMatchObject({ status: 'done', deleted_at: null })
  })
})

describe('撤销', () => {
  it('T01 批量删除后一次恢复，第三项不受影响', () => {
    let s = emptyState()
    for (const title of ['a', 'b', 'c']) [s] = add(s, { title })
    const ids = Object.keys(s.task)
    const m = each(s, ids.slice(0, 2), trashTask)
    const after = run(s, m)
    expect(Object.values(after.task).filter((t) => t.deleted_at)).toHaveLength(2)
    const back = run(after, undo(s, after, m))
    expect(Object.values(back.task).map((t) => t.deleted_at)).toEqual([null, null, null])
  })
  it('TASK-02 只回退没有被别处改过的字段', () => {
    let [s, t] = add(emptyState(), { title: 'x', due_date: '2026-12-24' })
    const m = updateTask(s, t.id, { due_date: '2026-12-25', priority: 3 })
    let after = run(s, m)
    after = run(after, updateTask(after, t.id, { due_date: '2026-12-30' }))
    const back = run(after, undo(s, after, m))
    expect(back.task[t.id]).toMatchObject({ due_date: '2026-12-30', priority: 0 })
  })
  it('撤销完成会收回后继', () => {
    let [s, t] = add(emptyState(), { title: 'x', due_date: '2026-12-25', repeat: 'daily' })
    const m = completeTask(s, t.id)
    const after = run(s, m)
    const back = run(after, undo(s, after, m))
    expect(Object.values(back.task)).toHaveLength(1)
    expect(only(back).status).toBe('todo')
  })
})

describe('排期与层级', () => {
  it('DATE-01 无效时段被拒绝，清除日期联动清除其余排期', () => {
    let [s, t] = add(emptyState(), { title: 'x', due_date: '2026-12-25', start_time: '09:00', remind_before: 10, repeat: 'daily' })
    expect(() => updateTask(s, t.id, { end_time: '09:00' })).toThrow('结束时间')
    s = run(s, updateTask(s, t.id, { due_date: null, start_time: null, end_time: null }))
    expect(s.task[t.id]).toMatchObject({ due_date: null, start_time: null, remind_before: null, repeat: null, repeat_anchor: null })
  })
  it('D02 含根最多五级，不能成环', () => {
    let [s, root] = add(emptyState(), { title: '根', due_date: '2026-12-25' })
    let at = root.id
    for (let i = 0; i < 4; i++) {
      const m = createSubtask(s, at, `第${i + 2}级`, TZ)
      s = run(s, m)
      at = m[0].id
    }
    expect(s.task[at].due_date).toBe('2026-12-25')
    expect(() => createSubtask(s, at, '第六级', TZ)).toThrow('五级')
    expect(() => updateTask(s, root.id, { parent_id: at })).toThrow('下级')
  })
  it('TASK-01 副本独立', () => {
    let [s, t] = add(emptyState(), { title: '原项', checklist: ['一'] })
    const m = duplicateTask(s, t.id)
    s = run(s, m)
    s = run(s, updateTask(s, m[0].id, { title: '改副本' }))
    expect(s.task[t.id].title).toBe('原项')
    expect(checklistOf(s, m[0].id)).toHaveLength(1)
  })
})

describe('视图', () => {
  it('LIST-01 各入口的日期边界', () => {
    const today = '2026-12-25'
    let s = emptyState()
    const days: Record<string, string | null> = { 昨天: '2026-12-24', 今天: today, 明天: '2026-12-26', 第六天: '2026-12-31', 第七天: '2027-01-01', 无日期: null }
    for (const [title, due_date] of Object.entries(days)) [s] = add(s, { title, due_date })
    let done: Task
    ;[s, done] = add(s, { title: '昨天已完成', due_date: '2026-12-24' })
    s = run(s, completeTask(s, done.id))
    const pick = (scope: Parameters<typeof inScope>[2]) => Object.values(s.task).filter((t) => inScope(s, t, scope, today)).map((t) => t.title).sort()
    expect(pick('today')).toEqual(['今天', '昨天'].sort())
    expect(pick('tomorrow')).toEqual(['明天'])
    expect(pick('week')).toEqual(['今天', '明天', '第六天'].sort())
    expect(pick('inbox')).toHaveLength(7)
    expect(pick('done')).toEqual(['昨天已完成'])
  })
  it('VIEW-02 推荐按顺序去重', () => {
    const now = new Date('2026-12-25T08:00:00Z')
    let s = emptyState()
    const make = (title: string, extra: Partial<Task>) => {
      const m: Mutation[] = createTask(s, { title }, TZ)
      s = run(s, m)
      s = mergeChanges(s, [{ entity: 'task', id: m[0].id, deleted: false, data: { ...s.task[m[0].id], created_at: now.toISOString(), ...extra } }])
    }
    make('改期多次且即将到来', { reschedule_count: 2, due_date: '2026-12-26' })
    make('即将到来且陈旧', { due_date: '2026-12-27', created_at: '2026-12-01T00:00:00.000Z' })
    make('陈旧', { created_at: '2026-12-18T08:00:00.000Z' })
    make('新增未排期', {})
    make('今天', { due_date: '2026-12-25', reschedule_count: 5 })
    make('重复', { repeat: 'daily', due_date: '2026-12-26' })
    const r = suggest(s, '2026-12-25', now)
    expect(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, (v as Task[]).map((t) => t.title)]))).toEqual({
      rescheduled: ['改期多次且即将到来'], soon: ['即将到来且陈旧'], stale: ['陈旧'], recent: ['新增未排期'],
    })
  })
})

it('按工作区时区划分自然日', () => {
  const at = new Date('2026-12-25T16:30:00Z')
  expect(localNow(TZ, at)).toEqual({ day: '2026-12-26', time: '00:30' })
  expect(localNow('America/New_York', at).day).toBe('2026-12-25')
  expect(toInstant('2026-12-26', '09:00', TZ).toISOString()).toBe('2026-12-26T01:00:00.000Z')
  expect(toInstant('2026-07-01', '09:00', 'America/New_York').toISOString()).toBe('2026-07-01T13:00:00.000Z')
})

describe('跨日排期', () => {
  it('跨年、平移、撤销和重复生成均保留自然日跨度', () => {
    const [s, t] = add(emptyState(), { title: '夜班', due_date: '2026-12-31', end_date: '2027-01-01', start_time: '22:00', end_time: '06:00', repeat: 'weekly' })
    expect(inScope(s, t, 'tomorrow', '2026-12-31')).toBe(true)
    expect(inScope(s, t, 'week', '2027-01-01')).toBe(true)
    const move = updateTask(s, t.id, { due_date: '2028-02-28' })
    const moved = run(s, move)
    expect(moved.task[t.id].end_date).toBe('2028-02-29')
    expect(run(moved, undo(s, moved, move)).task[t.id].end_date).toBe('2027-01-01')
    expect(run(s, completeTask(s, t.id)).task[successorId(t.id)]).toMatchObject({ due_date: '2027-01-07', end_date: '2027-01-08' })
    expect(() => updateTask(s, t.id, { end_date: null })).toThrow('结束时间')
  })
  it('旧任务可加上跨日范围，撤销和清除日期可回到单日', () => {
    const [s, t] = add(emptyState(), { title: '年假', due_date: '2026-12-31' })
    const change = updateTask(s, t.id, { end_date: '2027-01-03' })
    const changed = run(s, change)
    expect(change[0].base).toMatchObject({ end_date: null })
    expect(run(changed, undo(s, changed, change)).task[t.id].end_date).toBeNull()
    expect(run(changed, updateTask(changed, t.id, { due_date: null })).task[t.id].end_date).toBeNull()
    expect(() => updateTask(s, t.id, { end_date: '2027-02-30' })).toThrow('结束日期')
  })
})

it('日期排序先按天，同一天全天在前，无日期排末尾，手动顺序独立保留', () => {
  const due_date = '2027-01-06'
  const [a] = add(emptyState(), { title: '待安排', sort_order: 1 })
  const [b] = add(a, { title: '评审', due_date, start_time: '10:00', sort_order: 2 })
  const [c] = add(b, { title: '全天', due_date, sort_order: 3 })
  const [d] = add(c, { title: '前一天', due_date: '2027-01-05', sort_order: 4 })
  const tasks = Object.values(d.task)
  expect(sortTasks(tasks, 'date').map(t => t.title)).toEqual(['前一天', '全天', '评审', '待安排'])
  expect(sortTasks(tasks, 'default').map(t => t.title)).toEqual(['待安排', '评审', '全天', '前一天'])
})
