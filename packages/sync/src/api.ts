import type { Capabilities, Change, Operation, OpResult } from '@tempolist/domain'

const TIMEOUT = 60_000
const IDLE = 45_000 // 服务端每 20 秒发一次保活，超过两轮没有动静视为断线

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message)
  }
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
  const root = serverUrl.replace(/\/+$/, '')

  async function send(method: string, path: string, body: unknown, signal: AbortSignal): Promise<Response> {
    const res = await fetch(root + path, {
      method, signal,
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
