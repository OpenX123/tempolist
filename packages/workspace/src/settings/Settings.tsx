import { shell } from '../shell'
import { DEFAULT_ZONE } from '@tempolist/domain'
import { Suspense, lazy, useState } from 'react'
import { openAccounts } from '../account'
import { openSecurity } from '../account/Security'
import { reason, setTimezone } from '../account/session'
import { AiSync } from '../ai/Access'
import { openReminders } from '../reminders'
import { closePanel, deviceZone, notify, openPanel, setPrefs, useApp } from '../store'
import type { Prefs } from '../store'
import { Choice, Icon, IconButton } from '../ui'
import { COMMON_ZONES, zoneName } from './zones'

const DataSettings = lazy(() => import('../transfer').then((m) => ({ default: m.DataSettings })))

const THEMES = [['light', 'sun', '浅色'], ['dark', 'moon', '深色'], ['system', 'monitor', '跟随系统']] as const
const COLORS = [['#4c73f9', '蓝色'], ['#3a9c89', '青色'], ['#9d70e0', '紫色'], ['#db7189', '粉色'], ['#e28b40', '橙色'], ['#475567', '灰色']] as const
const SWITCHES = [
  ['showCounts', 'inbox', '显示侧栏计数'], ['showCompleted', 'squarecheckbig', '显示已完成'],
  ['showDescription', 'alignleft', '显示描述'], ['fabLeft', 'smartphone', '手机加号靠左'],
] as const satisfies readonly (readonly [keyof Prefs, string, string])[]

/** 打开个人设置面板。 */
export function openSettings(section?: 'ai' | 'data'): void {
  openPanel(section === 'ai' ? <AiSync /> : section === 'data' ? <Data /> : <Settings />)
}

function Settings() {
  const info = useApp((s) => s.info)
  const prefs = useApp((s) => s.prefs)
  const who = info?.user
  return (
    <div className="settings">
      <h2>设置<IconButton icon="x" label="关闭设置" onClick={() => closePanel()} /></h2>
      <div className="profile"><b>{who ? who.name || who.email : '本地工作区'}</b><small>{who ? who.email : '仅保存在此设备'}</small></div>
      <Choice icon={<Icon name="key" />} onClick={() => openAccounts()}>账号与工作区</Choice>
      {who && info?.auth === 'ok' && <Choice icon={<Icon name="monitor" />} onClick={openSecurity}>密码与登录设备</Choice>}
      <Choice icon={<Icon name="cloud" />} onClick={() => openSettings('ai')}>AI 与同步</Choice>
      <Choice icon={<Icon name="bell" />} onClick={() => openReminders()}>通知中心</Choice>
      <Choice icon={<Icon name="folderinput" />} onClick={() => openSettings('data')}>数据</Choice>
      {who?.role === 'admin' && (
        <a className="choice" href={`${info!.server_url}/admin`} target="_blank" rel="noreferrer"><Icon name="slidershorizontal" /><span>管理后台</span></a>
      )}
      {shell?.updates && <Choice icon={<Icon name="monitor" />} onClick={shell.updates.check}>检查更新 · v{shell.updates.version}</Choice>}
      <Timezone />
      <h3>外观</h3>
      <div className="types">
        {THEMES.map(([theme, icon, label]) => (
          <button key={theme} className={prefs.theme === theme ? 'chosen' : ''} aria-pressed={prefs.theme === theme} onClick={() => setPrefs({ theme })}>
            <Icon name={icon} />{label}
          </button>
        ))}
      </div>
      <div className="colors">
        {COLORS.map(([accent, label]) => (
          <button key={accent} style={{ background: accent }} aria-label={`强调色：${label}`} aria-pressed={prefs.accent === accent} onClick={() => setPrefs({ accent })}>
            {prefs.accent === accent && <Icon name="check" size={16} />}
          </button>
        ))}
      </div>
      {SWITCHES.map(([key, icon, label]) => (
        <Choice key={key} icon={<Icon name={icon} />} on={prefs[key]} onClick={() => setPrefs({ [key]: !prefs[key] })}>{label}</Choice>
      ))}
    </div>
  )
}

function Timezone() {
  const timezone = useApp((s) => s.timezone)
  const value = useApp((s) => (s.prefs.timezone === 'system' ? 'system' : s.timezone))
  const account = useApp((s) => s.info?.kind === 'account')
  const [busy, setBusy] = useState(false)
  const others = new Set(Intl.supportedValuesOf?.('timeZone'))
  others.add(timezone)
  const change = async (choice: string) => {
    setBusy(true)
    await setTimezone(choice).catch((e) => notify(`时区没有更改。${reason(e)}`))
    setBusy(false)
  }
  return (
    <>
      <h3>时区</h3>
      <div className="zone">
        <select aria-label="时区" value={value} disabled={busy} onChange={(e) => void change(e.target.value)}>
          {/* 手机打开列表时会滚到选中项，系统时区排在默认的上海下面才看得见 */}
          <option value={DEFAULT_ZONE}>{zoneName(DEFAULT_ZONE)}</option>
          <option value="system">使用系统时区（{zoneName(deviceZone())}）</option>
          <optgroup label="常用">{Object.entries(COMMON_ZONES).filter(([id]) => id !== DEFAULT_ZONE).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</optgroup>
          <optgroup label="其他">{[...others].filter((id) => !COMMON_ZONES[id]).map((id) => <option key={id} value={id}>{id}</option>)}</optgroup>
        </select>
        <small>决定“今天”从几点开始，以及新任务的提醒时刻。已有任务保持原来的时间。{account && '选定的时区各设备和 AI 通用，“使用系统时区”只对这台设备生效。'}</small>
      </div>
    </>
  )
}

const Data = () => (
  <div className="settings">
    <h2>数据<IconButton icon="x" label="关闭设置" onClick={() => closePanel()} /></h2>
    <Suspense fallback={<p>正在加载…</p>}><DataSettings /></Suspense>
  </div>
)
