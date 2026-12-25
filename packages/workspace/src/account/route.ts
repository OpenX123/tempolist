import { useSyncExternalStore } from 'react'

export type PageName = 'setup' | 'login' | 'register' | 'reset'

const watch = (cb: () => void) => {
  addEventListener('hashchange', cb)
  return () => removeEventListener('hashchange', cb)
}
/** 独立页面由地址决定。# 页面优先，关闭后回到路径对应的授权页或工作区。 */
export function useRoute() {
  const hash = useSyncExternalStore(watch, () => location.hash)
  const [, page, query] = /^#\/(setup|login|register|reset)(?:\?(.*))?$/.exec(hash) ?? []
  const consent = /^\/(oauth|transfer)\/authorize\/?$/.exec(location.pathname)?.[1] as 'oauth' | 'transfer' | undefined
  return { page: page as PageName | undefined, params: new URLSearchParams(query), consent }
}
export const toPage = (page: PageName, params: Record<string, string> = {}): void => {
  location.hash = `#/${page}?${new URLSearchParams(params)}`
}
export function leavePage(): void {
  history.replaceState(null, '', location.pathname + location.search)
  dispatchEvent(new Event('hashchange'))
}
