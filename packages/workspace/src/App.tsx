import { Suspense, lazy, useEffect } from 'react'
import { AccountGate, openAccounts } from './account'
import { refreshTimezone } from './account/session'
import { openReminders, startReminders } from './reminders'
import { openSettings } from './settings/Settings'
import { navigate, refreshClock, select, useApp } from './store'
import type { ModuleName } from './store'
import { FirstLoad, SyncButton, startSync } from './sync'
import { Detail } from './tasks/Detail'
import { useShortcuts } from './tasks/shortcuts'
import TaskModule from './tasks/TaskModule'
import { openMigration } from './transfer'
import { Icon, IconButton, PanelHost, ToastHost, useLayer, useMobile } from './ui'

const Calendar = lazy(() => import('./calendar/Calendar'))
const Quadrants = lazy(() => import('./quadrants/Quadrants'))

const MODULES: [ModuleName, string][] = [['tasks', '任务'], ['calendar', '日历'], ['quadrants', '四象限']]

function ModuleButton({ name, title }: { name: ModuleName; title: string }) {
  const on = useApp((s) => s.module === name)
  const day = useApp((s) => Number(s.today.slice(8)))
  return (
    <button className={`mod ${on ? 'on' : ''}`} title={title} aria-label={title} aria-current={on ? 'page' : undefined} onClick={() => navigate(name)}>
      {name === 'tasks' ? <span className="tasksIcon"><Icon name="check" size={15} /></span>
        : name === 'calendar' ? <span className="calIcon">{day}</span> : <Icon name="grid2x2" size={22} />}
    </button>
  )
}
function Rail() {
  return (
    <nav className="rail" aria-label="模块">
      <button className="ava" onClick={() => openAccounts()} title="账号与工作区" aria-label="账号与工作区"><Icon name="inbox" /></button>
      {MODULES.map(([n, t]) => <ModuleButton key={n} name={n} title={t} />)}
      <div style={{ flex: 1 }} />
      <SyncButton />
      <IconButton icon="bell" label="通知中心" size={21} onClick={() => openReminders()} />
      <IconButton icon="settings" label="设置" size={21} onClick={() => openSettings()} />
    </nav>
  )
}
function TabBar() {
  return (
    <nav className="tabs" aria-label="模块">
      {MODULES.map(([n, t]) => <ModuleButton key={n} name={n} title={t} />)}
      <IconButton icon="ellipsis" label="更多" size={24} onClick={() => openSettings()} />
    </nav>
  )
}

function useWorkspaceRuntime() {
  const repo = useApp((s) => s.repo)
  useEffect(() => {
    if (!repo) return
    const stops = [startSync(repo), startReminders()]
    void refreshTimezone()
    const timer = setInterval(refreshClock, 30_000)
    const shown = () => {
      refreshClock()
      if (!document.hidden) void refreshTimezone()
    }
    document.addEventListener('visibilitychange', shown)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', shown)
      stops.forEach((stop) => stop())
    }
  }, [repo])
}
function useTheme() {
  const { theme, accent, fabLeft } = useApp((s) => s.prefs)
  useEffect(() => {
    const dark = matchMedia('(prefers-color-scheme:dark)')
    const paint = () => {
      document.documentElement.dataset.dark = theme === 'dark' || (theme === 'system' && dark.matches) ? 'yes' : 'no'
      document.documentElement.style.setProperty('--blue', accent)
      document.body.classList.toggle('leftplus', fabLeft)
    }
    paint()
    dark.addEventListener('change', paint)
    return () => dark.removeEventListener('change', paint)
  }, [theme, accent, fabLeft])
}

/** 日历、四象限和窄窗中的详情以浮层显示。宽屏任务列表由 TaskModule 自己放在右栏。 */
function DetailOverlay() {
  const id = useApp((s) => s.selectedId)
  const exists = useApp((s) => !!s.selectedId && !!s.state.task[s.selectedId])
  useLayer(exists, () => select(null))
  if (!id || !exists) return null
  return <div className="detailsOverlay" onMouseDown={(e) => e.target === e.currentTarget && select(null)}><Detail key={id} taskId={id} /></div>
}

export function Workspace() {
  const module = useApp((s) => s.module)
  const loading = useApp((s) => s.sync.loading)
  const mobile = useMobile()
  useWorkspaceRuntime()
  useTheme()
  // 从目标站点授权返回，接着完成跨站迁移
  useEffect(() => { if (location.hash.startsWith('#/transfer/callback')) openMigration() }, [])
  useShortcuts()
  return (
    <>
      <div id="app">
        {!mobile && <Rail />}
        <main id="workspace">
          <Suspense fallback={<div className="empt">正在加载…</div>}>
            {loading ? <FirstLoad /> : module === 'tasks' ? <TaskModule /> : module === 'calendar' ? <Calendar /> : <Quadrants />}
          </Suspense>
        </main>
        {mobile && <TabBar />}
        {module !== 'tasks' && <DetailOverlay />}
      </div>
      <PanelHost />
      <ToastHost />
    </>
  )
}
export default function App() {
  return <AccountGate><Workspace /></AccountGate>
}
