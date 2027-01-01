// 个人数据合并规则，纯函数。Python 对应 server/app/transfer/merge.py，样本见 tests/contract/transfer.json。
import { ENTITY_TYPES, same } from '@tempolist/domain'
import type { EntityMap, EntityType } from '@tempolist/domain'
import { canonical, sha256 } from './hash'

export type Data = Record<string, unknown>
export interface Item { entity: EntityType; id: string; data: Data }
/** 键为「实体类型:ID」。 */
export type Items = Map<string, Item>
export type Take = 'target' | 'incoming'
export type Action = 'create' | 'same' | 'conflict' | 'replace' | 'keep'
export interface Plan { actions: Record<string, Action>; renames: Record<string, string>; fields: Record<string, string[]> }
export interface TaskCounts { total: number; todo: number; done: number; abandoned: number; trash: number }
export interface Conflict { entity: EntityType; id: string; fields: string[]; incoming: Data; current: Data & { version: number } }
/** 与服务端预览同形。本地恢复由 summarize 得出。 */
export interface Preview {
  counts: Record<EntityType, number>
  actions: Record<EntityType, Record<Action, number>>
  tasks: TaskCounts
  target_tasks: TaskCounts
  renames: { entity: EntityType; id: string; from: string; to: string }[]
  conflicts: Conflict[]
}

const SUFFIX = '（本地）'
const NAME_MAX = 100
const MAX_DEPTH = 5
// 排序和更新时间不是用户内容，单独不同时保留目标现值，不要求选择。
const QUIET = ['updated_at', 'sort_order']
const named = (e: EntityType) => e === 'list' || e === 'tag'
export const keyOf = (i: { entity: EntityType; id: string }): string => `${i.entity}:${i.id}`

export const itemDigest = (data: Data): string => sha256(canonical(data))
export const digests = (items: Items): Map<string, string> => new Map([...items].map(([k, i]) => [k, itemDigest(i.data)]))
/** 整批内容的摘要，与先后和分块方式无关。 */
export const total = (items: Items): string => sha256([...digests(items)].map(([k, d]) => `${k}:${d}`).sort().join('\n'))

/** seen 为各清单、标签上次导入时的来源摘要，choices 为用户对冲突的选择。 */
export function plan(target: Items, seen: Record<string, string>, incoming: Items, choices: Record<string, Take>): Plan {
  const out: Plan = { actions: {}, renames: {}, fields: {} }
  const owners = new Map<string, Set<string>>()
  const slot = (e: EntityType, name: unknown) => `${e}:${name}`
  for (const i of target.values()) {
    if (named(i.entity)) owners.set(slot(i.entity, i.data.name), (owners.get(slot(i.entity, i.data.name)) ?? new Set()).add(i.id))
  }
  const taken = new Set(owners.keys())
  for (const i of incoming.values()) if (named(i.entity)) taken.add(slot(i.entity, i.data.name))

  for (const [key, { entity, id, data }] of incoming) {
    const current = target.get(key)?.data
    if (!current) out.actions[key] = 'create'
    else {
      const quiet = named(entity) && seen[key] === itemDigest(data) ? [...QUIET, 'name'] : QUIET
      const fields: Data = entity === 'task' ? {
        ...(current.images ? { images: [] } : {}), ...(current.end_date ? { end_date: null } : {}), ...data,
      } : data
      const differs = Object.keys(fields).filter((k) => !quiet.includes(k) && !same(fields[k], current[k])).sort()
      if (!differs.length) out.actions[key] = 'same'
      else if (!choices[key]) {
        out.actions[key] = 'conflict'
        out.fields[key] = differs
      } else out.actions[key] = choices[key] === 'incoming' ? 'replace' : 'keep'
    }
    if (!named(entity) || !['create', 'replace'].includes(out.actions[key])) continue
    if (![...(owners.get(slot(entity, data.name)) ?? [])].some((o) => o !== id)) continue
    for (let n = 1; ; n++) {
      const tail = SUFFIX + (n > 1 ? n : '')
      const name = [...(data.name as string)].slice(0, NAME_MAX - tail.length).join('') + tail
      if (taken.has(slot(entity, name))) continue
      taken.add(slot(entity, name))
      out.renames[key] = name
      break
    }
  }
  return out
}

/** 整批数据自身的引用是否完整。返回第一处问题。 */
export function check(items: Items): { code: string; message: string } | null {
  const has = (e: EntityType, id: unknown) => items.has(`${e}:${id}`)
  for (const { entity, data } of items.values()) {
    const d = data as Partial<EntityMap['task']> & { task_id?: string; criteria?: EntityMap['filter']['criteria'] }
    const label = entity === 'task' ? `任务「${d.title}」` : ({ filter: '过滤器', checklist: '检查项', comment: '评论' } as Record<string, string>)[entity] ?? '历史记录'
    if (d.parent_id && !has('task', d.parent_id)) return { code: 'broken_parent', message: `${label}的父任务不在数据中` }
    if (d.tag_ids?.some((t) => !has('tag', t)) || (d.criteria?.tag_id && !has('tag', d.criteria.tag_id))) return { code: 'broken_tag', message: `${label}引用的标签不在数据中` }
    const list = d.list_id ?? d.criteria?.list_id
    if (list && list !== 'inbox' && !has('list', list)) return { code: 'broken_list', message: `${label}引用的清单不在数据中` }
    if (d.task_id && !has('task', d.task_id)) return { code: 'broken_task', message: `有${label}找不到所属任务` }
  }
  for (const { entity, id, data } of items.values()) {
    if (entity !== 'task') continue
    const path = new Set([id])
    for (let at = data.parent_id; at && path.size <= MAX_DEPTH; at = items.get(`task:${at}`)?.data.parent_id) {
      if (path.has(at as string)) return { code: 'cycle', message: '父子任务互相引用，形成了循环' }
      path.add(at as string)
    }
    if (path.size > MAX_DEPTH) return { code: 'depth', message: '子任务超过五级' }
  }
  return null
}

/** 任务总数含垃圾桶，按状态统计时先单列垃圾桶。 */
export function taskCounts(items: Items): TaskCounts {
  const out = { total: 0, todo: 0, done: 0, abandoned: 0, trash: 0 }
  for (const { entity, data } of items.values()) {
    if (entity !== 'task') continue
    out.total++
    out[data.deleted_at ? 'trash' : (data.status as 'todo')]++
  }
  return out
}
export const countItems = (items: Items) =>
  Object.fromEntries(ENTITY_TYPES.map((e) => [e, [...items.values()].filter((i) => i.entity === e).length])) as Record<EntityType, number>

export function summarize(p: Plan, incoming: Items, target: Items): Preview {
  const actions = Object.fromEntries(ENTITY_TYPES.map((e) => [e, { create: 0, same: 0, conflict: 0, replace: 0, keep: 0 }])) as Preview['actions']
  for (const [k, a] of Object.entries(p.actions)) actions[incoming.get(k)!.entity][a]++
  return {
    counts: countItems(incoming), actions, tasks: taskCounts(incoming), target_tasks: taskCounts(target),
    renames: Object.entries(p.renames).map(([k, to]) => { const i = incoming.get(k)!; return { entity: i.entity, id: i.id, from: i.data.name as string, to } }),
    conflicts: Object.entries(p.fields).map(([k, fields]) => {
      const i = incoming.get(k)!
      return { entity: i.entity, id: i.id, fields, incoming: i.data, current: { version: 0, ...target.get(k)!.data } }
    }),
  }
}
