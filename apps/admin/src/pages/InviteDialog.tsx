import { useState } from 'react'
import { api } from '../api'
import { time } from '../labels'
import { CopyValue, Modal, Options } from '../ui'

export function InviteDialog({ onClose }: { onClose: () => void }) {
  const [note, setNote] = useState('')
  const [days, setDays] = useState('7')
  const [made, setMade] = useState<{ code: string; expires_at: string; site_url: string; hint: string }>()
  return (
    <Modal title="邀请用户" onClose={onClose}
      onSubmit={made ? undefined : async () => setMade(await api('/invites', { method: 'POST', body: { note, days: +days } }))}>
      {made ? <>
        <CopyValue label="邀请码" value={made.code} />
        <CopyValue label="站点地址" value={made.site_url} />
        <div className="note">邀请码只显示这一次，限一人使用，{time(made.expires_at)} 到期。{made.hint}</div>
      </> : <>
        <label>备注<input value={note} maxLength={80} placeholder="例如：给谁使用" onChange={(e) => setNote(e.target.value)} /></label>
        <label>有效期<select value={days} onChange={(e) => setDays(e.target.value)}><Options map={{ 1: '1 天', 7: '7 天', 30: '30 天' }} /></select></label>
      </>}
    </Modal>
  )
}
