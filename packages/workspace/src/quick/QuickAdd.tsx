import { NO_SCHEDULE, addDays, diffDays, createTask, localNow, parseQuick, scopeId } from '@tempolist/domain'
import type { Parsed, Repeat, TaskDraft } from '@tempolist/domain'
import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { openPanel, run, select, useApp } from '../store'
import { openListChooser, openPriorityChooser, openTagChooser } from '../tasks/menus'
import { Icon, IconButton } from '../ui'
import { NotificationAccess } from '../reminders/NotificationAccess'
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
  const { timezone, state } = useApp.getState()
  return parseQuick(text, { now: localNow(timezone), tags: Object.values(state.tag), day: day ?? undefined })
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
  const { timezone, state } = useApp.getState()
  let id = ''
  const ok = await run((s) => {
    const m = createTask(s, draft, timezone)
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
  const { state, today, info, timezone } = useApp()
  const [text, setText] = useState(form.text ?? '')
  const [note, setNote] = useState(form.base.description ?? '')
  const [picked, setPicked] = useState<Draft>({})
  const input = useRef<HTMLInputElement>(null)
  const noteBox = useRef<HTMLTextAreaElement>(null)
  const dateButton = useRef<HTMLButtonElement>(null)
  const busy = useRef(false)
  const pick = (patch: Draft) => setPicked((p) => ({ ...p, ...patch }))
  const pickDate = () => openDatePicker({ ...NO_SCHEDULE, timezone, ...draft }, pick, dateButton.current!)
  useEffect(() => {
    const el = form.focusNote ? noteBox.current! : input.current!
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
    if (form.pickDate) pickDate()
  }, [])
  if (!info) return null
  const draft = compose(form, text, picked)
  const { list_id = null, priority = 0, tag_ids = [] } = draft
  const startDate = draft.due_date || ''
  const endDate = draft.end_date || startDate
  const onDate = (date: string) => {
    if (!date) return pick(NO_SCHEDULE)
    pick({ due_date: date, end_date: draft.end_date && startDate ? addDays(date, diffDays(draft.end_date, startDate)) : null })
  }
  const onStart = (time: string) => pick(time ? {
    due_date: startDate || today, start_time: time, remind_time: null, remind_before: draft.start_time ? draft.remind_before : 0,
  } : { start_time: null, end_time: null, remind_before: null })
  const reminder = draft.start_time ? draft.remind_before ?? '' : draft.remind_time ? 'at' : ''
  const reminders = [...new Set([0, 5, 10, 15, 30, 60, ...(typeof reminder === 'number' ? [reminder] : [])])]
  const listButton = <button type="button" data-act="qList" onClick={e => openListChooser(list_id, id => pick({list_id:id}), e.currentTarget)}>
    <span className="thin">{state.list[list_id ?? '']?.name ?? '收集箱'}</span><Icon name="chevrondown" size={14}/>
  </button>
  const dateFields = <>
    <div className="draftLine"><span>清单</span>{listButton}</div>
    <div className="draftLine"><button type="button" ref={dateButton} onClick={pickDate} aria-label={'打开日期与提醒面板 ' + scheduleLabel({ due_date: startDate || null, end_date: draft.end_date, start_time: draft.start_time ?? null, end_time: draft.end_time ?? null }, today)}>日期 <Icon name="calendardays" size={13}/></button>
      <input type="date" aria-label="开始日期" value={startDate} onChange={e => onDate(e.target.value)}/>
      <input type="date" aria-label="结束日期" value={endDate} min={startDate} onChange={e => {
        const date = e.target.value
        if (!startDate && date) onDate(date)
        else pick({end_date: !date || date === startDate ? null : date})
      }}/>
    </div>
    <div className="draftLine"><span>时间</span>
      <input type="time" aria-label="开始时间" value={draft.start_time ?? ''} onChange={e => onStart(e.target.value)}/>–
      <input type="time" aria-label="结束时间" value={draft.end_time ?? ''} onChange={e => pick({ end_time: e.target.value || null })}/>
      <IconButton icon="x" label="清除时间" size={14} onClick={() => onStart('')}/>
    </div>
    <div className="draftLine"><span>优先级</span><button type="button" className="prioritySelect" aria-label="优先级" onClick={e => openPriorityChooser(priority, p => pick({ priority:p }), e.currentTarget)}>
      {['无','低','中','高'][priority]}<Icon name="chevrondown" size={14}/></button></div>
    <div className="draftLine"><span>提醒</span><select aria-label="提醒" value={reminder} onChange={e => {
      const v = e.target.value
      pick({ due_date: startDate || today, remind_before: v && v !== 'at' ? Number(v) : null, remind_time: v === 'at' ? '09:00' : null })
    }}>
      <option value="">无</option>
      {draft.start_time ? reminders.map(n => <option key={n} value={n}>{remindLabel(n)}</option>) : <option value="at">指定时刻</option>}
    </select>{reminder === 'at' && <input type="time" aria-label="提醒时刻" value={draft.remind_time ?? ''} onChange={e => pick({remind_time:e.target.value || null})}/>}</div>
    {reminder !== '' && <NotificationAccess compact/>}
    <div className="draftLine"><span>重复</span><select aria-label="重复" value={draft.repeat ?? ''} onChange={e => pick({
      repeat: (e.target.value || null) as Repeat | null, repeat_anchor: null, due_date: startDate || today,
    })}>
      <option value="">不重复</option>
      {Object.entries(REPEATS).map(([v,label]) => <option key={v} value={v}>{label}</option>)}
    </select></div>
  </>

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
      <h2>{form.base.parent_id ? '添加子任务' : '新建任务'}<IconButton icon="x" label="关闭新建任务" onClick={close}/></h2>
      <input ref={input} aria-label="任务标题" className="qtitle" enterKeyHint="done" placeholder="准备做什么？" autoComplete="off" maxLength={500} value={text} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (!isEnter(e)) return
          e.preventDefault()
          if (e.shiftKey) noteBox.current!.focus()
          else void submit()
        }} />
      {dateFields}
      <textarea aria-label="任务描述" ref={noteBox} rows={2} placeholder="描述" value={note} onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => { if (isEnter(e) && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void submit() } }} />
      {!!tag_ids.length && <div className="quickTags">
        {tag_ids.map((id) => state.tag[id] && <span key={id} className="ttag" style={{ '--tc': state.tag[id].color } as object}>{state.tag[id].name}</span>)}
      </div>}
      <div className="toolRow">
        <IconButton icon="tag" label="标签" size={18} onClick={(e) => openTagChooser(tag_ids, (ids) => pick({ tag_ids: ids }), e.currentTarget)} />
        <button type="button" className="draftCancel" onClick={close}>取消</button>
        <button type="submit" className="send" aria-label="保存" disabled={!text.trim()}>创建任务</button>
      </div>
    </form>
  )
}
function openForm(form: Form): void {
  const close = openPanel(<QuickForm {...form} close={() => close()} />)
}

/** 桌面列表底部的单行录入。 */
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
    <div className={text ? 'addbar writing' : 'addbar'}>
      <button type="button" className="inlineCreate" onClick={() => open({})}><Icon name="plus" size={16} />添加任务<kbd>N</kbd></button>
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
