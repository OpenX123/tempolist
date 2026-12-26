/// <reference types="node" />
// 代替 @tauri-apps/api：调用经标准输入输出转给真实的 Rust 核心（src-tauri/core/examples/bridge.rs）。
// 每台模拟设备是一个独立进程，有自己的数据目录和网络代理。
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterAll } from 'vitest'

export interface Reminder { id: string; workspace: string; task_id: string; at: number; title: string }
type Line = { id?: number; ok?: unknown; err?: unknown; event?: unknown; plan?: Reminder[] }

const BRIDGE = process.env.TEMPOLIST_BRIDGE ?? fileURLToPath(new URL('../src-tauri/target/debug/examples/bridge', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'tempolist-'))
const handlers = new Set<(e: { payload: unknown }) => void>()
const cores = new Map<string, Core>()

export class Core {
  readonly plans: Reminder[][] = []
  readonly events: any[] = []
  child!: ChildProcess
  private n = 0
  private waiting = new Map<number, { resolve(v: any): void; reject(e: unknown): void }>()
  constructor(readonly dir = mkdtempSync(join(root, 'device-'))) { this.launch() }
  get file(): string { return join(this.dir, 'tempolist.db') }
  launch(): void {
    this.child = spawn(BRIDGE, [this.dir], { stdio: ['pipe', 'pipe', 'inherit'] })
    this.child.stdin!.on('error', () => {}) // 进程被杀时未写完的请求
    createInterface({ input: this.child.stdout! }).on('line', (text) => {
      const line = JSON.parse(text) as Line
      if (line.plan) this.plans.push(line.plan)
      else if (line.event) {
        this.events.push(line.event)
        handlers.forEach((h) => h({ payload: line.event }))
      } else {
        const w = this.waiting.get(line.id!)
        this.waiting.delete(line.id!)
        if (line.err) w?.reject(line.err)
        else w?.resolve(line.ok)
      }
    })
  }
  call<T = any>(cmd: string, args: object = {}): Promise<T> {
    return new Promise((resolve, reject) => {
      this.waiting.set(++this.n, { resolve, reject })
      this.child.stdin!.write(JSON.stringify({ id: this.n, cmd, args }) + '\n')
    })
  }
  /** 等同断电或强制结束，进程没有机会收尾。 */
  async kill(): Promise<void> {
    const gone = new Promise((r) => this.child.once('exit', r))
    this.child.kill('SIGKILL')
    await gone
  }
}
export const core = (key: string): Core => {
  if (!cores.has(key)) cores.set(key, new Core())
  return cores.get(key)!
}
afterAll(() => {
  cores.forEach((c) => c.child.kill())
  rmSync(root, { recursive: true, force: true })
})

// —— @tauri-apps/api ——

/** 同步用例的工作区键以 #设备名 结尾，各走各的进程。其余都在默认的一台上。 */
export async function invoke(_: 'call', { cmd, args }: { cmd: string; args: { ws?: string; info?: { key: string } } }): Promise<unknown> {
  const key = args.ws ?? args.info?.key ?? ''
  if (key.includes('#')) return core(key).call(cmd, args)
  if (cmd === 'workspaces') return (await Promise.all([core(''), ...[...cores.values()].filter((c) => c !== cores.get(''))].map((c) => c.call(cmd)))).flat()
  return core('').call(cmd, args)
}
export async function listen(_: 'core', handler: (e: { payload: unknown }) => void): Promise<() => void> {
  handlers.add(handler)
  return () => { handlers.delete(handler) }
}

// —— packages/storage/test/idb.ts ——

export const native = true
/** 让所有设备写入 table 失败，如同空间不足。返回恢复函数。 */
export function failWrites(table: string): () => void {
  const all = (sql: string) => cores.forEach((c) => {
    const db = new DatabaseSync(c.file, { timeout: 5000 })
    db.exec(sql)
    db.close()
  })
  all(['INSERT', 'UPDATE'].map((on) => `CREATE TRIGGER fail_${on} BEFORE ${on} ON ${table} BEGIN SELECT RAISE(ABORT, '空间不足'); END;`).join('\n'))
  return () => all('DROP TRIGGER fail_INSERT; DROP TRIGGER fail_UPDATE;')
}
/** 为一台设备建立代理。请求再经全局 fetch 发出，断网、记录和延迟因此与网页用例共用同一套实现。 */
export async function relay(url: string): Promise<string> {
  const server = createServer(async (req, res) => {
    const quit = new AbortController()
    res.on('close', () => quit.abort())
    try {
      const body: Buffer[] = []
      for await (const chunk of req) body.push(chunk as Buffer)
      const headers = Object.fromEntries(['authorization', 'content-type'].flatMap((k) => (req.headers[k] ? [[k, String(req.headers[k])]] : [])))
      const out = await fetch(url + req.url, { method: req.method, headers, body: body.length ? Buffer.concat(body) : undefined, signal: quit.signal })
      res.writeHead(out.status, { 'content-type': out.headers.get('content-type') ?? 'application/json' })
      if (out.body) for await (const chunk of out.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk)
      res.end()
    } catch {
      res.destroy()
    }
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  server.unref()
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
