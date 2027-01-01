import { useState } from 'react'
import { api } from '../api'
import { ACTIONS, REASONS, RESULTS, ROLES, SETTINGS, TOOLS, describe, describeTools, time } from '../labels'
import { Btn, ListPage, Modal, RecentTime, Tag, toast } from '../ui'
import type { Column, Filters } from '../ui'
import { InviteDialog } from './InviteDialog'

async function run(question: string, path: string, done: string, reload: () => void) {
  if (!confirm(question)) return
  try {
    await api(path, { method: 'POST' })
    toast(done)
  } catch (e) {
    toast((e as Error).message)
  }
  reload()
}

interface Invite { id: string; note: string; status: 'active' | 'used' | 'expired'; created_by: string; used_by: string | null; created_at: string; expires_at: string }
const INVITE_STATUS = { active: '有效', used: '已使用', expired: '已失效' }

export function Invites({ initial }: { initial: Filters }) {
  const [onClose, setOnClose] = useState<() => void>()
  return (
    <>
      <ListPage<Invite>
        path="/invites" initial={initial}
        note={<div className="note">邀请码只在创建时显示一次。站点地址本身不授予任何权限，邀请码注册方式下对方还需填写邀请码。</div>}
        fields={[{ name: 'q', label: '备注或使用人', placeholder: '搜索邀请备注、邮箱' }, { name: 'status', label: '状态', options: INVITE_STATUS }]}
        bar={(ctx) => <Btn icon="plus" className="ad-btn invite ad-primary" onClick={() => setOnClose(() => () => { setOnClose(undefined); ctx.reload() })}>邀请用户</Btn>}
        columns={(ctx) => [
          { title: '备注', cell: i => <details><summary>{i.note || '—'}</summary>
            <small>创建人　{i.created_by}</small><small>创建时间　{time(i.created_at)}</small><small>使用人　{i.used_by ?? '—'}</small>
          </details> },
          { title: '到期日', cell: i => <time dateTime={i.expires_at} title={time(i.expires_at)}>{time(i.expires_at).slice(0,10)}</time> },
          { title: '状态', cell: i => <Tag tone={i.status === 'active' ? 'ok' : 'mute'}>{INVITE_STATUS[i.status]}</Tag> },
          {
            title: '操作', cell: (i) => i.status === 'active' && (
              <Btn className="ad-btn ad-link" onClick={() => run(`确定作废邀请码${i.note && `「${i.note}」`}？`, `/invites/${i.id}/revoke`, '已作废', ctx.reload)}>作废</Btn>),
          },
        ]}
      />
      {onClose && <InviteDialog onClose={onClose} />}
    </>
  )
}

interface Grant {
  id: string; user_email: string; kind: 'oauth' | 'pat'; name: string; client: string; tools: string[]; status: 'active' | 'expired' | 'revoked'
  created_at: string; last_used_at: string | null; expires_at: string | null
}
const KINDS = { oauth: 'OAuth', pat: '个人令牌' }
const GRANT_STATUS = { active: '有效', expired: '已到期', revoked: '已吊销' }

export function Grants({ initial }: { initial: Filters }) {
  return (
    <ListPage<Grant>
      path="/credentials" initial={initial}
      note={<div className="note">这里只显示授权信息，令牌内容无法回看。吊销一条不影响同一用户的其他设备。</div>}
      fields={[
        { name: 'q', label: '用户或客户端', placeholder: '搜索用户、应用' },
        { name: 'kind', label: '类型', options: KINDS },
        { name: 'status', label: '状态', options: GRANT_STATUS },
      ]}
      columns={(ctx) => [
        { title: '用户', cell: (g) => g.user_email },
        { title: '应用', cell: g => <div>{g.client && g.client !== g.name ? `${g.client}（${g.name}）` : g.name}<small>{KINDS[g.kind]}</small></div> },
        { title: '授权范围', cell: g => <details><summary>{g.tools.length} 项</summary>{g.tools.map(t => <div key={t}>{t}</div>)}</details> },
        { title: '时间', cell: g => <details><summary>{time(g.created_at)}</summary>
          <small>最近使用　{time(g.last_used_at) || '未使用'}</small><small>到期时间　{time(g.expires_at) || '长期'}</small>
        </details> },
        { title: '状态', cell: (g) => <Tag tone={g.status === 'active' ? 'ok' : g.status === 'revoked' ? 'bad' : 'mute'}>{GRANT_STATUS[g.status]}</Tag> },
        {
          title: '操作', cell: (g) => g.status !== 'revoked' && (
            <Btn className="ad-btn ad-link" onClick={() => run(`确定吊销 ${g.user_email} 的「${g.name}」？该客户端会立即无法访问。`, `/credentials/${g.id}/revoke`, '已吊销', ctx.reload)}>吊销</Btn>),
        },
      ]}
    />
  )
}

interface Call { id: number; created_at: string; user_email: string; client_name: string; tool: string; result: keyof typeof RESULTS; reason: string; duration_ms: number }

function CallDetail({ row }: { row: Call }) {
  const [open, setOpen] = useState(false)
  return <>
    <Btn className="ad-btn ad-link" onClick={() => setOpen(true)}>查看详情</Btn>
    {open && <Modal title="调用详情" onClose={() => setOpen(false)}>
      <dl>
        <dt>时间</dt><dd>{time(row.created_at)}</dd>
        <dt>用户</dt><dd>{row.user_email}</dd>
        <dt>客户端</dt><dd>{row.client_name || '—'}</dd>
        <dt>工具</dt><dd>{row.tool}</dd>
        <dt>结果</dt><dd>{RESULTS[row.result]}</dd>
        <dt>原因</dt><dd>{REASONS[row.reason] ?? (row.reason || '—')}</dd>
        <dt>耗时</dt><dd>{row.duration_ms} 毫秒</dd>
      </dl>
    </Modal>}
  </>
}

export function Calls({ initial }: { initial: Filters }) {
  return (
    <ListPage<Call>
      path="/calls" initial={initial}
      note={<div className="note">记录客户端、工具、策略结果和时间，不记录任务内容。</div>}
      fields={[
        { name: 'q', label: '用户或客户端', placeholder: '搜索用户、应用' },
        { name: 'tool', label: '工具', options: Object.fromEntries(Object.keys(TOOLS).map((t) => [t, t])) },
        { name: 'result', label: '结果', options: RESULTS },
      ]}
      columns={() => [
        { title: '时间', cell: (c) => <RecentTime clock value={c.created_at} /> },
        { title: '用户', cell: (c) => c.user_email },
        { title: '工具', cell: (c) => c.tool },
        { title: '结果', cell: (c) => <Tag tone={c.result === 'ok' ? 'ok' : 'bad'}>{RESULTS[c.result]}</Tag> },
        { title: '详情', cell: c => <CallDetail row={c} /> },
      ]}
    />
  )
}

export interface AuditRow { id: number; created_at: string; actor_email: string; action: string; target_label: string; before: unknown; after: unknown }
type Tools = { allowed_tools: string[] }
function AuditDetail({ row }: { row: AuditRow }) {
  const [open, setOpen] = useState(false)
  const target = SETTINGS[row.target_label] ?? (row.target_label || '查看详情')
  const changedTools = row.action === 'settings.update' && row.target_label === 'allowed_tools' && !!row.before && !!row.after
  return <>
    <Btn className="ad-btn ad-link" onClick={() => setOpen(true)}>{target}</Btn>
    {open && <Modal title="操作详情" onClose={() => setOpen(false)}>
      <dl>
        <dt>日志编号</dt><dd>{row.id}</dd>
        <dt>时间</dt><dd>{time(row.created_at)}</dd>
        <dt>操作人</dt><dd>{row.actor_email || '系统'}</dd>
        <dt>操作</dt><dd>{ACTIONS[row.action] ?? row.action}</dd>
        <dt>操作对象</dt><dd>{target}</dd>
        <dt>修改前</dt><dd>{describe(row.before)}</dd>
        <dt>修改后</dt><dd>{changedTools
          ? describeTools((row.before as Tools).allowed_tools, (row.after as Tools).allowed_tools) : describe(row.after)}</dd>
      </dl>
    </Modal>}
  </>
}

export const auditColumns: Column<AuditRow>[] = [
  { title: '时间', cell: a => <RecentTime value={a.created_at} /> },
  { title: '操作人', cell: a => a.actor_email || '系统' },
  { title: '操作', cell: a => ACTIONS[a.action] ?? a.action },
  { title: '详情', cell: a => <AuditDetail row={a}/> },
]

export function Audit({ initial }: { initial: Filters }) {
  return (
    <ListPage<AuditRow>
      path="/audit" initial={initial} columns={() => auditColumns}
      fields={[
        { name: 'q', label: '操作对象', placeholder: '搜索操作对象' },
        { name: 'action', label: '业务类型', options: ACTIONS },
        { name: 'result', label: '变更结果', options: ROLES },
      ]}
    />
  )
}
