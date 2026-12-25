import { useState } from 'react'
import { api, request, useGet, useSession } from '../api'
import { LIMITS, ROLES, ROLE_LIMIT, time } from '../labels'
import type { Limit, Role } from '../labels'
import { Btn, CopyValue, Icon, ListPage, Modal, Options, Tag, toast } from '../ui'
import type { Filters, ListContext } from '../ui'
import { InviteDialog } from './InviteDialog'

interface User { id: string; email: string; name: string; role: Role; mcp_limit: Limit; created_at: string; last_seen_at: string | null }
type Open = { kind: 'detail' | 'reset'; user: User } | { kind: 'role'; users: User[] } | { kind: 'invite' } | null

export function Users({ initial }: { initial: Filters }) {
  const me = useSession()!.user.id
  const roles = useGet<{ items: { role: Role; count: number }[] }>('/roles')
  const [sort, setSort] = useState('-last_seen_at')
  const [open, setOpen] = useState<Open>(null)
  const [reloadList, setReload] = useState<() => void>()
  const close = () => setOpen(null)
  const ask = (next: Open, ctx: ListContext<User>) => { setReload(() => ctx.reload); setOpen(next) }

  const exportCsv = async (filters: Filters) => {
    try {
      const r = await request(`/admin/users/export?${new URLSearchParams({ ...filters, sort })}`)
      const a = document.createElement('a')
      a.href = URL.createObjectURL(await r.blob())
      a.download = '时序清单-用户列表.csv'
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 3000)
    } catch (e) {
      toast((e as Error).message)
    }
  }
  return (
    <>
      <ListPage<User>
        path="/users" initial={initial} extra={{ sort }}
        fields={[
          { name: 'q', label: '用户账号', placeholder: '请输入邮箱、名称或编号' },
          { name: 'role', label: '用户角色', options: { ...ROLES, writer: 'MCP 可读写' } },
          { name: 'status', label: '状态', options: { active: '正常', disabled: '停用' } },
        ]}
        pickable={(u) => u.id !== me} pickLabel={(u) => u.email}
        aside={(ctx) => <RoleTree items={roles.data?.items ?? []} role={ctx.filters.role ?? ''} onPick={(role) => ctx.setFilters({ role })} />}
        bar={(ctx) => <>
          <Btn icon="userplus" className="btn soft" onClick={() => ask({ kind: 'invite' }, ctx)}>邀请用户</Btn>
          <Btn icon="pencil" className="btn mint" disabled={!ctx.picked.length} onClick={() => ask({ kind: 'role', users: ctx.picked }, ctx)}>
            批量授权{ctx.picked.length > 0 && ` (${ctx.picked.length})`}
          </Btn>
          <Btn icon="download" className="btn orange" disabled={!ctx.total} onClick={() => exportCsv(ctx.filters)}>导出</Btn>
        </>}
        columns={(ctx) => [
          { title: '用户编号', cell: (u) => <span title={u.id}>{u.id.slice(0, 8)}</span> },
          { title: '用户账号', cell: (u) => u.email },
          { title: '名称', cell: (u) => u.name },
          { title: '角色', cell: (u) => <Tag>{ROLES[u.role]}</Tag> },
          { title: 'MCP 权限上限', cell: (u) => LIMITS[u.mcp_limit] },
          { title: '状态', cell: (u) => (u.role === 'disabled' ? <Tag tone="bad">停用</Tag> : <Tag tone="ok">正常</Tag>) },
          {
            title: '最近访问', cell: (u) => time(u.last_seen_at) || '从未',
            head: <Btn className="" title="切换排序" onClick={() => setSort(sort.startsWith('-') ? 'last_seen_at' : '-last_seen_at')}>最近访问<Icon name={sort.startsWith('-') ? 'arrowdown' : 'arrowup'} size={13} /></Btn>,
          },
          {
            title: '操作', cell: (u) => <>
              <Btn icon="eye" className="link" onClick={() => ask({ kind: 'detail', user: u }, ctx)}>详情</Btn>
              {u.id !== me && <>
                <Btn icon="pencil" className="link" onClick={() => ask({ kind: 'role', users: [u] }, ctx)}>修改</Btn>
                <Btn icon="key" className="link" onClick={() => ask({ kind: 'reset', user: u }, ctx)}>重置密码</Btn>
              </>}
            </>,
          },
        ]}
      />
      {open?.kind === 'invite' && <InviteDialog onClose={close} />}
      {open?.kind === 'detail' && <Detail user={open.user} onClose={close} />}
      {open?.kind === 'reset' && <Reset user={open.user} onClose={close} />}
      {open?.kind === 'role' && <RoleDialog users={open.users} onClose={close} onDone={() => { close(); toast('保存成功'); reloadList?.(); roles.reload() }} />}
    </>
  )
}

function RoleTree({ items, role, onPick }: { items: { role: Role; count: number }[]; role: string; onPick: (role: string) => void }) {
  const [q, setQ] = useState('')
  const total = items.reduce((n, x) => n + x.count, 0)
  return (
    <div className="tree">
      <input aria-label="查找角色" placeholder="请输入角色名称" value={q} onChange={(e) => setQ(e.target.value)} />
      <button type="button" aria-pressed={!role} onClick={() => onPick('')}><Icon name="folderopen" size={16} />全部用户<small>{total}</small></button>
      {items.filter((x) => ROLES[x.role].includes(q.trim())).map((x) => (
        <button type="button" key={x.role} className="leaf" aria-pressed={role === x.role} onClick={() => onPick(x.role)}><Icon name="users" />{ROLES[x.role]}<small>{x.count}</small></button>
      ))}
    </div>
  )
}

function RoleDialog({ users, onClose, onDone }: { users: User[]; onClose: () => void; onDone: () => void }) {
  const many = users.length > 1
  const [role, setRole] = useState<Role | ''>(many ? '' : users[0].role)
  const save = async () => {
    if (!role) throw new Error('请选择角色')
    const who = many ? `所选 ${users.length} 个用户` : users[0].email
    const question = role === 'disabled' ? `确定停用${who}？其云端同步和 AI 调用会立即中止。` : many && `确定把${who}改为${ROLES[role]}？`
    if (question && !confirm(question)) return
    if (many) await api('/users/roles', { method: 'POST', body: { ids: users.map((u) => u.id), role } })
    else await api(`/users/${users[0].id}`, { method: 'PATCH', body: { role } })
    onDone()
  }
  return (
    <Modal title={many ? '批量授权' : '修改用户角色'} onClose={onClose} onSubmit={save}>
      <p>授权对象　{users.map((u) => u.email).join('、')}</p>
      <label>用户角色
        <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
          {!role && <option value="">请选择角色</option>}
          <Options map={Object.fromEntries(Object.entries(ROLES).map(([k, t]) => [k, `${t} · ${ROLE_LIMIT[k as Role]}`]))} />
        </select>
      </label>
      <div className="note">停用会暂停云端同步及 AI 调用，云端数据和设备中已有的本地副本都会保留。</div>
    </Modal>
  )
}

function Detail({ user, onClose }: { user: User; onClose: () => void }) {
  const { data, error } = useGet<User & { mcp_mode: Limit; sessions: number; credentials: number; tasks: number }>(`/users/${user.id}`)
  const rows: [string, React.ReactNode][] = data ? [
    ['用户编号', data.id], ['用户账号', data.email], ['名称', data.name], ['用户角色', <Tag>{ROLES[data.role]}</Tag>],
    ['MCP 权限上限', LIMITS[data.mcp_limit]], ['个人 MCP 设置', LIMITS[data.mcp_mode]], ['登录中的会话', data.sessions],
    ['有效的 AI 授权', data.credentials], ['任务条数', data.tasks], ['注册时间', time(data.created_at)], ['最近访问', time(data.last_seen_at) || '从未'],
  ] : []
  return (
    <Modal title="用户详情" onClose={onClose}>
      {error && <p role="alert" className="error">{error}</p>}
      <dl>{rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
    </Modal>
  )
}

function Reset({ user, onClose }: { user: User; onClose: () => void }) {
  const [made, setMade] = useState<{ code: string; hours: number; site_url: string }>()
  return (
    <Modal title="重置密码" onClose={onClose} onSubmit={made ? undefined : async () => setMade(await api(`/users/${user.id}/reset`, { method: 'POST' }))}>
      {made ? <>
        <CopyValue label="重置码" value={made.code} />
        <CopyValue label="站点地址" value={made.site_url} />
        <div className="note">重置码只显示这一次，{made.hours} 小时内有效，只能由 {user.email} 使用一次。请通过可信渠道单独交给本人。</div>
      </> : <p>为 {user.email} 生成一次性重置码。对方用它设置新密码前，原密码仍然有效。</p>}
    </Modal>
  )
}
