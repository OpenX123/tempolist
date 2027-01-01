import { Loading } from '../Loading'
import { RuleError, mergeChanges } from '@tempolist/domain'
import type { EntityType, State } from '@tempolist/domain'
import type { Repo, StoredConflict, SyncRepo } from '@tempolist/storage'
import { startEngine } from '@tempolist/sync'
import type { Engine, SyncStatus } from '@tempolist/sync'
import { useEffect, useState } from 'react'
import { openAccounts } from '../account'
import { scheduleLabel } from '../quick/format'
import { closePanel, notify, openPanel, useApp } from '../store'
import { Icon, IconButton } from '../ui'
import './sync.css'

let engine: Engine | null = null

/** 为账号工作区启动同步并把状态写入 store。本地工作区直接返回空函数。 */
export function startSync(repo: Repo): () => void {
  if (repo.info.kind === 'local' || !('pending' in repo)) return () => {} // 开发页的内存工作区没有队列
  const mine = startEngine(repo as SyncRepo, (sync) => {
    const { repo: current, sync: before } = useApp.getState()
    if (current !== repo) return // 切换后迟到的状态
    useApp.setState({ sync })
    if (sync.conflicts > before.conflicts) notify('有改动与云端不一致，请在同步中选择保留哪一份')
  })
  engine = mine
  return () => {
    mine.stop()
    if (engine === mine) engine = null
  }
}

const PHASES: Record<SyncStatus['phase'], string> = {
  local: '仅保存在此设备', idle: '已同步', syncing: '正在同步…', offline: '离线，联网后自动同步', expired: '登录已失效，请重新登录',
  disabled: '账号已停用，本机内容仍保留', upgrade: '当前版本过旧，请刷新或升级后继续同步',
  insecure_server: '旧站点未使用 HTTPS，已暂停同步。本机内容已保留，请添加同域名的 HTTPS 地址重新登录',
  locked: '读不到系统中保存的登录凭据，同步已暂停，本机内容仍可使用',
}

/** 桌面模块栏和设置中的同步状态。 */
export function SyncButton() {
  const { phase, pending, conflicts } = useApp((s) => s.sync)
  if (phase === 'local') return null
  const label = `同步：${PHASES[phase]}${pending ? `，${pending} 项待同步` : ''}${conflicts ? `，${conflicts} 项待确认` : ''}`
  return (
    <IconButton icon="refreshcw" label={label} className="syncButton" data-busy={phase === 'syncing' || undefined}
      data-alert={conflicts ? 'conflict' : phase !== 'idle' && phase !== 'syncing' ? 'paused' : undefined} onClick={openSyncCenter} />
  )
}
/** 本机还没有任何内容时代替任务区显示。 */
export function FirstLoad() {
  const phase = useApp((s) => s.sync.phase)
  const message = phase === 'syncing' || phase === 'idle' ? undefined : phase === 'offline' ? '暂时连不上服务器，联网后会自动加载' : PHASES[phase]
  return <Loading message={message}/>
}

/** 同步中心：状态、待发数量、冲突双方候选与选择。 */
export function openSyncCenter(): void {
  openPanel(<SyncCenter />)
}
export function SyncCenter({ details, change }: { details?: boolean; change?: (page: string) => void } = {}) {
  const { phase, pending, conflicts, last_synced_at } = useApp((s) => s.sync)
  const repo = useApp((s) => s.repo)
  const zone = useApp((s) => s.timezone)
  const [list, setList] = useState<StoredConflict[]>([])
  useEffect(() => {
    if (!repo || phase === 'local' || !('conflicts' in repo)) return
    let live = true
    void (repo as SyncRepo).conflicts().then((c) => live && setList(c))
    return () => { live = false }
  }, [repo, phase, pending, conflicts])
  const settle = async (c: StoredConflict, choice: 'local' | 'remote') => {
    try {
      await (repo as SyncRepo).resolve(c.id, choice)
      setList((l) => l.filter((x) => x.id !== c.id))
    } catch (e) {
      notify(e instanceof RuleError ? e.message : '保存失败，两份内容都还在。请检查可用空间后重试')
    }
  }
  const last = last_synced_at && new Date(last_synced_at).toLocaleString('zh-CN', { timeZone: zone, month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  if (change && (phase === 'idle' || phase === 'syncing' || phase === 'offline') && !details) return <>
    <div className="st-account">
      <span className="st-avatar"><Icon name={phase === 'syncing' ? 'refreshcw' : 'cloud'} size={21}/></span>
      <div className="st-line" role="status">
        <b>{phase === 'idle' && conflicts ? '有 ' + conflicts + ' 项需要确认' : PHASES[phase]}</b>
        <small>{pending ? pending + ' 项待同步' : '没有待同步的改动'}{last && ' · 上次同步 ' + last}</small>
      </div>
      <button className="st-btn" disabled={phase === 'syncing'} onClick={() => engine?.syncNow()}>{phase === 'offline' ? '重新连接' : '立即同步'}</button>
    </div>
    {conflicts || list.length ? <>
      <div className="st-section">需要确认</div>
      <button className="st-item" onClick={() => change('解决同步冲突')}>
        <span className="st-pic"><Icon name="cloud" size={17}/></span>
        <span className="st-line">解决同步冲突<small>两份记录都会暂时保留。</small></span><Icon name="chevronright" size={15}/>
      </button>
    </> : phase === 'idle' && !pending && <div className="st-note"><Icon name="check" size={16}/>所有改动均已同步。</div>}
    <div className="st-section">连接</div>
    <div className="st-row"><div className="st-caption">离线使用<small>离线改动会保留在设备上，重新连接后继续同步。</small></div></div>
  </>
  return (
    <div className="settings mcpPanel syncCenter">
      <h2>同步<IconButton icon="x" label="关闭" onClick={() => closePanel()} /></h2>
      <div className="cloudLine">
        <Icon name={phase === 'local' ? 'monitor' : 'cloud'} size={21} />
        <div role="status">
          <strong>{PHASES[phase]}</strong>
          <small>{phase === 'local' ? '登录账号后可在多台设备间同步' : `${pending ? `${pending} 项待同步` : '没有待同步的改动'}${last ? ` · 上次同步 ${last}` : ''}`}</small>
        </div>
        {phase === 'expired' || phase === 'insecure_server' ? <div className="actions">
          <button className="primary" onClick={() => openAccounts(phase === 'insecure_server')}>{phase === 'expired' ? '重新登录' : '连接 HTTPS 站点'}</button>
        </div>
          : phase !== 'local' && <IconButton icon="refreshcw" label="立即同步" size={18} data-busy={phase === 'syncing' || undefined} onClick={() => engine?.syncNow()} />}
      </div>
      {list.length > 0 && <h3>需要你确认（{list.length}）</h3>}
      {list.map((c) => <Clash key={c.id} conflict={c} onChoose={(choice) => settle(c, choice)} />)}
    </div>
  )
}

type Fields = Record<string, unknown>
const KIND: Record<EntityType, string> = { task: '任务', list: '清单', tag: '标签', filter: '过滤器', checklist: '检查事项', comment: '评论', history: '记录' }
const STATUS: Record<string, string> = { todo: '未完成', done: '已完成', abandoned: '已放弃' }
const PRIORITY = ['无', '低', '中', '高']
const REPEAT: Record<string, string> = { daily: '每天重复', weekdays: '每个工作日重复', weekly: '每周重复', monthly: '每月重复', yearly: '每年重复' }
/** 依次为显示名称、对应字段、取值文字。空值返回空串。 */
const SHOWN: [string, string[], (row: Fields, s: State, today: string) => string][] = [
  ['名称', ['title', 'name'], (r) => String(r.title ?? r.name ?? '')],
  ['内容', ['body'], (r) => String(r.body ?? '')],
  ['图片', ['images'], r => Array.isArray(r.images) ? r.images.map(i => i.id.slice(0, 8)).join('、') : ''],
  ['描述', ['description'], (r) => String(r.description ?? '')],
  ['状态', ['status'], (r) => STATUS[String(r.status)] ?? ''],
  ['勾选', ['is_done'], (r) => (r.is_done ? '已勾选' : '')],
  ['日期与提醒', ['due_date', 'end_date', 'start_time', 'end_time', 'timezone', 'remind_before', 'remind_time', 'repeat', 'repeat_anchor'], (r, _, today) => (r.due_date
    ? [
      scheduleLabel(r as never, today), REPEAT[String(r.repeat)],
      typeof r.remind_before === 'number' ? (r.remind_before ? `提前 ${r.remind_before} 分钟提醒` : '准时提醒') : r.remind_time && `${r.remind_time} 提醒`,
    ].filter(Boolean).join('，')
    : '')],
  ['优先级', ['priority'], (r) => (r.priority ? PRIORITY[r.priority as number] : '')],
  ['清单', ['list_id'], (r, s) => s.list[String(r.list_id)]?.name ?? ''],
  ['父任务', ['parent_id'], (r, s) => s.task[String(r.parent_id)]?.title ?? ''],
  ['标签', ['tag_ids'], (r, s) => ((r.tag_ids as string[] | undefined) ?? []).map((t) => s.tag[t]?.name).filter(Boolean).join('、')],
  ['置顶', ['is_pinned'], (r) => (r.is_pinned ? '已置顶' : '')],
  ['垃圾桶', ['deleted_at'], (r) => (r.deleted_at ? '已移入垃圾桶' : '')],
  ['图标', ['icon'], (r) => String(r.icon ?? '')],
  ['颜色', ['color'], (r) => String(r.color ?? '')],
  ['筛选条件', ['criteria'], (r, s) => {
    const c = (r.criteria ?? {}) as { list_id?: string; tag_id?: string; priority?: number; date?: string }
    return [c.list_id === 'inbox' ? '收集箱' : s.list[c.list_id ?? '']?.name, s.tag[c.tag_id ?? '']?.name, c.priority != null && `优先级${PRIORITY[c.priority]}`,
      c.date && (c.date === 'today' ? '今天' : '明天')].filter(Boolean).join('、')
  }],
]

function Side({ name, row, fields, extra = [], state, note }:
  { name: string; row?: Fields; fields: string[] | null; extra?: [string, string][]; state: State; note?: string }) {
  const today = useApp((s) => s.today)
  const lines = row ? SHOWN.flatMap(([label, keys, show]): [string, string][] => {
    const value = show(row, state, today)
    // 指定了字段时空值也要列出，让两边能对照。否则只列有内容的。
    return (fields ? keys.some((k) => fields.includes(k)) : value) ? [[label, value || '无']] : []
  }) : []
  return (
    <div role="group" aria-label={name}>
      <h4>{name}</h4>
      {note ? <p>{note}</p> : <dl>{[...lines, ...extra].map(([label, value], i) => <div key={i}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
    </div>
  )
}
function Clash({ conflict: c, onChoose }: { conflict: StoredConflict; onChoose: (choice: 'local' | 'remote') => Promise<void> }) {
  const state = useApp((s) => s.state)
  const [busy, setBusy] = useState(false)
  const { entity, id, reason } = c.conflict
  const mine = mergeChanges(state, c.local)
  const local = mine[entity][id] as unknown as Fields | undefined
  const cloud = (state[entity][id] ?? c.conflict.current) as unknown as Fields | undefined
  const gone = reason === 'deleted' || reason === 'missing'
  const fields = gone || !c.conflict.fields.length ? null : c.conflict.fields
  const extra: [string, string][] = [
    ...(gone && entity === 'task' ? Object.values(mine.checklist).filter((i) => i.task_id === id).map((i): [string, string] => ['检查事项', `${i.is_done ? '✓ ' : ''}${i.title}`]) : []),
    ...c.mutations.filter((m) => m.entity === 'comment' && m.action === 'create').map((m): [string, string] => ['评论', String((m.changes as Fields).body)]),
    ...(c.mutations.some((m) => m.entity === 'task' && m.id !== id && m.action === 'create') ? [['下一次重复', '保留本机时一并生成'] as [string, string]] : []),
  ]
  const why = c.message ? `服务器没有接受这次改动：${c.message}` : reason === 'deleted' ? '云端已把它移入垃圾桶。你在本机的编辑另存在这里'
    : reason === 'missing' ? '云端已把它彻底删除。你在本机的编辑另存在这里' : '两端改了同一处内容，请选择保留哪一份'
  const choose = (choice: 'local' | 'remote') => { setBusy(true); void onChoose(choice).finally(() => setBusy(false)) }
  return (
    <section className="clash">
      <b>{KIND[entity]}：{String((cloud ?? local)?.title ?? (cloud ?? local)?.name ?? '')}</b>
      <p>{why}</p>
      <div className="clashSides">
        <Side name="本机" row={local} fields={fields} extra={extra} state={state} />
        <Side name="云端" row={cloud} fields={fields} state={state}
          note={reason === 'missing' ? '已彻底删除' : reason === 'deleted' ? '在垃圾桶中' : cloud ? undefined : '没有这项内容'} />
      </div>
      <div className="actions">
        <button disabled={busy} onClick={() => choose('remote')}>{gone || c.message ? '放弃本机内容' : '采用云端'}</button>
        <button disabled={busy} className="primary" onClick={() => choose('local')}>
          {c.message ? '再次提交' : gone ? `恢复为新${KIND[entity]}` : '保留本机'}
        </button>
      </div>
    </section>
  )
}
