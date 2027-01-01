import { addDays, inScope, isActive, scopeId, sortTasks, weekday } from '@tempolist/domain'
import { Fragment, useState } from 'react'
import type { DragEvent } from 'react'
import { fullDate } from '../quick/format'
import { openQuickAdd } from '../quick/QuickAdd'
import { useApp } from '../store'
import { openTask, patchTask } from '../tasks/actions'
import { IconButton } from '../ui'
import { dropZone } from './columns'
import './board.css'


function Week() {
  const { state, scope, today, prefs } = useApp()
  const [offset, setOffset] = useState(0)
  const days = Array.from({ length: 7 }, (_, i) => addDays(today, offset + i))
  const tasks = sortTasks(Object.values(state.task).filter((t) => isActive(t) && inScope(state, t, scope, today)), prefs.sortBy)
  const shade = (d: string) => (d === today ? 'todayTL' : [0, 6].includes(weekday(d)) ? 'weekendTL' : '')
  const move = (id: string, due_date: string) => {
    if (state.task[id].due_date !== due_date) void patchTask(id, { due_date }, `已改到 ${fullDate(due_date, today)}`)
  }
  const drag = (id: string) => ({ draggable: true, onDragStart: (e: DragEvent) => e.dataTransfer.setData('text/plain', id), onClick: () => openTask(id) })
  return (
    <div className="tl scroll">
      <div className="tlnav">
        <b>{fullDate(days[0], days[0])} – {fullDate(days[6], days[6])}</b>
        <IconButton icon="chevronleft" label="上一周" onClick={() => setOffset(offset - 7)} />
        <button data-act="todayTL" onClick={() => setOffset(0)}>今天</button>
        <IconButton icon="chevronright" label="下一周" onClick={() => setOffset(offset + 7)} />
        <IconButton icon="plus" label="添加任务" onClick={() => openQuickAdd()} />
      </div>
      <div className="tlGrid">
        <div className="tlLabel">{tasks.length} 项任务</div>
        {days.map((d) => (
          <div key={d} role="columnheader" className={`tlHead ${shade(d)}`}>
            <button aria-label={`在 ${fullDate(d, today)}添加任务`} onClick={() => openQuickAdd({ due_date: d })}>周{'日一二三四五六'[weekday(d)]}　{Number(d.slice(8))}</button>
          </div>
        ))}
        {tasks.map((t) => (
          <Fragment key={t.id}>
            <div className="tlLabel thin" {...drag(t.id)}>{t.title}</div>
            {days.map((d) => t.due_date && d >= t.due_date && d <= (t.end_date ?? t.due_date) ? (
              <div key={d} className={shade(d)}>
                <b className="thin" title={t.title} style={{ '--bar': state.list[scopeId(scope)]?.color } as object} {...drag(t.id)}>{d === t.due_date ? t.start_time || '全天' : d === t.end_date && t.end_time ? '至 ' + t.end_time : '全天'}</b>
              </div>
            ) : (
              <div key={d} role="button" aria-label={`把「${t.title}」改到 ${fullDate(d, today)}`} className={shade(d)} onClick={() => move(t.id, d)} {...dropZone((x) => move(x.id, d))} />
            ))}
          </Fragment>
        ))}
      </div>
    </div>
  )
}
export default function Timeline() {
  return <Week key={useApp((s) => s.scope)} />
}
