import { addDays, localNow, planReminders, toInstant } from '@tempolist/domain'
import type { Reminder } from '@tempolist/domain'
import { useEffect, useMemo, useState } from 'react'
import { openQuickAdd } from '../quick/QuickAdd'
import { shell } from '../shell'
import { NotificationAccess, permission } from './NotificationAccess'
import { closeAllPanels, closePanel, navigate, notify, openPanel, select, setPrefs, useApp } from '../store'
import { Choice, Icon, IconButton } from '../ui'

const SEEN = 'tempolist.reminded'
const SEEN_LIMIT = 500
const LATE = 5 * 60_000 // 后台标签页的定时器会被浏览器推迟。迟到超过五分钟视为过期，不补发
const POLL = 60_000 // 电脑休眠时定时器停走，因此至多隔一分钟核对一次

const seenHere = new Set<string>()
/** 登记一次提示。本机其他标签页或本页已提示过时返回 false。 */
function claim(key: string): boolean {
  let seen: string[] = []
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(SEEN) ?? '[]')
    if (Array.isArray(saved)) seen = saved
  } catch { /* 存储被禁用或内容损坏时只按本页记录去重 */ }
  if (seenHere.has(key) || seen.includes(key)) return false
  seenHere.add(key)
  try { localStorage.setItem(SEEN, JSON.stringify([...seen, key].slice(-SEEN_LIMIT))) } catch { /* 同上 */ }
  return true
}
function open(id: string) {
  closeAllPanels()
  select(id)
}
function system(r: Reminder): boolean {
  if (permission() !== 'granted') return false
  try {
    const n = new Notification(r.title, { tag: r.key })
    n.onclick = () => { window.focus(); if (useApp.getState().state.task[r.task_id]) open(r.task_id) }
    return true
  } catch { return false } // Android Chrome 不允许页面直接构造通知
}

let asked = false
/** 有了要提醒的任务才请求系统权限，用户此时知道为什么要问。没有允许就不再追问，可在通知中心开启。 */
async function askOnce() {
  if (asked || !planReminders(useApp.getState().state).length) return
  asked = true
  if ((await shell!.notifyStatus()).permission === 'default') await shell!.requestNotify()
}
/** 随工作区启动，按任务计划安排本机提醒。返回停止函数。安装版由原生层排程，这里只请求权限和响应点击。 */
export function startReminders(): () => void {
  if (shell) {
    void askOnce()
    const stops = [
      useApp.subscribe((s, before) => { if (s.state.task !== before.state.task) void askOnce() }),
      shell.onOpenTask(({ workspace, task_id, priority }) => {
        const { info, state } = useApp.getState()
        if (!task_id) {
          if (priority === null) navigate('tasks', 'today')
          else navigate('quadrants')
          return openQuickAdd(priority === null ? {} : { priority })
        }
        if (info?.key === workspace && state.task[task_id]) open(task_id)
      }),
    ]
    return () => stops.forEach((stop) => stop())
  }
  let plan: Reminder[] = []
  let missed: string[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  const check = () => {
    clearTimeout(timer)
    const now = Date.now()
    const fresh = planReminders(useApp.getState().state, new Date(now - LATE))
    const valid = new Set(fresh.map((r) => r.key))
    // 只提示此前已在计划中且仍有效的，刚改到过去时刻的任务不算到点。
    for (const r of plan) if (Date.parse(r.at) <= now && valid.has(r.key) && claim(r.key) && !system(r)) missed.push(r.title)
    if (missed.length && !document.hidden) {
      notify(`提醒：${missed.join('、')}`)
      missed = []
    }
    plan = fresh.filter((r) => Date.parse(r.at) > now)
    if (plan.length) timer = setTimeout(check, Math.min(Date.parse(plan[0].at) - now, POLL))
  }
  check()
  const release = useApp.subscribe((s, before) => { if (s.state.task !== before.state.task) check() })
  document.addEventListener('visibilitychange', check)
  return () => {
    clearTimeout(timer)
    release()
    document.removeEventListener('visibilitychange', check)
  }
}

export function Reminders({ embedded = false, managePermission }: { embedded?: boolean; managePermission?: () => void }) {
  const state = useApp((s) => s.state)
  const today = useApp((s) => s.today)
  const timezone = useApp((s) => s.timezone)
  const full = useApp((s) => s.prefs.notifyInactiveContent)
  const list = useMemo(() => {
    const end = toInstant(addDays(today, 1), '00:00', timezone).toISOString()
    return planReminders(state, toInstant(today, '00:00', timezone)).filter(r => embedded || r.at < end)
  }, [state, today, timezone, embedded])
  const [now, setNow] = useState(() => new Date().toISOString())
  useEffect(() => {
    const next = list.find(r => r.at > now)
    if (!next) return
    const refresh = () => setNow(new Date().toISOString())
    const timer = setTimeout(refresh, Math.min(POLL, Math.max(1, Date.parse(next.at) - Date.now())))
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [list, now])
  if (embedded) {
    const upcoming = list.filter(r => r.at > now)
    const past = list.filter(r => r.at <= now).reverse()
    const entry = (r: Reminder) => {
      const time = localNow(timezone, new Date(r.at))
      return <button key={r.key} className="st-item" onClick={() => open(r.task_id)}>
        <span className="st-pic"><Icon name="alarmclock" size={17}/></span>
        <span className="st-line">{r.title}<small>{time.day === today ? '今天' : time.day} · {time.time}</small></span>
        <Icon name="chevronright" size={15}/>
      </button>
    }
    return <>
      <NotificationAccess manage={managePermission}/>
      <div className="st-row">
        <div className="st-caption">其他账号的提醒显示任务内容<small>关闭后只显示提醒时间。</small></div>
        <button className="st-switch" role="switch" aria-label="其他账号的提醒显示任务内容" aria-checked={full} onClick={() => setPrefs({ notifyInactiveContent: !full })}/>
      </div>
      <div className="st-section">待提醒 · {upcoming.length}</div>
      {upcoming.length ? upcoming.map(entry) : <div className="st-note"><Icon name="bell" size={16}/>暂无待提醒的任务。</div>}
      {!!past.length && <><div className="st-section">今天已到点</div>{past.map(entry)}</>}
    </>
  }
  return (
    <div className="settings">
      <h2>通知中心<IconButton icon="x" label="关闭" onClick={() => closePanel()} /></h2>
      <NotificationAccess />
      <h3>今天的提醒</h3>
      {list.map((r) => (
        <Choice key={r.key} icon={<Icon name="alarmclock" size={17} />} onClick={() => open(r.task_id)}>
          {r.title}　<small>{localNow(timezone, new Date(r.at)).time}{r.at < now && ' 已过'}</small>
        </Choice>
      ))}
      {!list.length && <p>今天没有待提醒的任务</p>}
      <h3>其他账号</h3>
      <Choice icon={<Icon name="view" size={17} />} on={full} onClick={() => setPrefs({ notifyInactiveContent: !full })}>切换离开的账号，提醒中显示任务内容</Choice>
    </div>
  )
}
/** 通知中心：今日提醒、权限状态与限制说明。 */
export function openReminders(): void {
  openPanel(<Reminders />)
}
