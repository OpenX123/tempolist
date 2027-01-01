import { addDays, create, duplicateTask, purgeTask, remove, restoreTask, update } from '@tempolist/domain'
import type { List, Priority, Tag } from '@tempolist/domain'
import { useEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { closeAllPanels, closePanel, navigate, notify, openPanel, run, setPrefs, useApp } from '../store'
import { Choice, Icon, IconButton } from '../ui'
import { PRIORITIES, addSubtask, editDate, patchTask, toggleAbandon, togglePin, trash } from './actions'

export function Menu({ children, className = '' }: { children: ReactNode; className?: string }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => { box.current?.querySelector('button')?.focus() }, [])
  return <div className={`menuBody ${className}`} ref={box}>{children}</div>
}
const openMenu = (node: ReactNode, anchor?: Element | DOMRect) => openPanel(node, { kind: 'menu', anchor })

function openConfirm(title: string, text: string, action: string, confirm: () => Promise<unknown>) {
  openPanel(
    <div className="settings">
      <h2>{title}</h2>
      <p>{text}</p>
      <div className="actions">
        <button autoFocus onClick={() => closePanel()}>取消</button>
        <button className="red" onClick={() => void confirm()}>{action}</button>
      </div>
    </div>, { kind: 'dialog' })
}
/** submit 返回 false 时面板保持打开，输入仍在。 */
function Form({ title, submit, extra, children, action = '确定' }: { title: string; action?: string; submit: () => Promise<boolean>; extra?: ReactNode; children: ReactNode }) {
  const busy = useRef(false)
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy.current) return
    busy.current = true
    if (await submit()) closePanel()
    busy.current = false
  }
  return (
    <form className="plainForm" onSubmit={onSubmit}>
      <h2>{title}<IconButton icon="x" label="关闭" onClick={() => closePanel()} /></h2>
      {children}
      <div className="actions">
        {extra}
        <button type="button" onClick={() => closePanel()}>取消</button>
        <button className="primary">{action}</button>
      </div>
    </form>
  )
}
function TextForm({ title, placeholder, submit }: { title: string; placeholder: string; submit: (text: string) => Promise<boolean> }) {
  const [text, setText] = useState('')
  return (
    <Form title={title} submit={async () => !!text.trim() && submit(text)}>
      <input autoFocus autoComplete="off" placeholder={placeholder} aria-label={title} value={text} onChange={(e) => setText(e.target.value)} />
    </Form>
  )
}
export const openTextForm = (title: string, placeholder: string, submit: (text: string) => Promise<boolean>) =>
  openPanel(<TextForm title={title} placeholder={placeholder} submit={submit} />)

function ChecklistMenu({ id }: { id: string }) {
  const prefs = useApp(s => s.prefs)
  const options = [[undefined, '跟随工作区（' + (prefs.linkChecklist === false ? '关闭' : '开启') + '）'], [true, '开启检查项联动'], [false, '独立完成任务']] as const
  return <Menu>{options.map(([value, label]) =>
    <Choice key={label} on={prefs.checklistOverrides?.[id] === value} onClick={() => {
      const next = { ...prefs.checklistOverrides }
      if (value === undefined) delete next[id]
      else next[id] = value
      setPrefs({ checklistOverrides: next })
      closePanel()
    }}>{label}</Choice>
  )}</Menu>
}

function TaskMenu({ id, anchor }: { id: string; anchor: Element | DOMRect }) {
  const task = useApp((s) => s.state.task[id])
  const today = useApp((s) => s.today)
  if (!task) return null
  const act = (fn: () => unknown) => () => { closePanel(); fn() }
  if (task.deleted_at) {
    return (
      <Menu>
        <Choice icon={<Icon name="undo" size={18} />} onClick={act(() => run((s) => restoreTask(s, id), '已恢复任务'))}>恢复任务</Choice>
        <Choice icon={<Icon name="trash2" size={18} />} className="red" onClick={act(() =>
          openConfirm('彻底删除任务？', `「${task.title}」及其检查事项和评论会被永久删除，此操作无法撤销。`, '彻底删除', async () => {
            if (await run((s) => purgeTask(s, id))) closePanel()
          }))}>彻底删除</Choice>
      </Menu>
    )
  }
  const move = (days: number) => act(() => patchTask(id, { due_date: addDays(today, days) }))
  return (
    <Menu>
      <h3>日期</h3>
      <div className="flags">
        <IconButton icon="sun" label="今天" onClick={move(0)} />
        <IconButton icon="sunrise" label="明天" onClick={move(1)} />
        <IconButton icon="calendarplus" label="下周" onClick={move(7)} />
        <IconButton icon="calendardays" label="自定义日期" onClick={act(() => editDate(task, anchor))} />
      </div>
      <h3>优先级</h3>
      <div className="flags">
        {([3, 2, 1, 0] as const).map((p) => (
          <IconButton key={p} icon="flag" size={18} label={PRIORITIES[p]} aria-pressed={p === task.priority}
            className={`p${p} ${p === task.priority ? 'chosen' : ''}`} onClick={act(() => patchTask(id, { priority: p }))} />
        ))}
      </div>
      <Choice icon={<Icon name="calendardays" size={18} />} onClick={act(() => editDate(task, anchor))}>日期与提醒</Choice>
      <Choice icon={<Icon name="pin" size={18} />} onClick={act(() => togglePin(task))}>{task.is_pinned ? '取消置顶' : '置顶'}</Choice>
      <Choice icon={<Icon name="folderinput" size={18} />} onClick={act(() =>
        openListChooser(task.list_id, (list_id) => void patchTask(id, { list_id }), anchor))}>移动到</Choice>
      <Choice icon={<Icon name="tag" size={18} />} onClick={act(() =>
        openTagChooser(task.tag_ids, (tag_ids) => void patchTask(id, { tag_ids }), anchor))}>标签</Choice>
      <Choice icon={<Icon name="listtree" size={18} />} onClick={act(() => addSubtask(task))}>添加子任务</Choice>
      <Choice icon={<Icon name="listchecks" size={18} />} onClick={act(() => openMenu(<ChecklistMenu id={id} />, anchor))}>检查项联动</Choice>
      <Choice icon={<Icon name="copy" size={18} />} onClick={act(() => run((s) => duplicateTask(s, id), '已创建副本'))}>创建副本</Choice>
      <Choice icon={<Icon name="squarex" size={18} />} onClick={act(() => toggleAbandon(task))}>{task.status === 'abandoned' ? '重新开始' : '放弃'}</Choice>
      <Choice icon={<Icon name="trash2" size={18} />} className="red" onClick={act(() => trash(id))}>删除</Choice>
    </Menu>
  )
}
export function openTaskMenu(taskId: string, anchor: Element | DOMRect): void {
  openMenu(<TaskMenu id={taskId} anchor={anchor} />, anchor)
}

const byOrder = (a: List | Tag, b: List | Tag) => a.sort_order - b.sort_order || a.created_at.localeCompare(b.created_at)
export const ordered = <T extends List | Tag>(rows: Record<string, T>): T[] => Object.values(rows).sort(byOrder)

function ListChooser({ value, pick }: { value: string | null; pick: (listId: string | null) => void }) {
  const lists = useApp((s) => s.state.list)
  const choose = (id: string | null) => () => { closePanel(); pick(id) }
  return (
    <Menu>
      <h3>移动到</h3>
      <Choice icon={<Icon name="inbox" size={17} />} on={value === null} onClick={choose(null)}>收集箱</Choice>
      {ordered(lists).map((l) => <Choice key={l.id} icon={<i className="emoji">{l.icon}</i>} on={l.id === value} onClick={choose(l.id)}>{l.name}</Choice>)}
    </Menu>
  )
}
function PriorityChooser({ value, pick }: { value: Priority; pick: (p: Priority) => void }) {
  return (
    <Menu>
      <h3>优先级</h3>
      {([3, 2, 1, 0] as const).map((p) => (
        <Choice key={p} icon={<i className={`p${p}`}><Icon name="flag" size={17} /></i>} on={p === value} onClick={() => { closePanel(); pick(p) }}>{PRIORITIES[p]}</Choice>
      ))}
    </Menu>
  )
}
function TagChooser({ value, pick }: { value: string[]; pick: (tagIds: string[]) => void }) {
  const tags = useApp((s) => s.state.tag)
  const [ids, setIds] = useState(value)
  const toggle = (id: string) => {
    const next = ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]
    setIds(next)
    pick(next)
  }
  return (
    <Menu>
      <h3>标签</h3>
      {ordered(tags).map((t) => (
        <Choice key={t.id} icon={<i style={{ color: t.color }}><Icon name="tag" size={16} /></i>} on={ids.includes(t.id)} onClick={() => toggle(t.id)}>{t.name}</Choice>
      ))}
      <Choice icon={<Icon name="plus" size={17} />} onClick={() => openForm('tag', undefined, toggle)}>新建标签</Choice>
    </Menu>
  )
}
/** 选择器只回传所选值，由调用方决定写入草稿还是任务。 */
export function openListChooser(value: string | null, pick: (listId: string | null) => void, anchor?: Element | DOMRect): void {
  openMenu(<ListChooser value={value} pick={pick} />, anchor)
}
export function openPriorityChooser(value: Priority, pick: (p: Priority) => void, anchor?: Element | DOMRect): void {
  openMenu(<PriorityChooser value={value} pick={pick} />, anchor)
}
/** 可连续勾选，每次勾选都回传完整的标签集合。 */
export function openTagChooser(value: string[], pick: (tagIds: string[]) => void, anchor?: Element | DOMRect): void {
  openMenu(<TagChooser value={value} pick={pick} />, anchor)
}

const COLORS = ['#6589ee', '#f5ac55', '#9470e6', '#49b493', '#df7a99', '#7d9cb8']
const ICONS = ['📁', '💼', '🏠', '📚', '🏆', '🌈', '🌱', '🚀', '🎯']
const LABEL = { list: '清单', tag: '标签' }
function EntityForm({ kind, id, done }: { kind: 'list' | 'tag'; id?: string; done: (id: string) => void }) {
  // 以打开时的内容为基准，编辑期间他端改了同一项会成为冲突。
  const [row] = useState(() => (id ? useApp.getState().state[kind][id] : undefined) as List | Tag | undefined)
  const [name, setName] = useState(row?.name ?? '')
  const [color, setColor] = useState(row?.color ?? (() => COLORS[Object.keys(useApp.getState().state[kind]).length % COLORS.length]))
  const [icon, setIcon] = useState(row && 'icon' in row ? row.icon : ICONS[0])
  const label = LABEL[kind]

  const submit = async () => {
    const title = name.trim()
    const rows = Object.values<List | Tag>(useApp.getState().state[kind])
    if (!title) return false
    if (kind === 'tag' && rows.some((r) => r.name === title && r.id !== id)) {
      notify('已有同名标签')
      return false
    }
    const data = { name: title, color, ...(kind === 'list' && { icon }) } as { name: string; color: string; icon: string }
    const m = row ? update(kind, row as List, data) : create(kind, { ...data, sort_order: Math.max(-1, ...rows.map((r) => r.sort_order)) + 1 })
    if (!await run([m])) return false
    done(m.id)
    return true
  }
  const drop = () => {
    const { state } = useApp.getState()
    const n = Object.values(state.task).filter((t) => (kind === 'list' ? t.list_id === id : t.tag_ids.includes(id!))).length
    const effect = kind === 'list' ? `${n} 项任务会移回收集箱，不会被删除。` : `${n} 项任务会去掉这个标签，不会被删除。`
    const used = Object.values(state.filter).some((f) => f.criteria[`${kind}_id`] === id)
    openConfirm(`删除${label}「${row!.name}」？`, effect + (used ? '用到它的过滤器会一并删除。' : ''), '删除', async () => {
      const ok = await run((s) => (s[kind][id!] ? [remove(kind, s[kind][id!])] : []), kind === 'list' ? `已删除清单，${n} 项任务移回收集箱` : `已删除标签`)
      if (ok) closeAllPanels()
    })
  }
  return (
    <Form title={(row ? '编辑' : '新建') + label} action={row ? '保存' : '创建' + label} submit={submit} extra={row && <button type="button" className="red" onClick={drop}>删除{label}</button>}>
      <div className={kind === 'tag' ? 'entityFields tagFields' : 'entityFields'}>
        <label>{kind === 'tag' && <span>名称</span>}
          <input autoFocus autoComplete="off" maxLength={180} placeholder={kind === 'tag' ? '例如：灵感' : '清单名称'} aria-label={`${label}名称`} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <div className="entityAppearance">
          {kind === 'list' && (
            <label>图标
              <select value={icon} onChange={(e) => setIcon(e.target.value)}>{[...new Set([icon, ...ICONS])].sort((a, b) => ICONS.indexOf(a) - ICONS.indexOf(b)).map((x) => <option key={x}>{x}</option>)}</select>
            </label>
          )}
          <label>颜色<input type="color" value={color} onChange={(e) => setColor(e.target.value)} /></label>
        </div>
      </div>
    </Form>
  )
}
function openForm(kind: 'list' | 'tag', id: string | undefined, done: (id: string) => void) {
  openPanel(<EntityForm kind={kind} id={id} done={done} />)
}
/** 新建或编辑清单、标签。新建后进入该清单或标签。 */
export function openListForm(id?: string): void {
  openForm('list', id, (made) => id ?? navigate('tasks', `list:${made}`))
}
export function openTagForm(id?: string): void {
  openForm('tag', id, (made) => id ?? navigate('tasks', `tag:${made}`))
}
