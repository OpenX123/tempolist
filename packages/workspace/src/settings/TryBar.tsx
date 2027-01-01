import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type CSSProperties } from 'react'
import { closePanel, navigate, setPrefs, useApp, type Prefs } from '../store'
import { Icon } from '../ui'
import { colors, themes, useTrial } from './theme'

const media = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme:dark)') : null
function watch(callback: () => void) {
  media?.addEventListener('change', callback)
  return () => media?.removeEventListener('change', callback)
}
export function useDark(mode: Prefs['theme']) {
  const dark = useSyncExternalStore(watch, () => media?.matches ?? false)
  return mode === 'dark' || (mode === 'system' && dark)
}

const names = Object.keys(themes)
export function themePatch(prefs: Prefs, look: string) {
  const accents = { ...prefs.accents, [prefs.look ?? '默认']: prefs.accent }
  return { look, accent: accents[look] || '', accents }
}
export function beginTrial() {
  const { prefs } = useApp.getState()
  useTrial.setState({ preview: { theme: prefs.theme, look: prefs.look || '默认', accent: prefs.accent } })
  closePanel()
}
function cancelTrial() {
  useTrial.setState({ preview: null })
}

/** 试用只更新当前窗口的颜色变量，点完成后才写入工作区。 */
export function TryBar() {
  const preview = useTrial(s => s.preview)
  const prefs = useApp(s => s.prefs)
  const module = useApp(s => s.module)
  const repo = useApp(s => s.repo)
  const active = useRef<HTMLButtonElement>(null)
  const dark = useDark(preview?.theme ?? prefs.theme)
  useEffect(() => () => cancelTrial(), [repo])
  useLayoutEffect(() => {
    if (!preview) return
    document.documentElement.toggleAttribute('data-fitting', true)
    active.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    function keyDown(e: KeyboardEvent) {
      const { panels, selectedId } = useApp.getState()
      if (e.key !== 'Escape' || panels.length || selectedId || e.defaultPrevented || e.isComposing) return
      if ((e.target as Element).closest?.('input,textarea,select,[contenteditable]')) return
      e.preventDefault()
      cancelTrial()
    }
    document.addEventListener('keydown', keyDown)
    return () => {
      document.removeEventListener('keydown', keyDown)
      document.documentElement.removeAttribute('data-fitting')
    }
  }, [preview])
  if (!preview) return null
  const choose = (look: string) => useTrial.setState({ preview: { theme: preview.theme, look, accent: themePatch(prefs, look).accent } })
  return <div id="trybar"><div className="try-track">
    <div className="try-buttons" role="group" aria-label="试用页面">
      {([['tasks', 'list', '任务'], ['calendar', 'calendardays', '日历'], ['quadrants', 'grid2x2', '四象限']] as const).map(([id, icon, label]) =>
        <button key={id} aria-label={'预览' + label} title={label} aria-pressed={module === id} onClick={() => module !== id && navigate(id)}><Icon name={icon} size={17}/></button>)}
    </div>
    <div className="try-themes" role="group" aria-label="试用主题，可用左右方向键切换" onKeyDown={e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      e.preventDefault()
      e.stopPropagation()
      choose(names[(names.indexOf(preview.look) + (e.key === 'ArrowLeft' ? -1 : 1) + names.length) % names.length])
      requestAnimationFrame(() => active.current?.focus({ preventScroll: true }))
    }}>
      {names.map(name => {
        const p = colors({ ...prefs, ...themePatch(prefs, name) }, dark)
        const style = { '--chip': p.nav, '--sheet': p.surface, '--pen': p.fg, '--sw': p.accent, '--edge': p.navInk, '--base': p.bg } as CSSProperties
        return <button key={name} ref={name === preview.look ? active : undefined} aria-pressed={preview.look === name} title={p.note} onClick={() => choose(name)}><i className="try-icon" style={style}><i/></i>{name}</button>
      })}
    </div>
    <div className="try-actions">
      <button aria-label="切换明暗模式" onClick={() => useTrial.setState({ preview: { ...preview, theme: dark ? 'light' : 'dark' } })}><Icon name={dark ? 'sun' : 'moon'} size={18}/></button>
      <button aria-label="还原试用前的外观" onClick={cancelTrial}><Icon name="rotateccw" size={17}/></button>
      <button className="try-apply" onClick={() => { setPrefs({ theme: preview.theme, ...themePatch(prefs, preview.look) }); cancelTrial() }}>完成</button>
    </div>
  </div></div>
}
