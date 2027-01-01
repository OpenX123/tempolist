import sprout from '../../../packages/workspace/src/sprout.svg'
import { useEffect, useRef, useState } from 'react'
import { changeSession, request, secureSite, SESSION, setSession, useChallenge, useSession } from './api'
import type { Session } from './api'
import { icons } from './icons'
import { ROLES } from './labels'
import { Login } from './Login'
import { Audit, Calls, Grants, Invites } from './pages/lists'
import { Home, Params, Roles, Strategy, Tools } from './pages/site'
import { Users } from './pages/Users'
import { Btn, Icon, IconBtn, Modal, Notice, toast } from './ui'

const PAGES = {
  home: ['首页', 'layoutgrid', Home], users: ['用户管理', 'group', Users], invites: ['邀请管理', 'send', Invites],
  roles: ['角色管理', 'key', Roles], params: ['参数设置', 'settings', Params], strategy: ['接入策略', 'slidershorizontal', Strategy],
  tools: ['MCP 工具', 'layers3', Tools], grants: ['授权与令牌', 'plug', Grants], calls: ['调用日志', 'listordered', Calls],
  audit: ['操作日志', 'clipboardlist', Audit],
} satisfies Record<string, [string, keyof typeof icons, (p: { initial: Record<string, string> }) => React.ReactNode]>
type View = keyof typeof PAGES
const GROUPS: [string, View[]][] = [
  ['系统管理', ['users', 'invites', 'roles', 'params']],
  ['AI 接入', ['strategy', 'tools', 'grants', 'calls']],
  ['日志管理', ['audit']],
]

const readHash = () => {
  const [view, query] = location.hash.slice(1).split('?')
  return { view: (Object.hasOwn(PAGES, view) ? view : 'home') as View, query: query ?? '' }
}

export function App() {
  const session = useSession()
  const [checking, setChecking] = useState(!session)
  useEffect(() => {
    // 旧版凭据只清理，不再读取。浏览器禁用存储时仍用 Cookie 核对会话。
    try { sessionStorage.removeItem('tempolist.admin') } catch { /* 无权访问 */ }
  }, [])
  useEffect(() => {
    if (!checking || !secureSite()) return
    let live = true
    request(SESSION).then(r => r.json()).then(data => {
      if (live) setSession(data)
    }).catch(() => {}).finally(() => { if (live) setChecking(false) })
    return () => { live = false }
  }, [checking])
  const [dark, setDark] = useState(() => window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false)
  const toggle = () => setDark(value => !value)
  if (!secureSite()) return <p role="alert">管理后台需要使用 HTTPS，请通过安全地址重新打开。</p>
  if (checking) return <p role="status">正在核对管理会话…</p>
  return <>{session ? <Shell key={session.session_id} session={session} dark={dark} toggle={toggle} /> : <Login dark={dark} toggle={toggle} />}<Notice /></>
}

function ConfirmAdmin() {
  const challenge = useChallenge()
  const password = useRef<HTMLInputElement>(null)
  if (!challenge) return null
  return <Modal title="验证管理员身份" onClose={() => challenge.finish(false)} onSubmit={async () => {
    await request(SESSION + '/confirm', { method: 'POST', body: { password: password.current!.value } })
    challenge.finish(true)
  }}>
    <p>输入当前管理员密码后继续本次操作。验证结果在 5 分钟内有效。</p>
    <label>当前密码<input type="password" ref={password} required autoFocus maxLength={256} autoComplete="current-password" /></label>
  </Modal>
}

function Shell({ session, dark, toggle }: { session: Session; dark: boolean; toggle: () => void }) {
  const [route, setRoute] = useState(readHash)
  const [tabs, setTabs] = useState<View[]>(() => [...new Set<View>(['home', route.view])])
  const [folded, setFolded] = useState(false)
  const [closed, setClosed] = useState<string[]>([])
  const [showTabs, setShowTabs] = useState(false)
  const [profile, setProfile] = useState(false)
  const active = useRef<HTMLDivElement>(null)
  const { view, query } = route
  const [title, , Page] = PAGES[view]
  const group = GROUPS.find(([, views]) => views.includes(view))

  useEffect(() => {
    const sync = () => {
      const next = readHash()
      setRoute(next)
      setTabs((t) => (t.includes(next.view) ? t : [...t, next.view]))
      if (innerWidth <= 920) setFolded(false)
    }
    addEventListener('hashchange', sync)
    return () => removeEventListener('hashchange', sync)
  }, [])
  useEffect(() => {
    document.title = `${title} - ${session.site_name}管理后台`
    active.current?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
  }, [title, session.site_name, showTabs])

  const close = (v: View) => {
    const rest = tabs.filter((t) => t !== v)
    setTabs(rest)
    if (v === view) location.hash = rest.at(-1)!
  }
  const [leaving, setLeaving] = useState(false)
  const logout = async () => {
    setLeaving(true)
    try {
      await request(SESSION, { method: 'DELETE' })
      changeSession(null)
    } catch {
      toast('未能确认退出，请检查网络后重试')
      setLeaving(false)
    }
  }
  const item = (v: View) => (
    <a key={v} href={`#${v}`} className={v === view ? 'ad-btn ad-active' : 'ad-btn'} onClick={() => { if (innerWidth <= 920) setFolded(false) }} title={PAGES[v][0]} aria-current={v === view ? 'page' : undefined}>
      <Icon name={PAGES[v][1]} size={16} /><span>{PAGES[v][0]}</span>
    </a>
  )
  return (
    <div id="adRoot" className={folded ? 'ad-navopen' : ''} data-dark={dark ? 'yes' : 'no'} onKeyDown={e => { if (e.key === 'Escape' && innerWidth <= 920) setFolded(false) }}>
      <button className="ad-btn ad-shade" aria-label="关闭导航" onClick={() => setFolded(false)} />
      <aside>
        <div className="ad-brand"><img src={sprout} width="28" height="28" alt="" /><strong>{session.site_name}</strong></div>
        <nav aria-label="后台菜单">
          {item('home')}
          {GROUPS.map(([name, views]) => (
            <div key={name}>
              <small><button type="button" title={name} aria-expanded={!closed.includes(name)}
                onClick={() => setClosed(closed.includes(name) ? closed.filter((x) => x !== name) : [...closed, name])}>
                {name}{closed.includes(name) && <Icon name="chevronright" size={14} />}
              </button></small>
              {!closed.includes(name) && views.map(v => item(v))}
            </div>
          ))}
        </nav>
        <div className="ad-profile">
          <span>{(session.user.name || session.user.email)[0]}</span>
          <button className="profileBtn" aria-label="个人信息" onClick={() => setProfile(true)}>{session.user.name || session.user.email}<small>{ROLES[session.user.role]}</small></button>
          <button className="ad-btn ad-link" disabled={leaving} onClick={logout}>退出</button>
        </div>
      </aside>
      <main className="ad-main">
        <header className="ad-top">
          <IconBtn icon="menu" label="切换导航" className="ad-btn ad-navbtn" size={17} onClick={() => setFolded(!folded)} />
          <span>管理后台</span><Icon name="chevronright" size={14} />
          <button title="已打开的页面" aria-expanded={showTabs} onClick={() => setShowTabs(!showTabs)}>{group?.[0] ?? title}</button>
          <div className="grow" />
          <a className="ad-btn" href="/"><Icon name="cornerleftup" size={16} />返回清单</a>
        </header>
        {showTabs && <nav className="tabs" aria-label="已打开的页面">
          {tabs.map((v) => (
            <div key={v} ref={v === view ? active : undefined} className={v === view ? 'on' : ''}>
              <a href={`#${v}`} aria-current={v === view ? 'page' : undefined}>{PAGES[v][0]}</a>
              {v !== 'home' && <IconBtn icon="x" label={`关闭${PAGES[v][0]}标签`} className="" size={13} onClick={() => close(v)} />}
            </div>
          ))}
        </nav>}
        <div className="ad-scroll" key={view + query}>
          <article className="ad-page" aria-label={title}>
            <div className="ad-line"><h1>{title}</h1>
              {view === 'home' && <a className="ad-btn" href="#params"><Icon name="settings" size={16} />参数设置</a>}
            </div>
            <Page initial={Object.fromEntries(new URLSearchParams(query))} />
          </article>
        </div>
      </main>
      <ConfirmAdmin />
      {profile && (
        <Modal title="个人信息" onClose={() => setProfile(false)}>
          <dl><dt>账号</dt><dd>{session.user.email}</dd><dt>名称</dt><dd>{session.user.name}</dd><dt>角色</dt><dd>{ROLES[session.user.role]}</dd></dl>
          <div className="bar">
            <Btn onClick={toggle}>切换{dark ? '浅色' : '深色'}</Btn>
            <Btn className="ad-btn desktop" onClick={() => { setClosed([]); setFolded(!folded); setProfile(false) }}>{folded ? '展开' : '收起'}导航</Btn>
            {document.fullscreenEnabled && <Btn icon="maximize" onClick={() => document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()}>全屏</Btn>}
            <Btn onClick={logout}>退出登录</Btn>
          </div>
        </Modal>
      )}
    </div>
  )
}
