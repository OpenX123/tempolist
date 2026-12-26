// 安装版的同步。网络、事件流和重试都在 Rust（apps/client/src-tauri/core），界面不自己联网。
import { newId } from '@tempolist/domain'
import type { SyncRepo, WorkspaceInfo } from '@tempolist/storage'
import { call, onCore, send } from '../../storage/src/native'
import type { CallError } from '../../storage/src/native'
import { ApiError, endpoints } from './api'
import type { Engine } from './engine'
import type { SyncStatus } from './status'

export type * from './index'
export { ApiError } from './api'
export { localStatus } from './status'

export function createApi(serverUrl: string, token?: string | null) {
  const root = serverUrl.replace(/\/+$/, '')
  return endpoints(async <T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> => {
    signal?.throwIfAborted()
    const id = newId()
    const aborted = new Promise<never>((_, reject) => {
      signal?.addEventListener('abort', () => { void send('http_cancel', { id }); reject(signal.reason) }, { once: true })
    })
    const sent = send<[T] | null>('http', { id, method, url: root + path, token, body }).catch((e: CallError) => {
      throw new ApiError(e.status ?? 0, e.code ?? 'network', e.message ?? '连不上服务器')
    })
    return (await Promise.race([sent, aborted]))?.[0] as T
  })
}

export function startEngine(repo: SyncRepo, onStatus: (s: SyncStatus) => void): Engine {
  const { info } = repo
  const id = newId()
  const release = onCore((e) => {
    if (e.type !== 'status' || e.engine !== id) return
    const status = e.status as SyncStatus
    // 库里的会话状态由 Rust 更新，这里让界面手上的这份跟上。
    if (status.phase === 'expired' || status.phase === 'disabled') info.auth = status.phase
    else if (status.phase === 'idle') {
      info.auth = 'ok'
      // 打开时系统安全存储还没放行，这里补上，设置里的其他请求才带得上令牌
      if (!info.token) void call<WorkspaceInfo[]>('workspaces').then((all) => { info.token = all.find((w) => w.key === info.key)?.token ?? null })
    }
    onStatus(status)
  })
  call('start', { ws: info.key, id }).catch(console.error)
  return {
    syncNow: () => void call('sync_now', { ws: info.key }),
    stop() {
      release()
      void call('stop', { ws: info.key, id })
    },
  }
}
