import { Updates, checkUpdates } from './Updates'
import { version } from '../package.json'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { App } from '@tempolist/workspace'
import { setShell } from '@tempolist/workspace/shell'
import type { NotifyStatus, OpenedTask } from '@tempolist/workspace/shell'
import '@tempolist/workspace/styles.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { connectAndroid, keyboardOnFocus, toBase64 } from './android'

const android = /Android/.test(navigator.userAgent)
const windows = /Windows/.test(navigator.userAgent)
setShell({
  updates: { version, check: checkUpdates },
  name: `时序清单 · ${android ? 'Android' : windows ? 'Windows' : 'macOS'}`,
  limits: android
    ? '已收到的提醒断网也会响。应用在后台或息屏时，其他设备的改动可能要等你回到应用才更新，期间仍按原来的时间提醒。'
    : windows ? '关闭窗口后会在系统托盘继续运行。完全退出或电脑休眠时无法提醒。'
    : '关闭窗口后仍在菜单栏接收改动。完全退出后不再接收其他设备的改动，已安排的提醒仍按退出前的时间响。',
  notifyStatus: () => invoke<NotifyStatus>('notify_status'),
  requestNotify: () => invoke<NotifyStatus>('request_notify'),
  openSystemSettings: (kind) => invoke('open_system_settings', { kind }),
  saveFile: async (name, bytes) => invoke<boolean>('save_file', android ? { data: await toBase64(bytes) } : bytes, { headers: { name: encodeURIComponent(name) } }),
  onOpenTask(cb) {
    const take = () => void invoke<OpenedTask | null>('take_opened_task').then((t) => {
      if (!t) return
      if (!t.task_id) keyboardOnFocus()
      cb(t)
    })
    take()
    const stop = listen('opened-task', take)
    return () => void stop.then((f) => f())
  },
})
connectAndroid()
createRoot(document.getElementById('root')!).render(<StrictMode><App /><Updates android={android} /></StrictMode>)
