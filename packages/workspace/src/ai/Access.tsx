import { createApi } from '@tempolist/sync'
import type { Api } from '@tempolist/sync'
import { Suspense, lazy, useEffect, useMemo, useReducer, useState } from 'react'
import { openAccounts } from '../account'
import { closePanel, notify, openPanel, useApp } from '../store'
import { openSyncCenter } from '../sync'
import { Choice, Icon, IconButton } from '../ui'
import './ai.css'

const AiSettings = lazy(() => import('.').then((m) => ({ default: m.AiSettings })))

export type Mode = 'off' | 'read' | 'write'
export interface Tool { name: string; title: string; write: boolean }
export interface AiInfo { mcp_mode: Mode; ceiling: Mode; site_enabled: boolean; tools: Tool[]; url: string }

export const AI = '/api/v2/ai/settings'
export const why = (e: unknown): string => (e instanceof Error ? e.message : '出错了，请重试')

/** 当前账号工作区的接口，纯本地工作区为 null。 */
export function useAccountApi(): Api | null {
  const info = useApp((s) => s.info)
  return useMemo(() => (info?.kind === 'account' ? createApi(info.server_url!, info.token) : null), [info])
}
export function useLoad<T>(api: Api | null, path: string) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState('')
  const [turn, reload] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    if (!api) return
    let live = true
    setError('')
    api.request<T>('GET', path).then((d) => live && setData(d), (e) => live && setError(why(e)))
    return () => { live = false }
  }, [api, path, turn])
  return { data, error, setData, reload }
}
export const Waiting = ({ error, retry }: { error: string; retry: () => void }) =>
  error ? <p role="alert">{error} <button type="button" className="aiLink" onClick={retry}>重试</button></p> : <p role="status">正在加载…</p>

export const NeedServer = () => (
  <>
    <p>当前是本地工作区，内容只在这台设备上。使用 AI 接入前，先登录或连接服务器</p>
    <div className="actions"><button className="primary" onClick={() => openAccounts()}>账号与工作区</button></div>
  </>
)

const MODES: [Mode, string][] = [['off', '关闭'], ['read', '只读'], ['write', '读写']]
const MEANING: Record<Mode, string> = {
  off: 'AI 无法查看或修改待办。',
  read: 'AI 只能读取任务、清单与标签。',
  write: 'AI 可以查找、新建、修改、完成和恢复任务。删除只会移入垃圾桶。',
}

/** 「AI 与同步」面板：同步状态、AI 访问权限与接入入口。 */
export function AiSync({ manage }: { manage?: (page: string) => void }) {
  const api = useAccountApi()
  const { data, error, setData, reload } = useLoad<AiInfo>(api, AI)
  const [busy, setBusy] = useState(false)
  const save = async (mcp_mode: Mode) => {
    setBusy(true)
    try {
      setData(await api!.request<AiInfo>('PUT', AI, { mcp_mode }))
    } catch (e) {
      notify(why(e))
    }
    setBusy(false)
  }
  const top = data && MODES.findIndex(([m]) => m === data.ceiling)
  return (
    <div className="settings mcpPanel">
      <h2>AI 与同步<IconButton icon="x" label="关闭设置" onClick={() => closePanel()} /></h2>
      {!api ? <NeedServer /> : (
        <>
          <Choice icon={<Icon name="cloud" />} onClick={openSyncCenter}>同步状态</Choice>
          <h3>AI 访问权限 · MCP</h3>
          {!data ? <Waiting error={error} retry={reload} /> : (
            <>
              <div className="types">
                {MODES.map(([mode, label], i) => (
                  <button key={mode} className={data.mcp_mode === mode ? 'chosen' : ''} aria-pressed={data.mcp_mode === mode}
                    disabled={busy || i > top!} onClick={() => void save(mode)}>{label}</button>
                ))}
              </div>
              <p>
                {MEANING[data.mcp_mode]}
                {data.ceiling !== 'write' && `你的账号角色最多可用${data.ceiling === 'read' ? '只读' : '到关闭'}。`}
                {!data.site_enabled ? '管理员已关闭 AI 接入，重新开放后按这里的选择生效。' : data.mcp_mode !== 'off' && !data.tools.length && '管理员没有开放任何可用工具。'}
              </p>
              {data.tools.length > 0 && <ul className="aiTools" aria-label="当前可用的工具">{data.tools.map((t) => <li key={t.name}>{t.title}</li>)}</ul>}
            </>
          )}
          {manage ? <>
            <div className="st-section">管理</div>
            <button className="st-item" onClick={() => manage('授权与令牌')}><span className="st-pic"><Icon name="key" size={17}/></span><span className="st-line">授权与令牌<small>管理已连接的应用和个人令牌。</small></span><Icon name="chevronright" size={15}/></button>
            <button className="st-item" onClick={() => manage('操作记录')}><span className="st-pic"><Icon name="list" size={17}/></span><span className="st-line">操作记录</span><Icon name="chevronright" size={15}/></button>
            <Choice icon={<Icon name="plug" />} onClick={() => manage('接入 AI')}>复制接入指令</Choice>
          </> : <>
            <Choice icon={<Icon name="plug" />} onClick={() => openPanel(<Suspense fallback={null}><AiSettings /></Suspense>)}>接入 AI</Choice>
            <p>复制接入指令，管理授权和个人令牌，查看 AI 的操作记录。</p>
          </>}
        </>
      )}
    </div>
  )
}
