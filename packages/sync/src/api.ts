import type { Capabilities, Change, Operation, OpResult } from '@tempolist/domain'

const TIMEOUT = 60_000
const IDLE = 45_000 // 服务端每 20 秒发一次保活，超过两轮没有动静视为断线

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message)
  }
}

/** 账号、同步、图片和迁移共用。旧工作区也要在发请求前校验，不能只检查登录表单。 */
export function serverAddress(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new ApiError(400, 'bad_address', '服务器地址无效')
  }
  if (url.username || url.password || /[\\?#\s]/.test(value) || !/^https?:\/\/[^/]/i.test(value)) {
    throw new ApiError(400, 'bad_address', '请填写不带用户名、密码或参数的服务器地址')
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new ApiError(400, 'insecure_server', '服务器必须使用 HTTPS，只有本机回环地址可以使用 HTTP')
  }
  return url
}
export interface SnapshotPage { version: number; items: Pick<Change, 'entity' | 'id' | 'data'>[]; next: string | null }
export interface ChangesPage { batches: { seq: number; changes: Change[] }[]; cursor: number; has_more: boolean }
export type Api = ReturnType<typeof createApi>

type Request = <T>(method: string, path: string, body?: unknown, signal?: AbortSignal) => Promise<T>
export const endpoints = (request: Request) => ({
  request,
  capabilities: (signal?: AbortSignal) => request<Capabilities>('GET', '/api/v2/capabilities', undefined, signal),
  snapshot: (at?: { version: number; page: string }, signal?: AbortSignal) =>
    request<SnapshotPage>('GET', `/api/v2/snapshot${at ? `?version=${at.version}&page=${encodeURIComponent(at.page)}` : ''}`, undefined, signal),
  changes: (after: number, signal?: AbortSignal) => request<ChangesPage>('GET', `/api/v2/changes?after=${after}`, undefined, signal),
  operations: (operations: Operation[], signal?: AbortSignal) => request<{ results: OpResult[] }>('POST', '/api/v2/operations', { operations }, signal),
  ack: (cursor: number, signal?: AbortSignal) => request<void>('POST', '/api/v2/devices/ack', { cursor }, signal),
})

/** serverUrl 为空串表示同源。所有失败都抛 ApiError，连不上时 code 为 network。 */
export function createApi(serverUrl: string, token?: string | null) {
  async function send(method: string, path: string, body: unknown, signal: AbortSignal): Promise<Response> {
    const root = serverAddress(serverUrl || location.origin).href.replace(/\/+$/, '')
    const res = await fetch(root + path, {
      method, signal, credentials: 'omit', redirect: 'error',
      headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (res.ok) return res
    const detail = ((await res.json().catch(() => null)) as { detail?: { code?: string; message?: string } } | null)?.detail
    throw new ApiError(res.status, detail?.code ?? 'http', detail?.message ?? `服务器返回 ${res.status}`)
  }
  /** 调用方主动取消时原样抛出取消原因，其余连接问题统一为 network。 */
  const failed = (e: unknown, signal?: AbortSignal): unknown =>
    signal?.aborted ? signal.reason : e instanceof ApiError ? e : new ApiError(0, 'network', '连不上服务器')

  async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    try {
      const res = await send(method, path, body, AbortSignal.any([AbortSignal.timeout(TIMEOUT), ...(signal ? [signal] : [])]))
      const data = res.status === 204 ? undefined : await res.json()
      signal?.throwIfAborted() // 已切走的工作区不再处理迟到的响应
      return data as T
    } catch (e) {
      throw failed(e, signal)
    }
  }

  /** 持续给出工作区最新序号，断线时结束或抛错。 */
  async function* events(signal: AbortSignal): AsyncGenerator<number> {
    const idle = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const beat = () => { clearTimeout(timer); timer = setTimeout(() => idle.abort(), IDLE) }
    beat()
    try {
      const res = await send('GET', '/api/v2/events', undefined, AbortSignal.any([signal, idle.signal]))
      const reader = res.body!.pipeThrough(new TextDecoderStream() as ReadableWritablePair<string, Uint8Array>).getReader()
      let buffer = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        beat()
        const blocks = (buffer + value).split('\n\n')
        buffer = blocks.pop()!
        for (const block of blocks) {
          if (block.startsWith('event: closed')) return
          if (block.startsWith('data: ')) yield JSON.parse(block.slice(6)).cursor
        }
      }
    } catch (e) {
      throw failed(e, signal)
    } finally {
      clearTimeout(timer)
      idle.abort()
    }
  }

  return { events, ...endpoints(request) }
}

export async function imageRequest(serverUrl: string, token: string, idOrFile: string | Blob): Promise<Blob | import('@tempolist/domain').TaskImage> {
  const root = serverAddress(serverUrl || location.origin).href.replace(/\/+$/, '')
  const file = typeof idOrFile === 'string' ? null : idOrFile
  if (!file && !/^[0-9a-f]{64}$/.test(String(idOrFile))) throw new Error('图片编号无效')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT)
  try {
    const response = await fetch(root + '/api/v2/images' + (file ? '' : '/' + idOrFile), {
      method: file ? 'POST' : 'GET', body: file, credentials: 'omit', redirect: 'error',
      headers: { Authorization: `Bearer ${token}` }, signal: controller.signal,
    })
    const failure = () => new ApiError(response.status, 'image', '图片传输失败')
    if (!response.ok && !(file && response.status === 409 && response.body)) throw failure()
    const limit = file ? 65_536 : 20_000_000
    const reader = response.body?.getReader()
    if (!reader || Number(response.headers.get('content-length')) > limit) {
      controller.abort()
      throw new ApiError(413, 'image_size', '图片响应大小异常')
    }
    const chunks: BlobPart[] = []
    let size = 0
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) {
        controller.abort()
        throw new ApiError(413, 'image_size', '图片响应过大')
      }
      chunks.push(value as Uint8Array<ArrayBuffer>)
    }
    const body = new Blob(chunks, { type: response.headers.get('content-type')?.split(';')[0] ?? '' })
    if (!response.ok) {
      const error = await body.text().then(text => JSON.parse(text)).catch(() => null)
      if (error?.detail?.code === 'image_quota') {
        throw new ApiError(409, 'image_quota', '图片存储空间不足，请联系管理员')
      }
      throw failure()
    }
    if (file) return JSON.parse(await body.text())
    if (!/^image\/(jpeg|png|webp|gif|heic|heif)$/.test(body.type)) throw new ApiError(415, 'image_type', '图片格式无效')
    return body
  } finally {
    clearTimeout(timer)
  }
}
