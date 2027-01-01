import { useState } from 'react'
import type { FormEvent } from 'react'
import { changeSession, request, SESSION, signOutNotice } from './api'
import type { Session } from './api'
import { AuthFrame, AuthField } from '../../../packages/workspace/src/account/AuthFrame'

// 仅供新设备提醒去重，不参与身份验证。浏览器禁用存储时仍允许登录。
function deviceId() {
  const key = 'tempolist.admin.device'
  const fresh = crypto.randomUUID()
  try {
    const saved = localStorage.getItem(key)
    if (saved && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(saved)) return saved
    localStorage.setItem(key, fresh)
  } catch { /* 本次登录使用临时编号 */ }
  return fresh
}

export function Login({ dark, toggle }: { dark: boolean; toggle: () => void }) {
  const [email, setEmail] = useState('')
  const [otp, setOtp] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState(signOutNotice)
  const [busy, setBusy] = useState(false)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const r = await request(SESSION, { method: 'POST', body: { email, password, otp, device_id: deviceId(), device_name: '管理后台' } })
      changeSession(await r.json() as Session)
    } catch (x) {
      setOtp('')
      setError((x as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <AuthFrame dark={dark} toggle={toggle} back={<a href="/">返回清单</a>}>
      <form onSubmit={submit}>
        <div className="e-intro"><h1>登录管理后台</h1><p>管理会话有效期为 8 小时。首次登录请联系部署者绑定验证器。</p></div>
        <AuthField label="邮箱" type="email" autoComplete="username" autoFocus value={email} placeholder="name@example.com" onChange={e => setEmail(e.target.value)} />
        <AuthField label="密码" link={<a className="e-link" href="/#/reset">忘记密码？</a>} type="password" autoComplete="current-password" value={password} placeholder="输入密码" onChange={e => setPassword(e.target.value)} />
        <AuthField label="验证器动态码" type="text" inputMode="numeric" pattern="[0-9]{6}" maxLength={6}
          autoComplete="one-time-code" value={otp} placeholder="输入 6 位动态码" onChange={e => setOtp(e.target.value)} />
        {error && <p role="alert" className="e-error">{error}</p>}
        <button className="e-primary" disabled={busy}>{busy ? '正在登录…' : '登录'}</button>
        <div className="e-join"><a className="e-link" href="/#/login">回到个人登录</a></div>
      </form>
    </AuthFrame>
  )
}
