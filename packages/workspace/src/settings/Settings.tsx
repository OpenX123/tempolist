import { toPage } from '../account/route'
import { version as webVersion } from '../../../../apps/web/package.json'
import { Fragment, Suspense, lazy, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Accounts, Logout, openAccounts } from '../account'
import { Security } from '../account/Security'
import { AiSync, useAccountApi, useLoad } from '../ai/Access'
import { NotificationAccess } from '../reminders/NotificationAccess'
import { Reminders } from '../reminders'
import { SyncCenter } from '../sync'
import { shell } from '../shell'
import logo from '../sprout.svg'
import { closeAllPanels, closePanel, openPanel, setPrefs, useApp } from '../store'
import { openHelp } from '../tasks/shortcuts'
import { Icon } from '../ui'
import { colors, palette, themes } from './theme'
import { beginTrial, themePatch, useDark } from './TryBar'
import { Timezone } from './Timezone'
import { playDone } from './sound'
import './settings.css'

const AiSettings = lazy(() => import('../ai').then(m => ({ default: m.AiSettings })))
const DataSettings = lazy(() => import('../transfer').then(m => ({ default: m.DataSettings })))
const sections = {
  appearance: ['paintroller', '外观'], task: ['listchecks', '任务与检查项'], notifications: ['bell', '通知中心'],
  sound: ['alarmclock', '完成音效'], account: ['key', '账号与工作区'], security: ['monitor', '账号安全'],
  sync: ['cloud', '同步'], ai: ['plug', 'AI 接入'], data: ['image', '图片与存储'], backup: ['folderinput', '备份与迁移'],
  about: ['circlehelp', '关于'],
} as const
type Section = keyof typeof sections
const modes = [['light', 'sun', '浅色'], ['dark', 'moon', '深色'], ['system', 'monitor', '跟随系统']] as const
const accents = { 蓝色: '#2383e2', 青色: '#268f85', 紫色: '#8465d1', 粉色: '#cd628a', 橙色: '#d97b2d', 红色: '#d85353', 灰色: '#616a75' }

export function openSettings(section?: 'ai' | 'data' | 'security'): void {
  openPanel(<Settings initial={section === 'data' ? 'backup' : section ?? 'appearance'}/>)
}

function Row({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return <div className="st-row"><div className="st-caption">{title}{note && <small>{note}</small>}</div>{children}</div>
}

function Toggle({ title, note, on, change }: { title: string; note?: string; on: boolean; change: () => void }) {
  return <Row title={title} note={note}><button className="st-switch" role="switch" aria-label={title} aria-checked={on} onClick={change}/></Row>
}

function ThemeTile({ name, dark }: { name: string; dark: boolean }) {
  const prefs = useApp(s => s.prefs)
  const patch = themePatch(prefs, name)
  const { look, note, ...tokens } = colors({ ...prefs, ...patch }, dark)
  const active = (prefs.look || '默认') === name
  const style = Object.fromEntries(Object.entries(tokens).map(([key, value]) => ['--' + key, value])) as CSSProperties
  const bar = (width: number) => <i key={width} style={{ '--w': width + '%' } as CSSProperties}/>
  return <button className="st-choose" aria-label={name} aria-pressed={active} title={note} onClick={() => setPrefs(patch)}>
    <span className="st-preview" data-look={look} aria-hidden="true" style={style}>
      <span className="mini-bar"><i/>{[47,74,57,68,46,67,52].map(bar)}</span>
      <span className="mini-page">
        <span className="mini-top">{bar(35)}<em/></span>
        <span className="mini-lines">{[47,36,52,41].map(width => <span className="mini-r" key={width}><u/>{bar(width)}<em/></span>)}</span>
      </span>
    </span>
    <span className="st-label">{name}{active && <span className="st-mark"><Icon name="check" size={11}/></span>}</span>
  </button>
}

function Appearance() {
  const prefs = useApp(s => s.prefs)
  const dark = useDark(prefs.theme)
  const current = prefs.look || '默认'
  const p = palette(current, dark)
  const selected = prefs.accents?.[current] || prefs.accent || p.accent
  const pick = (accent: string) => setPrefs({ accent, accents: { ...prefs.accents, [current]: accent } })
  return <>
    <Row title="明暗模式"><div className="st-segment">
      {modes.map(([theme, icon, label]) => <button key={theme} aria-pressed={prefs.theme === theme} onClick={() => setPrefs({ theme })}><Icon name={icon} size={14}/>{label}</button>)}
    </div></Row>
    <div className="theme-title"><b>主题</b><span>{p.note}</span>
      <button onClick={beginTrial}><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6"/></svg>展开试用</button>
    </div>
    <div className="st-gallery">{Object.keys(themes).map(name => <ThemeTile key={name} name={name} dark={dark}/>)}</div>
    <Row title="强调色"><div className="st-swatches">
      {Object.entries(accents).map(([label, value]) => <button key={value} className="st-dot" style={{ '--sw': value } as CSSProperties} aria-label={'强调色：' + label} title={label} aria-pressed={selected === value} onClick={() => pick(value)}>
        {selected === value && <Icon name="check" size={14}/>}</button>)}
      <label className="st-dot st-dot-more" title="自定义强调色"><Icon name="plus" size={10}/><input type="color" aria-label="自定义强调色" value={selected} onChange={e => pick(e.target.value)}/></label>
      <button className="st-reset" aria-label="恢复主题默认色" onClick={() => pick('')}><Icon name="rotateccw" size={15}/></button>
    </div></Row>
    <Row title="显示密度"><div className="st-segment">
      {(['紧凑', '标准', '宽松'] as const).map(density => <button key={density} aria-pressed={(prefs.density || '标准') === density} onClick={() => setPrefs({ density })}>{density}</button>)}
    </div></Row>
    <Toggle title="减少动态效果" note="简化切换视图和面板时的动画。" on={!!prefs.reducedMotion} change={() => setPrefs({ reducedMotion: !prefs.reducedMotion })}/>
  </>
}

function Tasks() {
  const prefs = useApp(s => s.prefs)
  return <>
    <Toggle title="检查项全部勾选后完成任务" note="取消勾选时重新开启任务。增删检查项不会改变完成状态。" on={prefs.linkChecklist !== false} change={() => setPrefs({ linkChecklist: prefs.linkChecklist === false })}/>
    <Row title="子任务" note="子任务可以单独排期，不计入检查项进度。"><span className="st-muted">独立完成</span></Row>
    <div className="st-section">日历</div>
    {([['lunar', '显示农历'], ['holiday', '显示节日'], ['done', '显示已完成任务']] as const).map(([key, title]) =>
      <Toggle key={key} title={title} on={prefs.calendar[key] !== false} change={() => setPrefs({ calendar: { ...prefs.calendar, [key]: prefs.calendar[key] === false } })}/>)}
    <div className="st-section">清单</div>
    <Toggle title="手机悬浮添加按钮" on={prefs.floatingAdd ?? prefs.fabLeft} change={() => setPrefs({floatingAdd: !(prefs.floatingAdd ?? prefs.fabLeft)})}/>
    {(prefs.floatingAdd ?? prefs.fabLeft) && <Toggle title="手机加号靠左" on={prefs.fabLeft} change={() => setPrefs({fabLeft: !prefs.fabLeft})}/>}
    {([['showCounts', '显示侧栏计数'], ['showCompleted', '显示已完成'], ['showDescription', '显示描述']] as const).map(([key, title]) =>
      <Toggle key={key} title={title} on={prefs[key]} change={() => setPrefs({ [key]: !prefs[key] })}/>)}
  </>
}

function Sounds() {
  const prefs = useApp(s => s.prefs)
  const volume = prefs.volume ?? 30
  return <>
    <Toggle title="完成任务时播放音效" note="只在本机主动完成任务时播放，批量完成只响一次。" on={prefs.sound !== false} change={() => setPrefs({ sound: prefs.sound === false })}/>
    <Row title="音量"><div className="st-volume">
      <input aria-label="完成音效音量" id="st-volume" type="range" min="0" max="100" value={volume} onChange={e => setPrefs({ volume: +e.target.value })}/>
      <output htmlFor="st-volume">{volume}%</output><button className="st-listen" onClick={() => playDone(volume, prefs.soundKind)}>试听</button>
    </div></Row>
    <div className="st-section">声音</div>
    {['轻柔点击', '清脆确认', '柔和提示'].map((label, i) =>
      <button className="st-choice" key={label} aria-pressed={i === (prefs.soundKind ?? 0)} onClick={() => { setPrefs({ soundKind: i }); playDone(volume, i) }}>
        <span className="st-sample"><svg width="14" height="14" viewBox="0 0 18 18"><path d="M5 3.9a1 1 0 0 1 1.5-.85l8 5.1a1 1 0 0 1 0 1.7l-8 5.1a1 1 0 0 1-1.5-.85Z" fill="currentColor"/></svg></span>
        {label}{i === (prefs.soundKind ?? 0) && <Icon name="check" size={16}/>}
      </button>)}
  </>
}

function StorageInfo({ account }: { account: () => void }) {
  const info = useApp(s => s.info)
  const tasks = useApp(s => s.state.task)
  const rows = Object.values(tasks).filter(t => t.images?.length)
  const images = new Set(rows.flatMap(t => t.images!.map(i => i.id)))
  const cloud = info?.kind === 'account'
  const api = useAccountApi()
  const { data } = useLoad<{ image_storage?: string }>(api, '/api/v2/capabilities')
  return <>
    <Row title="存储位置" note={cloud ? info.server_url ?? '' : '本地工作区的图片仅在这台设备上可用。'}>
      <span className="st-quota">{!cloud ? '当前设备' : data?.image_storage === 's3' ? '对象存储' : data?.image_storage === 'local' ? '服务器磁盘' : '账号服务器'}</span>
    </Row>
    <Row title="图片文件" note="多项任务共用同一张图片时只计算一次。"><span className="st-muted">{images.size} 张 · {rows.length} 项任务</span></Row>
    <Row title="云端存储" note="站点可选服务器磁盘或对象存储。">{cloud ? <span className="st-muted">由管理员配置</span> : <button className="st-btn" onClick={account}>账号与工作区</button>}</Row>
    <Row title="单张图片"><span className="st-muted">20 MB</span></Row>
    <Row title="每项任务"><span className="st-muted">30 张 · 共 200 MB</span></Row>
    <Row title="支持格式"><span className="st-muted">JPEG、PNG、WebP、GIF、HEIC / HEIF</span></Row>
    <div className="st-note"><Icon name="circlehelp" size={16}/>部分浏览器无法预览 HEIC 和 HEIF。备份与迁移只包含图片引用，请另存原图。</div>
  </>
}

function About() {
  const info = useApp(s => s.info)
  return <>
    <div className="st-about"><img src={logo} alt=""/><b>时序清单</b><small>{shell?.updates ? shell.name + ' · v' + shell.updates.version : '网页端 · v' + webVersion}</small></div>
    {shell?.updates && <Row title="应用更新"><button className="st-btn" onClick={shell.updates.check}>检查更新</button></Row>}
    {info?.user?.role === 'admin' && <a className="st-item" href={info.server_url + '/admin'} target="_blank" rel="noreferrer">
      <span className="st-pic"><Icon name="settings" size={17}/></span><span className="st-line">管理后台<small>需要管理员账号</small></span><Icon name="chevronright" size={15}/>
    </a>}
    <button className="st-item" onClick={openHelp}><span className="st-pic"><Icon name="circlehelp" size={17}/></span><span className="st-line">快捷键</span><Icon name="chevronright" size={15}/></button>
  </>
}

function Settings({ initial }: { initial: Section }) {
  const [section, setSection] = useState<Section>(initial)
  const [child, setChild] = useState(initial === 'security' ? '安全提醒' : '')
  const change = (key: Section) => { setChild(''); setSection(key) }
  const active = useRef<HTMLButtonElement>(null)
  const content = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (content.current) content.current.scrollTop = 0
  }, [section, child])
  const info = useApp(s => s.info)
  const who = info?.user
  const signedIn = !!who && info.auth === 'ok'
  useLayoutEffect(() => { active.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }) }, [section])
  const login = () => { closeAllPanels(); toPage('login') }
  const account = () => change('account')
  const requiresAccount = !signedIn && ['security', 'ai', 'sync'].includes(section)
  return <div className="st-dialog">
    <button className="st-close" aria-label="关闭设置" onClick={() => closePanel()}><Icon name="x" size={17}/></button>
    <nav aria-label="设置" className="st-sidebar">
      <strong>设置</strong>
      {(Object.keys(sections) as Section[]).map(id => {
        const [icon, label] = sections[id]
        return <Fragment key={id}>
          {(id === 'account' || id === 'data') && <hr/>}
          <button ref={section === id ? active : undefined} aria-current={section === id ? 'page' : undefined} onClick={() => change(id)}><Icon name={icon} size={16}/>{label}</button>
        </Fragment>
      })}
    </nav>
    <div className="st-main">
      <h2>
        {child && <button aria-label={'返回' + sections[section][1]} onClick={() => setChild('')}><Icon name="chevronleft" size={18}/></button>}
        {child || sections[section][1]}
      </h2>
      <section ref={content} className="st-content" data-tab={section} key={section}>
        {requiresAccount ? <div className="st-empty">
          <Icon name="cloud" size={29}/><b>需要账号工作区</b>
          <small>{who ? '请重新登录账号工作区。' : '本地工作区独立保存，登录后可选择迁入账号。'}</small>
          <button className="st-btn strong" onClick={who ? account : login}>{who ? '账号与工作区' : '登录或注册'}</button>
          <button className="st-btn text" onClick={() => openAccounts(true)}>连接自部署站点</button>
        </div> : <>
          {section === 'appearance' && <Appearance/>}
          {section === 'task' && <Tasks/>}
          {section === 'notifications' && (child ? <div className="settings"><NotificationAccess/></div>
            : <Reminders embedded managePermission={() => setChild('通知权限')}/> )}
          {section === 'sound' && <Sounds/>}
          {section === 'account' && child && info && <Logout info={info} cancel={() => setChild('')}/>}
          {section === 'account' && !child && <>
            <div className="st-account">
              <span className="st-avatar">{who ? (who.name || who.email).slice(0, 1) : <Icon name="monitor" size={21}/>}</span>
              <div className="st-line"><b>{who ? who.name || who.email : '本地工作区'}</b><small>{who ? who.email + ' · ' + new URL(info.server_url!).host : '数据只保存在这台设备'}</small></div>
              {signedIn ? <button className="st-btn" onClick={() => setChild('退出登录')}>退出登录</button>
                : <button className="st-btn strong" onClick={login}>登录或注册</button>}
            </div>
            <div className="st-section">工作区</div>
            <Accounts start={false} embedded/>
            <div className="st-section">偏好设置</div>
            <Timezone/>
            <Row title="账号安全" note="管理登录设备、邮箱与密码。"><button className="st-btn" onClick={() => change('security')}>查看设备</button></Row>
          </>}
          {section === 'security' && <Security page={child} change={setChild}/>}
          {section === 'sync' && <SyncCenter details={!!child} change={setChild}/>}
          {section === 'ai' && (child
            ? <Suspense fallback={<p role="status">正在加载…</p>}><AiSettings page={child} change={setChild}/></Suspense>
            : <AiSync manage={setChild}/>)}
          {section === 'data' && <StorageInfo account={account}/>}
          {section === 'backup' && <Suspense fallback={<p role="status">正在加载…</p>}><DataSettings page={child} change={setChild}/></Suspense>}
          {section === 'about' && <About/>}
        </>}
      </section>
    </div>
  </div>
}
