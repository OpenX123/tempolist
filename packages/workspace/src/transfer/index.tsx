import sprout from '../sprout.svg'
import { ENTITY_TYPES } from '@tempolist/domain'
import type { EntityType } from '@tempolist/domain'
import { listWorkspaces } from '@tempolist/storage'
import type { WorkspaceInfo } from '@tempolist/storage'
import { createApi, serverAddress } from '@tempolist/sync'
import { isValidElement, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { openAccounts } from '../account'
import { toPage } from '../account/route'
import { probe, toOrigin } from '../account/session'
import { shell } from '../shell'
import { closeAllPanels, closePanel, notify, openPanel, run, useApp } from '../store'
import { Choice, Icon, IconButton } from '../ui'
import {
  accountTarget, advance, authorizeUrl, cancel, fileSource, findSource, finish, outlook, redeem, reset, restore, resume, start, unfinished, useTransfer,
  workspaceSource,
} from './engine'
import type { Outlook, Pending, Source, Target } from './engine'
import { countItems, itemDigest, keyOf, plan, summarize, taskCounts } from './merge'
import type { Conflict, Data, Items, Preview, Take, TaskCounts } from './merge'
import { collect, pack, unpack, validate } from './package'
import type { Manifest } from './package'
import './transfer.css'

const NOUN: Record<EntityType, string> = { list: '清单', tag: '标签', filter: '过滤器', task: '任务', checklist: '检查项', comment: '评论', history: '任务历史' }
const why = (e: unknown): string => (e instanceof Error ? e.message : '出错了，请重试')
// 安卓不认识这个扩展名，限定后选择器里一个文件也选不了。内容在读取后检查。
const ACCEPT = /Android/.test(navigator.userAgent) ? undefined : '.tempolist'
const host = (server: string) => new URL(server).host

// —— 设置中的数据区 ——

async function download(info: WorkspaceInfo, items: Items): Promise<void> {
  if (!items.size) return notify('这里还没有可导出的内容')
  const bytes = await pack(items, { workspace_id: info.workspace_id, timezone: info.timezone })
  const name = `时序清单-${useApp.getState().today}.tempolist`
  if (shell) {
    try {
      if (!await shell.saveFile(name, bytes)) return
    } catch (e) {
      console.error(e)
      return notify('备份没有保存，请检查可用空间或换一个位置')
    }
  } else {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }))
    link.download = name
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000)
  }
  try {
    validate(items)
    notify('备份已导出，本机内容没有变化')
  } catch (e) {
    notify(`备份已导出，但有内容无法恢复：${why(e)}。请修改后重新导出`)
  }
}

/** 设置中的数据区：存储风险提示、导出、从文件恢复、迁入账号、跨站迁移。 */
function ExportPreview({ info, cancel }: { info: WorkspaceInfo; cancel: () => void }) {
  const { state, today } = useApp()
  const [busy, setBusy] = useState(false)
  const save = async () => {
    setBusy(true)
    try {
      await download(info, collect(state))
    } catch {
      notify('备份生成失败，请重试')
    } finally {
      setBusy(false)
    }
  }
  return <>
    <div className="st-row">时序清单-{today}.tempolist</div>
    <div className="st-row">任务<span className="st-muted">{Object.keys(state.task).length} 项</span></div>
    <div className="st-row">清单<span className="st-muted">{Object.keys(state.list).length} 个</span></div>
    <div className="st-note"><Icon name="circlehelp" size={16}/>备份未加密，包含任务、描述和检查项。图片仅含引用，请另存原图。</div>
    <div className="st-controls">
      <button className="st-btn" disabled={busy} onClick={cancel}>取消</button>
      <button className="st-btn strong" disabled={busy} onClick={save}>{busy ? '正在生成…' : '生成备份'}</button>
    </div>
  </>
}

export function DataSettings({ page, change }: { page?: string; change?: (page: string) => void } = {}) {
  const info = useApp((s) => s.info)
  const phase = useTransfer((s) => s.phase)
  const picker = useRef<HTMLInputElement>(null)
  const [restoreFile, setRestoreFile] = useState<File>()
  const [all, setAll] = useState<WorkspaceInfo[]>([])
  useEffect(() => void listWorkspaces().then(setAll), [info, phase])
  useEffect(() => {
    if (page !== '从备份恢复') setRestoreFile(undefined)
    if (phase !== 'idle' && (page === '迁入账号' || page === '从备份恢复')) change?.('')
  }, [phase, page, change])
  if (!info) return null
  if (page === '从备份恢复' && restoreFile && change) return <Restore file={restoreFile} cancel={() => change('')}/>
  if (change && page === '迁入账号') return <Prepare embedded/>
  if (page === '导出备份' && change) return <ExportPreview info={info} cancel={() => change('')} />
  return (
    <section className="dataSettings" aria-label="数据">
      {info.kind === 'local' && (
        <p className="dataRisk">这个工作区只保存在这台设备{shell ? '上。卸载应用' : '的浏览器里。清除网站数据'}、重装系统或更换设备后无法找回，请定期导出备份，或迁入账号</p>
      )}
      <Choice icon={<Icon name="arrowdown" />} onClick={() => change ? change('导出备份') : void download(info, collect(useApp.getState().state))}>
        导出备份<small>备份未加密，仅含图片引用。请另存原图，跨工作区无法直接读取原图</small>
      </Choice>
      <Choice icon={<Icon name="folderinput" />} onClick={() => picker.current!.click()}>从文件恢复<small>先检查文件，确认后才写入当前工作区</small></Choice>
      <input ref={picker} type="file" accept={ACCEPT} hidden aria-label="选择备份文件" onChange={(e) => {
        const file = e.target.files?.[0]
        e.target.value = ''
        if (!file) return
        if (change) {
          setRestoreFile(file)
          change('从备份恢复')
        } else openPanel(<Restore file={file} />)
      }} />
      {all.some((w) => w.kind === 'local' && !w.migrated_to) && (
        <Choice icon={<Icon name="cloud" />} onClick={() => change && phase === 'idle' ? change('迁入账号') : openMigration()}>
          {phase === 'idle' ? '迁入账号或其他站点' : '查看迁移进度'}<small>把本地工作区并入账号，确认前不会上传</small>
        </Choice>
      )}
      {all.filter((w) => w.migrated_to).map((w) => (
        <Choice key={w.key} icon={<Icon name="copy" />} onClick={async () => download(w, await workspaceSource(w).items())}>
          导出已迁移的本地副本<small>创建于 {w.created_at.slice(0, 10)}，已迁入账号，仅作只读保留，不会自动删除</small>
        </Choice>
      ))}
    </section>
  )
}

// —— 共用片段 ——

function Sheet({ title, children }: { title: string; children: ReactNode }) {
  return <div className="settings transfer"><h2>{title}<IconButton icon="x" label="关闭" onClick={() => closePanel()} /></h2>{children}</div>
}
const Alert = ({ text }: { text: string }) => (text ? <p className="siteError" role="alert">{text}</p> : null)

function Counts({ tasks, counts, label }: { tasks: TaskCounts; counts?: Record<EntityType, number>; label: string }) {
  const rows: [string, number][] = [
    ['任务', tasks.total], ['未完成', tasks.todo], ['已完成', tasks.done], ['已放弃', tasks.abandoned], ['垃圾桶', tasks.trash],
    ...(counts ? ENTITY_TYPES.filter((e) => e !== 'task').map((e): [string, number] => [NOUN[e], counts[e]]) : []),
  ]
  return <dl className="counts" aria-label={label}>{rows.map(([k, n]) => <div key={k}><dt>{k}</dt><dd>{n}</dd></div>)}</dl>
}
function Renames({ renames }: { renames: Preview['renames'] }) {
  if (!renames.length) return null
  return (
    <>
      <p>目标已有同名清单或标签，原名称不变，导入的改名为：</p>
      <ul aria-label="重名处理">{renames.map((r) => <li key={r.id}>{NOUN[r.entity]}「{r.from}」→「{r.to}」</li>)}</ul>
    </>
  )
}

const FIELD: Record<string, string> = {
  list_id: '清单', parent_id: '父任务', title: '标题', description: '描述', images: '图片', status: '状态', priority: '优先级', progress: '进度', is_pinned: '置顶', is_example: '示例',
  due_date: '日期', start_time: '开始', end_date: '结束日期', end_time: '结束', timezone: '时区', remind_before: '提前提醒', remind_time: '提醒时刻', repeat: '重复', repeat_anchor: '重复起始日',
  series_id: '重复系列', prev_id: '重复前一项', reschedule_count: '改期次数', tag_ids: '标签', completed_at: '完成时间', deleted_at: '移入垃圾桶', created_at: '创建时间',
  name: '名称', icon: '图标', color: '颜色', criteria: '条件', task_id: '所属任务', is_done: '勾选', body: '内容', action: '动作', detail: '详情',
}
const VALUE: Record<string, string[] | Record<string, string>> = {
  status: { todo: '未完成', done: '已完成', abandoned: '已放弃' }, priority: ['无', '低', '中', '高'],
  repeat: { daily: '每天', weekdays: '工作日', weekly: '每周', monthly: '每月', yearly: '每年' },
}
function Conflicts({ conflicts, choices, choose, names }: {
  conflicts: Conflict[]; choices: Record<string, Take>; choose: (key: string, take: Take) => void; names: Map<string, string>
}) {
  if (!conflicts.length) return null
  const show = (field: string, v: unknown): string => {
    if (field === 'images') return Array.isArray(v) ? v.map(i => i.id.slice(0, 8)).join('、') || '无' : '无'
    if (v === null || v === '' || (Array.isArray(v) && !v.length)) return '无'
    if (typeof v === 'boolean') return v ? '是' : '否'
    if (field.endsWith('_id') || field === 'tag_ids') return [v].flat().map((x) => names.get(x as string) ?? '目标中的另一项').join('、')
    return (VALUE[field] as Record<string, string>)?.[v as string] ?? (typeof v === 'object' ? JSON.stringify(v) : String(v))
  }
  const side = (c: Conflict, d: Data) => c.fields.map((f) => `${FIELD[f] ?? f}：${show(f, d[f])}`).join('\n')
  const left = conflicts.filter((c) => !choices[keyOf(c)]).length
  return (
    <>
      <p>有 {conflicts.length} 项在两边内容不同，请逐项选择。{left > 0 && `还剩 ${left} 项`}</p>
      {conflicts.map((c) => {
        const title = String(c.current.title ?? c.current.name ?? c.current.body ?? names.get(c.current.task_id as string) ?? '')
        return (
          <div className="clash" role="group" aria-label={`${NOUN[c.entity]}「${title}」`} key={keyOf(c)}>
            {NOUN[c.entity]}<b>「{title.slice(0, 80)}」</b>
            <Choice on={choices[keyOf(c)] === 'target'} onClick={() => choose(keyOf(c), 'target')}>保留目标版本<small>{side(c, c.current)}</small></Choice>
            <Choice on={choices[keyOf(c)] === 'incoming'} onClick={() => choose(keyOf(c), 'incoming')}>使用导入版本<small>{side(c, c.incoming)}</small></Choice>
          </div>
        )
      })}
    </>
  )
}
const namesOf = (...all: Items[]): Map<string, string> =>
  new Map(all.flatMap((items) => [...items.values()].map((i): [string, string] => [i.id, String(i.data.title ?? i.data.name ?? '')])))

// —— 迁移向导 ——

const isOpen = () => useApp.getState().panels.some((p) => isValidElement(p.node) && p.node.type === Migration)
/** 登录后发现本机有未迁移数据时的入口。 */
export function openMigration(): void {
  if (!isOpen()) openPanel(<Migration />, { onClose: () => useTransfer.getState().phase === 'done' && reset() })
}
// 完成时会切换工作区并清空面板，切好之后把结果重新展示出来。
useTransfer.subscribe((s, before) => { if (s.phase === 'done' && before.phase !== 'done') openMigration() })

function Migration() {
  return useTransfer((s) => s.phase) === 'idle' ? <Prepare /> : <Progress />
}

const CALLBACK = '#/transfer/callback'
/** 取走地址中的授权结果，刷新或返回时不会重复使用。 */
function takeCallback(): URLSearchParams | null {
  if (!location.hash.startsWith(CALLBACK)) return null
  const params = new URLSearchParams(location.hash.slice(CALLBACK.length + 1))
  history.replaceState(null, '', location.pathname + location.search)
  return params
}

function Prepare({ embedded = false }: { embedded?: boolean }) {
  const [ready, setReady] = useState<{ source: Source; items: Items; pending: Pending | null; accounts: WorkspaceInfo[] } | null>()
  const [target, setTarget] = useState<Target | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    void (async () => {
      const params = takeCallback()
      const source = await findSource()
      if (!source) return setReady(null)
      const accounts = (await listWorkspaces()).filter((w) => w.kind === 'account' && w.token && w.auth === 'ok')
      const active = useApp.getState().info
      try {
        if (params) setTarget(await redeem(source, params))
        else if (active?.kind === 'account' && active.auth === 'ok') setTarget(accountTarget(active))
      } catch (e) {
        setError(why(e))
      }
      setReady({ source, items: await source.items(), pending: params ? null : await unfinished(source), accounts })
    })()
  }, [])

  if (ready === undefined) return <Sheet title="迁移本地内容"><p>正在读取…</p></Sheet>
  if (!ready?.items.size) return <Sheet title="迁移本地内容"><p>本地工作区里没有可迁移的内容</p></Sheet>
  const { source, items, pending, accounts } = ready
  if (pending) {
    return (
      <Sheet title="继续上次的迁移">
        <p>迁入 {pending.target.site_name}（{host(pending.target.server)}）账号 {pending.target.email} 还没完成。本机内容完整保留，期间的新改动会一并补上</p>
        <div className="actions">
          <button onClick={() => { useTransfer.setState({ source, pending }); void cancel().then(() => closePanel()) }}>放弃</button>
          <button className="primary" onClick={() => { void resume(source, pending); if (embedded) openMigration() }}>继续迁移</button>
        </div>
      </Sheet>
    )
  }
  if (target) return <Confirm source={source} items={items} target={target} onBack={() => setTarget(null)} embedded={embedded} />
  return (
    <Sheet title="迁移本地内容">
      <Alert text={error} />
      <p>选择迁入哪个账号。选好后先看预览，确认前不会上传</p>
      {accounts.map((w) => (
        <Choice key={w.key} icon={<Icon name="cloud" />} onClick={() => setTarget(accountTarget(w))}>{w.site_name}<small> {w.user!.email} · {host(w.server_url!)}</small></Choice>
      ))}
      {shell ? <Choice icon={<Icon name="key" />} onClick={() => { closeAllPanels(); openAccounts(true) }}>登录或注册<small> 登录后回到这里继续</small></Choice> : <>
        <Choice icon={<Icon name="key" />} onClick={() => { closeAllPanels(); toPage('login') }}>登录或注册<small> {location.host}</small></Choice>
        <CrossSite source={source} />
      </>}
    </Sheet>
  )
}

function CrossSite({ source }: { source: Source }) {
  const [error, setError] = useState('')
  const go = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setError('')
    try {
      const site = await probe(toOrigin(new FormData(e.currentTarget).get('address') as string))
      if (!site.setup_done) return setError('这个站点还没有完成初始化')
      location.assign(await authorizeUrl(source, site.server, site.site_name))
    } catch (x) {
      setError(why(x))
    }
  }
  return (
    <form className="siteForm" onSubmit={go}>
      <label>迁移到另一个站点<input name="address" required inputMode="url" autoCapitalize="none" placeholder="https://todo.example.com" /></label>
      <p className="siteNote">会前往目标站点，由你在那里登录并确认。本站不会接触目标账号的密码</p>
      <Alert text={error} />
      <button className="siteSecond">前往授权</button>
    </form>
  )
}

/** 上传前的预览。只读取目标，不传出任何内容。 */
function Confirm({ source, items, target, onBack, embedded }: { embedded?: boolean; source: Source; items: Items; target: Target; onBack: () => void }) {
  const [look, setLook] = useState<Outlook | null>()
  const [error, setError] = useState('')
  useEffect(() => {
    try {
      validate(items)
    } catch (e) {
      return setError(`${why(e)}，请先修改`)
    }
    outlook(target, items).then(setLook, (e) => setError(why(e)))
  }, [])
  return (
    <Sheet title="确认迁入账号">
      <p>目标站点 <b>{target.site_name}</b>（{host(target.server)}）<br />账号 <b>{target.email}</b></p>
      {[...items.values()].some(i => i.entity === 'task' && Array.isArray(i.data.images) && i.data.images.length > 0) &&
        <p className="dataRisk">迁移只包含图片引用，原图留在本机。请先另存原图，再到账号工作区重新添加。</p>}
      <Counts label="将要迁入" tasks={taskCounts(items)} counts={countItems(items)} />
      {look && <><p>目标现有任务 {look.tasks.total} 条，全部保留</p><Renames renames={look.renames} /></>}
      {look === null && <p>同名清单和标签会改名为「原名（本地）」，上传后可以先核对再完成</p>}
      <p>{source.info ? '点「开始迁移」后上传到暂存区，核对完成前不会出现在目标账号里。期间可以继续编辑' : '点「开始导入」后上传，核对完成前不会写入账号'}</p>
      <Alert text={error} />
      <div className="actions">
        <button onClick={onBack}>取消</button>
        <button className="primary" disabled={look === undefined || !!error} onClick={() => {
          void start(source, target)
          if (embedded) openMigration()
          else if (!source.info) { closePanel(); openMigration() } // 文件导入从恢复面板转到同一个进度面板
        }}>
          {source.info ? '开始迁移' : '开始导入'}
        </button>
      </div>
    </Sheet>
  )
}
function Progress() {
  const { phase, source, pending, sent, total, preview, report, message } = useTransfer()
  const [choices, setChoices] = useState<Record<string, Take>>({})
  const [items, setItems] = useState<Items>(new Map())
  useEffect(() => { setChoices({}); void source?.items().then(setItems) }, [preview, source])
  const target = pending?.target
  if (phase === 'done' && report && target) {
    return (
      <Sheet title={source!.info ? '迁移完成' : '导入完成'}>
        <p>{target.email} 已收到全部内容，数量与校验结果和本机一致</p>
        <Counts label="已迁入" tasks={report.tasks} counts={report.counts} />
        <Renames renames={report.renames} />
        {source!.info && <p>以后请在账号工作区中编辑。原本地内容留作只读副本，不会自动删除，可在「设置 → 数据」中导出</p>}
        {target.grant && <p><a className="siteLink" href={target.server}>打开 {target.site_name}</a></p>}
        <div className="actions"><button className="primary" onClick={() => closePanel()}>知道了</button></div>
      </Sheet>
    )
  }
  const stop = <button onClick={() => void cancel().then(() => useTransfer.getState().phase === 'idle' && closePanel())}>放弃</button>
  if (phase === 'paused') {
    return (
      <Sheet title="迁移没有完成">
        <Alert text={message} />
        <p>本机内容完整，可以继续使用。重试会从已上传的位置继续</p>
        <div className="actions">
          {stop}
          <button className="primary" onClick={() => void (source!.info ? unfinished(source!).then((p) => (p ? resume(source!, p) : reset())) : advance())}>重试</button>
        </div>
      </Sheet>
    )
  }
  if (phase === 'review' && preview) {
    const waiting = preview.conflicts.some((c) => !choices[keyOf(c)])
    const same = ENTITY_TYPES.reduce((n, e) => n + preview.actions[e].same, 0)
    return (
      <Sheet title="核对后完成">
        {message && <p role="status">{message}</p>}
        <p>已上传到 {target!.email}，还没有写入。目标现有任务 {preview.target_tasks.total} 条</p>
        <Counts label="将要迁入" tasks={preview.tasks} counts={preview.counts} />
        {same > 0 && <p>其中 {same} 项目标已有相同内容，不会重复</p>}
        <Renames renames={preview.renames} />
        <Conflicts conflicts={preview.conflicts} choices={choices} choose={(k, take) => setChoices({ ...choices, [k]: take })} names={namesOf(items)} />
        <div className="actions">{stop}<button className="primary" disabled={waiting} onClick={() => void finish(choices)}>{source!.info ? '完成迁移' : '完成导入'}</button></div>
      </Sheet>
    )
  }
  return (
    <Sheet title={phase === 'finishing' ? '正在完成' : '正在上传'}>
      <progress max={total || 1} value={sent} aria-label="上传进度" />
      <p role="status">{phase === 'finishing' ? '正在写入目标并核对，本地工作区暂时不能编辑' : `已上传 ${sent} / ${total}。可以关闭这个窗口继续编辑，新的改动会自动补上`}</p>
      {phase === 'uploading' && <div className="actions">{stop}</div>}
    </Sheet>
  )
}

// —— 从文件恢复 ——

function Restore({ file, cancel }: { file: File; cancel?: () => void }) {
  const [got, setGot] = useState<{ manifest: Manifest; items: Items }>()
  const [error, setError] = useState('')
  const info = useApp((s) => s.info)!
  useEffect(() => void file.arrayBuffer().then((b) => unpack(new Uint8Array(b))).then(setGot, (e) => setError(why(e))), [])
  if (error) return <Sheet title="不能导入这个文件"><Alert text={error} /><p>没有写入任何内容。换一个有效的备份文件可以继续</p></Sheet>
  if (!got) return <Sheet title="从文件恢复"><p>正在检查文件…</p></Sheet>
  if (!got.items.size) return <Sheet title="从文件恢复"><p>备份里没有可恢复的内容，当前工作区不变</p></Sheet>
  if (info.kind === 'local') return <RestoreLocal {...got} cancel={cancel} />
  return <Confirm source={fileSource(got.manifest, got.items)} items={got.items} target={accountTarget(info)} onBack={cancel ?? (() => closePanel())} embedded={!!cancel} />
}
function RestoreLocal({ manifest, items, cancel }: { manifest: Manifest; items: Items; cancel?: () => void }) {
  const { state, repo, timezone } = useApp()
  const [seen, setSeen] = useState<Record<string, string>>()
  const [choices, setChoices] = useState<Record<string, Take>>({})
  useEffect(() => void repo!.getMeta<Record<string, string>>('import_seen').then((v) => setSeen(v ?? {})), [])
  const target = useMemo(() => collect(state), [state])
  const preview = useMemo(() => seen && summarize(plan(target, seen, items, {}), items, target), [target, seen])
  if (!seen || !preview) return null
  const go = async () => {
    const picked = Object.fromEntries(preview.conflicts.map((c) => [keyOf(c), { take: choices[keyOf(c)], current: itemDigest(target.get(keyOf(c))!.data) }]))
    // 先记来源摘要再写内容：中途失败时摘要对应的实体还不存在，不影响下次导入。
    const named = [...items].filter(([, i]) => i.entity === 'list' || i.entity === 'tag').map(([k, i]) => [k, itemDigest(i.data)])
    await repo!.setMeta('import_seen', { ...seen, ...Object.fromEntries(named) })
    if (!(await run((s) => restore(s, seen, items, picked)))) return
    closeAllPanels()
    notify(`已恢复，备份中的 ${preview.tasks.total} 条任务都在当前工作区`)
  }
  const waiting = preview.conflicts.some((c) => !choices[keyOf(c)])
  return (
    <Sheet title="从文件恢复">
      <p>备份导出于 {new Date(manifest.exported_at).toLocaleString('zh-CN', { timeZone: timezone })}，将并入当前本地工作区。现有任务 {preview.target_tasks.total} 条，全部保留</p>
      <Counts label="备份内容" tasks={preview.tasks} counts={preview.counts} />
      <p>其中新增任务 {preview.actions.task.create} 条，已有相同内容 {preview.actions.task.same} 条</p>
      <Renames renames={preview.renames} />
      <Conflicts conflicts={preview.conflicts} choices={choices} choose={(k, take) => setChoices({ ...choices, [k]: take })} names={namesOf(items, target)} />
      <div className="actions"><button onClick={cancel ?? (() => closePanel())}>取消</button><button className="primary" disabled={waiting} onClick={() => void go()}>确认恢复</button></div>
    </Sheet>
  )
}

// —— 目标站点的授权确认 ——

const isOrigin = (v: string | null): v is string => {
  try {
    return !!v && serverAddress(v).origin === v
  } catch {
    return false
  }
}
/** 目标站点的 /transfer/authorize 页面。登录由外层处理，结果只会回到 source 自己的地址。 */
export default function TransferConsent({ changeAccount }: { changeAccount?: () => void }) {
  const info = useApp((s) => s.info)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const params = new URLSearchParams(location.search)
  const [source, state, challenge] = [params.get('source'), params.get('state'), params.get('challenge')]
  if (!info || !isOrigin(source) || !state || !/^[\w-]{43}$/.test(challenge ?? '')) {
    return <div className="plainForm siteForm"><h2>迁移请求无效</h2><p className="siteNote">链接不完整或来源地址有误，没有授权任何内容。请回到原站点重新发起</p></div>
  }
  const back = (result: Record<string, string>) => location.assign(`${source}/${CALLBACK}?${new URLSearchParams({ ...result, state })}`)
  const allow = async () => {
    setBusy(true)
    setError('')
    try {
      const { code } = await createApi(info.server_url!, info.token).request<{ code: string }>('POST', '/api/v2/transfer/grants', { source, challenge })
      back({ code })
    } catch (e) {
      setError(why(e))
      setBusy(false)
    }
  }
  return (
    <div className="e-form">
      <div className="e-identity" aria-hidden="true"><img src={sprout} alt=""/><span>···</span><b><Icon name="folderinput" size={25}/></b></div>
      <div className="e-intro"><h1>允许迁入任务？</h1><p>允许来源站点向当前账号导入任务。只在你刚刚从此地址发起迁移时才允许。</p></div>
      <div className="e-account"><span>{info.user?.email}</span>{changeAccount && <button className="e-link" disabled={busy} onClick={changeAccount}>切换账号</button>}</div>
      <div className="e-scopes"><p>来源 <b dir="ltr">{source}</b></p><p>目标 <b dir="ltr">{info.server_url}</b></p></div>
      <p className="e-muted">仅限本次迁入，一小时内有效。内容冲突时可选择保留哪一份。对方不能查看其他内容，也不会得到你的密码。</p>
      <Alert text={error} />
      <div className="e-pair">
        <button className="e-secondary" disabled={busy} onClick={() => back({ error: 'denied' })}>拒绝</button>
        <button className="e-primary" disabled={busy} onClick={() => void allow()}>允许</button>
      </div>
    </div>
  )
}
