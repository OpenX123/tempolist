import { EntryResult } from './AuthFrame'
import { Loading } from '../Loading'
import { listWorkspaces } from '@tempolist/storage'
import type { WorkspaceInfo } from '@tempolist/storage'
import { Suspense, lazy, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { shell } from '../shell'
import { closeAllPanels, notify, openPanel, useApp } from '../store'
import { Choice, Icon, IconButton, PanelHost, ToastHost } from '../ui'
import './account.css'
import { Alert, Shell, SitePage, useSubmit } from './pages'
import { toPage, useRoute } from './route'
import { accountHere, boot, locked, logout, openLocal, probe, reason, switchTo, toOrigin, useGate, watchLogout } from './session'

export { switchTo } from './session'

const CONSENT = { oauth: lazy(() => import('../ai')), transfer: lazy(() => import('../transfer')) }
const nothing = new URLSearchParams()

/** 启动入口。恢复上次工作区，没有则创建本地工作区。处理初始化、登录、注册、重置、OAuth 确认等独立路由。就绪后渲染 children。 */
export function AccountGate({ children }: { children: ReactNode }) {
  const { page, params, consent } = useRoute()
  const { phase, why } = useGate()
  const standalone = !!page || !!consent
  useEffect(watchLogout, [])
  useEffect(() => { if (!standalone && phase === 'idle') void boot() }, [standalone, phase])
  if (page) return <><SitePage key={`${page}?${params}`} page={page} params={params} /><Hosts /></>
  if (consent) return <><Consent kind={consent} /><Hosts /></>
  if (phase === 'failed') {
    return (
      <Shell>
        <EntryResult title="打不开本机存储" note={shell && why ? why : '请检查可用空间和浏览器的存储权限，再试一次。'}
          action="重试" onAction={() => void boot()} />
      </Shell>
    )
  }
  if (phase !== 'ready') return <Loading sidebar/>
  return <><AuthNotice />{children}</>
}
const Hosts = () => <><PanelHost /><ToastHost /></>

/** 授权确认页。必须是当前网址所属站点的有效账号，没有则先登录再回到这里。 */
function Consent({ kind }: { kind: 'oauth' | 'transfer' }) {
  const [step, setStep] = useState<'checking' | 'login' | 'ready' | 'failed'>('checking')
  const [error, setError] = useState('')
  const check = async () => {
    setStep('checking')
    try {
      const info = await accountHere()
      if (info) await switchTo(info, false)
      setStep(info ? 'ready' : 'login')
    } catch (e) {
      setError(reason(e))
      setStep('failed')
    }
  }
  useEffect(() => void check(), [])
  if (step === 'login') return <SitePage page="login" params={nothing} onBack={() => void check()} onDone={() => setStep('ready')} />
  if (step === 'failed') return <Shell><div className="siteForm"><Alert text={error} /><button className="siteSubmit" onClick={() => void check()}>重试</button></div></Shell>
  if (step === 'checking') return <Shell><p className="siteNote">正在核对账号…</p></Shell>
  const View = CONSENT[kind]
  return (
    <Shell>
      <Suspense fallback={<p className="siteNote">正在加载…</p>}><View changeAccount={() => setStep('login')} /></Suspense>
    </Shell>
  )
}

const relogin = (info: WorkspaceInfo) => toPage('login', { server: info.server_url!, email: info.user!.email, key: info.key })

/** 会话失效时的提示。任务照常可用，只是暂停同步。 */
function AuthNotice() {
  const info = useApp((s) => s.info)
  const phase = useApp((s) => s.sync.phase)
  if (info?.kind !== 'account') return null
  const disabled = phase === 'disabled' || info.auth === 'disabled'
  if (!disabled && phase !== 'expired' && info.auth !== 'expired') return null
  return (
    <div className="authNotice" role="status">
      <span>{disabled ? '账号已停用' : info.token ? '登录已失效' : '已退出登录'}，同步已暂停。本机内容仍可使用</span>
      <button onClick={() => relogin(info)}>重新登录</button>
    </div>
  )
}

/** 账号与工作区切换。 */
export function openAccounts(adding = false): void {
  openPanel(<Accounts start={adding} />)
}
export function Accounts({ start, embedded = false }: { start: boolean; embedded?: boolean }) {
  const [items, setItems] = useState<WorkspaceInfo[]>()
  const [adding, setAdding] = useState(start)
  const active = useApp((s) => s.info?.key)
  useEffect(() => void listWorkspaces().then((all) => setItems(all.filter((w) => !w.migrated_to))), [])
  const pick = (key: string | undefined, go: () => Promise<void>) => { closeAllPanels(); if (!key || key !== active) void go() }
  const visit = (...args: Parameters<typeof toPage>) => { closeAllPanels(); toPage(...args) }
  if (!items) return null
  const local = items.find((w) => w.kind === 'local')
  return (
    <div className="settings accounts">
      <h2>账号与工作区<IconButton icon="x" label="关闭" onClick={closeAllPanels} /></h2>
      <Choice icon={<Icon name="smartphone" />} on={!!local && local.key === active} onClick={() => pick(local?.key, openLocal)}>
        本地工作区<small>只保存在这台设备，不上传</small>
      </Choice>
      {items.filter((w) => w.kind === 'account').map((w) => (
        <div className="account" key={w.key}>
          <Choice icon={<Icon name="cloud" />} on={w.key === active} onClick={() => locked(w)
            ? visit('login', { server: w.server_url!, email: w.user!.email, key: w.key }) : pick(w.key, () => switchTo(w))}>
            {w.site_name}<small>{w.user?.email}</small><small>{new URL(w.server_url!).host}</small>
            {w.auth !== 'ok' && <small className="siteError">{w.auth === 'disabled' ? '账号已停用' : w.token ? '登录已失效' : '已退出登录，本机内容已锁定'}</small>}
          </Choice>
          {embedded && w.key === active && w.auth === 'ok' ? null : w.auth === 'ok' ? <button className="siteLink" onClick={() => openPanel(<Logout info={w} />, { kind: 'dialog' })}>退出登录</button>
            : <button className="siteLink" onClick={() => { closeAllPanels(); relogin(w) }}>重新登录</button>}
        </div>
      ))}
      <hr />
      {!adding && (!embedded || !!local && local.key !== active) && <Choice icon={<Icon name="key" />} onClick={() => visit('login')}>登录或注册</Choice>}
      {adding ? <AddServer visit={visit} />
        : <Choice icon={<Icon name="plus" />} onClick={() => setAdding(true)}>{embedded ? '连接自部署站点' : shell ? '自部署登录' : '添加服务器'}</Choice>}
    </div>
  )
}
function AddServer({ visit }: { visit: typeof toPage }) {
  const form = useSubmit(async ({ address }) => {
    const { server, setup_done } = await probe(toOrigin(address))
    visit(setup_done ? 'login' : 'setup', { server })
  })
  return (
    <form className="siteForm addServer" onSubmit={form.onSubmit}>
      <label>服务器地址<input name="address" required autoFocus inputMode="url" autoCapitalize="none" placeholder="https://todo.example.com" /></label>
      <Alert text={form.error} />
      <button className="siteSecond" disabled={form.busy}>连接</button>
    </form>
  )
}
export function Logout({ info, cancel = closeAllPanels }: { info: WorkspaceInfo; cancel?: () => void }) {
  const pending = useApp((s) => (s.info?.key === info.key ? s.sync.pending : 0))
  const conflicts = useApp((s) => (s.info?.key === info.key ? s.sync.conflicts : 0))
  const [busy, setBusy] = useState(false)
  const [clear, setClear] = useState(false)
  const [error, setError] = useState('')
  const blocked = pending > 0 || conflicts > 0
  const remove = clear && !blocked
  const go = async () => {
    setBusy(true)
    try {
      const confirmed = await logout(info, remove)
      closeAllPanels()
      notify(!confirmed ? '已在本机退出。没连上服务器，原会话到期前仍有效'
        : remove ? '已退出并清除本机账号数据' : '已退出登录，本机内容已锁定')
    } catch (e) {
      setError(reason(e))
      setClear(false)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="settings">
      <h2>退出登录</h2>
      <p>退出 {info.site_name} 的 {info.user?.email}。{pending > 0 && `有 ${pending} 项还没上传。`}{conflicts > 0 && `有 ${conflicts} 项冲突待处理。`}</p>
      <p>默认锁定此账号的本机内容。重新登录原账号后，才能查看任务并继续同步。</p>
      <label><input type="checkbox" checked={remove} disabled={busy || blocked} onChange={e => setClear(e.target.checked)} /> 同时清除此账号的本机数据</label>
      {blocked && <p>请先同步并处理冲突，再清除本机数据。</p>}
      {remove && <p>将移除本机任务缓存和偏好设置。服务器及其他账号的数据不受影响。</p>}
      <Alert text={error}/>
      <div className="actions"><button disabled={busy} onClick={cancel}>取消</button>
        <button className="primary" disabled={busy} onClick={() => void go()}>{remove ? '退出并清除' : '退出登录'}</button></div>
    </div>
  )
}
