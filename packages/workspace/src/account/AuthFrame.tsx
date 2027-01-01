import { memo, useId, useState } from 'react'
import type { ReactNode, InputHTMLAttributes } from 'react'
import sprout from '../sprout.svg'
import { worldHTML } from './landscape'
import './entry.css'

// 插画由固定种子生成，只有内置的几何图形和色值，不接受网络数据或用户输入。
const Landscape = memo(() => <div id="art" aria-hidden="true" dangerouslySetInnerHTML={{ __html: worldHTML }} />)

export function AuthFrame({ children, dark, toggle, back }: { children: ReactNode; dark: boolean; toggle: () => void; back?: ReactNode }) {
  return (
    <main className="authFrame" data-dark={dark ? 'yes' : 'no'}>
      <div className="entry-panel">
        <div className="authHeading">
          <div className="wordmark"><img src={sprout} alt="" />时序清单</div>
          <button type="button" className="e-icon" onClick={toggle} aria-label={dark ? '切换浅色' : '切换深色'}>
            <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
              {dark ? <><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/></> : <path d="M20 14A9 9 0 0 1 10 4a9 9 0 1 0 10 10Z" />}
            </svg>
          </button>
        </div>
        <div id="auth-body">{children}</div>
        <div className="authFooter">{back}</div>
      </div>
      <Landscape />
    </main>
  )
}

export function AuthField({ label, link, type, ...rest }: { label: string; link?: ReactNode } & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId()
  const [visible, setVisible] = useState(false)
  return <div className="e-group">
    <div className="e-label"><label htmlFor={id}>{label}</label>{link}</div>
    <div className="e-input">
      <input id={id} required type={visible ? 'text' : type} {...rest} />
      {type === 'password' && <button className="e-icon" type="button" aria-label={visible ? '隐藏密码' : '显示密码'} onClick={() => setVisible(!visible)}>
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <path d="M2 12Q12-3 22 12 12 27 2 12Z"/><circle cx="12" cy="12" r="3.5"/>{visible && <path d="M4 3L21 21" />}
        </svg>
      </button>}
    </div>
  </div>
}

export function EntryResult({ title, note, action, onAction, status = 'error', children }: {
  title: string; note: string; action: string; onAction: () => void
  status?: 'error' | 'offline' | 'allowed' | 'refused'; children?: ReactNode
}) {
  return <div className="e-form">
    <div className="e-result" aria-hidden="true">
      <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
        {status === 'allowed' ? <path d="M20 6 9 17l-5-5"/> : status === 'offline' ?
          <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/> :
          <><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 1 1 8 0v3"/></>}
      </svg>
    </div>
    <div className="e-intro"><h1>{title}</h1><p role={status === 'allowed' || status === 'refused' ? 'status' : 'alert'}>{note}</p></div>
    <button className="e-primary" onClick={onAction}>{action}</button>
    {children}
  </div>
}

export function AuthorizationResult({ allowed, back }: { allowed: boolean; back: () => void }) {
  return <EntryResult status={allowed ? 'allowed' : 'refused'} title={allowed ? '已允许本次请求' : '已拒绝请求'}
    note={allowed ? '已授权，正在返回发起连接的应用。' : '未授予访问权限。'} action="回到清单" onAction={back} />
}
