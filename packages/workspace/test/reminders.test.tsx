// @vitest-environment jsdom
import { addDays, createTask, trashTask, updateTask } from '@tempolist/domain'
import type { TaskDraft } from '@tempolist/domain'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { memoryRepo } from '../src/dev'
import type { MemoryRepo } from '../src/dev'
import { openReminders, startReminders } from '../src/reminders'
import { activate, run, useApp } from '../src/store'
import { PanelHost } from '../src/ui'

const TZ = 'Asia/Shanghai'
const DAY = '2026-12-25'
let repo: MemoryRepo
let stop: () => void
const shown = vi.fn()
const saved = new Map<string, string>()
const storage = { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v) }
const authorize = (permission: string) => {
  class Fake { static permission = permission; static requestPermission = vi.fn(async () => (Fake.permission = 'granted')); constructor(title: string, opts: object) { shown(title, opts) } }
  vi.stubGlobal('Notification', Fake)
  return Fake
}
const add = async (draft: Partial<TaskDraft> = {}) => {
  let id = ''
  await run((s) => { const m = createTask(s, { title: '续费', due_date: DAY, start_time: '15:00', remind_before: 0, ...draft }, TZ); id = m[0].id; return m })
  return id
}
const until = (time: string) => act(() => vi.advanceTimersByTimeAsync(Date.parse(`${DAY}T${time}+08:00`) - Date.now()))
const toast = () => useApp.getState().toast?.text ?? ''

beforeEach(async () => {
  vi.useFakeTimers({ now: Date.parse(`${DAY}T14:00:00+08:00`) })
  saved.clear()
  vi.stubGlobal('localStorage', { ...storage })
  shown.mockReset()
  repo = memoryRepo()
  await activate(repo)
  stop = startReminders()
})
afterEach(() => { stop(); cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers() })

describe('到点提示', () => {
  it('NOT-02 改期后旧时刻不响，新时刻只响一次，重新启动也不重复', async () => {
    authorize('granted')
    const id = await add()
    await run((s) => updateTask(s, id, { start_time: '16:00' }))
    await until('15:30:00')
    expect(shown).not.toHaveBeenCalled()
    await until('16:00:01')
    expect(shown).toHaveBeenCalledTimes(1)
    expect(shown.mock.calls[0][0]).toBe('续费')
    stop(); stop = startReminders()
    await until('17:00:00')
    expect(shown).toHaveBeenCalledTimes(1)
  })
  it('NOT-02 其他标签页已提示过的不再提示', async () => {
    authorize('granted')
    const id = await add()
    localStorage.setItem('tempolist.reminded', JSON.stringify([`${id}@2026-12-25T07:00:00.000Z`]))
    await until('15:01:00')
    expect(shown).not.toHaveBeenCalled()
  })
  it('NOT-02 移入垃圾桶不响，启动前已过期的不补发', async () => {
    authorize('granted')
    const id = await add()
    await run((s) => trashTask(s, id))
    await add({ title: '过期', start_time: '13:58' })
    await until('15:01:00')
    expect(shown).not.toHaveBeenCalled()
  })
  it('未授权时用页内提示，页面在后台则等回到前台', async () => {
    authorize('default')
    await add()
    await add({ title: '开会' })
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    await until('15:01:00')
    expect(toast()).toBe('')
    hidden.mockReturnValue(false)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(toast()).toContain('续费')
    expect(toast()).toContain('开会')
    expect(shown).not.toHaveBeenCalled()
  })
  it('本机存储不可用时照常提示一次，已记录的键有数量上限', async () => {
    authorize('granted')
    localStorage.setItem('tempolist.reminded', JSON.stringify(Array.from({ length: 900 }, (_, i) => `k${i}`)))
    await add()
    await until('15:01:00')
    expect(JSON.parse(localStorage.getItem('tempolist.reminded')!).length).toBeLessThanOrEqual(500)
    for (const m of ['getItem', 'setItem'] as const) vi.spyOn(localStorage, m).mockImplementation(() => { throw new Error('denied') })
    await add({ title: '续费二', start_time: '15:10' })
    await until('15:20:00')
    expect(shown.mock.calls.map((c) => c[0])).toEqual(['续费', '续费二'])
  })
})

describe('通知中心', () => {
  it('列出今天的提醒，申请权限，说明限制，设置只写偏好', async () => {
    const Fake = authorize('default')
    const id = await add()
    await add({ title: '早会', start_time: '09:00' })
    await add({ title: '明天的事', due_date: addDays(DAY, 1) })
    await add({ title: '不提醒', remind_before: null })
    const writes = repo.commits.length
    render(<PanelHost />)
    act(() => openReminders())
    const box = screen.getByRole('dialog')
    expect(box.textContent).toMatch(/早会.*09:00.*续费.*15:00/)
    expect(box.textContent).not.toMatch(/明天的事|不提醒/)
    expect(box.textContent).toContain('网页关闭后不能保证提醒送达')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /开启浏览器通知/ })) })
    expect(Fake.requestPermission).toHaveBeenCalled()
    expect(box.textContent).toContain('浏览器通知已开启')
    fireEvent.click(screen.getByRole('button', { name: /显示任务内容/ }))
    expect(useApp.getState().prefs.notifyInactiveContent).toBe(true)
    expect(repo.commits).toHaveLength(writes)
    fireEvent.click(screen.getByRole('button', { name: /续费/ }))
    expect(useApp.getState().selectedId).toBe(id)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
