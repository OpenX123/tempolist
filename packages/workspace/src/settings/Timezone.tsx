import { useState } from 'react'
import { DEFAULT_ZONE } from '@tempolist/domain'
import { reason, setTimezone } from '../account/session'
import { deviceZone, notify, useApp } from '../store'
import { COMMON_ZONES, zoneName } from './zones'

export function Timezone() {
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
    <div className="st-row">
      <div className="st-caption">时区<small>已有任务保留原时间。{account && '使用系统时区仅对本机生效。'}</small></div>
      <select className="st-select" aria-label="时区" value={value} disabled={busy} onChange={(e) => void change(e.target.value)}>
        {/* 手机打开列表时会滚到选中项，系统时区排在默认的上海下面才看得见 */}
        <option value={DEFAULT_ZONE}>{zoneName(DEFAULT_ZONE)}</option>
        <option value="system">使用系统时区（{zoneName(deviceZone())}）</option>
        <optgroup label="常用">{Object.entries(COMMON_ZONES).filter(([id]) => id !== DEFAULT_ZONE).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</optgroup>
        <optgroup label="其他">{[...others].filter((id) => !COMMON_ZONES[id]).map((id) => <option key={id} value={id}>{id}</option>)}</optgroup>
      </select>
    </div>
  )
}
