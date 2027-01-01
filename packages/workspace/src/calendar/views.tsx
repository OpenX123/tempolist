import { addMonths, diffDays, fromMinutes, localNow, toMinutes, weekday } from '@tempolist/domain'
import type { List, Task, TaskDraft } from '@tempolist/domain'
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, CSSProperties, KeyboardEvent, MouseEvent, ReactNode, RefObject } from 'react'
import type { IconName } from '../icons'
import { dateLabel } from '../quick/format'
import { notify } from '../store'
import { openTaskMenu } from '../tasks/menus'
import { Icon } from '../ui'
import type { Drop } from './drag'
import {
  dayNum, firstOfMonth, layout, lengthOf, calendarLabel, monthName, monthNum, range, segment, startOfWeek, timeText, weekName, yearOf,
} from './model'
import type { CalPrefs, CalendarTask, Mode } from './model'

export const SCROLL_TOP = 7.56 // 相对小时数，缩放后保持相同时刻在顶部

/** 各视图共用的数据和操作。 */
export interface Cal {
  prefs: CalPrefs
  slot: number
  zone: () => void
  mode: Mode
  date: string
  picked: string // 从年视图点进来的日期，与今天分开标识
  today: string
  timezone: string
  mobile: boolean
  lists: Record<string, List>
  on: (day: string) => Task[]
  doneOn: (day: string) => number
  tint: (t: Task) => string
  go: (day: string, mode?: Mode, picked?: string) => void
  open: (id: string) => void
  toggle: (t: Task) => void
  add: (draft?: Partial<TaskDraft>) => void
  dragging?: string
  selected: string | null
}
interface ViewProps { c: Cal; drop: Drop | null }

export function Btn({ label, className = '', children, ...rest }: { label?: string; children?: ReactNode } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" className={`cal-btn ${className}`} title={label} aria-label={label} {...rest}>{children}</button>
}
export const IconBtn = ({ icon, size = 18, ...rest }: { icon: IconName; label: string; size?: number } & ButtonHTMLAttributes<HTMLButtonElement>) =>
  <Btn {...rest}><Icon name={icon} size={size} /></Btn>
const lunar = (c: Cal, day: string) => calendarLabel(day, c.prefs)
const vars = (v: Record<string, string | number>) => v as CSSProperties
const hitting = (drop: Drop | null, day: string) => (drop?.due_date === day ? 'cal-hitting' : '')

/** 可点开、可拖动的任务元素。 */
const eventKey = (t: CalendarTask) => t.preview ? t.id + '-' + t.due_date : t.id
function openEvent(c: Cal, t: CalendarTask) {
  if (t.preview) notify('这是未来重复安排，已打开当前待办')
  c.open(t.id)
}
const pressable = (c: Cal, t: CalendarTask) => ({
  'data-preview': t.preview || undefined,
  'data-carry': t.carry || undefined,
  'data-continues': t.continues || undefined,
  'data-caltask': t.id, tabIndex: 0, role: 'button', 'aria-label': t.title,
  onClick(e: MouseEvent) { e.stopPropagation(); openEvent(c, t) },
  onKeyDown(e: KeyboardEvent) { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openEvent(c, t) } },
})
type Kind = 'item' | 'line' | 'grid' | 'agenda' | 'pool'
function Block({ t, c, kind = 'line', style, children }: { t: CalendarTask; c: Cal; kind?: Kind; style?: CSSProperties; children?: ReactNode }) {
  const done = t.status === 'done'
  return (
    <div className={`cal-task cal-${kind} evt ${kind === 'item' && lengthOf(t) < 45 ? 'tight' : ''} ${kind === 'item' ? '' : 'flat'} ${done ? 'cal-finished done' : ''} ${c.dragging === t.id ? 'cal-dragging' : ''} ${!t.preview && c.selected === t.id ? 'cal-selected sel' : ''}`}
      style={{ ...vars({ '--tint': c.tint(t), '--cc': 'var(--tint)' }), ...style }} title={`${t.title}　${timeText(t)}${t.preview ? ' · 重复预览' : ''}`} {...pressable(c, t)}
      onContextMenu={(e) => { e.preventDefault(); if (!c.mobile && !t.preview) openTaskMenu(t.id, new DOMRect(e.clientX, e.clientY, 0, 0)) }}>
      {!t.preview && !t.carry && kind === 'item' && <i data-edge="start" />}
      <div className="cal-taskrow">
        {c.prefs.checkbox && (kind === 'grid' || (!c.mobile && (kind === 'item' || kind === 'line'))) && <Check t={t} c={c} />}
        <span>{kind === 'agenda' && t.start_time && <em>{timeText(t)}</em>}{t.title}</span>
        {(kind === 'grid' || (kind === 'line' && !c.mobile)) && t.start_time && <small>{t.start_time}</small>}
        {children}
      </div>
      {kind === 'item' && <><time>{t.start_time}{t.end_time && <span>–{t.end_time}</span>}</time>{t.repeat && !t.preview && <span className="cal-repeat"><Icon name="repeat" size={11} /></span>}{!t.preview && !t.continues && <i data-edge="end" />}</>}
    </div>
  )
}
function Check({ t, c, size = 11 }: { t: CalendarTask; c: Cal; size?: number }) {
  if (t.preview) return <Icon name="repeat" size={size} />
  const done = t.status === 'done'
  return (
    <Btn label={done ? '取消完成' : '完成任务'} className="cal-sq evtick" onClick={(e) => { e.stopPropagation(); c.toggle(t) }}>
      {done && <Icon name="check" size={size} />}
    </Btn>
  )
}
const AddRow = ({ c, day }: { c: Cal; day: string }) =>
  <Btn className="cal-agempty" onClick={(e) => { e.stopPropagation(); c.add({ due_date: day }) }}>＋ 添加任务</Btn>
/** 点日期格的空白处，桌面新建当日任务，手机进入当日。 */
const blank = (c: Cal, day: string) => () => (c.mobile ? c.go(day, 'day') : c.add({ due_date: day }))

/** 迷你月历。year 为年视图中的一格，week 为手机网格周的首格。 */
export function Mini({ c, month, kind = 'pick', nav }: { c: Cal; month: string; kind?: 'pick' | 'year' | 'week'; nav?: (month: string) => void }) {
  const first = firstOfMonth(month)
  const year = kind === 'year'
  const start = startOfWeek(first)
  const cells = kind !== 'week' && diffDays(addMonths(first, 1), start) <= 35 ? 35 : 42
  return (
    <div className="cal-mini minimonth">
      {kind !== 'week' && (
        <div className="cal-mini-title">
          <Btn onClick={() => c.go(first, 'month')}>{year ? monthName(first) : `${yearOf(first)}年${monthNum(first)}月`}</Btn>
          {nav && <>
            <IconBtn icon="chevronleft" label="上月" onClick={() => nav(addMonths(first, -1))} />
            <IconBtn icon="circle" label="选择今天" size={11} onClick={() => c.go(c.today)} />
            <IconBtn icon="chevronright" label="下月" onClick={() => nav(addMonths(first, 1))} />
          </>}
        </div>
      )}
      <div className="cal-mini-grid mini-grid">
        {[...'一二三四五六日'].map((d) => <span key={d}>{d}</span>)}
        {range(start, cells).map((d) => {
          const other = monthNum(d) !== monthNum(first)
          if (other && (kind === 'week' || year)) return <span className="cal-spacer" key={d} />
          const heat = year && c.prefs.heat && d !== c.today ? Math.min(4, c.doneOn(d)) : 0
          return (
            <Btn key={d} label={d} aria-current={d === c.today ? 'date' : undefined}
              className={[
                d === c.today ? 'cal-here' : d === c.date && !year ? 'cal-choose' : '', other ? 'cal-dim' : '', heat ? `cal-heat cal-level${heat}` : '',
                kind === 'pick' && c.on(d).length ? 'cal-marks' : '', (kind === 'week' || (kind === 'pick' && c.mode === 'week')) && startOfWeek(d) === startOfWeek(c.date) ? 'cal-thisweek' : '',
              ].join(' ')}
              onClick={() => (year ? c.go(d, c.mobile ? 'month' : 'week', d) : c.go(d, c.mode === 'year' ? 'month' : undefined))}>
              {dayNum(d)}
            </Btn>
          )
        })}
      </div>
    </div>
  )
}
export const YearView = memo(function YearView({ c }: { c: Cal }) {
  const january = `${yearOf(c.date)}-01-01`
  return <div className="cal-year">{Array.from({ length: 12 }, (_, i) => <Mini key={i} c={c} kind="year" month={addMonths(january, i)} />)}</div>
})

function useMinute(timezone: string): number {
  const [time, setTime] = useState(() => localNow(timezone).time)
  useEffect(() => {
    const tick = () => setTime(localNow(timezone).time)
    tick()
    const timer = setInterval(tick, 10_000)
    return () => clearInterval(timer)
  }, [timezone])
  return toMinutes(time)
}


function zoneLabel(timeZone: string, day: string) {
  try {
    const formatter = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'shortOffset' })
    return formatter.formatToParts(new Date(day + 'T12:00:00Z')).find(p => p.type === 'timeZoneName')?.value || timeZone
  } catch { return timeZone }
}

/** 日、多日、周。全天区与时间轴分开。 */
export const TimeView = memo(function TimeView({ c, drop, scroll }: ViewProps & { scroll: RefObject<number> }) {
  const { mobile, mode, today, slot } = c
  const top = (minute: number) => `${(minute * slot) / 60}px`
  const n = mode === 'day' ? 1 : mode === 'week' ? 7 : c.prefs.span
  const days = range(mode === 'week' ? startOfWeek(c.date) : c.date, n)
  const box = useRef<HTMLDivElement>(null)
  const now = useMinute(c.timezone)
  const live = days.includes(today)
  useLayoutEffect(() => { box.current!.scrollTop = scroll.current * slot }, [scroll, slot])
  const preview = (day: string) => {
    if (!drop?.start_time) return null
    const part = segment({ ...drop, start_time: drop.start_time, end_time: drop.end_time ?? null }, day)
    return part && <div className="cal-preview" style={{ top: top(toMinutes(part.start_time)), height: top(lengthOf(part)) }}>
      {timeText(part)}
    </div>
  }
  const picked = (d: string) => (d === c.picked ? 'cal-picked' : '')
  return (
    <div className={`cal-time ${n === 7 ? 'cal-week' : ''}`} style={vars({ '--caln': n, '--calh': `${slot}px` })}>
      <div className="cal-header">
        <div className="cal-dayweek datestrip">
          <Btn className="cal-zone" label="当前显示时区" onClick={c.zone}>{zoneLabel(c.timezone, days[0])}</Btn>
          {days.map((d) => <Btn key={d} className={`cal-datehead dhead ${d === today ? 'now' : ''}`} label={d} onClick={() => c.go(d, 'day')}>
            周{weekName(d)}<b className="dn">{dayNum(d)}</b><small>{lunar(c, d)}</small>
          </Btn>)}
        </div>
        <div className="cal-allday allstrip">
          <div className="cal-zone">全天</div>
          {days.map((d) => (
            <div key={d} data-calday={d} className={`cal-cell ${weekday(d) % 6 === 0 ? 'hol' : ''} ${d === today ? 'cal-nowday' : ''} ${picked(d)} ${drop && !drop.start_time ? hitting(drop, d) : ''}`} onClick={() => c.add({ due_date: d })}>
              <div className="cal-allrow">{c.on(d).filter((t) => !t.start_time).map((t) => <Block key={eventKey(t)} t={t} c={c} />)}</div>
            </div>
          ))}
        </div>
      </div>
      <div className="cal-scroll" ref={box} onScroll={(e) => (scroll.current = e.currentTarget.scrollTop / slot)}>
        <div className="cal-hours timegrid">
          <div className="cal-labels ticks">
            {Array.from({ length: 24 }, (_, i) => (
              <span key={i} style={{ top: top(i * 60), visibility: live && (Math.abs(i * 60 - now) * slot) / 60 < 16 ? 'hidden' : undefined }}>
                {i > 0 && String(i).padStart(2, '0') + (mobile ? '' : ':00')}
              </span>
            ))}
          </div>
          {days.map((d) => (
            <div key={d} data-calday={d} className={`cal-col tcol ${d === today ? 'focus' : ''} ${weekday(d) % 6 === 0 ? 'cal-weekend hol' : ''} ${d === today ? 'cal-activecol' : ''} ${picked(d)} ${drop?.start_time ? hitting(drop, d) : ''}`}>
              {layout(c.on(d).filter((t) => t.start_time)).map(({ task: t, col, cols }) => (
                <Block key={eventKey(t)} t={t} c={c} kind="item" style={{
                  top: top(toMinutes(t.start_time!)), height: `${Math.max((lengthOf(t) * slot) / 60 - 4, 24)}px`,
                  left: `calc(${(100 * col) / cols}% + 3px)`, width: `calc(${100 / cols}% - 6px)`,
                }} />
              ))}
              {preview(d)}
              {d === today && <div className="cal-nowline" style={{ top: top(now) }} />}
            </div>
          ))}
          {live && <div className="cal-redtime" style={{ top: top(now) }}>{fromMinutes(now)}</div>}
        </div>
      </div>
    </div>
  )
})
const DateHead = ({ c, day, title = String(dayNum(day)), sub }: { c: Cal; day: string; title?: string; sub: string }) =>
  <Btn label={day} className="cal-datehead" onClick={(e) => { e.stopPropagation(); c.go(day, 'day') }}><b>{title}</b><small>{sub}</small></Btn>

/** 月与多周。每格只放得下的条数，其余收成 +N。 */
export const MonthView = memo(function MonthView({ c, drop, flip }: ViewProps & { flip: (n: number) => void }) {
  const multi = c.mode === 'weeks'
  const first = startOfWeek(multi ? c.date : firstOfMonth(c.date))
  const weeks = multi ? c.prefs.weeks : Math.max(5, Math.ceil(diffDays(addMonths(firstOfMonth(c.date), 1), first) / 7))
  const box = useRef<HTMLDivElement>(null)
  const limit = c.mobile ? 2 : multi && weeks < 4 ? 6 : 3
  const [capacity, setCapacity] = useState(limit)
  const rows = Math.min(limit, capacity)
  const wheeled = useRef(0)
  useLayoutEffect(() => {
    const fit = () => {
      const height = box.current!.querySelector('.cal-month-items')!.clientHeight
      if (height) setCapacity(Math.max(1, Math.floor((height + 2) / (c.mobile ? 19 : 24))))
    }
    fit()
    addEventListener('resize', fit)
    return () => removeEventListener('resize', fit)
  }, [weeks, c.mobile])
  return (
    <div className="cal-month" ref={box} style={vars({ '--calweeks': weeks })} onWheel={(e) => {
      if (Math.abs(e.deltaY) < 22 || e.ctrlKey || e.metaKey || Date.now() - wheeled.current < 360) return
      wheeled.current = Date.now()
      flip(e.deltaY > 0 ? 1 : -1)
    }}>
      {[...'一二三四五六日'].map((d) => <span key={d}>{'周' + d}</span>)}
      {range(first, weeks * 7).map((d) => {
        const tasks = c.on(d)
        const shown = tasks.slice(0, rows)
        return (
          <div key={d} data-calday={d} onClick={blank(c, d)}
            className={`cal-daycell mcell ${d === c.today ? 'now' : ''} ${weekday(d) % 6 === 0 ? 'hol' : ''} ${!multi && monthNum(d) !== monthNum(c.date) ? 'cal-faded' : ''} ${d === c.today ? 'cal-nowday' : ''} ${hitting(drop, d)}`}>
            <DateHead c={c} day={d} sub={lunar(c, d)} />
            <div className="cal-month-items">
              {shown.map((t, i) => (
                <Block key={eventKey(t)} t={t} c={c}>
                  {i === rows - 1 && tasks.length > rows && (
                    <Btn label="查看当日所有任务" className="cal-extra" onClick={(e) => { e.stopPropagation(); c.go(d, 'day') }}>+{tasks.length - rows}</Btn>
                  )}
                </Block>
              ))}
            </div>
          </div>
        )
      })}
    </div>
  )
})

/** 手机周视图的网格样式。 */
export const GridWeek = memo(function GridWeek({ c, drop }: ViewProps) {
  return (
    <div className="cal-gridweek">
      <section><Mini c={c} month={c.date} kind="week" /></section>
      {range(startOfWeek(c.date), 7).map((d) => (
        <section key={d} data-calday={d} className={`cal-gridday ${hitting(drop, d)}`} onClick={blank(c, d)}>
          <Btn label={d} className={`cal-gridtitle ${d === c.today ? 'cal-gcurrent' : ''}`} onClick={(e) => { e.stopPropagation(); c.go(d, 'day') }}>
            <span>周{weekName(d)} <b>{dayNum(d)}</b></span><small>{lunar(c, d)}</small>
          </Btn>
          <div className="cal-gridtasks">{c.on(d).map((t) => <Block key={eventKey(t)} t={t} c={c} kind="grid" />)}</div>
        </section>
      ))}
    </div>
  )
})

const AgendaRows = ({ c, day }: { c: Cal; day: string }) => (
  <div className="cal-agcontent">
    {c.on(day).map((t) => <div key={eventKey(t)} className="cal-agrow"><span>{c.mobile ? t.start_time ?? '全天' : timeText(t).replace(' - ', '–')}</span><Block t={t} c={c} kind="agenda" />
      {!c.mobile && <small>{t.list_id ? c.lists[t.list_id]?.name : '收集箱'}</small>}</div>)}
    {!c.on(day).length && <AddRow c={c} day={day} />}
  </div>
)
/** 日程默认连续两周。可切换为原有的一个月内非空日期列表。 */
export const Agenda = memo(function Agenda({ c, drop }: ViewProps) {
  const days = c.mode === 'week' ? range(startOfWeek(c.date), 7)
    : c.prefs.sparseAgenda ? range(c.date, 31).filter((d) => d === c.date || c.on(d).length)
    : range(c.date, 14)
  return (
    <div className="cal-agenda-list">
      {days.map((d) => (
        <div key={d} className={`cal-agenda-day ${hitting(drop, d)}`} data-calday={d} onClick={blank(c, d)}>
          <Btn label={d} className={`cal-agdate ${d === c.today ? 'cal-agblue' : ''}`} onClick={(e) => { e.stopPropagation(); c.go(d, 'day') }}>
            <b>{d === c.today ? '今天 · ' : ''}{monthNum(d)}月{dayNum(d)}日</b> 周{weekName(d)} <small>{lunar(c, d)}</small>
          </Btn>
          <IconBtn icon="plus" label={`添加 ${d} 任务`} onClick={(e) => { e.stopPropagation(); c.add({ due_date: d }) }} />
          {!!c.on(d).length && <AgendaRows c={c} day={d} />}
        </div>
      ))}
    </div>
  )
})
/** 手机列表：一周日期条加当日任务。 */
export const DailyList = memo(function DailyList({ c, drop }: ViewProps) {
  const title = dateLabel(c.date, c.today)
  return (
    <>
      <div className="cal-strip">
        {range(startOfWeek(c.date), 7).map((d) => (
          <Btn key={d} label={d} data-calday={d} className={`${d === c.date ? 'cal-currentdate' : d === c.today ? 'cal-todaydate' : ''} ${hitting(drop, d)}`} onClick={() => c.go(d)}>
            <span>{weekName(d)}</span><b>{dayNum(d)}<small>{lunar(c, d)}</small></b>
          </Btn>
        ))}
      </div>
      {c.prefs.dayAxis ? <div className="cal-agenda-list"><AgendaRows c={c} day={c.date} /></div> : (
        <div className="cal-lcards">
          {[false, true].map((done) => {
            const tasks = c.on(c.date).filter((t) => (t.status === 'done') === done)
            if (done && !tasks.length) return null
            return (
              <section key={String(done)}>
                <h3>{done ? '已完成' : title}</h3>
                {tasks.map((t) => (
                  <div key={eventKey(t)} className={`cal-lrow ${done ? 'cal-finished done' : ''} ${c.dragging === t.id ? 'cal-dragging' : ''}`} style={vars({ '--tint': c.tint(t) })} {...pressable(c, t)}>
                    <Check t={t} c={c} size={12} />
                    <div><div>{t.title}</div><small>{title}{t.start_time && `，${timeText(t)}`}</small></div>
                    <span>{t.list_id ? `${c.lists[t.list_id]?.icon ?? ''} ${c.lists[t.list_id]?.name ?? ''}` : '收集箱'}</span>
                  </div>
                ))}
                {!tasks.length && <AddRow c={c} day={c.date} />}
              </section>
            )
          })}
        </div>
      )}
    </>
  )
})

/** 待安排：没有日期的待办，拖到日历即排期。 */
export const Arrange = memo(function Arrange({ c, tasks, by, setBy, close }:
  { c: Cal; tasks: Task[]; by: CalPrefs['pool']; setBy: (by: CalPrefs['pool']) => void; close: () => void }) {
  const names: [string, string][] = by === 'priority'
    ? [['3', '高优先级'], ['2', '中优先级'], ['1', '低优先级'], ['0', '无优先级']]
    : [['', '收集箱'], ...sortedLists(c.lists).map((l): [string, string] => [l.id, l.name])]
  const groups = new Map<string, Task[]>(names.map(([key]) => [key, []]))
  for (const t of tasks) groups.get(by === 'priority' ? String(t.priority) : (t.list_id ?? ''))?.push(t)
  return (
    <div className="cal-schedule">
      <div className="cal-pooltitle">安排任务<IconBtn icon="x" label="关闭安排任务" onClick={close} /></div>
      <div className="cal-seg">
        {([['list', '清单'], ['priority', '优先级']] as const).map(([key, name]) => <Btn key={key} aria-pressed={by === key} className={by === key ? 'cal-on' : ''} onClick={() => setBy(key)}>{name}</Btn>)}
      </div>
      {names.map(([key, name]) => {
        const list = groups.get(key)!
        return list.length > 0 && <div key={key}><p>{name}　{list.length}</p>{list.map((t) => <Block key={eventKey(t)} t={t} c={c} kind="pool" />)}</div>
      })}
      {!tasks.length && <p>暂无未安排的任务</p>}
    </div>
  )
})
export const sortedLists = (lists: Record<string, List>): List[] => Object.values(lists).sort((a, b) => a.sort_order - b.sort_order)
