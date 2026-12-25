import { useEffect, useRef, useState } from 'react'
import { request, setSession, useSession } from './api'
import type { Session } from './api'
import { icons } from './icons'
import { ROLES } from './labels'
import { Login } from './Login'
import { Audit, Calls, Grants, Invites } from './pages/lists'
import { Home, Params, Roles, Strategy, Tools } from './pages/site'
import { Users } from './pages/Users'
import { Btn, Icon, IconBtn, Modal, Notice } from './ui'

const PAGES = {
  home: ['首页', 'house', Home], users: ['用户管理', 'users', Users], invites: ['邀请管理', 'userplus', Invites],
  roles: ['角色管理', 'shieldcheck', Roles], params: ['参数设置', 'settings2', Params], strategy: ['接入策略', 'sliders', Strategy],
  tools: ['MCP 工具', 'blocks', Tools], grants: ['授权与令牌', 'key', Grants], calls: ['调用日志', 'activity', Calls],
  audit: ['操作日志', 'fileclock', Audit],
} satisfies Record<string, [string, keyof typeof icons, (p: { initial: Record<string, string> }) => React.ReactNode]>
type View = keyof typeof PAGES
const GROUPS: [string, keyof typeof icons, View[]][] = [
  ['系统管理', 'settings', ['users', 'invites', 'roles', 'params']],
  ['AI 接入', 'plug', ['strategy', 'tools', 'grants', 'calls']],
  ['日志管理', 'notebooktext', ['audit']],
]

const readHash = () => {
  const [view, query] = location.hash.slice(1).split('?')
  return { view: (Object.hasOwn(PAGES, view) ? view : 'home') as View, query: query ?? '' }
}

export function App() {
  const session = useSession()
  return <>{session ? <Shell session={session} /> : <Login />}<Notice /></>
}

function Shell({ session }: { session: Session }) {
  const [route, setRoute] = useState(readHash)
  const [tabs, setTabs] = useState<View[]>(() => [...new Set<View>(['home', route.view])])
  const [folded, setFolded] = useState(false)
  const [closed, setClosed] = useState<string[]>([])
  const [profile, setProfile] = useState(false)
  const active = useRef<HTMLDivElement>(null)
  const { view, query } = route
  const [title, , Page] = PAGES[view]
  const group = GROUPS.find(([, , views]) => views.includes(view))

  useEffect(() => {
    const sync = () => {
      const next = readHash()
      setRoute(next)
      setTabs((t) => (t.includes(next.view) ? t : [...t, next.view]))
      if (innerWidth <= 900) setFolded(false)
    }
    addEventListener('hashchange', sync)
    return () => removeEventListener('hashchange', sync)
  }, [])
  useEffect(() => {
    document.title = `${title} - ${session.site_name}管理后台`
    active.current?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
  }, [title, session.site_name])

  const close = (v: View) => {
    const rest = tabs.filter((t) => t !== v)
    setTabs(rest)
    if (v === view) location.hash = rest.at(-1)!
  }
  const item = (v: View, sub = true) => (
    <a key={v} href={`#${v}`} className={sub ? 'sub' : ''} title={PAGES[v][0]} aria-current={v === view ? 'page' : undefined}>
      <Icon name={PAGES[v][1]} size={17} /><span>{PAGES[v][0]}</span>
    </a>
  )
  return (
    <div className={folded ? 'shell fold' : 'shell'}>
      <aside>
        <strong><Icon name="check" size={27} /><span>{session.site_name}</span></strong>
        <nav aria-label="后台菜单">
          {item('home', false)}
          {GROUPS.map(([name, icon, views]) => (
            <div key={name}>
              <button type="button" title={name} aria-expanded={!closed.includes(name)} className={views.includes(view) ? 'parent' : ''}
                onClick={() => setClosed(closed.includes(name) ? closed.filter((x) => x !== name) : [...closed, name])}>
                <Icon name={icon} size={18} /><span>{name}</span><Icon name={closed.includes(name) ? 'chevronright' : 'chevrondown'} size={14} />
              </button>
              {!closed.includes(name) && views.map((v) => item(v))}
            </div>
          ))}
        </nav>
      </aside>
      <div className="shade" onClick={() => setFolded(false)} />
      <main>
        <header>
          <IconBtn icon="menu" label="切换导航" className="" size={18} onClick={() => setFolded(!folded)} />
          <nav className="crumbs" aria-label="当前位置"><a href="#home">首页</a>{group && <><i>/</i><b className="wide">{group[0]}</b><i className="wide">/</i><span>{title}</span></>}</nav>
          <div className="grow" />
          <a href="/"><Icon name="arrowleft" />返回清单</a>
          <IconBtn icon="maximize" label="全屏" className="wide" onClick={() => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen())} />
          <IconBtn icon="userround" label="个人信息" className="avatar" size={18} onClick={() => setProfile(true)} />
        </header>
        <nav className="tabs" aria-label="已打开的页面">
          {tabs.map((v) => (
            <div key={v} ref={v === view ? active : undefined} className={v === view ? 'on' : ''}>
              <a href={`#${v}`} aria-current={v === view ? 'page' : undefined}>{PAGES[v][0]}</a>
              {v !== 'home' && <IconBtn icon="x" label={`关闭${PAGES[v][0]}标签`} className="" size={13} onClick={() => close(v)} />}
            </div>
          ))}
        </nav>
        <article aria-label={title}><Page key={view + query} initial={Object.fromEntries(new URLSearchParams(query))} /></article>
      </main>
      {profile && (
        <Modal title="个人信息" onClose={() => setProfile(false)}>
          <dl><dt>账号</dt><dd>{session.user.email}</dd><dt>名称</dt><dd>{session.user.name}</dd><dt>角色</dt><dd>{ROLES[session.user.role]}</dd></dl>
          <Btn onClick={() => { void request('/auth/logout', { method: 'POST' }).catch(() => {}); setSession(null) }}>退出登录</Btn>
        </Modal>
      )}
    </div>
  )
}
