import type { Capabilities } from '@tempolist/domain'
import { createApi } from '@tempolist/sync'
import { useEffect, useState } from 'react'
import { closePanel, notify, openPanel, useApp } from '../store'
import { IconButton } from '../ui'
import { Alert, useSubmit } from './pages'
import { reason } from './session'

interface Device { id: string; device_name: string; created_at: string; current: boolean }

/** 修改密码、登录设备、确认邮箱。仅用于会话有效的账号工作区。 */
export function openSecurity(): void {
  openPanel(<Security />)
}
function Security() {
  const info = useApp((s) => s.info)!
  const timeZone = useApp((s) => s.timezone)
  const [api] = useState(() => createApi(info.server_url!, info.token))
  const [devices, setDevices] = useState<Device[]>([])
  const [mail, setMail] = useState<{ enabled: boolean; verified: boolean }>()
  const [error, setError] = useState('')
  const loadDevices = async () => setDevices((await api.request<{ items: Device[] }>('GET', '/api/v2/auth/sessions')).items)
  useEffect(() => {
    void (async () => {
      const [site, me] = await Promise.all([
        api.request<Capabilities>('GET', '/api/v2/capabilities'), api.request<{ email_verified: boolean }>('GET', '/api/v2/auth/me'), loadDevices(),
      ])
      setMail({ enabled: site.mail_enabled, verified: me.email_verified })
    })().catch((e) => setError(reason(e)))
  }, [])
  const signOut = async (d: Device) => {
    try {
      await api.request('DELETE', `/api/v2/auth/sessions/${d.id}`)
      await loadDevices()
    } catch (e) {
      setError(reason(e))
    }
  }
  return (
    <div className="settings security">
      <h2>密码与登录设备<IconButton icon="x" label="关闭" onClick={() => closePanel()} /></h2>
      <Alert text={error} />
      <Password api={api} onDone={loadDevices} />
      <h3>登录设备</h3>
      {devices.map((d) => (
        <div className="account device" key={d.id}>
          <span>{d.device_name || '未命名设备'}<small>{d.current ? '当前设备' : `${new Date(d.created_at).toLocaleDateString('zh-CN', { timeZone })} 登录`}</small></span>
          {!d.current && <button className="siteLink" aria-label={`退出 ${d.device_name || '未命名设备'}`} onClick={() => void signOut(d)}>退出</button>}
        </div>
      ))}
      <h3>邮箱</h3>
      {mail && (mail.verified ? <p className="siteNote">{info.user!.email} 已确认，忘记密码时可用邮件找回</p>
        : mail.enabled ? <Verify api={api} email={info.user!.email} onDone={() => setMail({ ...mail, verified: true })} />
          : <p className="siteNote">本站未配置邮件。忘记密码时请向管理员索取一次性重置码</p>)}
    </div>
  )
}
type Api = ReturnType<typeof createApi>
function Password({ api, onDone }: { api: Api; onDone: () => Promise<void> }) {
  const [round, setRound] = useState(0) // 换 key 清空表单
  const form = useSubmit(async ({ old, password }) => {
    await api.request('POST', '/api/v2/auth/password', { old, new: password })
    notify('密码已修改，其他设备需要重新登录')
    setRound((n) => n + 1)
    await onDone()
  })
  return (
    <form className="siteForm" key={round} onSubmit={form.onSubmit}>
      <label>原密码<input name="old" type="password" autoComplete="current-password" required maxLength={256} /></label>
      <label>新密码<input name="password" type="password" autoComplete="new-password" required minLength={8} maxLength={256} placeholder="至少 8 位" /></label>
      <Alert text={form.error} />
      <button className="siteSubmit" disabled={form.busy}>修改密码</button>
    </form>
  )
}
function Verify({ api, email, onDone }: { api: Api; email: string; onDone: () => void }) {
  const [sent, setSent] = useState(false)
  const send = useSubmit(async () => { await api.request('POST', '/api/v2/auth/verify-email', {}); setSent(true) })
  const confirm = useSubmit(async ({ code }) => { await api.request('POST', '/api/v2/auth/verify-email', { code: code.trim() }); onDone() })
  return (
    <div className="siteForm">
      <p className="siteNote">{sent ? `确认码已发到 ${email}，一小时内有效` : `确认 ${email} 后，忘记密码时可用邮件找回`}</p>
      <form onSubmit={send.onSubmit}><button className="siteSecond" disabled={send.busy}>{sent ? '重新发送' : '发送确认码'}</button><Alert text={send.error} /></form>
      {sent && (
        <form onSubmit={confirm.onSubmit}>
          <label>确认码<input name="code" required autoComplete="one-time-code" autoCapitalize="characters" /></label>
          <Alert text={confirm.error} />
          <button className="siteSubmit" disabled={confirm.busy}>确认邮箱</button>
        </form>
      )}
    </div>
  )
}
