import { createApi } from '@tempolist/sync'
import { useEffect, useState } from 'react'
import type { FormEvent, InputHTMLAttributes, ReactNode } from 'react'
import { notify } from '../store'
import { useLayer } from '../ui'
import { leavePage, toPage } from './route'
import type { PageName } from './route'
import { offerMigration, probe, reason, signIn, deviceTimezone } from './session'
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

function Field({ label, ...rest }: { label: string } & InputHTMLAttributes<HTMLInputElement>) {
  return <label>{label}<input required {...rest} /></label>
}
const Email = ({ value }: { value?: string }) => <Field label="邮箱" name="email" type="email" autoComplete="username" maxLength={254} defaultValue={value} />
const NewPassword = ({ label = '密码' }) => <Field label={label} name="password" type="password" autoComplete="new-password" minLength={8} maxLength={256} placeholder="至少 8 位" />

interface PageProps { site: Site; params: URLSearchParams; go: (page: PageName, more?: Fields) => void; done: () => void }

function Setup({ site, done }: PageProps) {
  const form = useSubmit(async (data) => { await signIn(site.server, '/setup', { ...data, timezone: deviceTimezone() }); done() })
  return (
    <form className="siteForm" onSubmit={form.onSubmit}>
      <h2>设置站点</h2>
      <p className="siteNote">站点地址 {site.public_url}{site.public_url !== site.server && `，与当前访问的 ${site.server} 不同。如果不对，先改服务器的 PUBLIC_URL 再继续`}</p>
      <Field label="初始化码" name="code" autoComplete="off" autoCapitalize="characters" placeholder="见服务器终端输出" />
      <Field label="站点名称" name="site_name" maxLength={80} defaultValue={site.site_name} />
      <label>注册方式
        <select name="registration" defaultValue="invite">
          <option value="invite">凭邀请码</option><option value="open">自由注册</option><option value="closed">关闭注册</option>
        </select>
      </label>
      <h3>管理员账号</h3>
      <Field label="你的名字" name="name" autoComplete="name" maxLength={80} />
      <Email />
      <NewPassword />
      <Alert text={form.error} />
      <button className="siteSubmit" disabled={form.busy}>完成设置</button>
    </form>
  )
}

function Login({ site, params, go, done }: PageProps) {
  const [email, key] = [params.get('email') ?? '', params.get('key')]
  const form = useSubmit(async (data) => {
    const now = await signIn(site.server, '/auth/login', data)
    done()
    if (key && now !== key) notify(`已登录另一个账号。${email} 没上传的内容仍留在原账号`)
  })
  return (
    <form className="siteForm" onSubmit={form.onSubmit}>
      <h2>登录{site.site_name}</h2>
      {params.has('reset') && <p className="siteNote" role="status">密码已重置，请用新密码登录</p>}
      {key && <p className="siteNote">{key.startsWith(`${site.instance_id}/`) ? '用原账号登录后继续同步没上传的内容' : '这个地址现在是另一个站点，原账号的内容不会同步到这里'}</p>}
      <Email value={email} />
      <Field label="密码" name="password" type="password" autoComplete="current-password" maxLength={256} />
      <Alert text={form.error} />
      <button className="siteSubmit" disabled={form.busy}>登录</button>
      <div className="siteLinks">
        {site.registration !== 'closed' && <button type="button" onClick={() => go('register')}>注册账号</button>}
        <button type="button" onClick={() => go('reset')}>忘记密码</button>
      </div>
    </form>
  )
}

function Register({ site, go, done }: PageProps) {
  const form = useSubmit(async (data) => { await signIn(site.server, '/auth/register', { ...data, timezone: deviceTimezone() }); done() })
  const back = <div className="siteLinks"><button type="button" onClick={() => go('login')}>已有账号，去登录</button></div>
  if (site.registration === 'closed') return <div className="siteForm"><h2>注册</h2><p className="siteNote">{site.site_name}已关闭注册，请联系管理员</p>{back}</div>
  return (
    <form className="siteForm" onSubmit={form.onSubmit}>
      <h2>注册{site.site_name}</h2>
      {site.registration === 'invite' && <Field label="邀请码" name="invite" autoComplete="off" autoCapitalize="characters" placeholder="向管理员索取" />}
      <Field label="名字" name="name" autoComplete="name" maxLength={80} />
      <Email />
      <NewPassword />
      <Alert text={form.error} />
      <button className="siteSubmit" disabled={form.busy}>注册</button>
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
    <div className="siteForm">
      <h2>重置密码</h2>
      <form onSubmit={mail.onSubmit}>
        <Field label="邮箱" type="email" autoComplete="username" maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} />
        {site.mail_enabled ? <button className="siteSecond" disabled={mail.busy}>发送重置邮件</button>
          : <p className="siteNote">本站未配置邮件，请向管理员索取一次性重置码</p>}
        {sent && <p className="siteNote" role="status">如果这个邮箱已注册并确认过，几分钟内会收到邮件。没收到就向管理员索取重置码</p>}
        <Alert text={mail.error} />
      </form>
      <form onSubmit={form.onSubmit}>
        <Field label="重置码" name="code" autoComplete="off" autoCapitalize="characters" defaultValue={params.get('code') ?? ''} />
        <NewPassword label="新密码" />
        <Alert text={form.error} />
        <button className="siteSubmit" disabled={form.busy || !email}>重置密码</button>
      </form>
      <div className="siteLinks"><button type="button" onClick={() => go('login')}>返回登录</button></div>
    </div>
  )
}

export function Shell({ children, onBack }: { children: ReactNode; onBack?: () => void }) {
  useLayer(!!onBack, () => onBack?.())
  return (
    <main className="sitePage">
      {children}
      {onBack && <button className="siteBack" onClick={onBack}>返回</button>}
    </main>
  )
}

const FORMS = { setup: Setup, login: Login, register: Register, reset: Reset }
/** 先核对站点再显示表单。未初始化的站点只能初始化，已初始化的不再提供初始化。 */
export function SitePage({ page, params, onBack = leavePage, onDone }: { page: PageName; params: URLSearchParams; onBack?: () => void; onDone?: () => void }) {
  const server = params.get('server') ?? location.origin
  const [site, setSite] = useState<Site>()
  const [error, setError] = useState('')
  const load = () => {
    setError('')
    probe(server).then(setSite, (e) => setError(reason(e)))
  }
  useEffect(load, [server])
  const go = (next: PageName, more: Fields = {}) => {
    const kept = Object.fromEntries(['server', 'email'].flatMap((k) => (params.get(k) ? [[k, params.get(k)!]] : [])))
    toPage(next, { ...kept, ...more })
  }
  const done = onDone ?? (() => { leavePage(); void offerMigration() })
  if (!site) {
    return <Shell onBack={onBack}>{error ? <div className="siteForm"><Alert text={error} /><button className="siteSubmit" onClick={load}>重试</button></div> : <p className="siteNote">正在连接 {server}…</p>}</Shell>
  }
  const Form = FORMS[!site.setup_done ? 'setup' : page === 'setup' ? 'login' : page]
  return <Shell onBack={onBack}><Form site={site} params={params} go={go} done={done} /></Shell>
}
