import { Suspense, lazy } from 'react'
import { openAccounts } from '../account'
import { openSecurity } from '../account/Security'
import { AiSync } from '../ai/Access'
import { openReminders } from '../reminders'
import { closePanel, openPanel, setPrefs, useApp } from '../store'
import type { Prefs } from '../store'
import { Choice, Icon, IconButton } from '../ui'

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

const Data = () => (
  <div className="settings">
    <h2>数据<IconButton icon="x" label="关闭设置" onClick={() => closePanel()} /></h2>
    <Suspense fallback={<p>正在加载…</p>}><DataSettings /></Suspense>
  </div>
)
