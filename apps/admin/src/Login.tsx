import { useState } from 'react'
import type { FormEvent } from 'react'
import { request, setSession, signOutNotice } from './api'
import type { Session } from './api'
import { Icon } from './ui'

// crypto.randomUUID 只在安全上下文可用，局域网 http 自部署时没有。
const deviceId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')
  .replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5')

export function Login() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState(signOutNotice)
  const [busy, setBusy] = useState(false)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const r = await request('/auth/login', { method: 'POST', body: { email, password, device_id: deviceId(), device_name: '管理后台' } })
      const { token, user, site_name } = (await r.json()) as Session
      if (user.role === 'admin') return setSession({ token, user, site_name })
      setError(`${user.email} 没有管理后台权限，请使用管理员账号登录`)
      await request('/auth/logout', { method: 'POST', token }).catch(() => {}) // 不留下用不到的会话
    } catch (x) {
      setError((x as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <main className="login">
      <form onSubmit={submit}>
        <h1><Icon name="check" size={27} />时序清单管理后台</h1>
        <label>邮箱<input type="email" autoComplete="username" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} /></label>
        <label>密码<input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
        {error && <p role="alert" className="error">{error}</p>}
        <button className="btn blue" disabled={busy}>{busy ? '正在登录…' : '登录'}</button>
        <a href="/"><Icon name="arrowleft" />返回清单</a>
      </form>
    </main>
  )
}
