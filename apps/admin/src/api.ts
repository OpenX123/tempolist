import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { Role } from './labels'

export interface Session { token: string; user: { id: string; email: string; name: string; role: Role }; site_name: string }

const KEY = 'tempolist.admin'
let current: Session | null = JSON.parse(sessionStorage.getItem(KEY) ?? 'null')
let notice = ''
const listeners = new Set<() => void>()

/** 传 null 即退出，message 显示在登录页。 */
export function setSession(next: Session | null, message = '') {
  current = next
  notice = message
  if (next) sessionStorage.setItem(KEY, JSON.stringify(next))
  else sessionStorage.removeItem(KEY)
  listeners.forEach((f) => f())
}
const subscribe = (f: () => void) => { listeners.add(f); return () => { listeners.delete(f) } }
export const useSession = () => useSyncExternalStore(subscribe, () => current)
export const signOutNotice = () => notice

export async function request(path: string, init: { method?: string; body?: unknown; token?: string } = {}): Promise<Response> {
  const token = init.token ?? current?.token
  let r: Response
  try {
    r = await fetch(`/api/v2${path}`, {
      method: init.method ?? 'GET',
      headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(init.body !== undefined && { 'Content-Type': 'application/json' }) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
  } catch {
    throw new Error('无法连接服务器，请稍后重试')
  }
  if (r.ok) return r
  const detail = (await r.json().catch(() => null))?.detail
  const message: string = detail?.message ?? `请求失败（${r.status}）`
  // 只处理仍在使用的会话，旧请求迟到的 401 不影响重新登录后的身份。
  const lost = r.status === 401 || detail?.code === 'forbidden' || detail?.code === 'disabled'
  if (lost && current && token === current.token) setSession(null, message)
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
