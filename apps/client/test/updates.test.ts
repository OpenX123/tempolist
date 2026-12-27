// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Updates, checkUpdates } from '../src/Updates'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
const mount = document.createElement('div')
let root: ReturnType<typeof createRoot>
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.useFakeTimers()
  invoke.mockReset()
  vi.stubGlobal('localStorage', { getItem: () => window.sessionStorage.getItem('last'), setItem: (_: string, time: string) => window.sessionStorage.setItem('last', time) })
  window.sessionStorage.clear()
  root = createRoot(mount)
  await act(async () => root.render(createElement(Updates, { android: false })))
})
afterEach(() => { act(() => root.unmount()); vi.useRealTimers() })

it('自动检查不安装，稍后不重复提示，手动检查后确认才安装', async () => {
  invoke.mockResolvedValue('0.1.2')
  await act(async () => vi.advanceTimersByTimeAsync(6000).then(() => {}))
  expect(mount.textContent).toContain('0.1.2')
  expect(invoke).toHaveBeenCalledTimes(1)
  await act(async () => mount.querySelector('button')!.click())
  await act(async () => vi.advanceTimersByTimeAsync(3600000).then(() => {}))
  expect(invoke).toHaveBeenCalledTimes(1)
  await act(async () => { checkUpdates() })
  invoke.mockRejectedValueOnce('签名校验失败')
  await act(async () => mount.querySelectorAll('button')[1].click())
  expect(invoke).toHaveBeenLastCalledWith('install_update', { version: '0.1.2' })
  expect(mount.textContent).toContain('签名校验失败')
})
it('自动检查离线不打扰，手动检查展示最新状态', async () => {
  invoke.mockRejectedValueOnce('offline').mockResolvedValueOnce(null)
  await act(async () => vi.advanceTimersByTimeAsync(6000).then(() => {}))
  expect(mount.textContent).toBe('')
  await act(async () => { checkUpdates() })
  expect(mount.textContent).toContain('已是最新版本')
})
