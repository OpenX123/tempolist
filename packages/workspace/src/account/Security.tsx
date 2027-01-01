import type { Capabilities } from '@tempolist/domain'
import { createApi } from '@tempolist/sync'
import { useEffect, useState } from 'react'
import { closePanel, notify, openPanel, useApp } from '../store'
import { IconButton } from '../ui'
import { Alert, useSubmit } from './pages'
import { reason } from './session'
import { SecurityEvents } from './SecurityEvents'

interface Device { id: string; device_name: string; created_at: string; current: boolean }

/** 账号保护、修改密码、登录设备、确认邮箱。仅用于会话有效的账号工作区。 */
export function openSecurity(): void {
  openPanel(<Security />)
}
export function Security({ page, change }: { page?: string; change?: (next: string) => void }) {
  const info = useApp((s) => s.info)!
  const timeZone = useApp((s) => s.timezone)
  const [api] = useState(() => createApi(info.server_url!, info.token))
  const [selected, setSelected] = useState<Device>()
  const [busy, setBusy] = useState(false)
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
    setBusy(true)
    setError('')
    try {
      await api.request('DELETE', `/api/v2/auth/sessions/${d.id}`)
      await loadDevices()
      change?.('')
    } catch (e) {
      setError(reason(e))
    } finally {
      setBusy(false)
    }
  }
  if (change) {
    const back = () => change('')
    return <div className="settings security">
      <Alert text={error}/>
      {page === '安全提醒' && <SecurityEvents api={api}/>}
      {page === '紧急撤销' && <RevokeAccess api={api} onDone={async () => { await loadDevices(); back() }} />}
      {page === '修改密码' && <Password api={api} cancel={back} onDone={async () => { await loadDevices(); back() }}/>}
      {page === '确认邮箱' && mail?.enabled && <Verify api={api} cancel={back} email={info.user!.email} onDone={() => { setMail({ ...mail, verified: true }); back() }}/>}
      {page === '退出其他设备' && selected && <>
        <div className="st-row"><div className="st-caption">退出 {selected.device_name || '未命名设备'}？<small>需要在该设备重新登录，才能继续同步。</small></div></div>
        <div className="st-controls">
          <button className="st-btn" disabled={busy} onClick={back}>取消</button>
          <button className="st-btn danger" disabled={busy} onClick={() => void signOut(selected)}>退出设备</button>
        </div>
      </>}
      {!page && <>
        <div className="st-row">
          <div className="st-caption">安全提醒<small>查看新设备登录、密码、权限和 AI 授权变更。</small></div>
          <button className="st-btn" aria-label="查看安全提醒" onClick={() => change('安全提醒')}>查看提醒</button>
        </div>
        <div className="st-row">
          <div className="st-caption">登录邮箱<small>{info.user!.email}</small></div>
          {mail && (mail.verified ? <span className="st-quota">已确认</span>
            : mail.enabled ? <button className="st-btn" onClick={() => change('确认邮箱')}>确认邮箱</button>
              : <small>本站未配置邮件。忘记密码时请向管理员索取一次性重置码</small>)}
        </div>
        <div className="st-row">
          <div className="st-caption">密码<small>更改后，其他设备需要重新登录。</small></div>
          <button className="st-btn" onClick={() => change('修改密码')}>修改密码</button>
        </div>
        <div className="st-row">
          <div className="st-caption">账号保护<small>退出其他设备，撤销全部 AI 和迁移授权。</small></div>
          <button className="st-btn danger" onClick={() => change('紧急撤销')}>紧急撤销</button>
        </div>
        <div className="st-section">已登录设备</div>
        {devices.map(d => <div key={d.id} className="st-row">
          <div className="st-caption">{d.device_name || '未命名设备'}<small>{new Date(d.created_at).toLocaleString('zh-CN', { timeZone })} 登录</small></div>
          {d.current ? <span className="st-muted">当前设备</span> :
            <button className="st-btn" aria-label={'退出 ' + (d.device_name || '未命名设备')} onClick={() => { setSelected(d); change('退出其他设备') }}>退出</button>}
        </div>)}
      </>}
    </div>
  }
  return (
    <div className="settings security">
      <h2>密码与登录设备<IconButton icon="x" label="关闭" onClick={() => closePanel()} /></h2>
      <Alert text={error} />
      <Password api={api} onDone={loadDevices} />
      <Emergency api={api} refresh={loadDevices} />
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
function Emergency({ api, refresh }: { api: Api; refresh: () => Promise<void> }) {
  const [open, setOpen] = useState(false)
  return open ? <RevokeAccess api={api} onCancel={() => setOpen(false)} onDone={async () => { setOpen(false); await refresh() }} />
    : <button className="siteLink" onClick={() => setOpen(true)}>紧急撤销</button>
}
function RevokeAccess({ api, onDone, onCancel }: { api: Api; onDone: () => Promise<void>; onCancel?: () => void }) {
  const form = useSubmit(async ({ password }) => {
    await api.request('POST', '/api/v2/auth/revoke-all', { password })
    notify('已退出其他设备并撤销授权')
    await onDone()
  })
  return <form className="siteForm" onSubmit={form.onSubmit}>
    <p className="siteNote">保留当前设备，退出其他设备，并撤销所有 AI 授权、配对码、重置码和跨站迁移授权。其他设备上的本地副本仍会保留。</p>
    <label>当前密码<input type="password" name="password" required maxLength={256} autoComplete="current-password" /></label>
    <Alert text={form.error} />
    <button className="siteSubmit" disabled={form.busy}>确认撤销</button>
    {onCancel && <button type="button" className="siteLink" disabled={form.busy} onClick={onCancel}>取消撤销</button>}
  </form>
}
function Password({ api, onDone, cancel }: { api: Api; onDone: () => Promise<void>; cancel?: () => void }) {
  const [round, setRound] = useState(0) // 换 key 清空表单
  const form = useSubmit(async ({ old, password }) => {
    await api.request('POST', '/api/v2/auth/password', { old, new: password })
    notify('密码已修改，其他设备需要重新登录')
    setRound((n) => n + 1)
    await onDone()
  })
  return (
    <form className="siteForm" key={round} onSubmit={form.onSubmit}>
      {cancel && <div className="st-note">新密码至少 8 位，修改后其他设备需要重新登录。</div>}
      <label>原密码<input name="old" type="password" autoComplete="current-password" required maxLength={256} /></label>
      <label>新密码<input name="password" type="password" autoComplete="new-password" required minLength={8} maxLength={256} placeholder="至少 8 位" /></label>
      <Alert text={form.error} />
      {cancel ? <div className="st-controls">
        <button type="button" className="st-btn" disabled={form.busy} onClick={cancel}>取消</button>
        <button className="st-btn strong" disabled={form.busy}>确认修改</button>
      </div> : <button className="siteSubmit" disabled={form.busy}>修改密码</button>}
    </form>
  )
}
function Verify({ api, email, onDone, cancel }: { api: Api; email: string; onDone: () => void; cancel?: () => void }) {
  const [sent, setSent] = useState(false)
  const send = useSubmit(async () => { await api.request('POST', '/api/v2/auth/verify-email', {}); setSent(true) })
  const confirm = useSubmit(async ({ code }) => { await api.request('POST', '/api/v2/auth/verify-email', { code: code.trim() }); onDone() })
  return (
    <div className="siteForm">
      {cancel && <div className="st-row"><div className="st-caption">确认邮箱<small>确认后可以通过邮件找回密码。</small></div><span className="st-muted">{email}</span></div>}
      {!cancel || sent ? <p className={cancel ? 'st-note' : 'siteNote'}>{sent ? `确认码已发到 ${email}，一小时内有效` : `确认 ${email} 后，忘记密码时可用邮件找回`}</p> : null}
      <form onSubmit={send.onSubmit}>
        <div className={cancel ? 'st-controls' : undefined}>
          {cancel && !sent && <button type="button" className="st-btn" disabled={send.busy} onClick={cancel}>取消</button>}
          <button className={!cancel ? 'siteSecond' : sent ? 'st-btn' : 'st-btn strong'} disabled={send.busy}>{sent ? '重新发送' : '发送确认码'}</button>
        </div>
        <Alert text={send.error} />
      </form>
      {sent && (
        <form onSubmit={confirm.onSubmit}>
          <label>确认码<input name="code" required autoComplete="one-time-code" autoCapitalize="characters" /></label>
          <Alert text={confirm.error} />
          {cancel ? <div className="st-controls">
            <button type="button" className="st-btn" disabled={confirm.busy} onClick={cancel}>取消</button>
            <button className="st-btn strong" disabled={confirm.busy}>确认邮箱</button>
          </div> : <button className="siteSubmit" disabled={confirm.busy}>确认邮箱</button>}
        </form>
      )}
    </div>
  )
}
