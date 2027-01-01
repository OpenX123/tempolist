// 数据包、摘要与合并规则。合并样本与服务端共用 tests/contract/transfer.json。
import { ENTITY_TYPES, applyLocal, create, createTask, emptyState, mergeChanges } from '@tempolist/domain'
import type { EntityType, State } from '@tempolist/domain'
import { createHash } from 'node:crypto'
import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import contract from '../../../tests/contract/transfer.json'
import { seed } from '../src/dev'
import { sha256 } from '../src/transfer/hash'
import { check, itemDigest, plan, total } from '../src/transfer/merge'
import type { Item, Items } from '../src/transfer/merge'
import { FIELDS, collect, pack, unpack, validate } from '../src/transfer/package'
import { crc32, readZip, writeZip } from '../src/transfer/zip'

const full = (n: string | number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const expand = (v: any): any =>
  typeof v === 'string' ? (v[0] === '@' ? full(v.slice(1)) : v) : Array.isArray(v) ? v.map(expand)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expand(x)])) : v
const sample = ([entity, n, data]: any): Item => {
  const d = { ...contract.stamp, ...(contract.defaults as any)[entity], ...expand(data) }
  if (d.tag_ids) d.tag_ids.sort()
  return { entity, id: full(n), data: d }
}
const items = (list: any[] = []): Items => new Map(list.map(sample).map((i) => [`${i.entity}:${i.id}`, i]))
const longKeys = (o: object = {}) => Object.fromEntries(Object.entries(o).map(([k, v]) => { const [e, n] = k.split(':'); return [`${e}:${full(n)}`, v] }))

describe('跨端样本', () => {
  it('SHA-256 与标准实现一致', () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 1000]) {
      const text = '时a'.repeat(n)
      expect(sha256(text)).toBe(createHash('sha256').update(text).digest('hex'))
    }
  })
  it('内容摘要与服务端一致', () => {
    const all = items(contract.digests.map((c) => c.item))
    expect([...all.values()].map((i) => itemDigest(i.data))).toEqual(contract.digests.map((c) => c.digest))
    expect(total(all)).toBe(contract.digest_all)
  })
  it.each(contract.merge as any[])('$name', (c) => {
    const seen = Object.fromEntries([...items(c.seen)].map(([k, i]) => [k, itemDigest(i.data)]))
    const p = plan(items(c.target), seen, items(c.incoming), longKeys(c.choices) as any)
    expect(p.actions).toEqual(longKeys(c.actions))
    expect(p.renames).toEqual(longKeys(c.renames))
    expect(p.fields).toEqual(longKeys(c.fields))
  })
  it.each(contract.broken.filter((c) => c.code !== 'duplicate') as any[])('$name', (c) => {
    expect(check(items(c.items))?.code ?? null).toBe(c.code)
  })
})

const withAll = (): State => {
  const s = seed('2026-12-25')
  const [task] = Object.values(s.task)
  return mergeChanges(s, applyLocal(s, [create('comment', { task_id: task.id, body: '评论 🚀' })]))
}

describe('数据包', () => {
  it('导出后读回，内容、数量和来源一致', async () => {
    const state = withAll()
    const source = { workspace_id: full(1), timezone: 'Asia/Shanghai' }
    const got = await unpack(await pack(collect(state), source))
    expect(got.manifest.source).toEqual(source)
    expect(got.manifest.counts).toEqual(Object.fromEntries(ENTITY_TYPES.map((e) => [e, Object.keys(state[e]).length])))
    expect(total(got.items)).toBe(total(collect(state)))
  })
  it('IMP-10 只含白名单字段，凭据和待发内容不会进入文件', async () => {
    const state = withAll()
    const [task] = Object.values(state.task)
    Object.assign(task, { token: 'ts_secret', outbox: ['ts_secret'] })
    Object.assign(state, { credentials: { a: { id: 'a', token: 'ts_secret' } } })
    const bytes = await pack(collect(state), { workspace_id: full(1), timezone: 'Asia/Shanghai' })
    expect(new TextDecoder().decode(bytes)).not.toContain('ts_secret')
    const files = await readZip(bytes)
    expect([...files.keys()].sort()).toEqual(['checklist.json', 'comments.json', 'filters.json', 'history.json', 'lists.json', 'manifest.json', 'tags.json', 'tasks.json'])
    const rows = JSON.parse(new TextDecoder().decode(files.get('tasks.json'))) as object[]
    expect(Object.keys(rows[0]).sort()).toEqual(['id', ...Object.keys(FIELDS.task).filter(k => k !== 'images' && k !== 'end_date')].sort())
    task.images = [{ id: 'a'.repeat(64), type: 'image/png', size: 100 }]
    const images = collect(state)
    expect(check(images)).toBeNull()
    expect(images.get(`task:${task.id}`)?.data.images).toEqual(task.images)
    task.images[0].size = 20_000_001
    expect(() => validate(collect(state))).toThrow('images')
  })
  it('导出时去掉指向已删除内容的引用，备份自身始终完整', () => {
    let s = emptyState()
    s = mergeChanges(s, applyLocal(s, createTask(s, { title: '孤儿', checklist: ['项'] }, 'Asia/Shanghai')))
    const [task] = Object.values(s.task)
    s.task[task.id] = { ...task, list_id: full(8), parent_id: full(9), tag_ids: [full(7)] }
    const got = collect(s)
    expect(check(got)).toBeNull()
    expect(got.get(`task:${task.id}`)!.data).toMatchObject({ list_id: null, parent_id: null, tag_ids: [] })
    delete s.task[task.id]
    expect(collect(s).size).toBe(0)
  })
  it('能读其他工具用 deflate 压缩过的文件', async () => {
    const files = await readZip(await pack(collect(withAll()), { workspace_id: full(1), timezone: 'Asia/Shanghai' }))
    const again = deflated(files)
    expect((await unpack(again)).items.size).toBe(collect(withAll()).size)
  })
})

/** 把同样的文件重新打成压缩过的 zip。 */
function deflated(files: Map<string, Uint8Array>): Uint8Array {
  const stored = writeZip(files)
  const view = new DataView(stored.buffer)
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let at = 0
  for (const [name, data] of files) {
    const [title, body] = [Buffer.from(name), deflateRawSync(data)]
    const head = Buffer.from(stored.slice(at, at + 30))
    head.writeUInt16LE(8, 8)
    head.writeUInt32LE(body.length, 18)
    central.push(Buffer.concat([Buffer.from([0x50, 0x4b, 1, 2, 20, 0]), head.subarray(4, 30), Buffer.alloc(10), Buffer.alloc(4), title]))
    central.at(-1)!.writeUInt32LE(parts.reduce((n, p) => n + p.length, 0), 42)
    parts.push(head, title, body)
    at += 30 + title.length + data.length
    expect(view.getUint32(0, true)).toBe(0x04034b50)
  }
  const [locals, dir] = [Buffer.concat(parts), Buffer.concat(central)]
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.size, 8)
  end.writeUInt16LE(files.size, 10)
  end.writeUInt32LE(dir.length, 12)
  end.writeUInt32LE(locals.length, 16)
  return new Uint8Array(Buffer.concat([locals, dir, end]))
}

describe('IMP-11 导入前预检', () => {
  const source = { workspace_id: full(1), timezone: 'Asia/Shanghai' }
  const good = () => pack(collect(withAll()), source)
  const text = (v: unknown) => new TextEncoder().encode(JSON.stringify(v))
  /** 改写包内文件并重新算好校验值，使问题只剩内容本身。 */
  const rebuilt = async (edit: (rows: Record<string, any>) => void) => {
    const files = await readZip(await good())
    const rows = Object.fromEntries([...files].map(([n, d]) => [n, JSON.parse(new TextDecoder().decode(d))]))
    edit(rows)
    for (const n of Object.keys(rows)) if (n !== 'manifest.json') rows['manifest.json'].files[n] = sha256(text(rows[n]))
    return writeZip(new Map(Object.entries(rows).map(([n, v]) => [n, text(v)])))
  }
  const failure = async (bytes: Uint8Array) => unpack(bytes).then(() => 'ok', (e) => `${e.code}：${e.message}`)

  it('损坏：截断、改动一个字节、不是压缩包', async () => {
    const bytes = await good()
    expect(await failure(bytes.slice(0, bytes.length / 2))).toMatch(/^broken_file/)
    const flipped = bytes.slice()
    flipped[Math.floor(bytes.length / 3)] ^= 1
    expect(await failure(flipped)).toMatch(/^broken_file/)
    expect(await failure(new TextEncoder().encode('不是备份'))).toMatch(/^broken_file/)
    expect(await failure(writeZip(new Map([['a.txt', text('x')]])))).toMatch(/^broken_file/)
  })
  it('校验值或数量与清单不符', async () => {
    const files = await readZip(await good())
    files.set('tasks.json', text([]))
    expect(await failure(writeZip(files))).toMatch(/^broken_file.*tasks\.json/)
    expect(await failure(await rebuilt((r) => { r['manifest.json'].counts.task = 1 }))).toMatch(/^broken_file.*数量/)
  })
  it('不支持的格式版本', async () => {
    expect(await failure(await rebuilt((r) => { r['manifest.json'].format_version = 2 }))).toMatch(/^unsupported_version.*2/)
  })
  it('断裂引用给出是哪条任务', async () => {
    expect(await failure(await rebuilt((r) => { r['tasks.json'][0].parent_id = full(404) }))).toMatch(new RegExp('^broken_parent.*父任务'))
    expect(await failure(await rebuilt((r) => { r['lists.json'].pop(); r['manifest.json'].counts.list-- }))).toMatch(/^broken_list/)
    expect(await failure(await rebuilt((r) => { r['checklist.json'][0].task_id = full(404) }))).toMatch(/^broken_task/)
    expect(await failure(await rebuilt((r) => { r['tasks.json'][1].id = r['tasks.json'][0].id }))).toMatch(/^duplicate/)
  })
  it('字段类型、取值和多余字段', async () => {
    const edits: [string, (t: any) => void][] = [
      ['title', (t) => { t.title = '  ' }], ['priority', (t) => { t.priority = 9 }], ['due_date', (t) => { t.due_date = '2026-02-30' }],
      ['timezone', (t) => { t.timezone = 'Mars/Base' }], ['token', (t) => { t.token = 'x' }], ['progress', (t) => { delete t.progress }],
      ['end_time', (t) => { t.start_time = '10:00'; t.end_time = '09:00'; t.due_date = '2026-12-25' }], ['tag_ids', (t) => { t.tag_ids = 'x' }],
    ]
    for (const [field, edit] of edits) expect(await failure(await rebuilt((r) => edit(r['tasks.json'][0])))).toMatch(new RegExp(`^invalid.*${field}`))
  })
  it('CRC32 与标准值一致', () => expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926))
  it('每种实体都有字段规则', () => expect(Object.keys(FIELDS)).toEqual(ENTITY_TYPES as EntityType[]))
})
