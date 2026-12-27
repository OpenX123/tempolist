import { closeTopLayer } from '@tempolist/workspace/ui'

interface Bridge { insets(): string; dark(yes: boolean): void; keyboard(): void }
declare global {
  interface Window { tempolistAndroid?: Bridge; tempolistInsets?: () => void; tempolistBack?: () => boolean }
}

/** 与 TempolistPlugin.kt 对接：系统返回、系统栏留白和图标颜色。键盘由系统先收起，不会走到这里。 */
export function connectAndroid(): void {
  const native = window.tempolistAndroid
  if (!native) return
  const root = document.documentElement
  window.tempolistBack = closeTopLayer
  window.tempolistInsets = () => {
    const [top, bottom] = native.insets().split(',')
    root.style.setProperty('--safe-top', `${top}px`)
    root.style.setProperty('--safe-bottom', `${bottom}px`)
  }
  window.tempolistInsets()
  new MutationObserver(() => native.dark(root.dataset.dark === 'yes')).observe(root, { attributeFilter: ['data-dark'] })
}

/** 从小组件进来时页面还没被点过，系统不会因为输入框获得焦点就弹出键盘，由原生层弹。 */
export const keyboardOnFocus = () => document.addEventListener('focusin', () => window.tempolistAndroid?.keyboard(), { once: true })

export const toBase64 = (bytes: Uint8Array) => new Promise<string>((done, fail) => {
  const reader = new FileReader()
  reader.onload = () => done((reader.result as string).split(',')[1]!)
  reader.onerror = () => fail(reader.error)
  reader.readAsDataURL(new Blob([bytes as Uint8Array<ArrayBuffer>]))
})
