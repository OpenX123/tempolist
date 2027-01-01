// .tempolist 数据包：普通 zip，含 manifest.json 和各实体的 JSON。文件备份、迁入账号和跨站传输共用同一份内容。
import { ENTITY_TYPES, RuleError, nowIso } from '@tempolist/domain'
import type { EntityMap, EntityType, State } from '@tempolist/domain'
import { sha256 } from './hash'
import { check, countItems, keyOf } from './merge'
import type { Data, Item, Items } from './merge'
import { readZip, writeZip } from './zip'

export const FORMAT_VERSION = 1
const FILES: Record<EntityType, string> = {
  list: 'lists.json', tag: 'tags.json', filter: 'filters.json', task: 'tasks.json', checklist: 'checklist.json', comment: 'comments.json', history: 'history.json',
}
export interface Manifest {
  format_version: number
  exported_at: string
  source: { workspace_id: string; timezone: string }
  counts: Record<EntityType, number>
  files: Record<string, string> // 文件名对应 SHA-256
}

type Rule = (v: unknown) => boolean
const text = (max: number, min = 0): Rule => (v) => typeof v === 'string' && [...v].length <= max && [...v.trim()].length >= min
const matches = (re: RegExp): Rule => (v) => typeof v === 'string' && re.test(v)
const whole = (min: number, max: number): Rule => (v) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max
const oneOf = (...all: unknown[]): Rule => (v) => all.includes(v)
const maybe = (rule: Rule): Rule => (v) => v === null || rule(v)
const flag = oneOf(true, false)
const id = matches(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
const color = matches(/^#[0-9a-fA-F]{6}$/)
const clock = matches(/^([01]\d|2[0-3]):[0-5]\d$/)
const moment = matches(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
const order = whole(-(2 ** 31), 2 ** 31 - 1)
const record: Rule = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const day: Rule = (v) => typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v)
const zones = new Set<unknown>()
const zone: Rule = (v) => {
  if (zones.has(v)) return true
  try {
    if (typeof v === 'string' && new Intl.DateTimeFormat('en', { timeZone: v })) zones.add(v)
  } catch { /* 未知时区 */ }
  return zones.has(v)
}
const criteria: Rule = (v) => {
  if (!record(v)) return false
  const c = v as Data
  return Object.keys(c).sort().join() === 'date,list_id,priority,tag_id' && maybe((x) => x === 'inbox' || id(x))(c.list_id) && maybe(id)(c.tag_id)
    && maybe(whole(0, 3))(c.priority) && maybe(oneOf('today', 'tomorrow'))(c.date)
}

/** 可迁移字段及取值，与 server/app/sync/schema.py 一致。导出只写这里列出的字段，导入遇到多余字段即拒绝。 */
export function validImages(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 30 && value.every(i =>
    record(i) && Object.keys(i).length === 3 && matches(/^[a-f0-9]{64}$/)(i.id)
    && whole(1, 20_000_000)(i.size) && matches(/^image\/(jpeg|png|webp|gif|heic|heif)$/)(i.type)
  ) && value.reduce((sum, i) => sum + i.size, 0) <= 200_000_000
}

export const FIELDS: { [K in EntityType]: Record<Exclude<keyof EntityMap[K], 'id' | 'version'>, Rule> } = {
  list: { name: text(100, 1), icon: text(16), color, sort_order: order, created_at: moment, updated_at: moment },
  tag: { name: text(100, 1), color, sort_order: order, created_at: moment, updated_at: moment },
  filter: { name: text(100, 1), criteria, sort_order: order, created_at: moment, updated_at: moment },
  task: {
    list_id: maybe(id), parent_id: maybe(id), title: text(500, 1), description: text(50_000), images: v => v === undefined || validImages(v), status: oneOf('todo', 'done', 'abandoned'), priority: whole(0, 3),
    progress: whole(0, 100), is_pinned: flag, is_example: flag, due_date: maybe(day), end_date: v => v === undefined || maybe(day)(v), start_time: maybe(clock), end_time: maybe(clock), timezone: zone,
    remind_before: maybe(whole(0, 10_080)), remind_time: maybe(clock), repeat: maybe(oneOf('daily', 'weekdays', 'weekly', 'monthly', 'yearly')),
    repeat_anchor: maybe(day), series_id: maybe(id), prev_id: maybe(id), reschedule_count: whole(0, 2 ** 31 - 1),
    tag_ids: (v) => Array.isArray(v) && v.length <= 100 && v.every(id), sort_order: order, completed_at: maybe(moment), deleted_at: maybe(moment),
    created_at: moment, updated_at: moment,
  },
  checklist: { task_id: id, title: text(500), is_done: flag, sort_order: order, created_at: moment, updated_at: moment },
  comment: { task_id: id, body: text(20_000, 1), created_at: moment, updated_at: moment },
  history: { task_id: id, action: matches(/^[a-z_]{1,20}$/), detail: record, created_at: moment, updated_at: moment },
}
const NOUN: Record<EntityType, string> = { list: '清单', tag: '标签', filter: '过滤器', task: '任务', checklist: '检查项', comment: '评论', history: '历史记录' }

/** 排期各字段之间的约束，返回有问题的字段。 */
function schedule(d: Data): string | null {
  if (d.start_time && !d.due_date) return 'start_time'
  if (d.end_date && (!d.due_date || d.end_date <= d.due_date || (d.start_time && !d.end_time))) return 'end_date'
  if (d.end_time && !(d.start_time && (d.end_date || d.end_time > d.start_time))) return 'end_time'
  if (d.remind_before !== null && !d.start_time) return 'remind_before'
  if (d.remind_time && (!d.due_date || d.start_time)) return 'remind_time'
  return d.repeat && !d.due_date ? 'repeat' : null
}
/** 逐项核对字段，再核对引用。有问题时抛出带原因的 RuleError。 */
export function validate(items: Items): void {
  for (const { entity, data } of items.values()) {
    const rules = FIELDS[entity] as Record<string, Rule>
    const bad = Object.keys(rules).find((k) => !rules[k](data[k])) ?? Object.keys(data).find((k) => !rules[k]) ?? (entity === 'task' ? schedule(data) : null)
    if (bad) throw new RuleError('invalid', `${NOUN[entity]}「${String(data.title ?? data.name ?? '').slice(0, 40)}」的 ${bad} 内容无效`)
  }
  const problem = check(items)
  if (problem) throw new RuleError(problem.code, problem.message)
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
/** 取出可迁移内容。指向已删除清单、标签、任务的引用在此去掉，规则同服务端写入时一致。 */
export function collect(s: State): Items {
  const out: Items = new Map()
  for (const entity of ENTITY_TYPES) {
    for (const row of Object.values(s[entity]) as (EntityMap[EntityType] & Data)[]) {
      const data: Data = Object.fromEntries(Object.keys(FIELDS[entity]).map((k) => [k, row[k]]))
      if ('task_id' in data && !s.task[data.task_id as string]) continue
      if (typeof data.name === 'string') data.name = data.name.trim()
      if (entity === 'task') {
        if (data.end_date == null) delete data.end_date
        if (Array.isArray(data.images) && data.images.length) {
          data.images = data.images.map(({ id, type, size }) => ({ id, type, size }))
        } else delete data.images
        if (!s.list[data.list_id as string]) data.list_id = null
        if (!s.task[data.parent_id as string]) data.parent_id = null
        data.tag_ids = [...new Set(data.tag_ids as string[])].filter((t) => s.tag[t]).sort(byText)
      }
      if (entity === 'filter') {
        const c = data.criteria as EntityMap['filter']['criteria']
        if ((c.list_id && c.list_id !== 'inbox' && !s.list[c.list_id]) || (c.tag_id && !s.tag[c.tag_id])) continue
      }
      const item: Item = { entity, id: row.id, data }
      out.set(keyOf(item), item)
    }
  }
  return out
}

export async function pack(items: Items, source: Manifest['source']): Promise<Uint8Array<ArrayBuffer>> {
  const files = new Map<string, Uint8Array>()
  const encode = (v: unknown) => new TextEncoder().encode(JSON.stringify(v))
  for (const e of ENTITY_TYPES) files.set(FILES[e], encode([...items.values()].filter((i) => i.entity === e).map((i) => ({ id: i.id, ...i.data }))))
  const manifest: Manifest = {
    format_version: FORMAT_VERSION, exported_at: nowIso(), source, counts: countItems(items),
    files: Object.fromEntries([...files].map(([n, d]) => [n, sha256(d)])),
  }
  return writeZip(new Map([['manifest.json', encode(manifest)], ...files]))
}

/** 预检并读出备份。任何问题都在这里抛出，调用方此前不写入任何内容。 */
export async function unpack(bytes: Uint8Array): Promise<{ manifest: Manifest; items: Items }> {
  const files = await readZip(bytes)
  const read = (name: string): unknown => {
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(files.get(name)!))
    } catch {
      throw new RuleError('broken_file', `文件已损坏或不是时序清单备份，读不出 ${name}`)
    }
  }
  if (!files.has('manifest.json')) throw new RuleError('broken_file', '文件已损坏或不是时序清单备份')
  const manifest = read('manifest.json') as Manifest
  if (manifest?.format_version !== FORMAT_VERSION) throw new RuleError('unsupported_version', `不支持的备份格式版本 ${manifest?.format_version}，请升级后再试`)
  if (!id(manifest.source?.workspace_id) || !record(manifest.files) || !record(manifest.counts)) throw new RuleError('broken_file', '备份的清单信息不完整')
  const items: Items = new Map()
  for (const entity of ENTITY_TYPES) {
    const name = FILES[entity]
    if (!files.has(name) || sha256(files.get(name)!) !== manifest.files[name]) throw new RuleError('broken_file', `备份已损坏，${name} 与校验值不符`)
    const rows = read(name)
    if (!Array.isArray(rows) || rows.length !== manifest.counts[entity]) throw new RuleError('broken_file', `备份已损坏，${name} 的数量与清单不符`)
    for (const row of rows) {
      if (!record(row) || !id(row.id)) throw new RuleError('invalid', `${NOUN[entity]}的 ID 无效`)
      const { id: rowId, ...data } = row as Data & { id: string }
      if (typeof data.name === 'string') data.name = data.name.trim()
      if (Array.isArray(data.tag_ids)) data.tag_ids = [...new Set(data.tag_ids)].sort(byText as never)
      const item: Item = { entity, id: rowId, data }
      if (items.has(keyOf(item))) throw new RuleError('duplicate', `${NOUN[entity]}「${data.title ?? data.name ?? rowId}」在备份中出现了两次`)
      items.set(keyOf(item), item)
    }
  }
  validate(items)
  return { manifest, items }
}
