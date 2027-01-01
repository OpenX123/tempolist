import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { Role } from './labels'

export interface Session { session_id: string; user: { id: string; email: string; name: string; role: Role }; site_name: string }

// 凭据只由浏览器按路径发送。此处的会话编号只用于识别其他标签页换号，不能单独登录。
export const SESSION = '/admin/session'
const changes = typeof window.BroadcastChannel === 'function' ? new BroadcastChannel('tempolist.admin') : null
let current: Session | null = null
let notice = ''
const listeners = new Set<() => void>()

/** 传 null 即退出，message 显示在登录页。 */
export function setSession(next: Session | null, message = '') {
  challenge?.finish(false)
  current = next
  notice = message
  listeners.forEach((f) => f())
}
export function changeSession(next: Session | null) {
  setSession(next)
  changes?.postMessage('changed')
}
changes?.addEventListener('message', () => setSession(null, '管理会话已在其他页面改变，请刷新页面'))

const subscribe = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f) } }
export const useSession = () => useSyncExternalStore(subscribe, () => current)
export const signOutNotice = () => notice

// 只有服务器确认尚未执行的管理请求才允许重试。取消或切换身份即放弃原操作。
interface Challenge { finish: (ok: boolean) => void }
let challenge: Challenge | null = null
export const useChallenge = () => useSyncExternalStore(subscribe, () => challenge)
function confirmIdentity(): Promise<boolean> {
  if (challenge) throw new Error('请先完成当前身份验证')
  return new Promise((resolve) => {
    const pending = { finish(ok: boolean) {
      if (challenge !== pending) return
      challenge = null
      resolve(ok)
      listeners.forEach(f => f())
    } }
    challenge = pending
    listeners.forEach(f => f())
  })
}

export const secureSite = () => location.protocol === 'https:' ||
  (location.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname))

export async function request(path: string, init: { method?: string; body?: unknown } = {}, retried = false): Promise<Response> {
  if (!secureSite()) throw new Error('管理后台需要使用 HTTPS')
  const started = current
  const method = init.method ?? 'GET'
  const marker = path === SESSION && method === 'GET' ? 'restore'
    : path === SESSION && method === 'POST' ? 'login' : started?.session_id
  if (!marker) throw new Error('请重新登录管理后台')
  let r: Response
  try {
    r = await fetch(`/api/v2${path}`, {
      method, credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
      headers: { 'X-Admin-Session': marker, ...(init.body !== undefined && { 'Content-Type': 'application/json' }) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
  } catch {
    throw new Error('无法连接服务器，请稍后重试')
  }
  if (started !== current) throw new Error('管理会话已改变')
  if (r.ok) return r
  const detail = (await r.json().catch(() => null))?.detail
  const message: string = detail?.message ?? `请求失败（${r.status}）`
  if (r.status === 403 && detail?.code === 'admin_reauth' && path.startsWith('/admin/') && !retried && started && started === current) {
    if (!await confirmIdentity() || current !== started) throw new Error('已取消操作')
    return request(path, init, true)
  }
  // 只处理仍在使用的会话，旧请求迟到的 401 不影响重新登录后的身份。
  const lost = r.status === 401 || detail?.code === 'forbidden' || detail?.code === 'disabled' || detail?.code === 'admin_changed'
  if (lost && current && started === current) setSession(null, message)
  throw new Error(message)
}

export async function api<T>(path: string, init?: Parameters<typeof request>[1]): Promise<T> {
  const r = await request(`/admin${path}`, init)
  return (r.status === 204 ? undefined : await r.json()) as T
}

export function useGet<T>(path: string) {
  const [state, setState] = useState<{ data?: T; error?: string }>({})
  const [n, setN] = useState(0)
  useEffect(() => {
    let live = true
    api<T>(path).then((data) => live && setState({ data }), (e: Error) => live && setState((s) => ({ ...s, error: e.message })))
    return () => { live = false }
  }, [path, n])
  return { ...state, reload: useCallback(() => setN((x) => x + 1), []) }
}
