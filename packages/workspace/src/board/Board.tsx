import { groupTasks, inScope, isActive, sortTasks } from '@tempolist/domain'
import type { Group, Task } from '@tempolist/domain'
import { useMemo, useRef, useState } from 'react'
import { openQuickAdd } from '../quick/QuickAdd'
import { useApp } from '../store'
import { patchTask } from '../tasks/actions'
import { TaskRow } from '../tasks/TaskRow'
import { Icon, IconButton, useMobile } from '../ui'
import { columnDraft, columnPatch, dropZone, groupTitle } from './columns'
import './board.css'

function Columns() {
  const mobile = useMobile()
  const state = useApp((s) => s.state)
  const scope = useApp((s) => s.scope)
  const today = useApp((s) => s.today)
  const { groupBy, sortBy } = useApp((s) => s.prefs)
  const [at, setAt] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const groups = useMemo(() => groupTasks(state, sortTasks(Object.values(state.task).filter((t) => isActive(t) && inScope(state, t, scope, today)), sortBy), groupBy, scope, today),
    [state, scope, today, groupBy, sortBy])
  const current = Math.min(at, groups.length - 1)

  const drop = (g: Group) => (task: Task) => {
    const patch = columnPatch(state, task, g)
    if (patch && !g.tasks.some((t) => t.id === task.id)) void patchTask(task.id, patch, '已更新任务')
  }
  const show = (i: number) => {
    setAt(i)
    const cols = box.current!.children as HTMLCollectionOf<HTMLElement>
    box.current!.scrollLeft = cols[i].offsetLeft - cols[0].offsetLeft
  }
  const follow = () => {
    const col = box.current!.firstElementChild as HTMLElement | null
    if (mobile && col) setAt(Math.min(groups.length - 1, Math.round(box.current!.scrollLeft / (col.offsetWidth + 12))))
  }
  return (
    <>
      {mobile && <div className="boardTabs" role="tablist">{groups.map((g, i) => (
        <button key={g.key} role="tab" aria-selected={i === current} className={i === current ? 'current' : ''} onClick={() => show(i)}>
          {groupTitle(state, g, today)} <small>{g.tasks.length}</small>
        </button>
      ))}</div>}
      <div className="board scroll" ref={box} onScroll={follow}>
        {groups.map((g) => {
          const title = groupTitle(state, g, today)
          const draft = columnDraft(g)
          return (
            <section key={g.key} className="kan" aria-label={title} {...(draft && dropZone(drop(g)))}>
              <div className="kanHead"><b>{title}</b> {g.tasks.length}{draft && <IconButton icon="plus" label="添加任务" onClick={() => openQuickAdd(draft)} />}</div>
              {g.tasks.map((t) => <TaskRow key={t.id} task={t} card />)}
              {draft && <button className="kanAdd" onClick={() => openQuickAdd(draft)}><Icon name="plus" size={16} /> 添加任务</button>}
            </section>
          )
        })}
        {!groups.length && <button className="kanAdd" onClick={() => openQuickAdd()}><Icon name="plus" size={18} /> 添加任务</button>}
      </div>
    </>
  )
}
export default function Board() {
  return <Columns key={useApp((s) => s.scope + s.prefs.groupBy)} />
}
