// 同步实体契约。Python 对应 server/app/sync/schema.py，两边一起改。
export type Repeat = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'yearly'
export type Status = 'todo' | 'done' | 'abandoned'
export type Priority = 0 | 1 | 2 | 3 // 无、低、中、高

interface Base {
  id: string
  version: number // 最近一次从服务器得到的版本。纯本地工作区恒为 0
  created_at: string
  updated_at: string // 与 created_at 相等表示创建后从未改动
}

export interface TaskImage { id: string; size: number; type: string }
export interface Task extends Base {
  images?: TaskImage[]
  list_id: string | null // null 为收集箱
  parent_id: string | null
  title: string
  description: string
  status: Status
  priority: Priority
  progress: number
  is_pinned: boolean
  is_example: boolean
  due_date: string | null // YYYY-MM-DD，工作区时区的自然日
  start_time: string | null // HH:MM，timezone 所指时区的本地时刻
  end_date?: string | null // 跨日任务的结束日期，省略或空值为同日
  end_time: string | null
  timezone: string
  remind_before: number | null // 提前分钟数，0 为准时。仅用于有开始时刻的任务
  remind_time: string | null // 全天任务的明确提醒时刻
  repeat: Repeat | null
  repeat_anchor: string | null // 设定重复时的原计划日。按月、按年推算时取它的日号，避免 31 日过完二月后变成 28 日
  series_id: string | null
  prev_id: string | null
  reschedule_count: number
  tag_ids: string[]
  sort_order: number
  completed_at: string | null
  deleted_at: string | null // 非空即在垃圾桶，业务状态保持不变
}
export interface List extends Base { name: string; icon: string; color: string; sort_order: number }
export interface Tag extends Base { name: string; color: string; sort_order: number }
export interface Criteria {
  list_id: string | 'inbox' | null
  tag_id: string | null
  priority: Priority | null
  date: 'today' | 'tomorrow' | null
}
export interface Filter extends Base { name: string; criteria: Criteria; sort_order: number }
export interface ChecklistItem extends Base { task_id: string; title: string; is_done: boolean; sort_order: number }
export interface Comment extends Base { task_id: string; body: string }
export type HistoryAction = 'created' | 'completed' | 'reopened' | 'abandoned' | 'trashed' | 'restored' | 'rescheduled'
export interface History extends Base { task_id: string; action: HistoryAction; detail: Record<string, unknown> }

export interface EntityMap {
  list: List
  tag: Tag
  filter: Filter
  task: Task
  checklist: ChecklistItem
  comment: Comment
  history: History
}
export type EntityType = keyof EntityMap
export const ENTITY_TYPES: EntityType[] = ['list', 'tag', 'filter', 'task', 'checklist', 'comment', 'history']
/** 一个工作区的全部实体，按 ID 索引。 */
export type State = { [K in EntityType]: Record<string, EntityMap[K]> }
export const emptyState = (): State =>
  ({ list: {}, tag: {}, filter: {}, task: {}, checklist: {}, comment: {}, history: {} })

export interface Mutation<K extends EntityType = EntityType> {
  entity: K
  id: string
  action: 'create' | 'update' | 'delete'
  base_version?: number
  changes?: Partial<Omit<EntityMap[K], 'id' | 'version'>>
  base?: Partial<Omit<EntityMap[K], 'id' | 'version'>> // 被改字段的原始值，服务端据此逐字段合并
  if_absent?: boolean
  if_untouched?: boolean
}
export interface Operation { operation_id: string; mutations: Mutation[] }

export interface Change<K extends EntityType = EntityType> {
  entity: K
  id: string
  deleted: boolean
  data: EntityMap[K] | null
}
export interface ServerConflict {
  entity: EntityType
  id: string
  reason: 'field' | 'deleted' | 'missing' | 'exists'
  fields: string[]
  current: EntityMap[EntityType] | null
}
export interface OpResult {
  operation_id: string
  status: 'applied' | 'duplicate' | 'conflict' | 'rejected'
  seq: number | null
  changes: Change[]
  conflicts: ServerConflict[]
  error: { code: string; message: string } | null
}
export interface Capabilities {
  instance_id: string | null
  site_name: string
  setup_done: boolean
  registration: 'closed' | 'invite' | 'open'
  mail_enabled: boolean
  public_url: string
  protocol: number
  min_protocol: number
  push: boolean
}

/** 整组提交、整组比较的排期字段。 */
export const SCHEDULE = ['due_date', 'end_date', 'start_time', 'end_time', 'timezone', 'remind_before', 'remind_time', 'repeat', 'repeat_anchor'] as const
export type Schedule = Pick<Task, (typeof SCHEDULE)[number]>
