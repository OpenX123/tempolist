import { TryBar } from './settings/TryBar'
import { useTheme } from './settings/theme'
import { Sidebar } from './tasks/Sidebar'
import { openSearch } from './tasks/Search'
import logo from './sprout.svg'
import { Suspense, lazy, useEffect } from 'react'
import { AccountGate, openAccounts } from './account'
import { SecurityNotice } from './account/SecurityEvents'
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

const CalendarSidebar = lazy(() => import('./calendar/Calendar').then(m=>({default:m.CalendarSidebar})))
function ModuleButton({ name, title }: { name: ModuleName; title: string }) {
  const on = useApp(s=>s.module===name)
  return <button className={`mod ${on?'on':''}`} title={title} aria-label={title} aria-current={on?'page':undefined} onClick={()=>navigate(name)}>
    <Icon name={name==='tasks'?'squarecheckbig':name==='calendar'?'calendardays':'grid2x2'} size={17}/>{title}
  </button>
}
function Rail() {
  const {module,info,folded}=useApp()
  const name=info?.user?.name||info?.user?.email||'本地工作区'
  if(folded)return <nav className="compactNav" aria-label="模块">
    <IconButton icon="panelleftopen" label="展开侧栏" onClick={()=>useApp.setState({folded:false})}/>
    {MODULES.map(([n,t])=><ModuleButton key={n} name={n} title={t}/>)}<SyncButton/>
    <IconButton icon="settings" label="设置" onClick={()=>openSettings()}/></nav>
  return <aside className="deskNav">
    <header><img src={logo} alt="" width="29" height="29"/><b>时序清单</b>
      <IconButton icon="panelleftclose" label="收起侧栏" onClick={()=>useApp.setState({folded:true})}/></header>
    <div className="navBody"><nav aria-label="模块">
      <button className="mod" onClick={openSearch}><Icon name="search" size={17}/>搜索<kbd>⌘ K</kbd></button>
      {MODULES.map(([n,t])=><ModuleButton key={n} name={n} title={t}/>)}
    </nav>
    {module==='calendar'?<Suspense fallback={null}><CalendarSidebar/></Suspense>:<Sidebar/>}</div>
    <footer><button className="userlink" onClick={()=>openAccounts()} aria-label="账号与工作区"><b>{name[0]}</b><span className="thin">{name}</span></button>
    <SyncButton/><IconButton icon="bell" label="通知中心" size={17} onClick={()=>openReminders()}/>
    <IconButton icon="settings" label="设置" size={17} onClick={()=>openSettings()}/></footer>
  </aside>
}
function TabBar() {
  return (
    <nav className="tabs" aria-label="模块">
      {MODULES.map(([n, t]) => <ModuleButton key={n} name={n} title={t} />)}
      <button className="mod" onClick={()=>openSettings()}><Icon name="ellipsis" size={19}/>更多</button>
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

  // 从目标站点授权返回，接着完成跨站迁移
  useEffect(() => { if (location.hash.startsWith('#/transfer/callback')) openMigration() }, [])
  useShortcuts()
  return (
    <>
      <SecurityNotice open={() => openSettings('security')} />
      <div id="app">
        {!mobile && <Rail />}
        <main id="workspace">
          <Suspense fallback={<div className="skeleton moduleLoading" role="status" aria-label="正在加载"><i/><i/><i/><i/><i/></div>}>
            {loading ? <FirstLoad /> : module === 'tasks' ? <TaskModule /> : module === 'calendar' ? <Calendar /> : <Quadrants />}
          </Suspense>
        </main>
        {mobile && <TabBar />}
        {module !== 'tasks' && <DetailOverlay />}
      </div>
      <TryBar />
      <PanelHost />
      <ToastHost />
    </>
  )
}
export default function App() {
  useTheme()
  return <AccountGate><Workspace /></AccountGate>
}
