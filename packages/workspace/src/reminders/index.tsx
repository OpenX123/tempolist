import { addDays, localNow, planReminders, toInstant } from '@tempolist/domain'
import type { Reminder } from '@tempolist/domain'
import { useEffect, useMemo, useState } from 'react'
import { openQuickAdd } from '../quick/QuickAdd'
import { shell } from '../shell'
import type { NotifyStatus } from '../shell'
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
const permission = (): NotificationPermission | 'unsupported' => (typeof Notification === 'undefined' ? 'unsupported' : Notification.permission)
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

const PERMISSION = {
  granted: '浏览器通知已开启。',
  default: '浏览器通知未开启，到点时只在页面内提示。',
  denied: '浏览器已拒绝通知，到点时只在页面内提示。可在浏览器的网站设置中改为允许。',
  unsupported: '当前浏览器或连接方式不支持通知，到点时只在页面内提示。通过 HTTPS 访问后可用。',
}
/** 网页中的通知权限和限制。 */
function Browser() {
  const [status, setStatus] = useState(permission)
  return (
    <>
      <h3>浏览器通知</h3>
      <p>{PERMISSION[status]}</p>
      {status === 'default' && (
        <Choice icon={<Icon name="bell" size={17} />} onClick={() => void Notification.requestPermission().then(setStatus)}>开启浏览器通知</Choice>
      )}
      <p>网页关闭后不能保证提醒送达。页面在后台或电脑休眠时，提醒可能延迟，超过五分钟的不再补发。</p>
    </>
  )
}
const SYSTEM = { granted: '系统通知已开启。', default: '系统通知未开启，到点时收不到提醒。', denied: '系统已拒绝通知，到点时收不到提醒。提醒规则仍会保留。' }
/** 安装版的通知权限和限制。从系统设置回来时重新读取。 */
function System() {
  const [status, setStatus] = useState<NotifyStatus>()
  useEffect(() => {
    const read = () => { if (!document.hidden) void shell!.notifyStatus().then(setStatus) }
    read()
    document.addEventListener('visibilitychange', read)
    window.addEventListener('focus', read)
    return () => {
      document.removeEventListener('visibilitychange', read)
      window.removeEventListener('focus', read)
    }
  }, [])
  if (!status) return null
  return (
    <>
      <h3>系统通知</h3>
      <p>{SYSTEM[status.permission]}</p>
      {status.permission === 'default' && <Choice icon={<Icon name="bell" size={17} />} onClick={() => void shell!.requestNotify().then(setStatus)}>开启系统通知</Choice>}
      {status.permission === 'denied' && <Choice icon={<Icon name="settings" size={17} />} onClick={() => void shell!.openSystemSettings('notify')}>打开系统通知设置</Choice>}
      {!status.exact && <>
        <p>没有精确提醒权限，提醒可能延后。</p>
        <Choice icon={<Icon name="alarmclock" size={17} />} onClick={() => void shell!.openSystemSettings('exact')}>允许精确提醒</Choice>
      </>}
      <p>{shell!.limits}</p>
    </>
  )
}
function Reminders() {
  const state = useApp((s) => s.state)
  const today = useApp((s) => s.today)
  const timezone = useApp((s) => s.timezone)
  const full = useApp((s) => s.prefs.notifyInactiveContent)
  const list = useMemo(() => {
    const end = toInstant(addDays(today, 1), '00:00', timezone).toISOString()
    return planReminders(state, toInstant(today, '00:00', timezone)).filter((r) => r.at < end)
  }, [state, today, timezone])
  const now = new Date().toISOString()
  return (
    <div className="settings">
      <h2>通知中心<IconButton icon="x" label="关闭" onClick={() => closePanel()} /></h2>
      <h3>今天的提醒</h3>
      {list.map((r) => (
        <Choice key={r.key} icon={<Icon name="alarmclock" size={17} />} onClick={() => open(r.task_id)}>
          {r.title}　<small>{localNow(timezone, new Date(r.at)).time}{r.at < now && ' 已过'}</small>
        </Choice>
      ))}
      {!list.length && <p>今天没有待提醒的任务</p>}
      {shell ? <System /> : <Browser />}
      <h3>其他账号</h3>
      <Choice icon={<Icon name="view" size={17} />} on={full} onClick={() => setPrefs({ notifyInactiveContent: !full })}>切换离开的账号，提醒中显示任务内容</Choice>
    </div>
  )
}
/** 通知中心：今日提醒、权限状态与限制说明。 */
export function openReminders(): void {
  openPanel(<Reminders />)
}
