import { AuthorizationResult, EntryResult } from '../account/AuthFrame'
import sprout from '../sprout.svg'
import type { Api } from '@tempolist/sync'
import { useState } from 'react'
import type { FormEvent } from 'react'
import { closeAllPanels, closePanel, notify, useApp } from '../store'
import { Icon, IconButton } from '../ui'
import { AI, NeedServer, Waiting, useAccountApi, useLoad, why } from './Access'
import type { AiInfo, Tool } from './Access'
import { redeem, setup } from './setup'
import type { Client, Method } from './setup'
import './ai.css'

interface Grant {
  id: string; kind: 'oauth' | 'pat' | 'pair'; name: string; tools: string[]; status: 'active' | 'expired' | 'revoked'
  effective_tools: string[]; expires_at: string | null; last_used_at: string | null
}
interface Call { id: number; client_name: string; tool: string; result: 'ok' | 'denied' | 'error'; reason: string; created_at: string }

const TABS = ['接入 AI', '授权管理', '个人令牌', '操作记录'] as const
const KINDS = { oauth: 'OAuth', pat: '个人令牌', pair: '配对码' }
const STATUS = { active: '有效', expired: '已过期', revoked: '已吊销' }
const RESULTS = { ok: '成功', denied: '已拒绝', error: '失败' }
const REASONS: Record<string, string> = {
  site: '管理员未开放', role: '账号角色不允许', personal: '个人权限不允许', credential: '授权时未勾选', expired: '凭据已过期', revoked: '凭据已吊销',
  rate_limit: '请求过于频繁', unknown_tool: '没有这个工具', internal: '服务器出错', invalid: '参数无效', missing: '任务不存在', conflict: '任务刚被其他设备修改',
}

const useTime = () => {
  const timeZone = useApp((s) => s.timezone)
  return (iso: string) => new Date(iso).toLocaleString('zh-CN', { timeZone, dateStyle: 'medium', timeStyle: 'short' })
}
async function copy(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    notify('已复制')
  } catch {
    prompt('请手动复制', text)
  }
}
const defaults = (tools: Tool[]) => tools.filter((t) => !t.write).map((t) => t.name)

function Segment<T extends string>({ items, value, onPick, label }: { items: readonly T[]; value: T; onPick: (v: T) => void; label: string }) {
  return (
    <div className="aiSeg" role="group" aria-label={label}>
      {items.map((x) => <button type="button" key={x} className={x === value ? 'on' : ''} aria-pressed={x === value} onClick={() => onPick(x)}>{x}</button>)}
    </div>
  )
}
function ToolChoices({ tools, picked, onPick }: { tools: Tool[]; picked: string[]; onPick: (names: string[]) => void }) {
  return [false, true].map((write) => {
    const group = tools.filter((t) => t.write === write)
    return group.length > 0 && (
      <div key={String(write)} role="group" aria-label={write ? '写入' : '查询'}>
        <h3>{write ? '写入，请逐项选择' : '查询'}</h3>
        <div className="aiChoices">
          {group.map(({ name, title }) => (
            <label key={name} title={name}>
              <input type="checkbox" checked={picked.includes(name)}
                onChange={(e) => onPick(tools.map((t) => t.name).filter((n) => (n === name ? e.target.checked : picked.includes(n))))} />
              {title}
            </label>
          ))}
        </div>
      </div>
    )
  })
}

/** 个人 AI 设置：接入指令、授权管理、个人令牌与配对码、操作记录。 */
export function AiSettings({ page, change }: { page?: string; change?: (page: string) => void } = {}) {
  const api = useAccountApi()
  const { data, error, reload } = useLoad<AiInfo>(api, AI)
  const [active, setActive] = useState<(typeof TABS)[number]>('接入 AI')
  const tab = page === '授权与令牌' ? '授权管理' : page === '新建个人令牌' ? '个人令牌' : page === '操作记录' ? '操作记录' : page ? '接入 AI' : active
  const setTab = (next: (typeof TABS)[number]) => change ? change(next === '授权管理' ? '授权与令牌' : next === '个人令牌' ? '新建个人令牌' : next) : setActive(next)
  return (
    <div className="settings aiPanel">
      <h2><button onClick={() => closePanel()}><Icon name="chevronleft" size={19} />AI 与同步</button><IconButton icon="x" label="关闭设置" onClick={closeAllPanels} /></h2>
      {!api ? <NeedServer /> : (
        <>
          <div className="aiSeg" role="tablist" aria-label="AI 接入">
            {TABS.map((t) => <button key={t} role="tab" className={t === tab ? 'on' : ''} aria-selected={t === tab} onClick={() => setTab(t)}>{t}</button>)}
          </div>
          <div role="tabpanel" aria-label={tab}>
            {tab === '授权管理' ? <Grants api={api} />
              : tab === '操作记录' ? <Calls api={api} />
                : !data ? <Waiting error={error} retry={reload} />
                  : tab === '接入 AI' ? <Connect url={data.url} toTokens={() => setTab('个人令牌')} />
                    : <Tokens api={api} info={data} onSaved={() => setTab('授权管理')} />}
          </div>
        </>
      )}
    </div>
  )
}

function Connect({ url, toTokens }: { url: string; toTokens: () => void }) {
  const [client, setClient] = useState<Client>('Claude Code')
  const [method, setMethod] = useState<Method>('OAuth')
  // 地址会拼进终端命令，来自服务器的内容不符合预期格式时不生成。
  if (!/^https?:\/\/[\w.:[\]-]+\/mcp$/.test(url)) return <p role="alert">服务器提供的接入地址无效，请联系管理员检查公网地址设置</p>
  const { command, instruction } = setup(client, method, url)
  return (
    <>
      <h3>选择客户端</h3>
      <Segment label="客户端" items={['Claude Code', 'Codex']} value={client} onPick={setClient} />
      <h3>连接方式</h3>
      <Segment label="连接方式" items={['OAuth', '个人令牌']} value={method} onPick={setMethod} />
      <div className="aiBox">
        <b>一行指令交给 AI</b>
        <p>{method === 'OAuth' ? '复制后发给所选客户端。首次连接会打开浏览器，由你核对账号和工具后确认。'
          : '先在本机把令牌配置为环境变量 SHIXU_MCP_TOKEN，再启动客户端。不要把令牌发给 AI。'}</p>
        <button className="solid" onClick={() => void copy(instruction)}><Icon name="copy" size={16} />复制给 {client}</button>
      </div>
      <h3>终端命令</h3>
      <pre>{command}</pre>
      <button className="aiLink" onClick={() => void copy(command)}><Icon name="copy" size={15} />复制命令</button>
      {method === '个人令牌' && <button className="aiLink" onClick={toTokens}>创建令牌或配对码</button>}
      <p>已有名为 shixu 的服务时，命令只显示它的配置，不会覆盖。{client === 'Claude Code' && method === '个人令牌' && '这项配置写在当前目录的 .mcp.json，只包含变量名。首次在该目录启动时，Claude Code 会请你批准。'}</p>
    </>
  )
}

function Grants({ api }: { api: Api }) {
  const { data, error, reload } = useLoad<Grant[]>(api, '/api/v2/ai/credentials')
  const [asking, setAsking] = useState('')
  const time = useTime()
  if (!data) return <Waiting error={error} retry={reload} />
  const revoke = async (id: string) => {
    if (asking !== id) return setAsking(id)
    try {
      await api.request('DELETE', `/api/v2/ai/credentials/${id}`)
      notify('已吊销')
    } catch (e) {
      notify(why(e))
    }
    setAsking('')
    reload()
  }
  if (!data.length) return <p>还没有授权记录</p>
  return data.map((g) => (
    <div className="aiBox" key={g.id}>
      <div className="aiRow">
        <b>{g.name}</b>
        {g.status === 'active' && <button className="red" onClick={() => void revoke(g.id)}>{asking === g.id ? '确认吊销' : '吊销'}</button>}
      </div>
      <p>
        {KINDS[g.kind]} · {STATUS[g.status]}<br />
        最近使用 {g.last_used_at ? time(g.last_used_at) : '尚未使用'}<br />
        到期时间 {g.expires_at ? time(g.expires_at) : '长期'}
      </p>
      <details><summary>当前可用工具 {g.effective_tools.length} / {g.tools.length}</summary>{g.effective_tools.join('、') || '暂无可用工具'}</details>
    </div>
  ))
}

function Tokens({ api, info, onSaved }: { api: Api; info: AiInfo; onSaved: () => void }) {
  const [name, setName] = useState('')
  const [days, setDays] = useState('30')
  const [picked, setPicked] = useState(() => defaults(info.tools))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [made, setMade] = useState<{ token?: string; code?: string }>()
  const make = async (kind: 'tokens' | 'pairing') => {
    setBusy(true)
    setError('')
    try {
      setMade(await api.request('POST', `/api/v2/ai/${kind}`, { name: name.trim(), days: days ? +days : null, tools: picked }))
    } catch (e) {
      setError(why(e))
    }
    setBusy(false)
  }
  if (made) {
    const secret = (made.token ?? made.code)!
    const command = made.code && redeem(info.url.replace(/\/mcp$/, ''), made.code)
    return (
      <>
        <h3>仅此一次可见</h3>
        <pre>{secret}</pre>
        <button className="solid" onClick={() => void copy(secret)}><Icon name="copy" size={16} />复制</button>
        <button className="aiLink" onClick={onSaved}>我已保存</button>
        {command ? (
          <>
            <p>5 分钟内有效，只能使用一次。在 macOS 或 Linux 终端运行下面的命令，令牌会写入该终端的 SHIXU_MCP_TOKEN，再从同一终端启动客户端。</p>
            <pre>{command}</pre>
            <button className="aiLink" onClick={() => void copy(command)}><Icon name="copy" size={15} />复制命令</button>
          </>
        ) : <p>在本机把它配置为环境变量 SHIXU_MCP_TOKEN，再启动客户端。不要发给 AI，也不要写进项目文件。没有保存时，吊销后重新创建。</p>}
      </>
    )
  }
  const blocked = busy || !name.trim() || !picked.length
  return (
    <form onSubmit={(e: FormEvent) => { e.preventDefault(); void make('tokens') }}>
      <h3>新建令牌</h3>
      <input id="aiLabel" aria-label="名称" maxLength={64} placeholder="名称，例如工作电脑" value={name} onChange={(e) => setName(e.target.value)} />
      <select aria-label="有效期" value={days} onChange={(e) => setDays(e.target.value)}>
        <option value="7">7 天</option><option value="30">30 天</option><option value="90">90 天</option><option value="">长期有效</option>
      </select>
      {info.tools.length ? <ToolChoices tools={info.tools} picked={picked} onPick={setPicked} />
        : <p>当前没有可授权的工具，请先在「AI 与同步」中开启 AI 访问权限</p>}
      {error && <p role="alert" className="red">{error}</p>}
      <div className="aiRow">
        <button className="solid" disabled={blocked}>创建令牌</button>
        <button type="button" className="aiLink" disabled={blocked} onClick={() => void make('pairing')}>生成配对码</button>
      </div>
      <p>配对码用来把令牌带到另一台设备，5 分钟内有效，只能使用一次。</p>
    </form>
  )
}

function Calls({ api }: { api: Api }) {
  const [result, setResult] = useState('')
  return (
    <>
      <div className="aiRow">
        <p>只记录工具和结果，不含任务内容。</p>
        <select aria-label="结果" value={result} onChange={(e) => setResult(e.target.value)}>
          <option value="">全部</option>
          {Object.entries(RESULTS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </div>
      <CallPage key={result} api={api} result={result} />
    </>
  )
}
/** 一页记录，展开后在末尾接上更早的一页。 */
function CallPage({ api, result, before }: { api: Api; result: string; before?: number }) {
  const query = new URLSearchParams({ ...(result && { result }), ...(before && { before: String(before) }) })
  const { data, error, reload } = useLoad<{ items: Call[]; has_more: boolean }>(api, `/api/v2/ai/calls?${query}`)
  const [more, setMore] = useState(false)
  const time = useTime()
  if (!data) return <Waiting error={error} retry={reload} />
  if (!data.items.length) return <p>暂无调用记录</p>
  return (
    <>
      {data.items.map((c) => (
        <div className="aiBox" key={c.id}>
          <b>{c.tool === 'unknown' ? '未知工具' : c.tool} · {RESULTS[c.result]}</b>
          <p>{c.client_name} · {time(c.created_at)}{c.reason && ` · ${REASONS[c.reason] ?? c.reason}`}</p>
        </div>
      ))}
      {data.has_more && (more ? <CallPage api={api} result={result} before={data.items.at(-1)!.id} />
        : <button className="aiLink" onClick={() => setMore(true)}>加载更早的记录</button>)}
    </>
  )
}

interface Request { client_name: string; redirect_uri: string; redirect_host: string; account: string; tools: Tool[] }

/** OAuth 授权确认页，由 account 在 /oauth/authorize 路由渲染。 */
export default function OAuthConsent({ changeAccount }: { changeAccount?: () => void }) {
  const [decision, setDecision] = useState<boolean>()
  const api = useAccountApi()
  const { data, error, reload } = useLoad<Request>(api, `/api/v2/oauth/request${location.search}`)
  const [choice, setPicked] = useState<string[]>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState('')
  if (decision !== undefined) return <AuthorizationResult allowed={decision} back={() => location.assign('/')} />
  if (!data && error) return <EntryResult title={error.includes('过期') ? '授权请求已过期' : '无法确认授权'} note={error} action="重试" onAction={reload}/>
  if (!data) return <div className="siteForm consent">
      <div className="e-identity" aria-hidden="true"><img src={sprout} alt=""/><span>···</span><b><Icon name="plug" size={25}/></b></div><Waiting error={error} retry={reload} /></div>
  const picked = choice ?? defaults(data.tools)
  const answer = async (allow: boolean) => {
    setBusy(true)
    setFailed('')
    try {
      const params = Object.fromEntries(new URLSearchParams(location.search))
      const { redirect } = await api!.request<{ redirect: string }>('POST', '/api/v2/oauth/approve', { ...params, allow, tools: allow ? picked : [] })
      location.assign(redirect)
      setDecision(allow)
    } catch (e) {
      setFailed(why(e))
      setBusy(false)
    }
  }
  return (
    <div className="e-form">
      <div className="e-identity" aria-hidden="true"><img src={sprout} alt=""/><span>···</span><b><Icon name="plug" size={25}/></b></div>
      <div className="e-intro">
        <h1 aria-label={data.client_name + ' 请求访问你的清单'}>允许访问你的清单？</h1>
        <p>{data.client_name} 申请以下权限。名称由对方自行填写，请确认这是你刚刚发起的连接。</p>
      </div>
      <div className="e-account"><span>{data.account}</span>{changeAccount && <button className="e-link" disabled={busy} onClick={changeAccount}>切换账号</button>}</div>
      {data.tools.length ? <div className="e-scopes"><ToolChoices tools={data.tools} picked={picked} onPick={setPicked} /></div>
        : <p role="status">当前没有可授权的工具。请先在「AI 接入」中开启访问权限，再回到这里<button className="siteLink" onClick={reload}>重新检查</button></p>}
      <p className="e-muted">授权后将返回 <b>{data.redirect_host}</b>，可在「AI 接入」中撤销授权。<code>{data.redirect_uri}</code></p>
      {failed && <p role="alert" className="e-error">{failed}</p>}
      <div className="e-pair">
        <button className="e-secondary" disabled={busy} onClick={() => void answer(false)}>拒绝</button>
        <button className="e-primary" disabled={busy || !picked.length} onClick={() => void answer(true)}>允许</button>
      </div>
    </div>
  )
}
