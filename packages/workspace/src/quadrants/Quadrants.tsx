import { groupTasks } from '@tempolist/domain'
import type { Priority, Task } from '@tempolist/domain'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { groupTitle } from '../board/columns'
import { openQuickAdd } from '../quick/QuickAdd'
import { closePanel, openPanel, useApp } from '../store'
import { openSearch } from '../tasks/Search'
import { openDrawer } from '../tasks/Sidebar'
import { TaskRow } from '../tasks/TaskRow'
import { Choice, Icon, IconButton, useLayer, useMobile } from '../ui'
import { useQuadrantDrag } from './drag'
import { initialOrder, moveTask, orderedTasks, setOrder, sortLabels } from './order'
import type { SortMode } from './order'
import './quadrants.css'

const ZONES = [
  { priority: 3, no: 'Ⅰ', name: '重要且紧急', color: 'var(--red)' },
  { priority: 2, no: 'Ⅱ', name: '重要不紧急', color: '#d99637' },
  { priority: 1, no: 'Ⅲ', name: '不重要但紧急', color: '#5888d3' },
  { priority: 0, no: 'Ⅳ', name: '不重要不紧急', color: 'var(--green)' },
] as const

function rules(anchor: HTMLElement) {
  openPanel(<div className="qmenu">
    <b>四象限规则</b>
    <p>Ⅰ 到 Ⅳ 对应高、中、低、无优先级。拖到其他象限只改优先级，保留日期和提醒。</p>
    <p>拖动右侧手柄或点击选择位置。聚焦任务后，按 Alt + ↑ ↓ 调整位置，Alt + ← → 切换象限。</p>
  </div>, { kind: 'menu', anchor })
}

export default function Quadrants() {
  const mobile = useMobile()
  const state = useApp(s => s.state)
  const today = useApp(s => s.today)
  const groupBy = useApp(s => s.prefs.groupBy)
  const order = useApp(s => s.prefs.quadrants ?? initialOrder)
  const [open, setOpen] = useState<Priority | null>(null)
  const [grouped, setGrouped] = useState(false)
  const matrix = useRef<HTMLDivElement>(null)
  const active = useMemo(() => orderedTasks(state, order), [state.task, order])
  const entries = (p: Priority) => active.filter(t => t.priority === p)
  useLayer(open !== null, () => setOpen(null))

  const last = useRef(new Map<string, number>())
  useLayoutEffect(() => {
    const positions = new Map<string, number>()
    const animate = !matchMedia('(prefers-reduced-motion: reduce)').matches && document.documentElement.dataset.reducedMotion !== 'yes'
    matrix.current?.querySelectorAll<HTMLElement>('[data-qid]').forEach(el => {
      const id = el.dataset.qid!
      const offset = el.offsetTop
      const previous = last.current.get(id)
      positions.set(id, offset)
      if (animate && previous !== undefined && previous !== offset) {
        el.animate?.([{ translate: '0 ' + (previous - offset) + 'px' }, { translate: '0 0' }], { duration: 220, easing: 'cubic-bezier(.22,.8,.2,1)' })
      }
    })
    last.current = positions
  }, [active, open, grouped])

  function sortMenu(anchor: HTMLElement) {
    openPanel(<div className="qmenu">
      <small>四象限排序</small>
      {(Object.keys(sortLabels) as SortMode[]).map(mode =>
        <Choice key={mode} icon={<Icon name={mode === 'manual' ? 'listordered' : mode === 'asc' ? 'arrowup' : 'arrowdown'} size={15} />}
          on={order.mode === mode} onClick={() => {
            closePanel()
            setGrouped(false)
            setOrder(mode)
            matrix.current?.querySelectorAll('.qscroll').forEach(el => { el.scrollTop = 0 })
          }}>{sortLabels[mode]}</Choice>)}
      {open !== null && <Choice on={grouped} onClick={() => { closePanel(); setGrouped(!grouped) }}>按清单设置分组</Choice>}
      <p>按日期和开始时间排列，无日期的任务排在最后。切回手动可恢复原顺序。</p>
    </div>, { kind: 'menu', anchor })
  }

  async function move(id: string, to: Priority, at?: number) {
    if (!await moveTask(id, to, at)) return
    setGrouped(false)
    if (open !== null) setOpen(to)
    requestAnimationFrame(() => {
      const row = Array.from(matrix.current?.querySelectorAll<HTMLElement>('.taskrow') ?? []).find(el => el.dataset.id === id)
      row?.focus({ preventScroll: true })
      row?.scrollIntoView?.({ block: 'nearest' })
    })
  }
  function moveMenu(anchor: HTMLElement, task: Task, index: number, count: number) {
    const shift = (priority: Priority, at: number) => { closePanel(); void move(task.id, priority, at) }
    openPanel(<div className="qmenu">
      <small>调整位置</small>
      {index > 0 && <Choice icon={<Icon name="arrowup" size={15} />} onClick={() => shift(task.priority, index - 1)}>上移一位</Choice>}
      {index < count - 1 && <Choice icon={<Icon name="arrowdown" size={15} />} onClick={() => shift(task.priority, index + 1)}>下移一位</Choice>}
      <small>移到其他象限</small>
      {ZONES.filter(z => z.priority !== task.priority).map(z =>
        <Choice key={z.priority} onClick={() => shift(z.priority, entries(z.priority).length)}>{z.name}</Choice>)}
    </div>, { kind: 'menu', anchor })
  }

  const { pointer, over, zones, ghost, source } = useQuadrantDrag((id, dest) => {
    if (!id) openQuickAdd({ priority: dest.priority })
    else void move(id, dest.priority, dest.position)
  })
  const current = open === null ? null : ZONES[3 - open]
  const expand = (p: Priority) => { setOpen(open === null ? p : null); setGrouped(false) }
  const hint = over && (order.mode === 'manual' || (source && state.task[source]?.priority === over.priority)) ? over : null
  return (
    <div className="quadbox">
      <header className="qtop">
        <IconButton icon="panelleft" size={17} label="切换侧栏" onClick={() => mobile ? openDrawer() : useApp.setState(s => ({ folded: !s.folded }))} />
        {current && <IconButton icon="chevronleft" label="返回四象限" size={17} onClick={() => setOpen(null)} />}
        <h1>{current?.name ?? '四象限'}</h1>
        <small>{open === null ? active.length : entries(open).length}</small>
        <span className="qspacer" />
        <IconButton icon="search" label="搜索任务" size={17} onClick={() => openSearch()} />
        <button className="qsort" aria-label="四象限排序" onClick={e => sortMenu(e.currentTarget)}>
          <Icon name={order.mode === 'asc' ? 'arrowup' : order.mode === 'desc' ? 'arrowdown' : 'arrowdownup'} size={15} />
          {sortLabels[order.mode]}<Icon name="chevrondown" size={13} />
        </button>
        <IconButton icon="circlehelp" label="象限规则" size={17} onClick={e => rules(e.currentTarget)} />
        <button className="qadd" aria-label="添加任务，可拖到象限" {...pointer(null, () => openQuickAdd(open === null ? {} : { priority: open }))}>
          <Icon name="plus" size={17} /><span>新建</span>
        </button>
      </header>
      <div className={'quads' + (current ? ' qexpanded' : '')} ref={matrix}>
        {(current ? [current] : ZONES).map(({ priority, no, name, color }) => {
          const tasks = entries(priority)
          return (
            <section key={priority} aria-label={name} data-priority={priority} className={'quadrant' + (over?.priority === priority ? ' dropping' : '')}
              style={{ '--q': color } as React.CSSProperties} {...zones}>
              <div className="qhead">
                <button onClick={() => expand(priority)} title={current ? '返回四象限' : '展开象限'}><em>{no}</em><b>{name}</b><small>{tasks.length}</small></button>
                <IconButton icon="plus" label="添加任务" size={17} onClick={() => openQuickAdd({ priority })} />
              </div>
              <div className="scroll qscroll">
                {!tasks.length && <div className="empt"><Icon name="clipboardcheck" size={32} />没有任务</div>}
                {current && grouped ? groupTasks(state, tasks, groupBy, 'all', today).map(g =>
                  <details className="gblock" key={g.key} open>
                    <summary className="groupbar"><Icon name="chevrondown" size={14} /><b>{groupTitle(state, g, today)}</b><small>{g.tasks.length}</small></summary>
                    {g.tasks.map(t => <TaskRow key={t.id} task={t} />)}
                  </details>) : tasks.map((t, i) => (
                  <div key={t.id} data-qid={t.id} className={'qrow' + (hint?.before === t.id ? ' qbefore' : hint?.after === t.id ? ' qafter' : '')}
                    onKeyDown={e => {
                      if (!e.altKey || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return
                      e.stopPropagation()
                      e.preventDefault()
                      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') void move(t.id, priority, i + (e.key === 'ArrowUp' ? -1 : 1))
                      else {
                        const dest = ((priority + (e.key === 'ArrowLeft' ? 1 : 3)) % 4) as Priority
                        void move(t.id, dest, entries(dest).length)
                      }
                    }}>
                    <TaskRow task={t} />
                    <button className="qgrip" aria-label={'移动 ' + t.title} title="拖动排序或点击移动"
                      {...pointer(t.id, anchor => moveMenu(anchor, t, i, tasks.length))}><i /></button>
                  </div>
                ))}
              </div>
            </section>
          )
        })}
      </div>
      {ghost && createPortal(<div className="qghost" style={{ left: Math.min(ghost.x + 8, innerWidth - 220), top: Math.min(ghost.y + 8, innerHeight - 68) }}>
        <b className="thin">{ghost.id ? state.task[ghost.id]?.title : '新建任务'}</b>
        {over && <small>{ZONES[3 - over.priority].name}{hint?.position !== undefined && ' · 第 ' + (hint.position + 1) + ' 项'}</small>}
      </div>, document.body)}
    </div>
  )
}
