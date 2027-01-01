import { ApiError, createApi } from '@tempolist/sync'
import { useEffect, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { AuthFrame, AuthField, EntryResult } from './AuthFrame'
import { shell } from '../shell'
import loginConfig from './login.json'
import { notify, setPrefs, useApp } from '../store'
import { useLayer } from '../ui'
import { leavePage, toPage } from './route'
import type { PageName } from './route'
import { offerMigration, loginSite, openLocal, probe, reason, signIn, toOrigin } from './session'
import type { Site } from './session'

type Fields = Record<string, string>
/** 提交期间禁用按钮，失败时显示原因并保留输入。 */
export function useSubmit(work: (data: Fields) => Promise<unknown>) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const data = Object.fromEntries(new FormData(e.currentTarget)) as Fields
    setBusy(true)
    setError('')
    try {
      await work(data)
    } catch (x) {
      setError(reason(x))
    }
    setBusy(false)
  }
  return { busy, error, onSubmit }
}
export const Alert = ({ text }: { text: string }) => (text ? <p className="siteError" role="alert">{text}</p> : null)

const Field = AuthField
const Email = ({ value }: { value?: string }) => <Field placeholder="name@example.com" label="邮箱" name="email" type="email" autoComplete="username" maxLength={254} defaultValue={value} />
const NewPassword = ({ label = '密码' }) => <Field label={label} name="password" type="password" autoComplete="new-password" minLength={8} maxLength={256} placeholder="至少 8 位字符" />

interface PageProps { site: Site; params: URLSearchParams; go: (page: PageName, more?: Fields) => void; done: () => void }

function Setup({ site, done }: PageProps) {
  const form = useSubmit(async (data) => { await signIn(site.server, '/setup', data); done() })
  return (
    <form className="e-form" onSubmit={form.onSubmit}>
      <div className="e-intro"><h1>设置你的站点</h1>
      <p>站点地址 {site.public_url}{site.public_url !== site.server && `，与当前访问的 ${site.server} 不同。如果不对，先改服务器的 PUBLIC_URL 再继续`}</p></div>
      <Field label="初始化码" name="code" autoComplete="off" autoCapitalize="characters" placeholder="见服务器终端输出" />
      <Field label="站点名称" name="site_name" maxLength={80} defaultValue={site.site_name} />
      <label className="e-group">注册方式
        <select name="registration" defaultValue="invite">
          <option value="invite">凭邀请码</option><option value="open">自由注册</option><option value="closed">关闭注册</option>
        </select>
      </label>
      <Field label="管理员名字" aria-label="你的名字" placeholder="你的名字" name="name" autoComplete="name" maxLength={80} />
      <Email />
      <NewPassword />
      <Alert text={form.error} />
      <button className="e-primary" disabled={form.busy}>完成设置</button>
    </form>
  )
}

function Login({ site, params, go, done, consent, connect }: PageProps & { consent?: boolean; connect: () => void }) {
  const [email, key] = [params.get('email') ?? '', params.get('key')]
  const [disabled, setDisabled] = useState(false)
  const form = useSubmit(async (data) => {
    const now = await signIn(site.server, '/auth/login', data).catch(e => {
      if (e instanceof ApiError && e.code === 'disabled') setDisabled(true)
      throw e
    })
    done()
    if (key && now !== key) notify(`已登录另一个账号。${email} 没上传的内容仍留在原账号`)
  })
  if (disabled) return <EntryResult title="账号已停用" note="同步已暂停，本机内容仍可使用。请联系站点管理员。"
    action={consent ? '切换账号' : '使用本地工作区'} onAction={async () => {
      if (consent) return setDisabled(false)
      await openLocal()
      leavePage()
    }}>
    {!consent && <div className="e-join"><button className="e-link" onClick={() => setDisabled(false)}>切换账号</button></div>}
  </EntryResult>
  return <>
    <form className="e-form" onSubmit={form.onSubmit}>
      <div className="e-intro">
        <h1>{key ? '重新登录' : '欢迎回来'}</h1>
        <p>{key ? '登录已失效。重新登录后继续同步本机更改。' : consent ? '登录后继续确认授权。' : '登录后，在所有设备上同步任务和日程。'}</p>
      </div>
      {params.has('reset') && <p className="siteNote" role="status">密码已重置，请用新密码登录</p>}
      {key && !key.startsWith(`${site.instance_id}/`) && <p className="siteNote">这个地址现在是另一个站点，原账号的内容不会同步到这里</p>}
      <AuthField label="邮箱" name="email" type="email" autoComplete="username" placeholder="name@example.com" maxLength={254} defaultValue={email} />
      <AuthField label="密码" name="password" type="password" autoComplete="current-password" maxLength={256} placeholder="输入密码"
        link={<button className="e-link" type="button" onClick={() => go('reset')}>忘记密码？</button>} />
      <Alert text={form.error} />
      <button className="e-primary" disabled={form.busy}>{form.busy ? '正在登录…' : '登录'}</button>
      <div className="e-join">
        {site.registration === 'closed' ? '本站暂未开放注册' : <>没有账号？<button className="e-link emph" type="button" onClick={() => go('register')}>注册账号</button></>}
      </div>
    </form>
    {!consent && <Alternatives connect={connect} />}
  </>
}

function Connect({ back }: { back: () => void }) {
  const form = useSubmit(async ({ address }) => {
    const { server, setup_done } = await probe(toOrigin(address))
    toPage(setup_done ? 'login' : 'setup', { server })
  })
  return (
    <form className="e-form" onSubmit={form.onSubmit}>
      <div className="e-intro"><h1>连接自部署站点</h1><p>使用你或组织部署的时序清单。各站点的账号和数据相互独立。</p></div>
      <AuthField label="站点地址" name="address" inputMode="url" autoFocus autoCapitalize="none" placeholder="https://tasks.example.com" />
      <Alert text={form.error} />
      <button className="e-primary" disabled={form.busy}>继续</button>
      <div className="e-back"><button className="e-link" type="button" onClick={back}>← 返回登录</button></div>
    </form>
  )
}

function Alternatives({ connect, compact = false }: { connect: () => void; compact?: boolean }) {
  const local = async () => { await openLocal(); leavePage() }
  if (compact) return (
    <div className="e-options">
      <button className="e-link" onClick={local}>仅在本机使用</button>
      <i aria-hidden="true" />
      <button className="e-link" onClick={connect}>自部署登录</button>
    </div>
  )
  return (
    <>
      <div className="e-or"><span>或</span></div>
      <button className="e-secondary" onClick={local}>仅在本机使用</button>
      <div className="e-options"><button className="e-link" onClick={connect}>自部署登录</button></div>
    </>
  )
}

function Register({ site, go, done }: PageProps) {
  const form = useSubmit(async (data) => { await signIn(site.server, '/auth/register', data); done() })
  const back = <div className="e-back"><button className="e-link" type="button" onClick={() => go('login')}>← 返回登录</button></div>
  if (site.registration === 'closed') return <div className="siteForm"><h2>注册</h2><p className="siteNote">{site.site_name}已关闭注册，请联系管理员</p>{back}</div>
  return (
    <form className="e-form" onSubmit={form.onSubmit}>
      <div className="e-intro"><h1>创建账号</h1><p>使用邮箱注册{site.site_name}。</p></div>
      {site.registration === 'invite' && <Field label="邀请码" name="invite" autoComplete="off" autoCapitalize="characters" placeholder="由站点管理员提供" />}
      <Field label="名字" placeholder="希望如何称呼你？" name="name" autoComplete="name" maxLength={80} />
      <Email />
      <NewPassword />
      <Alert text={form.error} />
      <button className="e-primary" disabled={form.busy}>注册并登录</button>
      {back}
    </form>
  )
}

function Reset({ site, params, go }: PageProps) {
  const [email, setEmail] = useState(params.get('email') ?? '')
  const [sent, setSent] = useState(false)
  const api = createApi(site.server)
  const form = useSubmit(async ({ code, password }) => {
    await api.request('POST', '/api/v2/auth/reset', { email, code, password })
    go('login', { email, reset: '1' })
  })
  const mail = useSubmit(async () => { await api.request('POST', '/api/v2/auth/forgot', { email }); setSent(true) })
  return (
    <div className="e-form">
      <div className="e-intro"><h1>找回密码</h1>{site.mail_enabled && <p>输入注册邮箱，我们会向已验证的邮箱发送重置码。</p>}</div>
      <form onSubmit={mail.onSubmit}>
        <Field placeholder="name@example.com" label="邮箱" type="email" autoComplete="username" maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} />
        {site.mail_enabled ? <button className="e-secondary" aria-label="发送重置邮件" disabled={mail.busy}>发送重置码</button>
          : <p className="siteNote">本站未配置邮件，请向管理员索取一次性重置码</p>}
        {sent && <p className="siteNote" role="status">如果这个邮箱已注册并确认过，几分钟内会收到邮件。没收到就向管理员索取重置码</p>}
        <Alert text={mail.error} />
      </form>
      <form onSubmit={form.onSubmit}>
        <Field label="重置码" placeholder="输入邮件或管理员提供的重置码" name="code" autoComplete="off" autoCapitalize="characters" defaultValue={params.get('code') ?? ''} />
        <NewPassword label="新密码" />
        {email && <p className="siteNote" role="status">重置后将退出所有设备并撤销 AI 和迁移授权</p>}
        <Alert text={form.error} />
        <button className="e-primary" disabled={form.busy || !email}>重置密码</button>
      </form>
      <div className="e-back"><button className="e-link" type="button" onClick={() => go('login')}>← 返回登录</button></div>
    </div>
  )
}

export function Shell({ children, onBack }: { children: ReactNode; onBack?: () => void }) {
  const mode = useApp((s) => s.prefs.theme)
  const [systemDark, setSystemDark] = useState(() => window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false)
  useEffect(() => {
    const system = window.matchMedia?.('(prefers-color-scheme: dark)')
    const change = () => setSystemDark(system.matches)
    system?.addEventListener('change', change)
    return () => system?.removeEventListener('change', change)
  }, [])
  const dark = mode === 'system' ? systemDark : mode === 'dark'
  useLayer(!!onBack, () => onBack?.())
  return (
    <AuthFrame dark={dark} toggle={() => setPrefs({ theme: dark ? 'light' : 'dark' })}
      back={onBack && <button className="siteBack" onClick={onBack}>返回</button>}>
      {children}
    </AuthFrame>
  )
}

const FORMS = { setup: Setup, login: Login, register: Register, reset: Reset }
/** 先核对站点再显示表单。未初始化的站点只能初始化，已初始化的不再提供初始化。 */
export function SitePage({ page, params, onBack = leavePage, onDone }: { page: PageName; params: URLSearchParams; onBack?: () => void; onDone?: () => void }) {
  const consent = !!onDone || /^\/(oauth|transfer)\/authorize\/?$/.test(location.pathname)
  const explicit = consent ? location.origin : params.get('server')
  const follow = !consent && !params.has('key') && (page === 'login' || page === 'register')
  const [site, setSite] = useState<Site | string>()
  const [confirmed, setConfirmed] = useState('')
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [connecting, setConnecting] = useState(false)
  useEffect(() => {
    let live = true
    setError('')
    setSite(undefined)
    const request = confirmed ? probe(confirmed) : loginSite(follow, explicit)
    request.then(value => { if (live) setSite(value) }, e => { if (live) setError(reason(e)) })
    return () => { live = false }
  }, [explicit, follow, attempt, confirmed])
  const done = onDone ?? (() => { leavePage(); void offerMigration() })
  if (connecting) return <Shell onBack={onBack}><Connect back={() => setConnecting(false)} /></Shell>
  if (!site) {
    return <Shell onBack={onBack}>
      {error ? <EntryResult status="offline" title="无法连接服务" note={error} action="重新连接" onAction={() => setAttempt(a => a + 1)}/> : <p className="siteNote">正在连接站点…</p>}
      {!consent && page === 'login' && <Alternatives compact={!!error} connect={() => setConnecting(true)} />}
    </Shell>
  }
  const home = shell ? loginConfig.serverUrl : location.origin
  const backHome = () => toPage('login', { server: home })
  if (typeof site === 'string') {
    return <Shell onBack={onBack}>
      <div className="e-intro">
        <h1>确认连接站点</h1>
        <p>你即将连接一个新站点。请核对完整地址，确认它由你或你信任的组织管理。</p>
        <p><strong dir="ltr">{site}</strong></p>
        <p>继续后，你输入的邮箱、密码和验证码将提交给该站点。</p>
      </div>
      <button className="e-primary" onClick={() => setConfirmed(site)}>确认并继续</button>
      <div className="e-options"><button className="e-link" onClick={backHome}>切回默认</button></div>
    </Shell>
  }
  const go = (next: PageName, more: Fields = {}) => {
    const kept: Fields = { server: site.server }
    if (params.has('email')) kept.email = params.get('email')!
    toPage(next, { ...kept, ...more })
  }
  const Form = FORMS[!site.setup_done ? 'setup' : page === 'setup' ? 'login' : page]
  const custom = site.server !== home
  return <Shell onBack={onBack}>
    {custom && <div className="e-origin"><span dir="ltr">{site.server}</span>
      <button className="e-link" onClick={backHome}>切回默认</button></div>}
    <Form site={site} params={params} go={go} done={done} consent={consent} connect={() => setConnecting(true)} />
  </Shell>
}
