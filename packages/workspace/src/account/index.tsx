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
import { accountHere, boot, logout, openLocal, probe, reason, switchTo, toOrigin, useGate } from './session'

export { switchTo } from './session'

const CONSENT = { oauth: lazy(() => import('../ai')), transfer: lazy(() => import('../transfer')) }
const nothing = new URLSearchParams()

/** 启动入口。恢复上次工作区，没有则创建本地工作区。处理初始化、登录、注册、重置、OAuth 确认等独立路由。就绪后渲染 children。 */
export function AccountGate({ children }: { children: ReactNode }) {
  const { page, params, consent } = useRoute()
  const { phase, why } = useGate()
  const standalone = !!page || !!consent
  useEffect(() => { if (!standalone && phase === 'idle') void boot() }, [standalone, phase])
  if (page) return <><SitePage key={`${page}?${params}`} page={page} params={params} /><Hosts /></>
  if (consent) return <><Consent kind={consent} /><Hosts /></>
  if (phase === 'failed') {
    return (
      <Shell>
        <div className="siteForm">
          <h2>打不开本机存储</h2>
          <p className="siteNote">{shell ? why : '浏览器可能禁用了本地数据，或者空间不足。已保存的内容不受影响，调整后重试'}</p>
          <button className="siteSubmit" onClick={() => void boot()}>重试</button>
        </div>
      </Shell>
    )
  }
  if (phase !== 'ready') return <Shell><p className="siteNote">正在打开…</p></Shell>
  return <><AuthNotice />{children}</>
}
const Hosts = () => <><PanelHost /><ToastHost /></>

/** 授权确认页。必须是当前网址所属站点的有效账号，没有则先登录再回到这里。 */
function Consent({ kind }: { kind: 'oauth' | 'transfer' }) {
  const [step, setStep] = useState<'checking' | 'login' | 'ready' | 'failed'>('checking')
  const [error, setError] = useState('')
  const email = useApp((s) => s.info?.user?.email)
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
      <Suspense fallback={<p className="siteNote">正在加载…</p>}><View /></Suspense>
      <p className="siteNote">当前账号 {email} <button className="siteLink" onClick={() => setStep('login')}>换一个账号</button></p>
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
function Accounts({ start }: { start: boolean }) {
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
          <Choice icon={<Icon name="cloud" />} on={w.key === active} onClick={() => pick(w.key, () => switchTo(w))}>
            {w.site_name}<small>{w.user?.email}</small><small>{new URL(w.server_url!).host}</small>
            {w.auth !== 'ok' && <small className="siteError">{w.auth === 'disabled' ? '账号已停用' : w.token ? '登录已失效' : '已退出登录'}</small>}
          </Choice>
          {w.auth === 'ok' ? <button className="siteLink" onClick={() => openPanel(<Logout info={w} />, { kind: 'dialog' })}>退出登录</button>
            : <button className="siteLink" onClick={() => { closeAllPanels(); relogin(w) }}>重新登录</button>}
        </div>
      ))}
      <hr />
      {!shell && <Choice icon={<Icon name="key" />} onClick={() => visit('login')}>登录或注册<small>{location.host}</small></Choice>}
      {adding ? <AddServer visit={visit} />
        : <Choice icon={<Icon name={shell ? 'key' : 'plus'} />} onClick={() => setAdding(true)}>{shell ? <>登录或注册<small>填写你的服务器地址</small></> : '添加服务器'}</Choice>}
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
function Logout({ info }: { info: WorkspaceInfo }) {
  const pending = useApp((s) => (s.info?.key === info.key ? s.sync.pending : 0))
  const [busy, setBusy] = useState(false)
  const go = async () => {
    setBusy(true)
    const confirmed = await logout(info)
    closeAllPanels()
    notify(confirmed ? '已退出登录，本机内容仍保留' : '已在本机退出。没连上服务器，原会话到期前仍有效')
  }
  return (
    <div className="settings">
      <h2>退出登录</h2>
      <p>退出 {info.site_name} 的 {info.user?.email}。{pending > 0 && `有 ${pending} 项还没上传。`}</p>
      <p>这台设备上的任务缓存和没上传的内容会保留，不会清除。用原账号重新登录后继续同步。</p>
      <div className="actions"><button onClick={() => closeAllPanels()}>取消</button><button className="primary" disabled={busy} onClick={() => void go()}>退出登录</button></div>
    </div>
  )
}
