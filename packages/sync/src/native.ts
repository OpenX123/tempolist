// 安装版的同步。网络、事件流和重试都在 Rust（apps/client/src-tauri/core），界面不自己联网。
import { newId } from '@tempolist/domain'
import type { TaskImage } from '@tempolist/domain'
import type { SyncRepo, WorkspaceInfo } from '@tempolist/storage'
import { call, onCore, send } from '../../storage/src/native'
import type { CallError } from '../../storage/src/native'
import { ApiError, endpoints, serverAddress } from './api'
import type { Engine } from './engine'
import type { SyncStatus } from './status'

export type * from './index'
export { ApiError, serverAddress } from './api'
export { localStatus } from './status'

export function createApi(serverUrl: string, token?: string | null) {
  return endpoints(async <T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> => {
    signal?.throwIfAborted()
    const root = serverAddress(serverUrl).href.replace(/\/+$/, '')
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

const imageType = /^image\/(jpeg|png|webp|gif|heic|heif)$/
const imageLimit = 20_000_000

/** 安卓 WebView 不支持二进制请求体。统一以字符串过桥，避免 JSON 字节数组占用过多内存。 */
function imageData(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.onerror = reader.onabort = () => reject(new ApiError(0, 'read_failed', '无法读取图片'))
    reader.readAsDataURL(file)
  })
}

export async function imageRequest(serverUrl: string, token: string, idOrFile: string | Blob): Promise<Blob | TaskImage> {
  const request = { server: serverAddress(serverUrl).href.replace(/\/+$/, ''), token }
  const failed = (e: CallError): never => { throw new ApiError(e.status ?? 0, e.code ?? 'network', e.message ?? '图片请求失败') }
  if (typeof idOrFile === 'string') {
    if (!/^[0-9a-f]{64}$/.test(idOrFile)) throw new ApiError(0, 'invalid_image', '图片编号无效')
    const { type, data } = await send<{ type: string; data: string }>('image', { ...request, digest: idOrFile }).catch(failed)
    const binary = atob(data)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return new Blob([bytes], { type })
  }
  if (idOrFile.size > imageLimit) throw new ApiError(413, 'image_too_large', '单张图片不能超过 20 MB')
  if (!idOrFile.size || !imageType.test(idOrFile.type)) throw new ApiError(415, 'invalid_image', '图片数据或格式无效')
  return send<TaskImage>('image', { ...request, mime: idOrFile.type, data: await imageData(idOrFile) }).catch(failed)
}
