import { useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { api, setSession, useGet, useSession } from '../api'
import type { icons } from '../icons'
import { REGISTRATION, ROLES, ROLE_LIMIT, ROLE_NOTES, TOOLS, TTL } from '../labels'
import type { Limit, Role } from '../labels'
import { Btn, CopyValue, Icon, Modal, Options, Table, Tag, toast } from '../ui'
import { auditColumns } from './lists'
import type { AuditRow } from './lists'

const Pending = ({ error, reload }: { error?: string; reload: () => void }) =>
  error ? <p role="alert" className="error">{error}　<Btn className="link" onClick={reload}>重新加载</Btn></p> : <p className="empty">正在加载…</p>

export function Home() {
  const { data, error, reload } = useGet<{ users: number; writers: number; tools: number; disabled: number; recent: AuditRow[] }>('/overview')
  if (!data) return <Pending error={error} reload={reload} />
  const cards: [string, number, keyof typeof icons, string][] = [
    ['用户总数', data.users, 'users', '#users'], ['读写权限', data.writers, 'shieldcheck', '#users?role=writer'],
    ['MCP 工具', data.tools, 'blocks', '#tools'], ['停用用户', data.disabled, 'userx', '#users?role=disabled'],
  ]
  return (
    <>
      <div className="cards">{cards.map(([t, n, icon, href]) => <a key={t} href={href}><Icon name={icon} size={38} /><div>{t}<strong>{n}</strong></div></a>)}</div>
      <h2>最近操作<a href="#audit" className="link">查看全部</a></h2>
      <Table columns={auditColumns} rows={data.recent} />
    </>
  )
}

export function Roles() {
  const { data, error, reload } = useGet<{ items: { role: Role; sync: boolean; mcp: Limit; admin: boolean; count: number }[] }>('/roles')
  if (!data) return <Pending error={error} reload={reload} />
  const allow = (ok: boolean) => (ok ? <Tag tone="ok">允许</Tag> : <Tag tone="bad">禁止</Tag>)
  return (
    <>
      <div className="note">内置角色限制 AI 的最高权限，用户可在个人设置中进一步收紧。仅超级管理员可进入管理后台。</div>
      <Table rows={data.items.map((r) => ({ ...r, id: r.role }))} columns={[
        { title: '角色名称', cell: (r) => ROLES[r.role] },
        { title: '角色标识', cell: (r) => r.role },
        { title: '说明', className: 'wrap', cell: (r) => ROLE_NOTES[r.role] },
        { title: '云端同步', cell: (r) => allow(r.sync) },
        { title: 'MCP 查询', cell: (r) => allow(r.mcp !== 'off') },
        { title: 'MCP 编辑', cell: (r) => allow(r.mcp === 'write') },
        { title: '管理后台', cell: (r) => allow(r.admin) },
        { title: '成员数', cell: (r) => r.count },
        { title: '操作', cell: (r) => <a href={`#users?role=${r.role}`} className="link"><Icon name="users" />查看成员</a> },
      ]} />
    </>
  )
}

interface Settings {
  site_name: string; registration: keyof typeof REGISTRATION; default_role: Exclude<Role, 'admin'>; mcp_enabled: boolean
  access_token_ttl: keyof typeof TTL; rate_limit: number; allowed_tools: string[]
  mcp_url: string; tools: { name: string; write: boolean }[]
}
const save = (body: Partial<Settings>) => api<Settings>('/settings', { method: 'PATCH', body })

export function Params() {
  const { data, error, reload } = useGet<Settings>('/settings')
  const session = useSession()!
  const [edit, setEdit] = useState<'site_name' | 'default_role' | null>(null)
  const [value, setValue] = useState('')
  if (!data) return <Pending error={error} reload={reload} />
  const open = (key: 'site_name' | 'default_role') => { setValue(data[key]); setEdit(key) }
  const submit = async () => {
    const next = await save({ [edit!]: value })
    if (next.site_name !== session.site_name) setSession({ ...session, site_name: next.site_name })
    setEdit(null)
    toast('保存成功')
    reload()
  }
  const { admin: _, ...assignable } = ROLES
  return (
    <>
      <Table rows={[
        { id: 'site_name', name: '站点名称', value: data.site_name, note: '显示在登录页和后台标题', action: <Btn icon="pencil" className="link" onClick={() => open('site_name')}>修改</Btn> },
        { id: 'default_role', name: '新用户默认权限', value: ROLES[data.default_role], note: '只影响之后注册的账号，已有用户不变', action: <Btn icon="pencil" className="link" onClick={() => open('default_role')}>修改</Btn> },
        { id: 'registration', name: '注册方式', value: REGISTRATION[data.registration], note: '在接入策略中修改', action: <a href="#strategy" className="link">前往修改</a> },
      ]} columns={[
        { title: '参数名称', cell: (r) => r.name },
        { title: '参数键名', cell: (r) => r.id },
        { title: '参数值', cell: (r) => <Tag>{r.value}</Tag> },
        { title: '说明', cell: (r) => r.note },
        { title: '操作', cell: (r) => r.action },
      ]} />
      {edit && (
        <Modal title="修改参数" onClose={() => setEdit(null)} onSubmit={submit}>
          {edit === 'site_name'
            ? <label>站点名称<input required maxLength={80} value={value} onChange={(e) => setValue(e.target.value)} /></label>
            : <>
              <label>新用户默认权限
                <select value={value} onChange={(e) => setValue(e.target.value)}>
                  <Options map={Object.fromEntries(Object.entries(assignable).map(([k, t]) => [k, `${t} · ${ROLE_LIMIT[k as Role]}`]))} />
                </select>
              </label>
              <div className="note">只影响之后注册的账号，已有用户不变。选择停用用户时，新账号需由管理员启用后才能使用。</div>
            </>}
        </Modal>
      )}
    </>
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
    <form className="strategy" onSubmit={submit} noValidate>
      <div className="note">可用工具取站点、角色、个人设置和单次授权四者的交集。保存后对下一次调用生效，已有授权不会被删除。</div>
      <div className="query">
        <label>注册方式<select value={form.registration} onChange={(e) => set({ registration: e.target.value as Settings['registration'] })}><Options map={REGISTRATION} /></select></label>
        <label>访问令牌有效期
          <select value={form.access_token_ttl} onChange={(e) => set({ access_token_ttl: +e.target.value as Settings['access_token_ttl'] })}><Options map={TTL} /></select>
        </label>
        <label>每用户每分钟请求上限
          <input ref={rate} type="number" min={1} max={3000} step={1} value={form.rate_limit} aria-invalid={!!error && badRate} onChange={(e) => set({ rate_limit: e.target.value })} />
        </label>
        <label><input type="checkbox" checked={form.mcp_enabled} onChange={(e) => set({ mcp_enabled: e.target.checked })} />启用 MCP</label>
      </div>
      <Table rows={data.tools.map((t) => ({ ...t, id: t.name }))} columns={[
        {
          title: '允许', cell: (t) => <input type="checkbox" aria-label={`允许 ${t.name}`} checked={form.allowed_tools.includes(t.name)}
            onChange={(e) => set({ allowed_tools: e.target.checked ? [...form.allowed_tools, t.name] : form.allowed_tools.filter((x) => x !== t.name) })} />,
        },
        { title: '名称', cell: (t) => t.name },
        { title: '类别', cell: (t) => (t.write ? <Tag>写入</Tag> : <Tag tone="ok">查询</Tag>) },
      ]} />
      {error && <p role="alert" className="error">{error}</p>}
      <button className="btn blue" disabled={busy}>保存策略</button>
    </form>
  )
}

export function Tools() {
  const { data, error, reload } = useGet<Settings>('/settings')
  if (!data) return <Pending error={error} reload={reload} />
  const on = (name: string) => data.mcp_enabled && data.allowed_tools.includes(name)
  return (
    <>
      <div className="note"><CopyValue label="MCP 地址" value={data.mcp_url} />{!data.mcp_enabled && '站点当前已关闭 MCP，所有工具都不可调用。'}</div>
      <Table rows={data.tools.map((t) => ({ ...t, id: t.name }))} columns={[
        { title: '工具名称', cell: (t) => t.name },
        { title: '访问类型', cell: (t) => (t.write ? <Tag>写入</Tag> : <Tag tone="ok">查询</Tag>) },
        { title: '工具说明', className: 'wrap', cell: (t) => TOOLS[t.name] },
        { title: '状态', cell: (t) => (on(t.name) ? <Tag tone="ok">已启用</Tag> : <Tag tone="mute">已禁用</Tag>) },
      ]} />
    </>
  )
}
