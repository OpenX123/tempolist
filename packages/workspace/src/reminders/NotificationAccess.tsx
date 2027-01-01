import { useEffect, useState } from 'react'
import { shell } from '../shell'
import { notify } from '../store'
import { Choice, Icon } from '../ui'
import './access.css'

export const permission = () => typeof Notification === 'undefined' ? 'unsupported' : Notification.permission
const BROWSER = {
  granted: '浏览器通知已开启。',
  default: '浏览器通知未开启，到点时只在页面内提示。',
  denied: '浏览器已拒绝通知，到点时只在页面内提示。可在浏览器的网站设置中改为允许。',
  unsupported: '当前浏览器或连接方式不支持通知，到点时只在页面内提示。',
}
const SYSTEM = { granted: '系统通知已开启。', default: '系统通知未开启，到点时收不到提醒。', denied: '系统已拒绝通知，到点时收不到提醒。提醒规则仍会保留。' }
type Access = { permission: keyof typeof BROWSER; exact: boolean }
const browserStatus = (): Access => ({ permission: permission(), exact: true })

/** 日期面板只在需要用户处理时显示。去系统设置再返回时保留草稿并刷新权限。 */
export function NotificationAccess({ compact = false, manage }: { compact?: boolean; manage?: () => void }) {
  const [status, setStatus] = useState<Access | undefined>(() => shell ? undefined : browserStatus())
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let current = true
    const read = async () => {
      if (document.hidden) return
      try {
        const next = shell ? await shell.notifyStatus() : browserStatus()
        if (current) { setStatus(next); setFailed(false) }
      } catch { if (current) setFailed(true) }
    }
    void read()
    document.addEventListener('visibilitychange', read)
    window.addEventListener('focus', read)
    return () => {
      current = false
      document.removeEventListener('visibilitychange', read)
      window.removeEventListener('focus', read)
    }
  }, [])
  if (failed) return <p aria-live="polite">暂时无法读取通知权限，请检查系统设置。</p>
  if (!status || (compact && status.permission === 'granted' && status.exact)) return null
  const mode = status.permission
  if (manage) return <div className="st-row">
    <div className="st-caption">{shell ? '系统通知' : '浏览器通知'}<small>{shell && mode !== 'unsupported' ? SYSTEM[mode] : BROWSER[mode]}</small></div>
    <button className={mode === 'default' ? 'st-btn strong' : 'st-btn'} aria-label="通知权限" onClick={manage}>{mode === 'default' ? '开启通知' : '管理权限'}</button>
  </div>
  const ask = async () => setStatus(shell ? await shell.requestNotify() : { permission: await Notification.requestPermission(), exact: true })
  const action = (label: string, handler: () => Promise<void>, icon: 'settings' | 'alarmclock' | 'bell') => {
    const click = () => void handler().catch(() => notify('无法更新通知权限，请检查系统设置。'))
    return compact ? <button type="button" onClick={click}>{label}</button>
      : <Choice icon={<Icon name={icon} size={17} />} onClick={click}>{label}</Choice>
  }
  return (
    <section className={compact ? 'notifyWarning' : 'notifyAccess'} aria-label="通知权限">
      {!compact && <h3>{shell ? '系统通知' : '浏览器通知'}</h3>}
      <p aria-live="polite">{shell && mode !== 'unsupported' ? SYSTEM[mode] : BROWSER[mode]}</p>
      {mode === 'default' && action(shell ? '开启系统通知' : '开启浏览器通知', ask, 'bell')}
      {shell && mode === 'denied' && action('打开系统通知设置', () => shell!.openSystemSettings('notify'), 'settings')}
      {shell && !status.exact && <>
        <p>没有精确提醒权限，提醒可能延后。</p>
        {action('允许精确提醒', () => shell!.openSystemSettings('exact'), 'alarmclock')}
      </>}
      {!compact && <p>{shell ? shell.limits : '网页关闭后不能保证提醒送达。页面在后台或电脑休眠时，提醒可能延迟，超过五分钟的不再补发。'}</p>}
    </section>
  )
}
