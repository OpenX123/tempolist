import { create, remove, update } from '@tempolist/domain'
import type { Criteria, Priority } from '@tempolist/domain'
import { useRef, useState } from 'react'
import { closePanel, navigate, openPanel, run, useApp } from '../store'
import { IconButton } from '../ui'
import { PRIORITIES } from '../tasks/actions'
import { ordered } from '../tasks/menus'

function Pick({ label, value, options, onChange }: { label: string; value: string | null; options: [string, string][]; onChange: (v: string | null) => void }) {
  return (
    <label><span>{label}</span>
      <select value={value ?? ''} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">全部</option>
        {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
      </select>
    </label>
  )
}
function FilterForm({ id }: { id?: string }) {
  const { state } = useApp()
  // 以打开时的内容为基准，编辑期间他端改了同一项会成为冲突。
  const [row] = useState(() => (id ? state.filter[id] : undefined))
  const [name, setName] = useState(row?.name ?? '')
  const [c, setC] = useState<Criteria>(row?.criteria ?? { list_id: null, tag_id: null, priority: null, date: null })
  const busy = useRef(false)

  async function submit() {
    const title = name.trim()
    if (!title || busy.current) return
    busy.current = true
    const next = Math.max(-1, ...Object.values(state.filter).map((f) => f.sort_order)) + 1
    const m = row ? update('filter', row, { name: title, criteria: c }) : create('filter', { name: title, criteria: c, sort_order: next })
    if (await run([m])) {
      closePanel()
      if (!row) navigate('tasks', `filter:${m.id}`)
    }
    busy.current = false
  }
  async function drop() {
    if (await run((s) => (s.filter[id!] ? [remove('filter', s.filter[id!])] : []), '已删除过滤器')) closePanel()
  }
  return (
    <form className="plainForm filterFields" onSubmit={(e) => { e.preventDefault(); void submit() }}>
      <h2>{row ? '编辑过滤器' : '新建过滤器'}<IconButton icon="x" label="关闭" onClick={() => closePanel()} /></h2>
      <label><span>名称</span><input autoFocus autoComplete="off" maxLength={100} placeholder="过滤器名称" aria-label="名称" value={name} onChange={(e) => setName(e.target.value)} /></label>
      <Pick label="清单" value={c.list_id} onChange={(list_id) => setC({ ...c, list_id })} options={[['inbox', '收集箱'], ...ordered(state.list).map((l): [string, string] => [l.id, l.name])]} />
      <Pick label="优先级" value={c.priority === null ? null : String(c.priority)} onChange={(p) => setC({ ...c, priority: p === null ? null : Number(p) as Priority })}
        options={([3, 2, 1, 0] as const).map((p) => [String(p), PRIORITIES[p]])} />
      <Pick label="标签" value={c.tag_id} onChange={(tag_id) => setC({ ...c, tag_id })} options={ordered(state.tag).map((t) => [t.id, t.name])} />
      <Pick label="日期" value={c.date} onChange={(d) => setC({ ...c, date: d as Criteria['date'] })} options={[['today', '今天'], ['tomorrow', '明天']]} />
      <div className="actions">
        {row && <button type="button" className="red" onClick={() => void drop()}>删除</button>}
        <button type="button" onClick={() => closePanel()}>取消</button>
        <button className="primary">保存</button>
      </div>
    </form>
  )
}
/** 新建或编辑过滤器。 */
export function openFilterForm(id?: string): void {
  openPanel(<FilterForm id={id} />)
}
