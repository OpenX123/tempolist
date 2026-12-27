import { invoke } from '@tauri-apps/api/core'
import { useEffect, useRef, useState } from 'react'
import { version } from '../package.json'
import './updates.css'

const last = 'tempolist.update.last'
const day = 86_400_000
export const checkUpdates = () => window.dispatchEvent(new Event('check-update'))

type Phase = 'checking' | 'ready' | 'busy' | 'message'
export function Updates({ android }: { android: boolean }) {
  const [view, set] = useState<{ phase: Phase; text: string } | null>(null)
  const active = useRef(false)
  useEffect(() => {
    const check = async (manual: boolean) => {
      if (active.current || (!manual && document.hidden)) return
      const elapsed = Date.now() - Number(localStorage.getItem(last))
      if (!manual && elapsed >= 0 && elapsed < day) return
      active.current = true
      if (manual) set({ phase: 'checking', text: '正在检查更新…' })
      try {
        const next = await invoke<string | null>('check_update')
        localStorage.setItem(last, String(Date.now()))
        if (next) set({ phase: 'ready', text: next })
        else if (manual) set({ phase: 'message', text: '已是最新版本' })
      } catch {
        if (manual) set({ phase: 'message', text: '检查更新失败，请检查网络后重试。' })
      } finally { active.current = false }
    }
    const auto = () => { if (!view) void check(false) }
    const manual = () => void check(true)
    const timer = window.setTimeout(auto, 6000)
    const interval = window.setInterval(auto, 3600000)
    document.addEventListener('visibilitychange', auto)
    window.addEventListener('check-update', manual)
    return () => {
      clearTimeout(timer)
      clearInterval(interval)
      document.removeEventListener('visibilitychange', auto)
      window.removeEventListener('check-update', manual)
    }
  }, [view])

  if (!view) return null
  const install = async () => {
    if (active.current || view.phase !== 'ready') return
    active.current = true
    set({ phase: 'busy', text: '正在下载并校验更新，请稍候…' })
    try {
      await invoke('install_update', { version: view.text })
      set(null)
    } catch (error) {
      set({ phase: 'message', text: String(error) || '更新失败，请稍后重试。' })
    } finally { active.current = false }
  }
  const ready = view.phase === 'ready'
  return <div className="tl-update">
    <section role="alertdialog" aria-modal="true" aria-labelledby="update-heading">
      <h2 id="update-heading">{ready ? '发现新版本 ' + view.text : '应用更新'}</h2>
      <small>当前版本 {version}</small>
      <p aria-live="polite">{ready ? android ? '下载并校验安装包后，由系统确认安装。可在系统提示时取消。' : '更新会关闭并重新启动应用，请先保存正在编辑的内容。' : view.text}</p>
      <div>
        {(ready || view.phase === 'message') && <button autoFocus onClick={() => set(null)}>{ready ? '稍后' : '知道了'}</button>}
        {ready && <button onClick={install}>{android ? '下载并安装' : '更新并重启'}</button>}
      </div>
    </section>
  </div>
}
