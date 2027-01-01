import type { Task } from '@tempolist/domain'
import { memo, useEffect, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, MouseEvent, PointerEvent } from 'react'
import { dateLabel } from '../quick/format'
import { patchTask, checkRatio, editDate, openTask, pickTask, toggleTask, togglePin, trash } from './actions'
import { openListChooser, openTaskMenu } from './menus'
import { useApp } from '../store'
import { Icon, IconButton, useMobile } from '../ui'

const LEFT = -156, RIGHT = 104 // 露出三个、两个 52px 按钮

/** 手机滑动与长按。先判定方向再接管，纵向滚动不触发任何操作。 */
function useTouch(task: Task, enabled: boolean) {
  const [x, setX] = useState(0)
  const swallow = useRef(false) // 滑动和长按之后跟着的那次点击不算
  const stop = useRef(() => {})
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => () => stop.current(), [])
  useEffect(() => {
    if (!x) return
    const away = (e: Event) => { if (!box.current?.contains(e.target as Node)) setX(0) }
    document.addEventListener('pointerdown', away)
    return () => document.removeEventListener('pointerdown', away)
  }, [x])

  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    swallow.current = false
    if (!enabled || (e.target as Element).closest('button') || e.currentTarget.closest('.quadbox,.detail')) return
    const open = x
    let axis = '', dx = 0
    const hold = setTimeout(() => {
      stop.current()
      if (useApp.getState().module !== 'tasks') return
      swallow.current = true
      setX(0)
      useApp.setState({ multi: null, selectedId: null })
      pickTask(task.id, false)
    }, 520)
    const move = (a: globalThis.PointerEvent) => {
      dx = a.clientX - e.clientX
      const dy = a.clientY - e.clientY
      if (Math.hypot(dx, dy) > 7) clearTimeout(hold)
      if (!axis && Math.hypot(dx, dy) > 9) axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y'
      if (axis === 'y') return stop.current()
      if (axis === 'x') setX(Math.max(LEFT, Math.min(RIGHT, open + dx)))
    }
    const end = () => {
      stop.current()
      if (axis !== 'x') return
      swallow.current = true
      setX(open ? (dx * open > 0 ? open : 0) : dx < -36 ? LEFT : dx > 36 ? RIGHT : 0)
    }
    stop.current = () => {
      clearTimeout(hold)
      document.removeEventListener('pointermove', move)
      document.removeEventListener('pointerup', end)
      document.removeEventListener('pointercancel', end)
    }
    document.addEventListener('pointermove', move)
    document.addEventListener('pointerup', end)
    document.addEventListener('pointercancel', end)
  }
  const onClickCapture = (e: MouseEvent) => {
    if (!swallow.current) return
    swallow.current = false
    e.stopPropagation()
  }
  return { x, close: () => setX(0), box, handlers: { onPointerDown, onClickCapture } }
}

export function Tick({ task }: { task: Task }) {
  const label = { todo: '完成', done: '取消完成', abandoned: '重新开始' }[task.status]
  return (
    <button type="button" aria-label={`${label} ${task.title}`} disabled={!!task.deleted_at}
      className={`tick p${task.priority} ${task.status === 'todo' ? '' : 'ticked'}`} onClick={(e) => { e.stopPropagation(); toggleTask(task) }}>
      {task.status !== 'todo' && <Icon name={task.status === 'done' ? 'check' : 'x'} size={13} />}
    </button>
  )
}

/** 所有入口共用的任务行。点标题打开详情，勾选不打开详情。card 用于看板。手机含滑动与长按多选。 */
export const TaskRow = memo(function TaskRow({ task, card = false }: { task: Task; card?: boolean }) {
  const mobile = useMobile()
  const today = useApp((s) => s.today)
  const tags = useApp((s) => s.state.tag)
  const list = useApp((s) => (task.list_id ? s.state.list[task.list_id] : undefined))
  const ratio = useApp((s) => checkRatio(s.state.checklist, task.id))
  const batch = useApp((s) => s.multi !== null)
  const picked = useApp((s) => (s.multi ? s.multi.includes(task.id) : s.selectedId === task.id))
  const quad = useApp((s) => s.module === 'quadrants')
  const note = useApp((s) => s.prefs.showDescription) && task.description
  // 当前清单或分组标题已经说明归属时不重复。
  const showList = useApp((s) => s.module === 'tasks' && !s.scope.startsWith('list:') && (s.prefs.groupBy !== 'list' || s.scope === 'week'))
  const swipe = useTouch(task, mobile && !card && !batch && !task.deleted_at)

  const click = (e: MouseEvent | KeyboardEvent) => {
    const { module, multi } = useApp.getState()
    if (swipe.x) return swipe.close()
    if (task.deleted_at) return openTaskMenu(task.id, e.currentTarget)
    if (module === 'tasks' && (multi || e.metaKey || e.ctrlKey || e.shiftKey)) return pickTask(task.id, e.shiftKey)
    openTask(task.id)
  }
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget || (e.key !== 'Enter' && !(batch && e.key === ' '))) return
    e.preventDefault()
    click(e)
  }
  const act = (fn: () => void) => () => { swipe.close(); fn() }

  const day = task.due_date
  const when = !day ? '' : (day === today && task.start_time ? task.start_time : dateLabel(day, today) + (task.start_time ? ` ${task.start_time}` : ''))
    + (task.end_date ? ' – ' + dateLabel(task.end_date, today) + (task.end_time ? ' ' + task.end_time : '') : '')
    + (!task.end_date && (quad || card) && task.end_time ? ` - ${task.end_time}` : '')
  const whenClass = `rd ${day && (task.end_date ?? day) < today ? 'late' : day && day > today ? 'later' : ''}`
  const meta = (
    <span className="meta">
      {!!task.images?.length && <Icon name="image" size={14} />}
      {ratio ? <><Icon name="listchecks" size={14} /><span>{ratio}</span></> : task.description && <Icon name="alignleft" size={14} />}
      {task.repeat && <span role="img" aria-label="重复"><Icon name="repeat" size={13} /></span>}
      {(task.remind_before !== null || task.remind_time) && <span role="img" aria-label="有提醒"><Icon name="alarmclock" size={13} /></span>}
    </span>
  )
  return (
    <div className="swipe" ref={swipe.box}>
      {mobile && !card && !batch && !task.deleted_at && (
        <div className="under">
          <div aria-hidden={swipe.x <= 0} inert={swipe.x <= 0}>
            <button aria-label={task.status === 'todo' ? '完成' : '取消完成'} onClick={act(() => toggleTask(task))}><Icon name="check" /></button>
            <button aria-label={task.is_pinned ? '取消置顶' : '置顶'} onClick={act(() => togglePin(task))}><Icon name="pin" /></button>
          </div>
          <div aria-hidden={swipe.x >= 0} inert={swipe.x >= 0}>
            <button aria-label="移动" onClick={act(() => openListChooser(task.list_id, (list_id) => void patchTask(task.id, { list_id })))}><Icon name="folderinput" /></button>
            <button aria-label="删除" onClick={act(() => void trash(task.id))}><Icon name="trash2" /></button>
            <button aria-label="日期" onClick={act(() => editDate(task))}><Icon name="calendardays" /></button>
          </div>
        </div>
      )}
      <div className={`taskrow ${card ? 'card' : ''} ${task.status === 'todo' ? '' : 'done'} ${picked ? 'picked' : ''} ${swipe.x ? 'slid' : ''}`}
        style={{ '--lc': list?.color ?? '#8d9aaf', transform: swipe.x ? `translateX(${swipe.x}px)` : undefined } as CSSProperties}
        data-id={task.id} tabIndex={0} draggable={!mobile} {...(batch ? { role: 'checkbox', 'aria-checked': picked } : { 'aria-current': picked || undefined })}
        onClick={click} onKeyDown={onKeyDown} {...swipe.handlers}
        onDragStart={(e) => e.dataTransfer.setData('text/plain', task.id)}
        onContextMenu={(e) => { e.preventDefault(); if (!mobile) openTaskMenu(task.id, new DOMRect(e.clientX, e.clientY, 0, 0)) }}>
        {batch ? <span className={`selround ${picked ? 'yes' : ''}`}>{picked && <Icon name="check" size={14} />}</span> : <Tick task={task} />}
        <div className="rowcontent">
          <div className="rowtitle">{task.is_pinned && <Icon name="pin" size={13} />}<span className="thin">{task.title}</span>{!quad && !!task.priority && <span className={`rowFlag p${task.priority}`}><Icon name="flag" size={13} /></span>}</div>
          {note && <p className="thin">{task.description}</p>}
        </div>
        <div className="rowright">
          {!card && meta}
          {(!mobile || card) && showList && list && <span className="listname">{list.name}</span>}
          {task.tag_ids.map((id) => tags[id] && (
            <span key={id} className="ttag" style={{ '--tc': tags[id].color } as CSSProperties}>{tags[id].name}</span>
          ))}
          <div className="rowdt">
            {quad && <span className="qorigin thin">{list?.name ?? '收集箱'}</span>}
            {quad && !when && <button type="button" className="rd" onClick={(e) => { e.stopPropagation(); editDate(task, e.currentTarget) }}>无日期</button>}
            {when && (batch || task.deleted_at ? <span className={whenClass}>{when}</span>
              : <button type="button" className={whenClass} onClick={(e) => { e.stopPropagation(); editDate(task, e.currentTarget) }}>{when}</button>)}
            {card && meta}
          </div>
        </div>
        {!mobile && !batch && (
          <IconButton icon="ellipsis" label="更多操作" size={18} className="rowmore" onClick={(e) => { e.stopPropagation(); openTaskMenu(task.id, e.currentTarget) }} />
        )}
      </div>
    </div>
  )
})
