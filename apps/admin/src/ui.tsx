import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, FormEvent, ReactNode } from 'react'
import { useGet } from './api'
import { icons } from './icons'

type IconName = keyof typeof icons

export function Icon({ name, size = 15 }: { name: IconName; size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8}
      strokeLinecap="round" strokeLinejoin="round" dangerouslySetInnerHTML={{ __html: icons[name] }} />
  )
}
export function Btn({ icon, children, className = 'btn', ...rest }: { icon?: IconName } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" className={className} {...rest}>{icon && <Icon name={icon} />}{children}</button>
}
export function IconBtn({ icon, label, className = 'round', size = 15, ...rest }:
  { icon: IconName; label: string; size?: number } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" className={className} title={label} aria-label={label} {...rest}><Icon name={icon} size={size} /></button>
}
export const Tag = ({ children, tone = '' }: { children: ReactNode; tone?: '' | 'ok' | 'bad' | 'mute' }) => <span className={`tag ${tone}`}>{children}</span>
export const Options = ({ map }: { map: Record<string, string> }) => Object.entries(map).map(([k, t]) => <option key={k} value={k}>{t}</option>)

// —— 提示 ——

let show = (_: string) => {}
export const toast = (message: string) => show(message)
export function Notice() {
  const [text, setText] = useState('')
  show = setText
  useEffect(() => {
    if (!text) return
    const t = setTimeout(() => setText(''), 2800)
    return () => clearTimeout(t)
  }, [text])
  return <div role="status" className="notice">{text}</div>
}

export async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast('已复制')
  } catch {
    prompt('请手动复制', text) // 剪贴板接口只在 HTTPS 或本机可用
  }
}
export function CopyValue({ label, value }: { label: string; value: string }) {
  return <p className="copy"><span>{label}</span><code>{value}</code><Btn icon="copy" aria-label={`复制${label}`} onClick={() => copy(value)}>复制</Btn></p>
}

// —— 弹窗 ——

/** 传 onSubmit 时底部为取消和确定，提交失败的原因留在弹窗内。关闭由调用方卸载。 */
export function Modal({ title, children, onClose, onSubmit }:
  { title: string; children: ReactNode; onClose: () => void; onSubmit?: () => void | Promise<void> }) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close() // 移除前先关闭，浏览器才会把焦点还给打开它的按钮
  }, [])
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!onSubmit || busy) return
    setBusy(true)
    setError('')
    try { await onSubmit() } catch (x) { setError((x as Error).message) } finally { setBusy(false) }
  }
  return (
    <dialog ref={ref} aria-labelledby={id} onClose={onClose}>
      <form onSubmit={submit}>
        <h2 id={id}>{title}<IconBtn icon="x" label="关闭" className="" onClick={onClose} /></h2>
        {children}
        {error && <p role="alert" className="error">{error}</p>}
        <footer>
          <Btn onClick={onClose}>{onSubmit ? '取消' : '完成'}</Btn>
          {onSubmit && <button className="btn blue" disabled={busy}>确定</button>}
        </footer>
      </form>
    </dialog>
  )
}

// —— 表格 ——

export interface Column<T> { title: string; head?: ReactNode; cell: (row: T) => ReactNode; className?: string }

export function Table<T extends { id: string | number }>({ columns, rows, empty = '暂无数据' }:
  { columns: Column<T>[]; rows: T[]; empty?: string }) {
  return (
    <div className="scroll">
      <table>
        <thead><tr>{columns.map((c) => <th key={c.title} scope="col">{c.head ?? c.title}</th>)}</tr></thead>
        <tbody>
          {rows.map((r) => <tr key={r.id}>{columns.map((c) => <td key={c.title} className={c.className}>{c.cell(r)}</td>)}</tr>)}
          {!rows.length && <tr><td className="empty" colSpan={columns.length}>{empty}</td></tr>}
        </tbody>
      </table>
    </div>
  )
}

function Pager({ total, page, size, onPage, onSize }:
  { total: number; page: number; size: number; onPage: (n: number) => void; onSize: (n: number) => void }) {
  const last = Math.max(1, Math.ceil(total / size))
  const near = Array.from({ length: last }, (_, i) => i + 1).filter((i) => Math.abs(i - page) < 3)
  return (
    <nav className="pager" aria-label="分页">
      共 {total} 条
      <select aria-label="每页条数" value={size} onChange={(e) => onSize(+e.target.value)}>
        <Options map={{ 10: '10 条/页', 20: '20 条/页', 50: '50 条/页' }} />
      </select>
      <IconBtn icon="chevronleft" label="上一页" className="" disabled={page <= 1} onClick={() => onPage(page - 1)} />
      {near.map((i) => <button type="button" key={i} aria-label={`第 ${i} 页`} aria-current={i === page ? 'page' : undefined} onClick={() => onPage(i)}>{i}</button>)}
      <IconBtn icon="chevronright" label="下一页" className="" disabled={page >= last} onClick={() => onPage(page + 1)} />
    </nav>
  )
}

export type Filters = Record<string, string>
export interface Field { name: string; label: string; options?: Record<string, string>; placeholder?: string }
export interface ListContext<T> { filters: Filters; setFilters: (f: Filters) => void; picked: T[]; total: number; reload: () => void }

const query = (f: Filters) => new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString()

/** 所有列表页共用：条件表单、工具栏、可选的多选、表格和分页。 */
export function ListPage<T extends { id: string | number }>({ path, fields, initial = {}, extra = {}, columns, note, bar, aside, pickable, pickLabel }: {
  path: string
  fields: Field[]
  initial?: Filters
  extra?: Filters
  columns: (ctx: ListContext<T>) => Column<T>[]
  note?: ReactNode
  bar?: (ctx: ListContext<T>) => ReactNode
  aside?: (ctx: ListContext<T>) => ReactNode
  pickable?: (row: T) => boolean
  pickLabel?: (row: T) => string
}) {
  const [draft, setDraft] = useState(initial)
  const [filters, apply] = useState(initial)
  const [page, setPage] = useState(1)
  const [size, setSize] = useState(10)
  const [open, setOpen] = useState(true)
  const [picked, setPicked] = useState<T[]>([])
  const { data, error, reload } = useGet<{ items: T[]; total: number }>(`${path}?${query({ ...filters, ...extra, page: String(page), size: String(size) })}`)
  const rows = data?.items ?? []

  useEffect(() => {
    setPicked([])
    if (data && !data.items.length && page > 1) setPage(Math.max(1, Math.ceil(data.total / size)))
  }, [data])

  const setFilters = (f: Filters) => { setDraft(f); apply(f); setPage(1); reload() }
  const ctx: ListContext<T> = { filters, setFilters, picked, total: data?.total ?? 0, reload }
  const able = pickable ? rows.filter(pickable) : []
  const pick: Column<T>[] = pickable ? [{
    title: '选择',
    head: <input type="checkbox" aria-label="全选本页" disabled={!able.length} checked={able.length > 0 && picked.length === able.length}
      onChange={(e) => setPicked(e.target.checked ? able : [])} />,
    cell: (r) => <input type="checkbox" aria-label={`选择 ${pickLabel!(r)}`} disabled={!pickable(r)} checked={picked.includes(r)}
      onChange={(e) => setPicked(e.target.checked ? [...picked, r] : picked.filter((x) => x !== r))} />,
  }] : []

  const list = (
    <div className="list">
      {note}
      {open && (
        <form className="query" onSubmit={(e) => { e.preventDefault(); setFilters(draft) }}>
          {fields.map((f) => (
            <label key={f.name}>{f.label}
              {f.options
                ? <select value={draft[f.name] ?? ''} onChange={(e) => setDraft({ ...draft, [f.name]: e.target.value })}><option value="">全部</option><Options map={f.options} /></select>
                : <input value={draft[f.name] ?? ''} placeholder={f.placeholder} onChange={(e) => setDraft({ ...draft, [f.name]: e.target.value })} />}
            </label>
          ))}
          <div className="acts"><button className="btn blue"><Icon name="listfilter" />查询</button><Btn icon="rotateccw" onClick={() => setFilters({})}>重置</Btn></div>
        </form>
      )}
      <div className="bar">
        {bar?.(ctx)}<div className="grow" />
        <IconBtn icon="listfilter" label="显示或隐藏筛选" aria-expanded={open} onClick={() => setOpen(!open)} />
        <IconBtn icon="refreshcw" label="刷新" onClick={reload} />
      </div>
      {error && <p role="alert" className="error">{error}　<Btn className="link" onClick={reload}>重新加载</Btn></p>}
      <Table columns={[...pick, ...columns(ctx)]} rows={rows} empty={data ? undefined : error ? '未能读取' : '正在加载…'} />
      <Pager total={ctx.total} page={page} size={size} onPage={setPage} onSize={(n) => { setSize(n); setPage(1) }} />
    </div>
  )
  return aside ? <div className="layout">{aside(ctx)}{list}</div> : list
}
