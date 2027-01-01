import {
  addChecklistItem, addComment, checklistOf, childrenOf, duplicateTask, progressOf, removeChecklistItem, restoreTask, setProgress, successorId, updateChecklistItem, updateTask,
} from '@tempolist/domain'
import type { ChecklistItem, State, Task } from '@tempolist/domain'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent, Ref, TextareaHTMLAttributes } from 'react'
import { fullDate, remindLabel, REPEATS } from '../quick/format'
import { zoneName } from '../settings/zones'
import { run, select, useApp } from '../store'
import { Icon, IconButton, useMobile } from '../ui'
import { addSubtask, editDate, openTask, patchTask, trash } from './actions'
import { openListChooser, openPriorityChooser, openTagChooser, openTaskMenu, openTextForm } from './menus'
import { TaskRow, Tick } from './TaskRow'
import { isComposing, useDraft } from './useDraft'
import { Images } from './Images'
import './detail.css'

function Grow(props: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const box = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const fit = () => {
      const el = box.current!, scroller = el.closest('.scroll'), top = scroller?.scrollTop ?? 0
      el.style.height = 'auto'
      el.style.height = `${el.scrollHeight}px`
      if (scroller) scroller.scrollTop = top // 量高时内容短暂变矮，滚动位置会被夹住
    }
    fit()
    addEventListener('resize', fit)
    return () => removeEventListener('resize', fit)
  }, [props.value])
  return <textarea rows={1} ref={box} {...props} />
}
// 以开始输入时的实体为基准。实体已不存在时保持原状，由命令给出提示。
const since = <K extends 'task' | 'checklist'>(s: State, kind: K, from: State[K][string]): State =>
  s[kind][from.id] ? { ...s, [kind]: { ...s[kind], [from.id]: from } } : s

function TextField({ task, field, label }: { task: Task; field: 'title' | 'description'; label: string }) {
  const { input } = useDraft<Task>(`${task.id}:${field}`, task, field,
    (text, from) => run((s) => updateTask(since(s, 'task', from), task.id, { [field]: text })), { required: field === 'title' })
  return (
    <Grow readOnly={!!task.deleted_at} id={field === 'title' ? 'taskTitle' : 'taskNote'} placeholder={label} aria-label={label} {...input} onKeyDown={(e) => {
      if (field !== 'title' || e.key !== 'Enter' || isComposing(e)) return
      e.preventDefault()
      e.currentTarget.blur()
    }} />
  )
}
function CheckItem({ item, locked, effect, linked }: { linked: boolean; item: ChecklistItem; locked: boolean; effect?: string }) {
  const { input } = useDraft<ChecklistItem>(item.id, item, 'title',
    (title, from) => run((s) => updateChecklistItem(since(s, 'checklist', from), item.id, { title })), { required: true })
  return (
    <div className={`clrow ${item.is_done ? 'done' : ''}`}>
      <button type="button" disabled={locked} title={effect} className={`tick ${item.is_done ? 'ticked' : ''}`} aria-label={`${item.is_done ? '取消勾选' : '勾选'} ${item.title}`}
        onClick={() => void run((s) => updateChecklistItem(s, item.id, { is_done: !item.is_done }, linked), effect ? '已' + effect : item.is_done ? '已取消勾选' : '已勾选检查项')}>{item.is_done && <Icon name="check" size={13} />}</button>
      <input readOnly={locked} aria-label={`检查事项 ${item.title}`} enterKeyHint="done" {...input} onKeyDown={(e) => { if (e.key === 'Enter' && !isComposing(e)) e.currentTarget.blur() }} />
      <IconButton disabled={locked} icon="x" label={`移除 ${item.title}`} size={15} onClick={() => void run((s) => removeChecklistItem(s, item.id), '已移除检查事项')} />
    </div>
  )
}
const NEW = { title: '' }
function NewCheck({ taskId, ref }: { taskId: string; ref: Ref<HTMLInputElement> }) {
  const { input, flush } = useDraft(`${taskId}:new`, NEW, 'title', (title) => run((s) => addChecklistItem(s, taskId, title, false)), { required: true, add: true })
  return (
    <div className="newcl active">
      <Icon name="plus" size={17} />
      <input ref={ref} placeholder="添加检查事项" aria-label="新检查事项" enterKeyHint="done" {...input} onKeyDown={(e) => { if (e.key === 'Enter' && !isComposing(e)) flush() }} />
    </div>
  )
}
function Progress({ task, value, manual }: { task: Task; value: number; manual: boolean }) {
  const [drag, setDrag] = useState<number | null>(null)
  const box = useRef<HTMLInputElement>(null)
  // React 的 onChange 在拖动途中就会触发。松手才写入，经过 100% 时不会误完成。
  useEffect(() => {
    const el = box.current
    if (!el) return
    const commit = async () => { await run((s) => setProgress(s, task.id, Number(el.value)), Number(el.value) === 100 ? '已完成任务' : '已调整任务进度'); setDrag(null) }
    el.addEventListener('change', commit)
    return () => el.removeEventListener('change', commit)
  }, [task.id, manual])
  const shown = drag ?? value
  return (
    <div className="pbar">
      <div style={{ width: `${shown}%` }} />
      {manual && (
        <>
          <input ref={box} className="progressInput" type="range" min={0} max={100} step={5} value={shown} aria-label="任务进度" title={`任务进度 ${shown}%`} onChange={(e) => setDrag(Number(e.target.value))} />
          <output>{shown}%</output>
        </>
      )}
    </div>
  )
}
/** 手机顶部拖动条。下拉收起，上拉展开，点按也收起。 */
function Grip() {
  const moved = useRef(false)
  const down = (e: PointerEvent<HTMLButtonElement>) => {
    const grip = e.currentTarget, sheet = grip.closest<HTMLElement>('.detail')!, start = e.clientY
    let offset = 0
    moved.current = false
    grip.setPointerCapture(e.pointerId)
    grip.onpointermove = (v) => {
      offset = v.clientY - start
      moved.current ||= Math.abs(offset) > 5
      sheet.style.transform = `translateY(${Math.max(0, offset)}px)`
    }
    grip.onpointerup = grip.onpointercancel = (v) => {
      grip.onpointermove = grip.onpointerup = grip.onpointercancel = null
      sheet.style.transform = ''
      if (v.type !== 'pointerup') return
      if (offset > 70) select(null)
      else if (Math.abs(offset) > 30) sheet.classList.toggle('compactSheet', offset > 0)
    }
  }
  return <button type="button" className="sheetGrip" aria-label="收起详情" onPointerDown={down} onClick={() => { if (!moved.current) select(null) }} />
}

function Body({ task }: { task: Task }) {
  const mobile = useMobile()
  const { id } = task
  const state = useApp((s) => s.state)
  const today = useApp((s) => s.today)
  const timezone = useApp((s) => s.timezone)
  const items = useMemo(() => checklistOf(state, id), [state.checklist, id])
  const children = useMemo(() => childrenOf(state, id).filter((t) => !t.deleted_at), [state.task, id])
  const comments = useMemo(() => Object.values(state.comment).filter((c) => c.task_id === id).sort((a, b) => a.created_at.localeCompare(b.created_at)), [state.comment, id])
  const list = task.list_id ? state.list[task.list_id] : undefined
  const parent = task.parent_id ? state.task[task.parent_id] : undefined
  const newItem = useRef<HTMLInputElement>(null)

  const move = (e: { currentTarget: Element }) => openListChooser(task.list_id, (list_id) => void patchTask(id, { list_id }), e.currentTarget)
  const tag = (e: { currentTarget: Element }) => openTagChooser(task.tag_ids, (tag_ids) => void patchTask(id, { tag_ids }), e.currentTarget)
  const locked = !!task.deleted_at
  const done = items.filter(c => c.is_done).length
  const prefs = useApp(s => s.prefs)
  const override = prefs.checklistOverrides?.[id]
  const linked = override ?? prefs.linkChecklist ?? true
  const lastCheck = linked && done + 1 === items.length && task.status === 'todo'
  const reopens = task.status === 'done'
  const date = task.due_date
  const time = task.start_time ? task.start_time + (task.end_time ? ' – ' + task.end_time : '') : date ? '全天' : '设置时段'
  const reminder = task.remind_before !== null ? remindLabel(task.remind_before) : task.remind_time
  const foreign = (task.start_time || task.remind_time) && task.timezone !== timezone ? `（${zoneName(task.timezone)}时间）` : ''
  const schedule = [
    { icon: 'calendardays', name: '日期', value: date ? fullDate(date, today) + (task.end_date ? ' – ' + fullDate(task.end_date, today) : ' · 周' + '日一二三四五六'[new Date(date + 'T12:00:00').getDay()]) : '设置日期', empty: !date },
    { icon: 'clock', name: '时间', value: time + (task.start_time ? foreign : ''), empty: !date },
    { icon: 'bell', name: '提醒', value: reminder ? reminder + (task.remind_time ? foreign : '') : '无', empty: !reminder },
    { icon: 'repeat', name: '重复', value: task.repeat ? REPEATS[task.repeat] : '不重复', empty: !task.repeat },
  ] as const
  return (
    <section className="detail det-shell" aria-label="任务详情" style={{ '--dc': list?.color ?? '#8896ac' } as CSSProperties}>
      {mobile && <Grip />}
      <div className="det-bar">
        <button type="button" className="det-name" disabled={locked} aria-label={`清单 ${list?.name ?? '收集箱'}`} onClick={move}>
          <i /><span className="thin">{list?.name ?? '收集箱'}</span><Icon name="chevrondown" size={13} />
        </button>
        <span className="det-space" />
        <IconButton icon="ellipsis" label="更多操作" size={16} onClick={e => openTaskMenu(id, e.currentTarget)} />
        <IconButton icon="x" label="关闭详情" size={16} className="closeDetail" onClick={() => select(null)} />
      </div>
      <div className="detailBody det-body scroll">
        {locked && <div className="trashNotice" role="status">已删除 · 此任务在垃圾桶中</div>}
        {parent && (
          <button type="button" className="parentTask thin" aria-label={`父任务 ${parent.title}`} onClick={() => openTask(parent.id)}><Icon name="cornerleftup" size={14} /> {parent.title}</button>
        )}
        <div className={`det-title ${reopens ? 'done' : ''}`}>
          <Tick task={task} /><TextField task={task} field="title" label="任务名称" />
        </div>
        <div className="det-meta">
          {schedule.map(({ icon, name, value, empty }) =>
            <div className="det-property" key={name}>
              <span><Icon name={icon} size={15} />{name}</span>
              <button type="button" disabled={locked} className={empty ? 'empty' : ''} aria-label={name === '日期' && empty ? value : `${name} ${value}`} onClick={e => editDate(task, e.currentTarget)}>
                {value}
              </button>
            </div>)}
          <div className="det-property">
            <span><Icon name="flag" size={15} />优先级</span>
            <button type="button" aria-label="优先级" disabled={locked}
              onClick={e => openPriorityChooser(task.priority, priority => void patchTask(id, { priority }), e.currentTarget)}>
              <i className={`p${task.priority}`}><Icon name="flag" size={14} /></i>{['无', '低', '中', '高'][task.priority]}
            </button>
          </div>
          <div className="det-property">
            <span><Icon name="tag" size={15} />标签</span>
            <button type="button" aria-label="编辑标签" disabled={locked} className={task.tag_ids.length ? 'det-tags' : 'empty'} onClick={tag}>
              {!task.tag_ids.length && '添加标签'}
              {task.tag_ids.map(t => state.tag[t] && <span key={t} className="det-tag thin" style={{ '--tc': state.tag[t].color } as CSSProperties}>{state.tag[t].name}</span>)}
            </button>
          </div>
        </div>
        <div className="det-section det-description">
          <div className="det-heading">描述</div>
          <TextField task={task} field="description" label="描述" />
          <Images task={task} />
        </div>
        <div className="det-section">
          <div className="det-heading">检查项
            {!!items.length && <span className="det-frac">{done}/{items.length}</span>}
            <span className="det-space" />
            <Progress task={task} value={progressOf(task, items)} manual={!locked && !items.length && task.status === 'todo'} />
            {!locked && <IconButton icon="plus" label="添加检查事项" size={16} onClick={() => newItem.current?.focus()} />}
          </div>
          {!locked && items.length > 0 && task.status !== 'abandoned' && <p className="det-hint">
            {!linked ? '检查项仅更新进度，任务独立完成。' : reopens ? '取消勾选会重新开启任务。'
              : task.repeat && date && !state.task[successorId(id)] ? '全部勾选会完成本次任务并生成下一次待办。' : '全部勾选会自动完成任务。'}
          </p>}
          <div className="clist">{items.map(c => <CheckItem key={c.id} item={c} locked={locked}
            linked={linked} effect={linked && c.is_done && reopens ? '重新开启任务' : !c.is_done && lastCheck ? '完成任务' : undefined} />)}</div>
          {!locked && <NewCheck taskId={id} ref={newItem} />}
        </div>
        <div className="det-section">
          <div className="det-heading">子任务<span className="det-frac">{children.filter(t => t.status === 'done').length}/{children.length}</span>
            <span className="det-space" />
            {!locked && <IconButton icon="plus" label="添加子任务" size={16} onClick={() => addSubtask(task)} />}
          </div>
          {!!children.length && <p className="det-hint">子任务独立完成，不影响父任务。</p>}
          {children.map(t => <TaskRow key={t.id} task={t} />)}
        </div>
        {comments.map(c => <p key={c.id} className="comment"><Icon name="messagesquare" size={16} />{c.body}</p>)}
      </div>
      <div className="det-foot">
        {locked ? <button className="det-comment" onClick={() => void run(s => restoreTask(s, id), '已恢复任务')}><Icon name="undo" size={15} />恢复任务</button>
          : <>
            <button className="det-comment" aria-label="评论" onClick={() => openTextForm('添加评论', '写下评论', body => run(s => addComment(s, id, body)))}>
              <Icon name="messagesquare" size={15} />{comments.length ? comments.length + ' 条评论' : '添加评论'}
            </button>
            <span className="det-space" />
            <IconButton icon="copy" label="创建副本" size={16} onClick={() => void run(s => duplicateTask(s, id), '已创建副本')} />
            <IconButton icon="trash2" label="移入垃圾桶" size={16} onClick={() => void trash(id)} />
          </>}
      </div>
    </section>
  )
}
/** 详情。编辑绑定 taskId，切换任务时草稿不串项。 */
export function Detail({ taskId }: { taskId: string }) {
  const task = useApp((s) => s.state.task[taskId])
  return task ? <Body key={taskId} task={task} /> : null
}
