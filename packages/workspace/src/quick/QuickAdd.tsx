import { NO_SCHEDULE, addDays, createTask, localNow, parseQuick, scopeId } from '@tempolist/domain'
import type { Parsed, Repeat, TaskDraft } from '@tempolist/domain'
import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { openPanel, run, select, useApp } from '../store'
import { openListChooser, openPriorityChooser, openTagChooser } from '../tasks/menus'
import { Icon, IconButton, useMobile } from '../ui'
import { openDatePicker } from './DatePicker'
import { REPEATS, remindLabel, scheduleLabel } from './format'
import './quick.css'

type Draft = Partial<TaskDraft>
interface Form { base: Draft; fixedDay?: boolean; text?: string; focusNote?: boolean; pickDate?: boolean; onSaved?: () => void }

/** 当前入口带来的默认值：今天、明天带日期，清单、标签带归属。 */
export function scopeDefaults(): Draft {
  const { module, scope, today } = useApp.getState()
  if (module !== 'tasks') return {}
  if (scope === 'today') return { due_date: today }
  if (scope === 'tomorrow') return { due_date: addDays(today, 1) }
  if (scope.startsWith('list:')) return { list_id: scopeId(scope) }
  if (scope.startsWith('tag:')) return { tag_ids: [scopeId(scope)] }
  return {}
}
function recognize(text: string, day?: string | null): Parsed {
  const { info, state } = useApp.getState()
  return parseQuick(text, { now: localNow(info!.timezone), tags: Object.values(state.tag), day: day ?? undefined })
}
/** 手动选择优先于识别结果，识别结果优先于入口默认值。 */
function compose({ base, fixedDay }: Form, text: string, picked: Draft = {}): TaskDraft {
  const { title, tag_ids = [], ...schedule } = recognize(text, base.due_date)
  // 入口已定日期时只补时刻。识别出另一天，或入口已带时刻，就以入口为准。
  const keep = fixedDay && (!!base.start_time || schedule.due_date !== base.due_date)
  return { ...base, ...(!keep && schedule), title, tag_ids: [...new Set([...(base.tag_ids ?? []), ...tag_ids])], ...picked }
}
const extras = (s: { remind_before?: number | null; repeat?: Repeat | null }): string[] =>
  [s.remind_before ? remindLabel(s.remind_before) : '', s.repeat ? REPEATS[s.repeat] : ''].filter(Boolean)

async function save(draft: TaskDraft): Promise<boolean> {
  const { info, state } = useApp.getState()
  let id = ''
  const ok = await run((s) => {
    const m = createTask(s, draft, info!.timezone)
    id = m[0].id
    return m
  }, `已添加至「${state.list[draft.list_id ?? '']?.name ?? '收集箱'}」`)
  const { module, scope, prefs, state: now } = useApp.getState()
  // 右栏常驻时直接显示新任务，其余情况不弹出详情打断连续录入。
  if (ok && now.task[id] && module === 'tasks' && (prefs.views[scope] ?? 'list') === 'list' && innerWidth > 1040) select(id)
  return ok
}
/** 选词时的回车不算。Safari 在选词结束后才派发，只能靠 229 认出。 */
const isEnter = (e: KeyboardEvent) => e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229

function QuickForm({ close, ...form }: Form & { close: () => void }) {
  const mobile = useMobile()
  const { state, today, info } = useApp()
  const [text, setText] = useState(form.text ?? '')
  const [note, setNote] = useState(form.base.description ?? '')
  const [picked, setPicked] = useState<Draft>({})
  const input = useRef<HTMLInputElement>(null)
  const noteBox = useRef<HTMLTextAreaElement>(null)
  const dateButton = useRef<HTMLButtonElement>(null)
  const busy = useRef(false)
  const pick = (patch: Draft) => setPicked((p) => ({ ...p, ...patch }))
  const pickDate = () => openDatePicker({ ...NO_SCHEDULE, timezone: info!.timezone, ...draft }, pick, dateButton.current!)
  useEffect(() => {
    const el = form.focusNote ? noteBox.current! : input.current!
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
    if (form.pickDate) pickDate()
  }, [])
  if (!info) return null
  const draft = compose(form, text, picked)
  const { list_id = null, priority = 0, tag_ids = [] } = draft
  const notes = extras(draft)

  async function submit() {
    if (busy.current || !text.trim()) return
    busy.current = true
    const ok = await save({ ...draft, description: note })
    busy.current = false
    if (!ok) return
    close()
    form.onSaved?.()
  }
  return (
    <form className="quickForm" onSubmit={(e) => { e.preventDefault(); void submit() }}>
      <input ref={input} className="qtitle" enterKeyHint="done" placeholder="准备做什么？" autoComplete="off" maxLength={500} value={text} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (!isEnter(e)) return
          e.preventDefault()
          if (e.shiftKey) noteBox.current!.focus()
          else void submit()
        }} />
      <textarea ref={noteBox} rows={2} placeholder="描述" value={note} onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => { if (isEnter(e) && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void submit() } }} />
      {!!(notes.length + tag_ids.length) && <div className="quickTags">
        {notes.map((n) => <span key={n} className="ttag">{n}</span>)}
        {tag_ids.map((id) => state.tag[id] && <span key={id} className="ttag" style={{ '--tc': state.tag[id].color } as object}>{state.tag[id].name}</span>)}
      </div>}
      <div className="toolRow">
        <button type="button" id="qDate" ref={dateButton} onClick={pickDate}>
          <Icon name="calendardays" size={17} /> <span>{draft.due_date
            ? scheduleLabel({ due_date: draft.due_date, start_time: draft.start_time ?? null, end_time: draft.end_time ?? null }, today) : '日期'}</span>
        </button>
        <IconButton icon="flag" label="优先级" className={`p${priority}`} onClick={(e) => openPriorityChooser(priority, (p) => pick({ priority: p }), e.currentTarget)} />
        <IconButton icon="tag" label="标签" size={18} onClick={(e) => openTagChooser(tag_ids, (ids) => pick({ tag_ids: ids }), e.currentTarget)} />
        <button type="button" data-act="qList" onClick={(e) => openListChooser(list_id, (id) => pick({ list_id: id }), e.currentTarget)}>
          <Icon name="inbox" size={18} /> <span className="thin">{state.list[list_id ?? '']?.name ?? '收集箱'}</span>
        </button>
        <button type="submit" className="send" aria-label="保存" disabled={!text.trim()}><Icon name={mobile ? 'arrowup' : 'check'} size={20} /></button>
      </div>
    </form>
  )
}
function openForm(form: Form): void {
  const close = openPanel(<QuickForm {...form} close={() => close()} />)
}

/** 桌面列表顶部的单行录入。 */
export function AddBar() {
  const { repo, state, today } = useApp()
  const [text, setText] = useState('')
  const busy = useRef(false)
  useEffect(() => setText(''), [repo]) // 切换工作区不带走草稿
  if (!repo) return null
  const base = scopeDefaults()
  const found = recognize(text, base.due_date)
  const open = (more: Partial<Form>) => openForm({ base, text, onSaved: () => setText(''), ...more })

  async function submit() {
    if (busy.current || !text.trim()) return
    busy.current = true
    if (await save(compose({ base }, text))) setText((now) => (now === text ? '' : now))
    busy.current = false
  }
  return (
    <div className="addbar">
      <Icon name="plus" size={19} />
      <input autoComplete="off" maxLength={500} placeholder={`添加任务至「${state.list[base.list_id ?? '']?.name ?? '收集箱'}」`} value={text} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (!isEnter(e)) return
          e.preventDefault()
          if (e.shiftKey) open({ focusNote: true })
          else void submit()
        }} />
      <span id="detected">{[
        found.due_date && scheduleLabel({ due_date: found.due_date, start_time: found.start_time ?? null, end_time: found.end_time ?? null }, today),
        ...extras(found), ...(found.tag_ids ?? []).map((id) => '#' + state.tag[id].name),
      ].filter(Boolean).join(' · ')}</span>
      <IconButton icon="calendardays" label="添加日期与提醒" size={17} onClick={() => open({ pickDate: true })} />
      <IconButton icon="chevrondown" label="更多添加选项" size={17} onClick={() => open({})} />
    </div>
  )
}
/** 打开录入面板。draft 中给出的日期视为用户已确认，输入识别不再覆盖。 */
export function openQuickAdd(draft: Draft = {}, text = ''): void {
  const scope = scopeDefaults()
  const base: Draft = { ...scope, ...draft, tag_ids: [...new Set([...(scope.tag_ids ?? []), ...(draft.tag_ids ?? [])])] }
  if (base.start_time && base.remind_before === undefined) base.remind_before = 0
  openForm({ base, fixedDay: !!draft.due_date, text })
}
/** 手机加号。左右位置由 App 按 prefs.fabLeft 设置。 */
export function AddButton({ draft }: { draft?: Draft }) {
  return <button type="button" className="fab" aria-label="添加任务" onClick={() => openQuickAdd(draft)}><Icon name="plus" size={29} /></button>
}
