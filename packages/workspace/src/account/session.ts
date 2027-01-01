// 工作区的启动、切换与登录结果落盘。
import { RuleError, nowIso } from '@tempolist/domain'
import type { Capabilities } from '@tempolist/domain'
import {
  accountKey, createLocalWorkspace, deviceId, getActiveKey, listWorkspaces, logoutWorkspace, openRepo, saveTimezone, saveWorkspace, setActiveKey, setAuth,
} from '@tempolist/storage'
import type { WorkspaceInfo } from '@tempolist/storage'
import { ApiError, createApi, serverAddress } from '@tempolist/sync'
import { flushSync } from 'react-dom'
import { create } from 'zustand'
import loginConfig from './login.json'
import { shell } from '../shell'
import { activate, deactivate, refreshClock, setPrefs, useApp } from '../store'
import { openMigration } from '../transfer'

export type Site = Capabilities & { server: string; login_origin?: string }
export interface SignedIn {
  token: string
  user: NonNullable<WorkspaceInfo['user']>
  workspace: { id: string; timezone: string }
  instance_id: string
  site_name: string
}

export const useGate = create<{ phase: 'idle' | 'loading' | 'ready' | 'failed'; why?: string }>(() => ({ phase: 'idle' }))
export const reason = (e: unknown): string =>
  e instanceof RuleError ? e.message : !(e instanceof ApiError) ? '没有完成，请检查本机可用空间后重试' : e.status ? e.message : '连接不上服务器，请检查地址和网络'

// —— 切换 ——

// 旧版主动退出会留下无令牌的 expired 记录。安装版安全存储暂时无法打开时 auth 仍为 ok。
export const locked = (w: WorkspaceInfo) => w.kind === 'account' && (w.auth === 'locked' || (!w.token && w.auth !== 'ok'))
let queue = Promise.resolve()
/** 切换工作区。逐个执行，连续点击时以最后一次为准。remember 为否时不改变下次打开的工作区。 */
export function switchTo(info: WorkspaceInfo, remember = true): Promise<void> {
  if (locked(info)) return openLocal()
  return (queue = queue.then(async () => {
    try {
      // 先卸载工作区界面，旧同步随之停止，再关闭旧库并清空内存。
      if (useGate.getState().phase === 'ready') flushSync(() => useGate.setState({ phase: 'loading' }))
      deactivate()
      await activate(await openRepo(info))
      if (remember) await setActiveKey(info.key)
      useGate.setState({ phase: 'ready' })
    } catch (e) {
      console.error(e)
      useGate.setState({ phase: 'failed', why: e instanceof Error ? e.message : String(e) })
    }
  }))
}
const usable = async () => (await listWorkspaces()).filter((w) => !w.migrated_to)

export async function boot(): Promise<void> {
  if (useGate.getState().phase === 'loading') return
  useGate.setState({ phase: 'loading' })
  try {
    const [all, key] = [await usable(), await getActiveKey()]
    const target = all.find((w) => w.key === key) ?? all[0]
    if (target && !locked(target)) await switchTo(target)
    else await openLocal()
  } catch (e) {
    console.error(e)
    useGate.setState({ phase: 'failed', why: e instanceof Error ? e.message : String(e) })
  }
}
export async function openLocal(): Promise<void> {
  await switchTo((await usable()).find((w) => w.kind === 'local') ?? await createLocalWorkspace())
}

// —— 站点与登录 ——

/** 用户输入的地址。省略协议时按 https 处理。 */
export function toOrigin(input: string): string {
  const text = input.trim()
  const url = serverAddress(/^https?:\/\//i.test(text) ? text : `https://${text}`)
  if (url.pathname !== '/') throw new ApiError(400, 'bad_address', '请填写站点根地址，不要包含路径')
  return url.origin
}
export async function probe(server: string): Promise<Site> {
  const caps = await createApi(server).capabilities()
  if (!caps.instance_id) throw new ApiError(400, 'not_tempolist', '这个地址不是时序清单服务器')
  return { ...caps, server }
}

function deviceName(): string {
  if (shell) return shell.name
  const ua = navigator.userAgent
  const first = (...names: [RegExp, string][]) => names.find(([re]) => re.test(ua))?.[1]
  return [
    first([/Edg\//, 'Edge'], [/Firefox\//, 'Firefox'], [/Chrome\//, 'Chrome'], [/Safari\//, 'Safari']) ?? '浏览器',
    first([/Android/, 'Android'], [/iPhone|iPad/, 'iOS'], [/Windows/, 'Windows'], [/Mac/, 'macOS'], [/Linux/, 'Linux']),
  ].filter(Boolean).join(' · ')
}
/** 初始化、登录、注册共用：提交后把身份存到本机并切换过去。同一身份重新登录时沿用原来的库和待发队列。 */
export async function signIn(server: string, path: '/setup' | '/auth/login' | '/auth/register', body: object): Promise<string> {
  const r = await createApi(server).request<SignedIn>('POST', `/api/v2${path}`, { ...body, device_id: await deviceId(), device_name: deviceName() })
  const key = accountKey(r.instance_id, r.user.id, r.workspace.id)
  const known = (await listWorkspaces()).find((w) => w.key === key)
  // 其他域名给出相同的实例和账号编号时，不能接管原工作区的缓存或待发队列。
  if (known?.server_url && known.server_url !== server) {
    const previous = new URL(known.server_url)
    const next = new URL(server)
    if (previous.protocol !== 'http:' || next.protocol !== 'https:' || previous.hostname !== next.hostname) {
      throw new ApiError(409, 'server_changed', '该工作区已绑定其他站点，请使用原站点重新登录。本机内容已保留')
    }
  }
  const info: WorkspaceInfo = {
    key, kind: 'account', workspace_id: r.workspace.id, timezone: r.workspace.timezone, created_at: known?.created_at ?? nowIso(), server_url: server,
    instance_id: r.instance_id, site_name: r.site_name, user: r.user, token: r.token, auth: 'ok', migrated_to: null,
  }
  await saveWorkspace(info)
  await switchTo(info)
  return key
}
/** 本机还有没迁走的任务时给出入口。只打开面板，不上传。 */
export async function offerMigration(): Promise<void> {
  for (const info of (await usable()).filter((w) => w.kind === 'local')) {
    const repo = await openRepo(info)
    const { task } = await repo.load()
    repo.close()
    if (Object.values(task).some((t) => !t.is_example)) return openMigration()
  }
}

const SIGN_OUT = 'tempolist:sign-out'

/** 其他标签页可能仍打开同一份缓存。恢复冻结页面时也核对注册库，通知中不传令牌。 */
export function watchLogout() {
  if (shell) return
  let channel: BroadcastChannel | undefined
  const check = async () => {
    const current = useApp.getState().info
    if (current?.kind !== 'account') return
    const saved = (await listWorkspaces()).find(w => w.key === current.key)
    if ((!saved || locked(saved) || saved.token !== current.token) && useApp.getState().info === current) await openLocal()
  }
  const storage = (e: StorageEvent) => { if (e.key === SIGN_OUT) void check() }
  try {
    channel = new BroadcastChannel(SIGN_OUT)
    channel.onmessage = check
  } catch { /* 受限浏览器仍可通过存储事件或恢复焦点核对状态。 */ }
  window.addEventListener('storage', storage)
  window.addEventListener('pageshow', check)
  window.addEventListener('focus', check)
  return () => {
    channel?.close()
    window.removeEventListener('storage', storage)
    window.removeEventListener('pageshow', check)
    window.removeEventListener('focus', check)
  }
}

/** 先锁定本机工作区，断网也能退出。返回值只表示服务端是否确认会话已撤销。 */
export async function logout(info: WorkspaceInfo, clear = false): Promise<boolean> {
  await logoutWorkspace(info, clear)
  if (!shell) {
    try {
      const channel = new BroadcastChannel(SIGN_OUT)
      channel.postMessage(info.key)
      channel.close()
    } catch {
      try { localStorage.setItem(SIGN_OUT, String(Date.now())) } catch { /* 恢复焦点时再次核对。 */ }
    }
  }
  if (useApp.getState().info?.key === info.key) await openLocal()
  return createApi(info.server_url!, info.token).request('POST', '/api/v2/auth/logout').then(() => true, () => false)
}

// —— 时区 ——

async function keepTimezone(info: WorkspaceInfo, timezone: string): Promise<void> {
  info.timezone = timezone
  await saveTimezone(info, timezone)
}
/** 手动选择时区。选定的时区存到账号，各设备和 AI 一致。'system' 只对本机生效。失败时抛出，原设置不变。 */
export async function setTimezone(choice: string): Promise<void> {
  const { repo, info } = useApp.getState()
  if (!repo || !info) return
  const shared = info.kind === 'account' && choice !== 'system'
  if (shared) {
    await createApi(info.server_url!, info.token).request('PATCH', '/api/v2/auth/me', { timezone: choice })
    await keepTimezone(info, choice)
  }
  if (useApp.getState().repo !== repo) return
  setPrefs({ timezone: shared ? null : choice })
  refreshClock()
}
/** 取回其他设备改过的账号时区。离线或会话失效时保持原样。 */
export async function refreshTimezone(): Promise<void> {
  const { info } = useApp.getState()
  if (info?.kind !== 'account' || info.auth !== 'ok' || !info.token) return
  const before = info.timezone
  try {
    const { workspace } = await createApi(info.server_url!, info.token).request<SignedIn>('GET', '/api/v2/auth/me')
    if (info.timezone !== before || workspace.timezone === before) return // 请求期间本机刚改过，以本机为准
    await keepTimezone(info, workspace.timezone)
    refreshClock()
  } catch (e) {
    if (!(e instanceof ApiError)) console.error(e)
  }
}

/** 当前网址所属站点上可用的账号，优先用正在使用的那个。没有则返回 null。 */
export async function accountHere(): Promise<WorkspaceInfo | null> {
  const { instance_id } = await probe(location.origin)
  const mine = (await usable()).filter((w) => w.server_url === location.origin && w.instance_id === instance_id && w.auth === 'ok' && w.token)
  const active = await getActiveKey()
  const info = mine.find((w) => w.key === active) ?? mine[0]
  if (!info) return null
  try {
    await createApi(location.origin, info.token).request('GET', '/api/v2/auth/me')
    return info
  } catch (e) {
    if (!(e instanceof ApiError) || (e.status !== 401 && e.status !== 403)) throw e
    await setAuth(info, e.status === 403 ? 'disabled' : 'expired')
    return null
  }
}

// 原生端读取发行包配置，网页端跟随部署源。后台只可为新登录指定一次跳转，
// 不改变已有账号绑定，也不接管 OAuth、迁移或显式选择的站点。
export async function loginSite(allowOverride: boolean, explicit: string | null): Promise<Site | string> {
  const bootstrap = shell ? loginConfig.serverUrl : location.origin
  let server: string
  if (explicit !== null) {
    server = toOrigin(explicit)
  } else {
    const site = await probe(bootstrap)
    if (!allowOverride || !site.setup_done || !site.login_origin || site.login_origin === bootstrap) return site
    server = serverAddress(site.login_origin).origin
    if (server !== site.login_origin) throw new ApiError(400, 'bad_address', '默认登录站点配置有误，请联系管理员')
  }
  // 外部链接和后台改址都不能代替本人确认。已登录过的站点按完整来源匹配，不能只比较站点名称。
  if (server === bootstrap || (await usable()).some(w => w.server_url === server)) return probe(server)
  return server
}
