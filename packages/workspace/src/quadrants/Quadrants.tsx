import { groupTasks, isActive, sortTasks } from '@tempolist/domain'
import type { Priority } from '@tempolist/domain'
import { useMemo, useRef, useState } from 'react'
import type { PointerEvent } from 'react'
import { dropZone, groupTitle } from '../board/columns'
import { AddButton, openQuickAdd } from '../quick/QuickAdd'
import { closePanel, openPanel, useApp } from '../store'
import { patchTask } from '../tasks/actions'
import { TaskRow } from '../tasks/TaskRow'
import { Icon, IconButton, useLayer, useMobile } from '../ui'
import './quadrants.css'

const ZONES: { priority: Priority; no: string; name: string; color: string }[] = [
  { priority: 3, no: 'Ⅰ', name: '重要且紧急', color: '#ff697f' },
  { priority: 2, no: 'Ⅱ', name: '重要不紧急', color: '#f6a326' },
  { priority: 1, no: 'Ⅲ', name: '不重要但紧急', color: '#4e74fc' },
  { priority: 0, no: 'Ⅳ', name: '不重要不紧急', color: '#21bb8b' },
]
function Rules() {
  return (
    <IconButton icon="ellipsis" label="象限规则" onClick={() => openPanel(
      <div className="settings">
        <h2>四象限规则<IconButton icon="x" label="关闭" onClick={() => closePanel()} /></h2>
        <p>高、中、低、无优先级依次对应四个象限。拖动任务到不同象限可改变优先级。手机点任务，选择旗帜修改。</p>
      </div>)} />
  )
}
const Empty = () => <div className="empt"><div><Icon name="clipboardcheck" size={54} /></div>没有任务</div>

/** 手机加号。点按创建无优先级任务，拖到象限上松手则带该象限的优先级。 */
function DragAdd({ over, setOver }: { over: Priority | null; setOver: (p: Priority | null) => void }) {
  const from = useRef<{ x: number; y: number } | null>(null)
  const dragged = useRef(false)
  const [offset, setOffset] = useState<{ x: number; y: number } | null>(null)
  const move = (e: PointerEvent) => {
    if (!from.current) return
    const d = { x: e.clientX - from.current.x, y: e.clientY - from.current.y }
    if (!dragged.current && Math.hypot(d.x, d.y) < 7) return
    dragged.current = true
    setOffset(d)
    const zone = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('.quadrant')
    setOver(zone ? Number(zone.dataset.priority) as Priority : null)
  }
  const end = (drop: boolean) => {
    from.current = null
    setOffset(null)
    setOver(null)
    if (drop && dragged.current && over !== null) openQuickAdd({ priority: over })
  }
  return (
    <button className="fab quadFab" aria-label="添加任务，可拖到象限" style={offset ? { transform: `translate(${offset.x}px,${offset.y}px) scale(1.14)`, pointerEvents: 'none' } : undefined}
      onPointerDown={(e) => {
        from.current = { x: e.clientX, y: e.clientY }
        dragged.current = false
        e.currentTarget.setPointerCapture?.(e.pointerId)
      }}
      onPointerMove={move} onPointerUp={() => end(true)} onPointerCancel={() => end(false)}
      onClick={() => { if (!dragged.current) openQuickAdd() }}>
      <Icon name="plus" size={29} />
    </button>
  )
}

export default function Quadrants() {
  const mobile = useMobile()
  const state = useApp((s) => s.state)
  const today = useApp((s) => s.today)
  const groupBy = useApp((s) => s.prefs.groupBy)
  const [open, setOpen] = useState<Priority | null>(null)
  const [over, setOver] = useState<Priority | null>(null)
  const single = mobile && open !== null
  useLayer(single, () => setOpen(null))
  const active = useMemo(() => sortTasks(Object.values(state.task).filter(isActive), 'default'), [state.task])
  const entries = (p: Priority) => active.filter((t) => t.priority === p)

  if (single) {
    return (
      <div className="taskspace">
        <div className="mainHead">
          <IconButton icon="chevronleft" label="返回四象限" size={22} onClick={() => setOpen(null)} />
          <h1>{ZONES[3 - open].name}</h1>
          <div className="headops"><Rules /></div>
        </div>
        <div className="scroll taskscroll">
          {groupTasks(state, entries(open), groupBy, 'all', today).map((g) => (
            <details className="gblock" key={g.key} open>
              <summary className="groupbar"><Icon name="chevrondown" size={14} /><b>{groupTitle(state, g, today)}</b><small>{g.tasks.length}</small></summary>
              {g.tasks.map((t) => <TaskRow key={t.id} task={t} />)}
            </details>
          ))}
          {!entries(open).length && <Empty />}
        </div>
        <AddButton draft={{ priority: open }} />
      </div>
    )
  }
  return (
    <div className="quadbox">
      {mobile && <div className="qtop">四象限<Rules /></div>}
      <div className="quads">
        {ZONES.map(({ priority, no, name, color }) => {
          const tasks = entries(priority)
          const title = <><em>{no}</em>{name}<div /></>
          return (
            <section key={priority} aria-label={name} data-priority={priority} className={`quadrant ${over === priority ? 'dropping' : ''}`} style={{ '--q': color } as object}
              {...dropZone((t) => { if (t.priority !== priority) void patchTask(t.id, { priority }, '已更新任务') })}>
              {mobile ? <button className="qhead" onClick={() => setOpen(priority)}>{title}</button>
                : <div className="qhead">{title}<IconButton icon="plus" label="添加任务" size={18} onClick={() => openQuickAdd({ priority })} /><Rules /></div>}
              <div className="scroll">{tasks.length ? tasks.map((t) => <TaskRow key={t.id} task={t} />) : <Empty />}</div>
            </section>
          )
        })}
      </div>
      {mobile && <DragAdd over={over} setOver={setOver} />}
    </div>
  )
}
