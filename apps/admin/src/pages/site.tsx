import { useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { api, setSession, useGet, useSession } from '../api'
import { LIMITS, REGISTRATION, ROLES, ROLE_LIMIT, ROLE_NOTES, TOOL_NAMES, TOOLS, TTL } from '../labels'
import type { Limit, Role } from '../labels'
import { Btn, CopyValue, Icon, Options, Table, Tag, toast } from '../ui'
import { auditColumns } from './lists'
import type { AuditRow } from './lists'

const Pending = ({ error, reload }: { error?: string; reload: () => void }) =>
  error ? <p role="alert" className="error">{error}　<Btn className="ad-btn ad-link" onClick={reload}>重新加载</Btn></p> : <p className="empty">正在加载…</p>

export function Home() {
  const { data, error, reload } = useGet<{ users: number; writers: number; tools: number; disabled: number; recent: AuditRow[] }>('/overview')
  const settings = useGet<Settings>('/settings')
  if (!data) return <Pending error={error} reload={reload} />
  const cards = [
    ['用户总数', data.users, '#users'], ['读写权限', data.writers, '#users?role=writer'],
    ['MCP 工具', data.tools, '#tools'], ['停用用户', data.disabled, '#users?role=disabled'],
  ] as const
  return (
    <>
      <div className="ad-stats">{cards.map(([t, n, href]) => <a key={t} className="ad-btn" href={href}>
        <span>{t}<Icon name="chevronright" size={14} /></span><b>{n}</b>
      </a>)}</div>
      <div className="ad-site"><Icon name="cloud" size={24} /><div><b>默认登录服务</b>
        <p>{settings.data ? settings.data.login_origin || settings.data.site_url : settings.error || '正在加载…'}</p>
      </div><a href="#params" className="ad-btn ad-link">修改地址</a></div>
      <div className="ad-line"><h3>最近操作</h3><a href="#audit" className="ad-btn ad-link">查看全部</a></div>
      <Table columns={auditColumns} rows={data.recent.slice(0, 3)} />
    </>
  )
}

export function Roles() {
  const { data, error, reload } = useGet<{ items: { role: Role; sync: boolean; mcp: Limit; admin: boolean; count: number }[] }>('/roles')
  if (!data) return <Pending error={error} reload={reload} />
  return (
    <>
      <p>内置角色决定权限上限。用户可以在个人设置中收紧 AI 权限。管理员无法查看其他用户的任务。</p>
      <Table rows={data.items.map((r) => ({ ...r, id: r.role }))} columns={[
        { title: '角色名称', cell: r => <details><summary>{ROLES[r.role]}</summary><small>{r.role} · {ROLE_NOTES[r.role]}</small></details> },
        { title: '云端同步', cell: r => r.sync ? <Tag tone="ok">允许</Tag> : <Tag>暂停</Tag> },
        { title: 'MCP 权限', cell: r => LIMITS[r.mcp] },
        { title: '管理后台', cell: r => r.admin ? '允许' : '—' },
        { title: '成员数', cell: (r) => r.count },
        { title: '操作', cell: (r) => <a href={`#users?role=${r.role}`} className="ad-btn ad-link">查看成员</a> },
      ]} />
    </>
  )
}

interface Settings {
  site_url: string; login_origin: string; site_name: string; registration: keyof typeof REGISTRATION; default_role: Exclude<Role, 'admin'>; mcp_enabled: boolean
  access_token_ttl: keyof typeof TTL; rate_limit: number; allowed_tools: string[]
  mcp_url: string; tools: { name: string; write: boolean }[]
}
const save = (body: Partial<Settings>) => api<Settings>('/settings', { method: 'PATCH', body })

export function Params() {
  const { data, error, reload } = useGet<Settings>('/settings')
  return data ? <ParamsForm key={JSON.stringify(data)} data={data} reload={reload} /> : <Pending error={error} reload={reload} />
}

function ParamsForm({ data, reload }: { data: Settings; reload: () => void }) {
  const session = useSession()!
  const [name, setName] = useState(data.site_name)
  const [role, setRole] = useState(data.default_role)
  const [address, setAddress] = useState(data.login_origin || data.site_url)
  const [error, setError] = useState('')
  const [invalid, setInvalid] = useState(false)
  const [restore, setRestore] = useState(false)
  const [busy, setBusy] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const { admin: _, ...assignable } = ROLES
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    const patch: Partial<Settings> = {}
    if (name.trim() !== data.site_name) patch.site_name = name.trim()
    if (role !== data.default_role) patch.default_role = role
    const value = address.trim()
    if (restore) patch.login_origin = ''
    else if (value !== (data.login_origin || data.site_url)) {
      try {
        const url = new URL(value)
        if (!/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(value) || (url.protocol !== 'https:' &&
          !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && value !== data.site_url)) throw Error()
        patch.login_origin = value === data.site_url ? '' : url.origin
      } catch {
        setError('请填写有效的 HTTPS 站点根地址，不含路径、参数或账号。')
        setInvalid(true)
        input.current?.focus()
        return
      }
    }
    setError('')
    setBusy(true)
    try {
      const next = await save(patch)
      if (next.site_name !== session.site_name) setSession({ ...session, site_name: next.site_name })
      toast('保存成功')
      reload()
    } catch (x) {
      setError((x as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const updateAddress = (value: string, reset = false) => { setRestore(reset); setAddress(value); setInvalid(false); setError('') }
  return (
    <form className="ad-form" onSubmit={submit}>
      <h3>登录与部署</h3>
      <p>首次登录会自动连接默认服务。修改后仅影响后续新登录，不迁移已有账号和数据。</p>
      <div className="ad-field">
        <label htmlFor="ad-server"><b>默认服务地址</b></label>
        <div className="ad-address">
          <input ref={input} id="ad-server" type="text" inputMode="url" required maxLength={512} value={address}
            autoComplete="off" spellCheck={false} aria-invalid={invalid} aria-describedby="ad-hint ad-url-error"
            placeholder="https://todo.example.com" onChange={e => updateAddress(e.target.value)} />
          <Btn className="ad-btn" icon="rotateccw" onClick={() => updateAddress(data.site_url, true)}>恢复默认</Btn>
        </div>
        <small id="ad-hint">登录凭据将提交给该站点。自部署请填写可信的 HTTPS 站点根地址。</small>
        {invalid && <span id="ad-url-error" className="ad-error" role="alert">{error}</span>}
      </div>
      <div className="ad-strip"><Icon name="cloud" size={17} /><div><b>当前生效</b>　{data.login_origin || data.site_url}</div></div>
      <h3>站点与账号</h3>
      <label className="ad-field"><b>站点名称</b><input required maxLength={80} value={name} onChange={e => setName(e.target.value)} /></label>
      <label className="ad-field"><b>新用户默认权限</b>
        <select aria-label="新用户默认权限" value={role} onChange={e => setRole(e.target.value as Settings['default_role'])}>
          <Options map={assignable} />
        </select>
        <small>{ROLE_LIMIT[role]}，仅对之后注册的用户生效。</small>
      </label>
      <div className="ad-line"><b>注册方式</b><a href="#strategy" className="ad-btn ad-link">{REGISTRATION[data.registration]} · 前往修改</a></div>
      <div className="ad-line ad-actions"><button className="ad-btn ad-primary" disabled={busy}>保存更改</button>
        {!!error && !invalid && <span className="ad-error" role="alert">{error}</span>}
      </div>
    </form>
  )
}

export function Strategy() {
  const { data, error, reload } = useGet<Settings>('/settings')
  return data ? <StrategyForm key={JSON.stringify(data)} data={data} reload={reload} /> : <Pending error={error} reload={reload} />
}

function StrategyForm({ data, reload }: { data: Settings; reload: () => void }) {
  const [form, setForm] = useState({ ...data, rate_limit: String(data.rate_limit) })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const rate = useRef<HTMLInputElement>(null)
  const set = (part: Partial<typeof form>) => setForm({ ...form, ...part })
  const n = Number(form.rate_limit)
  const badRate = !Number.isInteger(n) || n < 1 || n > 3000
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (badRate) {
      setError('每用户每分钟请求上限需为 1 至 3000 的整数')
      return rate.current!.focus()
    }
    setError('')
    setBusy(true)
    try {
      const { registration, mcp_enabled, access_token_ttl, allowed_tools } = form
      await save({ registration, mcp_enabled, access_token_ttl, allowed_tools, rate_limit: n })
      toast('保存成功')
      reload()
    } catch (x) {
      setError((x as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form className="ad-form" onSubmit={submit} noValidate>
      <h3>账号与 AI 接入</h3>
      <label className="ad-field"><b>注册方式</b><select value={form.registration} onChange={e => set({ registration: e.target.value as Settings['registration'] })}><Options map={REGISTRATION} /></select></label>
      <label className="ad-field"><b>访问令牌有效期</b>
        <select value={form.access_token_ttl} onChange={e => set({ access_token_ttl: +e.target.value as Settings['access_token_ttl'] })}><Options map={TTL} /></select>
      </label>
      <label className="ad-field"><b>每用户每分钟请求上限</b>
        <input aria-label="每用户每分钟请求上限" ref={rate} type="number" min={1} max={3000} step={1} value={form.rate_limit} aria-invalid={!!error && badRate} onChange={e => set({ rate_limit: e.target.value })} />
      </label>
      <label className="ad-switch"><input type="checkbox" checked={form.mcp_enabled} onChange={e => set({ mcp_enabled: e.target.checked })} />启用 MCP</label>
      <h3>可用工具</h3><p>修改对下次调用生效。仍受账号角色、个人设置和单次授权范围限制。</p>
      <div className="ad-tools">{data.tools.map(t => <label key={t.name} className="ad-switch" title={t.name + (t.write ? ' · 写入 · ' : ' · 查询 · ') + (TOOLS[t.name] ?? '')}>
        <input type="checkbox" aria-label={`允许 ${t.name}`} checked={form.allowed_tools.includes(t.name)}
          onChange={e => set({ allowed_tools: e.target.checked ? [...form.allowed_tools, t.name] : form.allowed_tools.filter(x => x !== t.name) })} />
        {TOOL_NAMES[t.name] ?? t.name}
      </label>)}</div>
      <div className="ad-line ad-actions"><button className="ad-btn ad-primary" disabled={busy}>保存策略</button>
        {error && <span role="alert" className="ad-error">{error}</span>}
      </div>
    </form>
  )
}

export function Tools() {
  const [q, setQ] = useState('')
  const { data, error, reload } = useGet<Settings>('/settings')
  if (!data) return <Pending error={error} reload={reload} />
  const on = (name: string) => data.mcp_enabled && data.allowed_tools.includes(name)
  return (
    <>
      <div className="ad-line ad-filter">
        <label><Icon name="search" size={16} /><input type="search" aria-label="查找工具" placeholder="查找工具" value={q} onChange={e => setQ(e.target.value)} /></label>
        <a className="ad-btn" href="#strategy">管理接入策略</a>
      </div>
      {!data.mcp_enabled && <p>站点当前已关闭 MCP，所有工具都不可调用。</p>}
      <Table rows={data.tools.filter(t => (t.name + (TOOL_NAMES[t.name] ?? '') + (TOOLS[t.name] ?? '')).toLowerCase().includes(q.trim().toLowerCase())).map((t) => ({ ...t, id: t.name }))} columns={[
        { title: '工具名称', cell: (t) => <code>{t.name}</code> },
        { title: '类型', cell: t => t.write ? '写入' : '查询' },
        { title: '工具说明', className: 'wrap', cell: t => <details><summary>{TOOL_NAMES[t.name] ?? t.name}</summary><small>{TOOLS[t.name]}</small></details> },
        { title: '状态', cell: (t) => (on(t.name) ? <Tag tone="ok">已启用</Tag> : <Tag tone="mute">已禁用</Tag>) },
      ]} />
      <CopyValue label="MCP 地址" value={data.mcp_url} />
    </>
  )
}
