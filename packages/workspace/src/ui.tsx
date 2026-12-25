import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { icons } from './icons'
import type { IconName } from './icons'
import { closePanel, useApp } from './store'
import type { Panel } from './store'

export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8}
      strokeLinecap="round" strokeLinejoin="round" dangerouslySetInnerHTML={{ __html: icons[name] }} />
  )
}
export function IconButton({ icon, label, size = 19, className = '', ...rest }:
  { icon: IconName; label: string; size?: number } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" className={`ib ${className}`} title={label} aria-label={label} {...rest}>
      <Icon name={icon} size={size} />
    </button>
  )
}
export function Choice({ icon, children, on, className = '', ...rest }:
  { icon?: ReactNode; on?: boolean } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" className={`choice ${className}`} aria-pressed={on} {...rest}>
      {icon}<span>{children}</span>{on && <Icon name="check" size={16} />}
    </button>
  )
}

const query = typeof matchMedia === 'undefined' ? null : matchMedia('(max-width:760px)')
/** 与样式表的断点一致。 */
export const useMobile = (): boolean => useSyncExternalStore(
  (cb) => { query?.addEventListener('change', cb); return () => query?.removeEventListener('change', cb) },
  () => query?.matches ?? false,
)

// —— 逐层关闭 —— Esc 和系统返回都只关最上面一层，输入法选词时的 Esc 不算。
const layers: (() => void)[] = []
export function useLayer(open: boolean, close: () => void): void {
  const latest = useRef(close)
  latest.current = close
  // 渲染时就记下焦点。到 effect 里再取，面板内自动聚焦的输入框已经把它拿走了。
  const before = useRef<Element | null>(null)
  before.current = open ? (before.current ?? document.activeElement) : null
  useEffect(() => {
    if (!open) return
    const layer = () => latest.current()
    const focused = before.current as HTMLElement | null
    layers.push(layer)
    return () => {
      layers.splice(layers.indexOf(layer), 1)
      if (focused?.isConnected) focused.focus()
    }
  }, [open])
}
/** 关掉最上层，没有可关的层时返回 false。安卓返回键也走这里。 */
export function closeTopLayer(): boolean {
  const top = layers.at(-1)
  top?.()
  return !!top
}
if (typeof document !== 'undefined') {
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.isComposing && !e.defaultPrevented && closeTopLayer()) e.preventDefault()
  })
}

function PanelView({ panel, top }: { panel: Panel; top: boolean }) {
  const mobile = useMobile()
  const box = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number }>()
  useLayer(true, () => closePanel(panel.id))
  useLayoutEffect(() => {
    const el = box.current
    const r = panel.anchor
    if (!el || !r || panel.kind !== 'menu' || mobile) return setPos(undefined)
    const place = () => {
      const left = r.left + el.offsetWidth > innerWidth - 20 ? r.right - el.offsetWidth : r.left
      setPos({ top: Math.max(8, Math.min(innerHeight - el.offsetHeight - 10, r.bottom + 5)), left: Math.max(8, Math.min(innerWidth - 10 - el.offsetWidth, left)) })
    }
    place()
    const seen = new ResizeObserver(place)
    seen.observe(el)
    return () => seen.disconnect()
  }, [panel, mobile])
  return (
    <div id="over" className={`visible ${panel.kind}`} onMouseDown={(e) => e.target === e.currentTarget && closePanel(panel.id)}>
      <div className="popbox" ref={box} role="dialog" aria-modal={top} style={pos}>{panel.node}</div>
    </div>
  )
}
export function PanelHost() {
  const panels = useApp((s) => s.panels)
  return <>{panels.map((p, i) => <PanelView key={p.id} panel={p} top={i === panels.length - 1} />)}</>
}
export function ToastHost() {
  const toast = useApp((s) => s.toast)
  return (
    <div id="notify" role="status" className={toast ? 'show' : ''}>
      {toast?.text}
      {toast?.undo && <button onClick={() => { useApp.setState({ toast: null }); toast.undo?.() }}>撤销</button>}
    </div>
  )
}
