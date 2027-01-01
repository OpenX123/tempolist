import { completeTask, isActive, reopenTask, successorId, updateTask } from '@tempolist/domain'
import type { Task } from '@tempolist/domain'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { create } from 'zustand'
import { openSettings } from '../settings/Settings'
import { openTags } from '../tasks/Sidebar'
import { openSearch } from '../tasks/Search'
import { openListForm } from '../tasks/menus'
import type { IconName } from '../icons'
import { scheduleLabel } from '../quick/format'
import { openQuickAdd } from '../quick/QuickAdd'
import { editDate } from '../tasks/actions'
import { openPanel, run, select, setPrefs, useApp } from '../store'
import { Icon, useLayer, useMobile } from '../ui'
import { useDrag } from './drag'
import type { Drop } from './drag'
import './extra.css'
import { byTime, calDefaults, dayNum, indexByDay, monthNum, previewOnDay, shiftDate, timeText, yearOf } from './model'
import type { CalPrefs, CalendarTask, Mode } from './model'
import { Agenda, Arrange, Btn, DailyList, GridWeek, IconBtn, Mini, MonthView, SCROLL_TOP, TimeView, YearView, sortedLists } from './views'
import type { Cal } from './views'

type Menu = '' | 'view' | 'days' | 'weeks' | 'display' | 'style' | 'filter' | 'mini' | 'zone'
const DESKTOP: Mode[] = ['day', 'week', 'month', 'year', 'agenda', 'days', 'weeks']
const MOBILE: Mode[] = ['agenda', 'year', 'month', 'week', 'weeks', 'days', 'day']
const NAMES: Record<Mode, string> = { day: '日', week: '周', month: '月', year: '年', agenda: '日程', days: '多日', weeks: '多周' }
const ICONS: Record<Mode, IconName> = { agenda: 'list', year: 'grid3x3', month: 'calendardays', weeks: 'calendardays', week: 'columns3', days: 'columns3', day: 'rows2' }
const KEYS: Partial<Record<Mode, string>> = { day: 'D/1', week: 'W/2', month: 'M/3', year: 'Y/4', agenda: 'A/5' }
const PRIORITY_TINT = ['#99a2b5', '#507cff', '#f6ad36', '#ef6162']
const INBOX_TINT = '#8d9aaf'

// 侧栏由工作区负责折叠，迷你日历与主视图共用当前日期和筛选状态。
const useSidebarSlot = create<{ target: HTMLDivElement | null }>(() => ({ target: null }))
const connectSidebar = (target: HTMLDivElement | null) => useSidebarSlot.setState({ target })
export function CalendarSidebar() {
  return <div className="cal-side" ref={connectSidebar} />
}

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
  useEffect(() => {
    setPlace(p => p.mode === prefs.mode ? p : { ...p, mode: prefs.mode, picked: '', back: [] })
  }, [prefs.mode])
  const [menu, setMenu] = useState<Menu>('')
  const [compare, setCompare] = useState(false)
  const [height, setHeight] = useState(window.innerHeight)
  const density = useApp(s => s.prefs.density)
  const active = useApp(s => s.selectedId)
  const lastTask = useRef<string | null>(null)
  if (active) lastTask.current = active
  useEffect(() => {
    const resize = () => setHeight(window.innerHeight)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  const scale = density === '紧凑' ? .86 : density === '宽松' ? 1.16 : 1
  const slot = Math.round((mobile ? 76 : Math.min(85, Math.max(60, (height - 159) / 10.5))) * prefs.zoom / 100 * scale)
  const [month, setMonth] = useState('') // 迷你月历翻到的月份，空为跟随当前日期
  const sidebar = useSidebarSlot((s) => s.target)
  const [arrange, setArrange] = useState(false)
  const openPool = () => {
    const pending = Object.values(tasks).filter(t => isActive(t) && !t.due_date)
    const close = openPanel(<section className="plainForm cal-plan">
      <h2>待安排<IconBtn icon="x" label="关闭待安排" onClick={() => close()} /></h2>
      {pending.map(t => <button key={t.id} onClick={() => { close(); editDate(t) }}>
        <Icon name="calendarplus" size={16}/><span className="thin">{t.title}</span><small>安排日期</small>
      </button>)}
      {!pending.length && <p>暂无任务</p>}
    </section>)
  }
  const poolSize = useMemo(() => Object.values(tasks).filter(t => isActive(t) && !t.due_date).length, [tasks])
  const stage = useRef<HTMLDivElement>(null)
  const scroll = useRef(SCROLL_TOP)

  const mode: Mode = !place.mode ? (mobile ? 'days' : 'week') : place.mode
  const { date } = place
  const span = prefs.span
  const patch = (p: Partial<CalPrefs>) => setPrefs({ calendar: { ...useApp.getState().prefs.calendar, ...p } })

  const index = useMemo(() => indexByDay(tasks), [tasks])
  const repeating = useMemo(() => prefs.future ? Object.values(tasks).filter(t =>
    t.repeat && t.due_date && isActive(t) && !tasks[successorId(t.id)]
  ) : [], [tasks, prefs.future])
  const { listed, on, doneOn } = useMemo(() => {
    const hidden = new Set(prefs.hidden)
    const listed = (t: Task) => !hidden.has(t.list_id ?? 'inbox')
    const days = new Map<string, CalendarTask[]>()
    return {
      listed,
      on(day: string) {
        let list = days.get(day)
        if (!list) {
          list = (index.get(day) ?? []).filter((t) => listed(t) && (prefs.done || t.status !== 'done'))
          for (const t of repeating) {
            const preview = listed(t) && previewOnDay(t, day)
            if (!preview) continue
            list.push(preview)
            if (t.end_date && preview.due_date === day) {
              // 夜间重复任务同一天可同时有前一晚的续段和当晚的开始段。
              const carry = previewOnDay(t, day, true)
              if (carry) list.push(carry)
            }
          }
          // 只保留最近几页，避免连续翻页累积重复预览。
          if (days.size >= 128) days.clear()
          days.set(day, list.sort(byTime))
        }
        return list
      },
      doneOn: (day: string) => (index.get(day) ?? []).filter((t) => t.status === 'done' && listed(t)).length,
    }
  }, [index, prefs.hidden, prefs.done, repeating])
  const pool = useMemo(
    () => (arrange ? Object.values(tasks).filter((t) => isActive(t) && !t.due_date && listed(t)).sort((a, b) => a.sort_order - b.sort_order) : []),
    [arrange, tasks, listed])

  const show = (next: Mode) => {
    setPlace((p) => ({ ...p, mode: next, picked: '', back: [] }))
    patch({ mode: next })
    setMenu('')
  }
  const flip = (n: number) => {
    setPlace((p) => ({ ...p, date: shiftDate(mode, p.date, mode === 'weeks' ? n * prefs.weeks : n, span, mobile) }))
    setMonth('')
    setMenu('')
  }
  const goToday = () => {
    setPlace((p) => ({ ...p, date: today }))
    setMonth('')
    setMenu('')
    scroll.current = SCROLL_TOP
    stage.current?.querySelector('.cal-scroll')?.scrollTo?.({ top: SCROLL_TOP * slot })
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
    prefs, slot, zone: () => setMenu('zone'), mode, date, picked: place.picked, today, timezone, mobile, lists, on, doneOn, dragging, selected: active ?? selected,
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
  }), [prefs, mode, date, place.picked, today, timezone, mobile, lists, on, doneOn, dragging, selected, active, slot])

  const goBack = () => setPlace((p) => {
    const [m, d] = p.back.at(-1)!
    return { ...p, mode: m, date: d, back: p.back.slice(0, -1) }
  })
  useLayer(mobile && place.back.length > 0, goBack)
  useLayer(arrange, () => setArrange(false))
  useLayer(!!menu, () => setMenu(''))
  useLayer(compare, () => setCompare(false))
  const switchLayout = (layout: CalPrefs['layout']) => {
    patch({ layout })
    if (layout === 'C') select(null)
    else {
      useApp.setState({ folded: false })
      if (!active && lastTask.current && tasks[lastTask.current]) select(lastTask.current)
    }
  }
  useEffect(() => {
    if (mobile) return
    const press = (e: KeyboardEvent) => {
      const { panels, selectedId, toast } = useApp.getState()
      if (e.defaultPrevented || e.isComposing || panels.length || (e.target as Element).closest?.('input,textarea,select,[contenteditable]')) return
      const key = e.key.toLowerCase()
      if (e.altKey && (key === 'p' || e.code === 'KeyP')) {
        setMenu('')
        setCompare(!compare)
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && key === 'z' && toast?.undo) {
        useApp.setState({ toast: null })
        toast.undo()
      } else {
        if (e.ctrlKey || e.metaKey || e.altKey || selectedId || menu || arrange || drag) return
        const next = DESKTOP.find((m) => KEYS[m]?.toLowerCase().split('/').includes(key))
        if (next) show(next)
        else if (key === 't') goToday()
        else if (key === 'arrowleft' || key === 'arrowright') flip(key === 'arrowleft' ? -1 : 1)
        else return
      }
      e.preventDefault()
    }
    document.addEventListener('keydown', press)
    return () => document.removeEventListener('keydown', press)
  }, [mobile, menu, compare, arrange, drag, mode, span, prefs.weeks, today, slot])

  const tick = (yes: boolean) => <span className="cal-check">{yes && <Icon name="check" size={16} />}</span>
  const back = (to: Menu, title: string) => <Btn className="cal-menu-title" onClick={() => setMenu(to)}><Icon name="chevronleft" size={16} />{title}</Btn>
  const option = (key: string, yes: boolean, text: ReactNode, act: () => void) => <Btn key={key} aria-pressed={yes} onClick={act}>{menu === 'display' ? <Icon name={yes ? 'squarecheck' : 'circle'} size={16} /> : tick(yes)}{text}</Btn>
  const toggle = (key: 'done' | 'lunar' | 'checkbox' | 'heat' | 'future' | 'holiday' | 'phoneList' | 'sparseAgenda', text: string) => option(key, prefs[key], text, () => patch({ [key]: !prefs[key] }))

  const adjust = (key: 'span' | 'weeks' | 'zoom', label: string, unit: string, min: number, max: number, step = 1) => (
    <div className="cal-adjust"><span>{label}</span>
      <IconBtn icon="chevronleft" label={'减少' + label} disabled={prefs[key] <= min} size={13}
        onClick={() => patch({ [key]: Math.max(min, prefs[key] - step) })}/>
      <output>{prefs[key]}{unit}</output>
      <IconBtn icon="chevronright" label={'增加' + label} disabled={prefs[key] >= max} size={13}
        onClick={() => patch({ [key]: Math.min(max, prefs[key] + step) })}/>
    </div>
  )
  const sources = [{ id: 'inbox', name: '收集箱', icon: '' }, ...sortedLists(lists)]
  const everything = !sources.some((l) => prefs.hidden.includes(l.id))
  const showAll = () => patch({ hidden: [] })
  const showList = (id: string) => patch({ hidden: prefs.hidden.includes(id) ? prefs.hidden.filter((x) => x !== id) : [...prefs.hidden, id] })

  const nameOf = (m: Mode) => (mobile ? { ...NAMES, agenda: '列表', days: `${prefs.span} 日` }[m] : NAMES[m])
  const menus: Record<Exclude<Menu, ''>, () => ReactNode> = {
    view: () => <>{(mobile ? MOBILE : DESKTOP).map((m) => {
      const sub = !mobile && (m === 'days' || m === 'weeks') ? m : null
      return (
        <Btn key={m} aria-pressed={m === mode} onClick={() => (sub ? setMenu(sub) : show(m))}>
          {tick(m === mode)}{mobile && <Icon name={ICONS[m]} size={17} />}{nameOf(m)}
          {!mobile && <small>{m === 'days' ? `${prefs.span} 日` : m === 'weeks' ? `${prefs.weeks} 周` : KEYS[m]}</small>}
        </Btn>
      )
    })}<Btn onClick={() => setMenu('display')}><Icon name="slidershorizontal" size={16} />显示设置</Btn></>,
    zone: () => <><div className="cal-menu-sub">当前显示时区</div>
      <Btn onClick={() => { setMenu(''); openSettings() }}><Icon name="clock" size={16} />{timezone}</Btn></>,
    days: () => <>{back('view', '多日')}{[2, 3, 4, 5, 6, 7].map((n) => option(`${n}`, n === prefs.span, `${n} 日`, () => { show('days'); patch({ span: n }) }))}</>,
    weeks: () => <>{back('view', '多周')}{[2, 3, 4, 5, 6].map((n) => option(`${n}`, n === prefs.weeks, `${n} 周`, () => { show('weeks'); patch({ weeks: n }) }))}</>,
    display: () => <>
      <div className="cal-menu-sub">日历显示</div>
      {mobile && mode === 'week' && toggle('phoneList', '按天列出本周安排')}
      {!mobile && mode === 'agenda' && toggle('sparseAgenda', '仅列出有任务的日期')}
      {toggle('lunar', '显示农历')}{toggle('holiday', '显示节日')}{toggle('checkbox', '任务勾选框')}
      {toggle('done', '显示已完成')}{toggle('future', '未来重复安排')}
      {option('priority', prefs.color === 'priority', '按优先级', () => patch({ color: prefs.color === 'list' ? 'priority' : 'list' }))}
      {toggle('heat', '年视图热力图')}
      {adjust('span', '多日视图', ' 天', 2, 7)}
      {adjust('weeks', '多周视图', ' 周', 2, 6)}
      {adjust('zoom', '时间轴', '%', 65, 170, 15)}
      <Btn onClick={() => { setMenu(''); setCompare(true) }}><Icon name="columns3" size={16} />比较布局{!mobile && <small>⌥ P</small>}</Btn>
      <Btn onClick={() => setMenu('filter')}><Icon name="listfilter" size={17} />显示范围</Btn>
      <Btn aria-pressed={arrange} onClick={() => { setArrange(!arrange); setMenu('') }}><Icon name="calendarclock" size={17} />安排任务{tick(arrange)}</Btn>
      <Btn onClick={() => setMenu('style')}><Icon name="slidershorizontal" size={16} />样式</Btn>
      <Btn onClick={() => { setPrefs({ theme: document.documentElement.dataset.dark === 'yes' ? 'light' : 'dark' }); setMenu('') }}>
        <Icon name="moon" size={16} />切换明暗模式</Btn>
      <Btn onClick={() => { setMenu(''); openSettings() }}><Icon name="paintroller" size={16} />外观与设置</Btn>
    </>,
    style: () => <>
      {back('display', '样式')}
      {[false, true].map((classic) => option(String(classic), prefs.classic === classic, classic ? '经典' : '现代', () => patch({ classic })))}
      {toggle('checkbox', '任务完成框')}{toggle('heat', '年视图热力图')}
    </>,
    filter: () => <>{back('display', '显示范围')}
      {mobile && <Btn className="cal-unscheduled" onClick={() => { setMenu(''); openPool() }}><Icon name="inbox" size={16}/>待安排</Btn>}
      {option('all', everything, '所有', showAll)}
      {sources.map((l) => option(l.id, !prefs.hidden.includes(l.id), l.name, () => showList(l.id)))}
      <Btn onClick={() => { setMenu(''); openListForm() }}><Icon name="plus" size={16} />新建清单</Btn>
      <Btn onClick={() => { setMenu(''); openTags() }}><Icon name="listfilter" size={16} />筛选与标签</Btn>
    </>,
    mini: () => <Mini c={c} month={month || date} nav={setMonth} />,
  }
  const style = mode === 'week' ? <IconBtn icon={prefs.weekGrid ? 'columns3' : 'layoutgrid'} label="切换周视图样式" size={19} onClick={() => patch({ weekGrid: !prefs.weekGrid, phoneList: false })} />
    : mode === 'agenda' ? <IconBtn icon={prefs.dayAxis ? 'list' : 'listtree'} label="切换列表时间轴" size={19} onClick={() => patch({ dayAxis: !prefs.dayAxis })} /> : null
  const year = `${yearOf(date)}年`
  const title = mode === 'year' ? year : `${year}${monthNum(date)}月${!mobile && mode === 'day' ? `${dayNum(date)}日` : ''}`
  const display = <IconBtn icon="slidershorizontal" label="显示设置" size={17} aria-expanded={menu === 'display'} onClick={() => setMenu('display')} />
  const add = () => openQuickAdd({ due_date: date })

  return (
    <div ref={stage} className={`cal-stage cal-layout-${prefs.layout} ${mobile ? 'cal-phone' : ''} ${prefs.classic ? 'cal-classic' : ''}`}
      onContextMenu={(e) => (e.target as Element).closest('.cal-col') && e.preventDefault()} {...handlers}>
      {sidebar && !mobile && createPortal(<>
        <Mini c={c} month={month || date} nav={setMonth} />
        <div className="cal-filter-title">我的清单<Btn className="cal-filterall" aria-pressed={everything} onClick={showAll}>所有</Btn><IconBtn label="新建清单" icon="plus" size={16} onClick={() => openListForm()} /></div>
        {sources.map((l) => <Btn key={l.id} className="cal-filterone" aria-pressed={!prefs.hidden.includes(l.id)} onClick={() => showList(l.id)}>
          <span className="cal-tint" style={{ color: lists[l.id]?.color || INBOX_TINT }}><Icon name="check" size={12} /></span>
          <span className="cal-source">{l.name}</span>
        </Btn>)}
        <Btn className="cal-filterone cal-unscheduled" aria-haspopup="dialog" onClick={openPool}>
          <Icon name="inbox" size={16} />待安排{!!poolSize && <small style={{ marginLeft: 'auto' }}>{poolSize}</small>}
        </Btn>
        <Btn className="cal-filterone" onClick={openTags}><Icon name="listfilter" size={16} />筛选与标签</Btn>
      </>, sidebar)}
      <div className="cal-body">
        <div className="cal-top caltop">
          {!mobile && prefs.layout === 'C' && <IconBtn icon="panelleftopen" label="展开侧栏" onClick={() => switchLayout('A')}/>}
          {mobile && (place.back.length ? <IconBtn icon="chevronleft" label="返回上一视图" onClick={goBack} />
            : <IconBtn icon="menu" label="展开侧栏" onClick={() => setMenu('filter')} />)}
          <Btn label="选择日期" className="cal-headtitle period" onClick={() => { setMonth(''); setMenu('mini') }}>{title}</Btn>
          <div className="cal-nav">
            <Btn className="todaybtn" onClick={goToday}>今天</Btn>
            <IconBtn icon="chevronleft" label="上一页" size={16} onClick={() => flip(-1)} />
            <IconBtn icon="chevronright" label="下一页" size={16} onClick={() => flip(1)} />
          </div>
          <div className="cal-toolbar">
            {mobile ? style : <IconBtn icon="search" label="搜索任务" size={17} onClick={() => openSearch()} />}
            <Btn label="切换视图" className="cal-mode modep" aria-expanded={menu === 'view'} onClick={() => setMenu('view')}>
              {!mobile && <Icon name={ICONS[mode]} size={16} />}
              {mode === 'days' ? `${prefs.span} 日` : mode === 'weeks' ? `${prefs.weeks} 周` : NAMES[mode]}<Icon name="chevrondown" size={13} />
            </Btn>
            {display}
            <Btn label="添加任务" className="cal-primary primary" onClick={add}><Icon name="plus" size={16} /><span>新建</span></Btn>
          </div>
          {menu && <>
            <div className="cal-away" onClick={() => setMenu('')} />
            <div className={`cal-pop cal-pop-${menu} ${menu === 'mini' ? 'cal-mini-pop' : menu === 'view' || menu === 'days' || menu === 'weeks' ? 'cal-views' : ''}`}>{menus[menu]()}</div>
          </>}
        </div>
        {mode === 'year' ? <YearView c={c} />
          : mode === 'month' || mode === 'weeks' ? <MonthView c={c} drop={drop} flip={flip} />
          : mode === 'agenda' ? (mobile ? <DailyList c={c} drop={drop} /> : <Agenda c={c} drop={drop} />)
          : mode === 'week' && mobile && prefs.phoneList ? <Agenda c={c} drop={drop} />
          : mode === 'week' && mobile && prefs.weekGrid ? <GridWeek c={c} drop={drop} />
          : <TimeView c={c} drop={drop} scroll={scroll} />}
      </div>
      {compare && <div className="cal-compare" role="group" aria-label="比较布局">
        {(['A','B','C'] as const).map((k, i) => <Btn key={k} aria-pressed={prefs.layout === k} onClick={() => switchLayout(k)}>
          {k} · {['三栏','浮层','专注'][i]}</Btn>)}
        <IconBtn icon="x" size={15} label="隐藏对比栏" onClick={() => setCompare(false)}/>
      </div>}
      {arrange && <Arrange c={c} tasks={pool} by={prefs.pool} setBy={(by) => patch({ pool: by })} close={() => setArrange(false)} />}
      {drag && (
        <div className="cal-ghost" style={{ left: drag.x, top: drag.y }}>
          {drag.task?.title ?? '添加任务'}　{drop && <span>{drop.due_date.slice(5)}{drop.end_date && ` 至 ${drop.end_date.slice(5)}`}{drop.start_time !== undefined && ` ${timeText(drop)}`}</span>}
        </div>
      )}
    </div>
  )
}
