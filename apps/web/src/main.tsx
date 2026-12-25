import { App } from '@tempolist/workspace'
import '@tempolist/workspace/styles.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)

// 浏览器只在 https 和本机地址提供 Service Worker。局域网 http 站点仍可使用，但断网后不能重新打开页面。
if (import.meta.env.PROD) void navigator.serviceWorker?.register('/sw.js').catch((e) => console.warn('离线启动不可用', e))
