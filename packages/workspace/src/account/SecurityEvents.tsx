import { ApiError, createApi } from '@tempolist/sync'
import type { Api } from '@tempolist/sync'
import { useEffect, useState } from 'react'
import { useApp } from '../store'

const path = '/api/v2/auth/security-events'
type Item = { id: string; title: string; message: string; created_at: string; read_at: string | null }
type Page = { items: Item[]; unread: number; has_more: boolean }

// 提示条只显示数量。切换账号、退出或登录失效后，旧请求不能再更新界面。
export function SecurityNotice({ open }: { open: () => void }) {
  const info = useApp(s => s.info)
  const active = useApp(s => !['disabled', 'expired', 'locked'].includes(s.sync.phase) && s.info?.auth === 'ok')
  const [notice, setNotice] = useState<{ owner: typeof info; latest: string; count: number }>()
  const [dismissed, dismiss] = useState<string>()
  useEffect(() => {
    if (!active || info?.kind !== 'account' || !info.token) return
    const api = createApi(info.server_url!, info.token)
    const controller = new AbortController()
    let loading = false
    async function refresh() {
      if (loading || document.hidden) return
      loading = true
      try {
        const page = await api.request<Page>('GET', path + '?limit=1', undefined, controller.signal)
        if (!controller.signal.aborted) setNotice(page.unread && page.items[0]
          ? { owner: info, latest: page.items[0].id, count: page.unread } : undefined)
      } catch { /* 离线或连接旧版站点，不干扰编辑和同步。 */ }
      finally { loading = false }
    }
    void refresh()
    const timer = setInterval(refresh, 5 * 60_000)
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('online', refresh)
    window.addEventListener('security-read', refresh)
    return () => {
      controller.abort()
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('online', refresh)
      window.removeEventListener('security-read', refresh)
    }
  }, [active, info])
  if (!active || !notice || notice.owner !== info || notice.latest === dismissed) return null
  return <div className="authNotice" role="status">
    <span>有 {notice.count} 条未读安全提醒</span>
    <button onClick={() => { dismiss(notice.latest); open() }}>查看</button>
    <button onClick={() => dismiss(notice.latest)}>稍后</button>
  </div>
}

export function SecurityEvents({ api }: { api: Api }) {
  const timeZone = useApp(s => s.timezone)
  const [page, setPage] = useState<Page>()
  const [cursors, setCursors] = useState<string[]>([])
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const before = cursors.at(-1)
    const url = before ? path + '?before=' + encodeURIComponent(before) : path
    setPage(undefined)
    setError('')
    void api.request<Page>('GET', url, undefined, controller.signal).then(data => {
      if (!controller.signal.aborted) setPage(data)
    }).catch(e => {
      if (controller.signal.aborted) return
      setError(!before && e instanceof ApiError && e.status === 404
        ? '此站点暂不支持安全提醒，请升级服务端。' : '暂时无法加载安全提醒，请重试。')
    })
    return () => controller.abort()
  }, [api, cursors])

  if (!page) return error ? <div className="st-row"><span role="alert">{error}</span>
    <button className="st-btn" onClick={() => setCursors([])}>重新加载</button></div> : <p role="status">正在加载安全提醒…</p>
  const ids = page.items.filter(item => !item.read_at).map(item => item.id)
  async function markRead() {
    setSaving(true)
    setError('')
    try {
      const { unread } = await api.request<{ unread: number }>('POST', path + '/read', { ids })
      setPage(current => current && { ...current, unread, items: current.items.map(item =>
        ids.includes(item.id) ? { ...item, read_at: new Date().toISOString() } : item) })
      window.dispatchEvent(new Event('security-read'))
    } catch { setError('标记失败，请重试。') }
    finally { setSaving(false) }
  }
  return <>
    <div className="st-row">
      <div className="st-caption">{page.unread ? page.unread + ' 条未读' : '没有未读提醒'}
        <small>如非本人操作，请到账号安全中修改密码并使用紧急撤销。</small>
      </div>
      {!!ids.length && <button className="st-btn" disabled={saving} onClick={markRead}>本页标为已读</button>}
    </div>
    {error && <p role="alert">{error}</p>}
    {!page.items.length && <p className="st-muted">暂无安全提醒</p>}
    {page.items.map(item => <div className="st-row" key={item.id}>
      <div className="st-caption">{item.title}<small>{item.message}</small>
        <small>{new Date(item.created_at).toLocaleString('zh-CN', { timeZone })}</small></div>
      {!item.read_at && <span className="st-quota">未读</span>}
    </div>)}
    <div className="st-controls">
      <button className="st-btn" disabled={saving} onClick={() => setCursors([])}>刷新最新</button>
      {!!cursors.length && <button className="st-btn" disabled={saving} onClick={() => setCursors(cursors.slice(0, -1))}>上一页</button>}
      {page.has_more && <button className="st-btn" disabled={saving} onClick={() => setCursors([...cursors, page.items.at(-1)!.id])}>更早提醒</button>}
    </div>
  </>
}
