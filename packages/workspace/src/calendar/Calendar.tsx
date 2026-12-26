import { completeTask, isActive, reopenTask, updateTask } from '@tempolist/domain'
import type { Task } from '@tempolist/domain'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { IconName } from '../icons'
import { scheduleLabel } from '../quick/format'
import { openQuickAdd } from '../quick/QuickAdd'
import { run, select, setPrefs, useApp } from '../store'
import { Icon, useLayer, useMobile } from '../ui'
import { useDrag } from './drag'
import type { Drop } from './drag'
import './extra.css'
import { byTime, calDefaults, dayNum, indexByDay, monthName, monthNum, shiftDate, timeText, yearOf } from './model'
import type { CalPrefs, Mode } from './model'
import { Agenda, Arrange, Btn, DailyList, GridWeek, IconBtn, Mini, MonthView, SCROLL_TOP, TimeView, YearView, sortedLists } from './views'
import type { Cal } from './views'

type Menu = '' | 'view' | 'days' | 'weeks' | 'more' | 'display' | 'style' | 'filter' | 'mini'
const DESKTOP: Mode[] = ['day', 'week', 'month', 'year', 'agenda', 'days', 'weeks']
const MOBILE: Mode[] = ['agenda', 'year', 'month', 'week', 'days', 'day']
const NAMES: Record<Mode, string> = { day: '日', week: '周', month: '月', year: '年', agenda: '日程', days: '多日', weeks: '多周' }
const ICONS: Record<Mode, IconName> = { agenda: 'list', year: 'grid3x3', month: 'calendardays', weeks: 'calendardays', week: 'columns3', days: 'columns3', day: 'rows2' }
const KEYS: Partial<Record<Mode, string>> = { day: 'D/1', week: 'W/2', month: 'M/3', year: 'Y/4', agenda: 'A/5' }
const PRIORITY_TINT = ['#99a2b5', '#507cff', '#f6ad36', '#ef6162']
const INBOX_TINT = '#8d9aaf'

export default function Calendar() {
  const tasks = useApp((s) => s.state.task)
  const lists = useApp((s) => s.state.list)
  const today = useApp((s) => s.today)
  const timezone = useApp((s) => s.timezone)
  const saved = useApp((s) => s.prefs.calendar) as Partial<CalPrefs>
  const prefs = useMemo(() => ({ ...calDefaults, ...saved }), [saved])
  const mobile = useMobile()
  const [place, setPlace] = useState<{ mode: Mode | null; date: string; picked: string; back: [Mode, string][] }>(
    { mode: prefs.mode, date: today, picked: '', back: [] })
  const [menu, setMenu] = useState<Menu>('')
  const [month, setMonth] = useState('') // 迷你月历翻到的月份，空为跟随当前日期
  const [sidebar, setSidebar] = useState(false)
  const [arrange, setArrange] = useState(false)
  const stage = useRef<HTMLDivElement>(null)
  const scroll = useRef(SCROLL_TOP)

  const mode: Mode = !place.mode ? (mobile ? 'days' : 'week') : mobile && place.mode === 'weeks' ? 'month' : place.mode
  const { date } = place
  const span = mobile ? 3 : prefs.span
  const patch = (p: Partial<CalPrefs>) => setPrefs({ calendar: { ...useApp.getState().prefs.calendar, ...p } })

  const index = useMemo(() => indexByDay(tasks), [tasks])
  const { listed, on, doneOn } = useMemo(() => {
    const hidden = new Set(prefs.hidden)
    const listed = (t: Task) => !hidden.has(t.list_id ?? 'inbox')
    const days = new Map<string, Task[]>()
    return {
      listed,
      on(day: string) {
        let list = days.get(day)
        if (!list) days.set(day, (list = (index.get(day) ?? []).filter((t) => listed(t) && (prefs.done || t.status !== 'done')).sort(byTime)))
        return list
      },
      doneOn: (day: string) => (index.get(day) ?? []).filter((t) => t.status === 'done' && listed(t)).length,
    }
  }, [index, prefs.hidden, prefs.done])
  const pool = useMemo(
    () => (arrange ? Object.values(tasks).filter((t) => isActive(t) && !t.due_date && listed(t)).sort((a, b) => a.sort_order - b.sort_order) : []),
    [arrange, tasks, listed])

  const show = (next: Mode) => {
    setPlace((p) => ({ ...p, mode: next, picked: '', back: [] }))
    patch({ mode: next })
    setMenu('')
  }
  const flip = (n: number) => {
    setPlace((p) => ({ ...p, date: shiftDate(mode, p.date, n, span, mobile) }))
    setMonth('')
    setMenu('')
  }
  const goToday = () => {
    setPlace((p) => ({ ...p, date: today }))
    setMonth('')
    setMenu('')
    scroll.current = SCROLL_TOP
    stage.current?.querySelector('.cal-scroll')?.scrollTo?.({ top: SCROLL_TOP })
  }
  const move = async (t: Task, drop: Drop) => {
    if ((Object.keys(drop) as (keyof Drop)[]).every((k) => drop[k] === t[k])) return
    const retimed = drop.start_time !== undefined && drop.start_time !== t.start_time // 新时刻按当前时区算
    const ok = await run((s) => updateTask(s, t.id, retimed ? { ...drop, timezone } : drop), `已改到 ${scheduleLabel({ ...t, ...drop }, today)}`)
    if (ok && mobile) setArrange(false)
  }
  const { drag, selected, handlers } = useDrag(stage, {
    task: (id) => useApp.getState().state.task[id], move, draw: openQuickAdd, open: select,
    swipe(dx, dy) {
      const vertical = mode === 'month' && Math.abs(dy) > 45 && Math.abs(dy) > Math.abs(dx)
      if (!vertical && !(Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.5)) return false
      flip((vertical ? dy : dx) < 0 ? 1 : -1)
      return true
    },
  })
  const drop = drag?.drop ?? null
  const dragging = drag?.task?.id

  const c = useMemo<Cal>(() => ({
    prefs, mode, date, picked: place.picked, today, timezone, mobile, lists, on, doneOn, dragging, selected,
    tint: (t) => (prefs.color === 'priority' ? PRIORITY_TINT[t.priority] : (t.list_id && lists[t.list_id]?.color) || INBOX_TINT),
    go(day, next, picked) {
      setPlace((p) => ({
        mode: next ?? p.mode, date: day, picked: picked ?? p.picked, back: mobile && next && next !== mode ? [...p.back, [mode, p.date]] : p.back,
      }))
      setMonth('')
      setMenu('')
    },
    open: select,
    toggle: (t) => void run((s) => (t.status === 'done' ? reopenTask : completeTask)(s, t.id), t.status === 'done' ? '已重新开始' : '已完成任务'),
    add: openQuickAdd,
  }), [prefs, mode, date, place.picked, today, timezone, mobile, lists, on, doneOn, dragging, selected])

  const goBack = () => setPlace((p) => {
    const [m, d] = p.back.at(-1)!
    return { ...p, mode: m, date: d, back: p.back.slice(0, -1) }
  })
  useLayer(mobile && place.back.length > 0, goBack)
  useLayer(arrange, () => setArrange(false))
  useLayer(!!menu, () => setMenu(''))
  const keys = useRef(show)
  keys.current = show
  useEffect(() => {
    if (mobile) return
    const press = (e: KeyboardEvent) => {
      const { panels, selectedId } = useApp.getState()
      if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing || panels.length || selectedId || (e.target as Element).closest?.('input,textarea,select,[contenteditable]')) return
      const next = DESKTOP.find((m) => KEYS[m]?.toLowerCase().split('/').includes(e.key.toLowerCase()))
      if (next) keys.current(next)
    }
    document.addEventListener('keydown', press)
    return () => document.removeEventListener('keydown', press)
  }, [mobile])

  const tick = (yes: boolean) => <span className="cal-check">{yes && <Icon name="check" size={16} />}</span>
  const back = (to: Menu, title: string) => <Btn className="cal-menu-title" onClick={() => setMenu(to)}><Icon name="chevronleft" size={16} />{title}</Btn>
  const option = (key: string, yes: boolean, text: ReactNode, act: () => void) => <Btn key={key} aria-pressed={yes} onClick={act}>{tick(yes)}{text}</Btn>
  const toggle = (key: 'done' | 'lunar' | 'checkbox' | 'heat', text: string) => option(key, prefs[key], text, () => patch({ [key]: !prefs[key] }))

  const sources = [{ id: 'inbox', name: '收集箱', icon: '' }, ...sortedLists(lists)]
  const everything = !sources.some((l) => prefs.hidden.includes(l.id))
  const showAll = () => patch({ hidden: [] })
  const showList = (id: string) => patch({ hidden: prefs.hidden.includes(id) ? prefs.hidden.filter((x) => x !== id) : [...prefs.hidden, id] })

  const nameOf = (m: Mode) => (mobile ? { ...NAMES, agenda: '列表', days: '3 日' }[m] : NAMES[m])
  const menus: Record<Exclude<Menu, ''>, () => ReactNode> = {
    view: () => (mobile ? MOBILE : DESKTOP).map((m) => {
      const sub = !mobile && (m === 'days' || m === 'weeks') ? m : null
      return (
        <Btn key={m} aria-pressed={m === mode} onClick={() => (sub ? setMenu(sub) : show(m))}>
          {tick(m === mode)}{mobile && <Icon name={ICONS[m]} size={17} />}{nameOf(m)}
          {!mobile && <small>{m === 'days' ? `${prefs.span} 日` : m === 'weeks' ? `${prefs.weeks} 周` : KEYS[m]}</small>}
        </Btn>
      )
    }),
    days: () => <>{back('view', '多日')}{[2, 3, 4, 5, 6, 7].map((n) => option(`${n}`, n === prefs.span, `${n} 日`, () => { show('days'); patch({ span: n }) }))}</>,
    weeks: () => <>{back('view', '多周')}{[2, 3, 4, 5, 6].map((n) => option(`${n}`, n === prefs.weeks, `${n} 周`, () => { show('weeks'); patch({ weeks: n }) }))}</>,
    more: () => <>
      <Btn onClick={() => setMenu('filter')}><Icon name="listfilter" size={17} />显示范围</Btn>
      <Btn onClick={() => setMenu('display')}><Icon name="settings" size={17} />显示设置</Btn>
      <Btn aria-pressed={arrange} onClick={() => { setArrange(!arrange); setMenu('') }}><Icon name="calendarclock" size={17} />安排任务{tick(arrange)}</Btn>
      <Btn onClick={goToday}><Icon name="calendardays" size={17} />回到今天</Btn>
    </>,
    display: () => <>
      {back('more', '显示设置')}
      <Btn onClick={() => setMenu('style')}><Icon name="slidershorizontal" size={16} />样式</Btn>
      {toggle('done', '显示已完成')}{toggle('lunar', '显示农历')}
      <div className="cal-menu-sub">任务颜色</div>
      {([['list', '按清单'], ['priority', '按优先级']] as const).map(([k, text]) => option(k, prefs.color === k, text, () => patch({ color: k })))}
    </>,
    style: () => <>
      {back('display', '样式')}
      {[false, true].map((classic) => option(String(classic), prefs.classic === classic, classic ? '经典' : '现代', () => patch({ classic })))}
      {toggle('checkbox', '任务完成框')}{toggle('heat', '年视图热力图')}
    </>,
    filter: () => <>{back('more', '显示范围')}{option('all', everything, '所有', showAll)}{sources.map((l) => option(l.id, !prefs.hidden.includes(l.id), l.name, () => showList(l.id)))}</>,
    mini: () => <Mini c={c} month={month || date} nav={setMonth} />,
  }
  const style = mode === 'week' ? <IconBtn icon={prefs.weekGrid ? 'columns3' : 'layoutgrid'} label="切换周视图样式" size={19} onClick={() => patch({ weekGrid: !prefs.weekGrid })} />
    : mode === 'agenda' ? <IconBtn icon={prefs.dayAxis ? 'list' : 'listtree'} label="切换列表时间轴" size={19} onClick={() => patch({ dayAxis: !prefs.dayAxis })} /> : null
  const year = `${yearOf(date)}年`
  const title = mode === 'year' ? year
    : !mobile ? `${year}${monthNum(date)}月${mode === 'day' ? `${dayNum(date)}日` : ''}`
    : mode === 'day' ? `${monthNum(date)}月${dayNum(date)}日`
    : mode === 'agenda' ? <><small>{monthName(date)}</small>{date === today ? '今天' : `${dayNum(date)}日`}</>
    : mode === 'month' ? monthName(date) : `${year}${monthNum(date)}月`
  const more = <IconBtn icon="ellipsis" label="更多选项" size={21} aria-expanded={!!menu} onClick={() => setMenu('more')} />
  const add = () => openQuickAdd({ due_date: date })

  return (
    <div ref={stage} className={`cal-stage ${mobile ? 'cal-phone' : ''} ${prefs.classic ? 'cal-classic' : ''} ${mode === 'year' ? 'cal-yearmode' : ''}`}
      onContextMenu={(e) => (e.target as Element).closest('.cal-col') && e.preventDefault()} {...handlers}>
      {sidebar && !mobile && (
        <div className="cal-side">
          <Mini c={c} month={month || date} nav={setMonth} />
          <Btn className="cal-filterall" aria-pressed={everything} onClick={showAll}>所有{tick(everything)}</Btn>
          <div className="cal-menu-sub">清单</div>
          {sources.map((l) => <Btn key={l.id} className="cal-filterone" aria-pressed={!prefs.hidden.includes(l.id)} onClick={() => showList(l.id)}>{l.icon} {l.name}{tick(!prefs.hidden.includes(l.id))}</Btn>)}
        </div>
      )}
      <div className="cal-body">
        <div className="cal-top">
          {!mobile ? <IconBtn icon="panelleft" label="日历侧栏" size={20} aria-pressed={sidebar} onClick={() => setSidebar(!sidebar)} />
            : place.back.length ? <IconBtn icon="chevronleft" label="返回上一视图" className="cal-round" onClick={goBack} />
            : <IconBtn icon={ICONS[mode]} label="切换视图" className="cal-round" onClick={() => setMenu('view')} />}
          <Btn label="选择日期" className="cal-headtitle" onClick={() => { setMonth(''); setMenu('mini') }}>{title}</Btn>
          {mobile ? <div className="cal-m-action">{date !== today && <Btn label="今天" onClick={goToday}>今</Btn>}{style}{more}</div> : (
            <div className="cal-toolbar">
              <IconBtn icon="plus" label="添加任务" className="cal-rim" onClick={add} />
              <Btn label="切换视图" className="cal-rim cal-mode" aria-expanded={!!menu} onClick={() => setMenu('view')}>
                {mode === 'days' ? `${prefs.span} 日` : mode === 'weeks' ? `${prefs.weeks} 周` : NAMES[mode]}<Icon name="chevrondown" size={13} />
              </Btn>
              <div className="cal-rim cal-nav">
                <IconBtn icon="chevronleft" label="上一页" size={15} onClick={() => flip(-1)} />
                <Btn onClick={goToday}>今天</Btn>
                <IconBtn icon="chevronright" label="下一页" size={15} onClick={() => flip(1)} />
              </div>
              {more}
            </div>
          )}
          {menu && <>
            <div className="cal-away" onClick={() => setMenu('')} />
            <div className={`cal-pop ${menu === 'mini' ? 'cal-mini-pop' : menu === 'view' || menu === 'days' || menu === 'weeks' ? 'cal-views' : ''}`}>{menus[menu]()}</div>
          </>}
        </div>
        {mode === 'year' ? <YearView c={c} />
          : mode === 'month' || mode === 'weeks' ? <MonthView c={c} drop={drop} flip={flip} />
          : mode === 'agenda' ? (mobile ? <DailyList c={c} drop={drop} /> : <Agenda c={c} drop={drop} />)
          : mode === 'week' && mobile && prefs.weekGrid ? <GridWeek c={c} drop={drop} />
          : <TimeView c={c} drop={drop} scroll={scroll} />}
        {mobile && <IconBtn icon="plus" label="添加任务" className="cal-fab" size={28} onClick={add} />}
      </div>
      {arrange && <Arrange c={c} tasks={pool} by={prefs.pool} setBy={(by) => patch({ pool: by })} close={() => setArrange(false)} />}
      {drag && (
        <div className="cal-ghost" style={{ left: drag.x, top: drag.y }}>
          {drag.task?.title ?? '添加任务'}　{drop && <span>{drop.due_date.slice(5)}{drop.start_time !== undefined && ` ${timeText(drop)}`}</span>}
        </div>
      )}
    </div>
  )
}
