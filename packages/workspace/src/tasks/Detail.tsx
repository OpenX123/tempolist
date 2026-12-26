import {
  addChecklistItem, addComment, checklistOf, childrenOf, progressOf, removeChecklistItem, restoreTask, setProgress, updateChecklistItem, updateTask,
} from '@tempolist/domain'
import type { ChecklistItem, State, Task } from '@tempolist/domain'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent, Ref, TextareaHTMLAttributes } from 'react'
import { fullDate, scheduleLabel } from '../quick/format'
import { zoneName } from '../settings/zones'
import { run, select, useApp } from '../store'
import { Icon, IconButton, useMobile } from '../ui'
import { addSubtask, editDate, openTask, patchTask } from './actions'
import { openListChooser, openPriorityChooser, openTagChooser, openTaskMenu, openTextForm } from './menus'
import { TaskRow, Tick } from './TaskRow'
import { isComposing, useDraft } from './useDraft'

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
    <Grow id={field === 'title' ? 'taskTitle' : 'taskNote'} placeholder={label} aria-label={label} {...input} onKeyDown={(e) => {
      if (field !== 'title' || e.key !== 'Enter' || isComposing(e)) return
      e.preventDefault()
      e.currentTarget.blur()
    }} />
  )
}
function CheckItem({ item }: { item: ChecklistItem }) {
  const { input } = useDraft<ChecklistItem>(item.id, item, 'title',
    (title, from) => run((s) => updateChecklistItem(since(s, 'checklist', from), item.id, { title })), { required: true })
  return (
    <div className={`clrow ${item.is_done ? 'done' : ''}`}>
      <button type="button" className={`tick ${item.is_done ? 'ticked' : ''}`} aria-label={`${item.is_done ? '取消勾选' : '勾选'} ${item.title}`}
        onClick={() => void run((s) => updateChecklistItem(s, item.id, { is_done: !item.is_done }))}>{item.is_done && <Icon name="check" size={13} />}</button>
      <input aria-label={`检查事项 ${item.title}`} enterKeyHint="done" {...input} onKeyDown={(e) => { if (e.key === 'Enter' && !isComposing(e)) e.currentTarget.blur() }} />
      <IconButton icon="x" label={`移除 ${item.title}`} size={15} onClick={() => void run((s) => removeChecklistItem(s, item.id), '已移除检查事项')} />
    </div>
  )
}
const NEW = { title: '' }
function NewCheck({ taskId, ref }: { taskId: string; ref: Ref<HTMLInputElement> }) {
  const { input, flush } = useDraft(`${taskId}:new`, NEW, 'title', (title) => run((s) => addChecklistItem(s, taskId, title)), { required: true, add: true })
  return (
    <div className="newcl">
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
    const commit = async () => { await run((s) => setProgress(s, task.id, Number(el.value))); setDrag(null) }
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
      else if (Math.abs(offset) > 30) sheet.classList.toggle('expanded', offset < 0)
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
  const flag = <IconButton icon="flag" label="优先级" size={20} className={`p${task.priority}`}
    onClick={(e) => openPriorityChooser(task.priority, (priority) => void patchTask(id, { priority }), e.currentTarget)} />
  const addCheck = <IconButton icon={mobile ? 'list' : 'listchecks'} label="添加检查事项" onClick={() => newItem.current?.focus()} />
  const more = <IconButton icon="ellipsis" label="更多操作" size={22} onClick={(e) => openTaskMenu(id, e.currentTarget)} />
  const listName = <>{list ? list.icon : <Icon name="inbox" size={16} />}<span className="thin">{list?.name ?? '收集箱'}</span></>
  // 时刻按任务自己的时区算，与当前时区不同时标明
  const foreign = (task.start_time || task.remind_time) && task.timezone !== timezone ? `（${zoneName(task.timezone)}时间）` : ''
  const when = scheduleLabel(task, today) + foreign
  return (
    <section className="detail" aria-label="任务详情">
      {mobile && (
        <>
          <Grip />
          <div className="detailNav">
            <button type="button" aria-label={`清单 ${list?.name ?? '收集箱'}`} onClick={move}>{listName}<Icon name="chevronsupdown" size={15} /></button>
            {flag}{more}
          </div>
        </>
      )}
      <div className="dhead">
        <Tick task={task} /><i />
        <button type="button" className={`detailDate ${task.due_date ? 'set' : ''}`} onClick={(e) => editDate(task, e.currentTarget)}>
          <Icon name="calendardays" size={17} />
          {task.due_date ? when.replace(/^今天/, `今天，${fullDate(today, today)}`) : '设置日期'}
          {(task.remind_before !== null || task.remind_time) && <Icon name="alarmclock" size={15} />}
          {task.repeat && <Icon name="repeat" size={15} />}
        </button>
        <div style={{ flex: 1 }} />
        {!mobile && flag}
        {!mobile && <IconButton icon="x" label="关闭详情" className="closeDetail" onClick={() => select(null)} />}
      </div>
      <Progress task={task} value={progressOf(task, items)} manual={!items.length && task.status === 'todo'} />
      <div className="detailBody scroll">
        <div className="titleLine"><TextField task={task} field="title" label="任务名称" />{!mobile && addCheck}</div>
        <TextField task={task} field="description" label="描述" />
        <div className="clist">{items.map((c) => <CheckItem key={c.id} item={c} />)}</div>
        <NewCheck taskId={id} ref={newItem} />
        <div className="dtags">
          {task.tag_ids.map((t) => state.tag[t] && (
            <button type="button" key={t} className="ttag" style={{ '--tc': state.tag[t].color } as CSSProperties} onClick={tag}>{state.tag[t].name}</button>
          ))}
          <IconButton icon="tag" label="编辑标签" size={16} onClick={tag} />
        </div>
        {parent && (
          <button type="button" className="parentTask" aria-label={`父任务 ${parent.title}`} onClick={() => openTask(parent.id)}><Icon name="cornerleftup" size={14} /> {parent.title}</button>
        )}
        {children.map((t) => <TaskRow key={t.id} task={t} />)}
        {comments.map((c) => <p key={c.id} className="comment"><Icon name="messagesquare" size={16} />{c.body}</p>)}
      </div>
      <div className="dfoot">
        {mobile && <><IconButton icon="tag" label="标签" onClick={tag} />{addCheck}</>}
        {!mobile && <button type="button" className="moveList" aria-label={`清单 ${list?.name ?? '收集箱'}`} onClick={move}>{listName}<Icon name="chevrondown" size={14} /></button>}
        <div style={{ flex: 1 }} />
        {task.deleted_at && <IconButton icon="undo" label="恢复任务" onClick={() => void run((s) => restoreTask(s, id), '已恢复任务')} />}
        <IconButton icon="listtree" label="添加子任务" size={18} onClick={() => addSubtask(task)} />
        <IconButton icon="messagesquare" label="评论" size={18} onClick={() => openTextForm('添加评论', '写下评论', (body) => run((s) => addComment(s, id, body)))} />
        {more}
      </div>
    </section>
  )
}
/** 详情。编辑绑定 taskId，切换任务时草稿不串项。 */
export function Detail({ taskId }: { taskId: string }) {
  const task = useApp((s) => s.state.task[taskId])
  return task ? <Body key={taskId} task={task} /> : null
}
