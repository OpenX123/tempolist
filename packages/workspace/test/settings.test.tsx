// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { localNow } from '@tempolist/domain'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const spies = vi.hoisted(() => {
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  return { accounts: vi.fn(), center: vi.fn(), request: vi.fn() }
})
vi.mock('../src/account', () => ({ openAccounts: spies.accounts }))
vi.mock('../src/sync', () => ({ openSyncCenter: spies.center }))
vi.mock('../src/transfer', () => ({ DataSettings: () => <p>数据面板</p> }))
vi.mock('@tempolist/sync', async (original) => ({ ...(await original<object>()), createApi: () => ({ request: spies.request }) }))
const { openSettings } = await import('../src/settings/Settings')
const { ApiError } = await import('@tempolist/sync')
const { devInfo, memoryRepo } = await import('../src/dev')
const { activate, closePanel, deactivate, useApp } = await import('../src/store')
const { PanelHost, ToastHost } = await import('../src/ui')

const account = (role = 'standard') => ({
  ...devInfo, key: 'a', kind: 'account' as const, server_url: 'https://todo.example.com', site_name: '时序清单', token: 't',
  user: { id: 'u', email: 'me@example.com', name: '小林', role },
})
const read = { name: 'list_tasks', title: '查找任务', write: false }
const write = { name: 'create_task', title: '新建任务', write: true }
const modes: Record<string, object[]> = { off: [], read: [read], write: [read, write] }
const user = userEvent.setup()
const button = (name: string | RegExp) => screen.getByRole('button', { name })
async function open(info: any = devInfo, section?: 'ai' | 'data') {
  const repo = memoryRepo(undefined, info)
  await activate(repo)
  render(<><PanelHost /><ToastHost /></>)
  act(() => openSettings(section))
  return repo
}
beforeEach(() => {
  let mode = 'read'
  spies.request.mockImplementation(async (method: string, _path: string, body?: { mcp_mode: string }) => {
    if (method === 'PUT') mode = body!.mcp_mode
    return { mcp_mode: mode, ceiling: 'write', site_enabled: true, tools: modes[mode], url: 'https://todo.example.com/mcp' }
  })
})
afterEach(() => { cleanup(); deactivate(); vi.clearAllMocks() })

test('外观和显示偏好即时生效并落盘', async () => {
  const repo = await open()
  await user.click(button('深色'))
  await user.click(button('强调色：青色'))
  for (const name of ['显示侧栏计数', '显示已完成', '显示描述', '手机加号靠左']) await user.click(button(name))
  const want = { theme: 'dark', accent: '#3a9c89', showCounts: false, showCompleted: false, showDescription: true, fabLeft: true }
  expect(useApp.getState().prefs).toMatchObject(want)
  expect(await repo.getMeta('prefs')).toMatchObject(want)
  expect(button('深色').getAttribute('aria-pressed')).toBe('true')
  expect(button('显示描述').getAttribute('aria-pressed')).toBe('true')
})

test('时区可手动选择，也可使用系统时区', async () => {
  const repo = await open()
  const zone = screen.getByRole('combobox', { name: '时区' }) as HTMLSelectElement
  expect(zone.value).toBe('Asia/Shanghai')
  await user.selectOptions(zone, 'Asia/Tokyo')
  expect(useApp.getState()).toMatchObject({ timezone: 'Asia/Tokyo', today: localNow('Asia/Tokyo').day })
  expect(await repo.getMeta('prefs')).toMatchObject({ timezone: 'Asia/Tokyo' })
  await user.selectOptions(zone, screen.getByRole('option', { name: /使用系统时区/ }))
  expect(useApp.getState().timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
  expect(zone.value).toBe('system')
})

test('后台入口只给管理员，账号入口可用', async () => {
  await open(account())
  expect(screen.getByText('小林')).toBeTruthy()
  expect(screen.queryByRole('link', { name: /管理后台/ })).toBeNull()
  await user.click(button(/账号与工作区/))
  expect(spies.accounts).toHaveBeenCalled()
  cleanup()
  await open(account('admin'))
  expect(screen.getByRole('link', { name: /管理后台/ }).getAttribute('href')).toBe('https://todo.example.com/admin')
})

test('B02 关闭、只读、读写切换后预览可用工具', async () => {
  await open(account(), 'ai')
  await waitFor(() => expect(button('只读').getAttribute('aria-pressed')).toBe('true'))
  expect(screen.getByText('查找任务')).toBeTruthy()
  expect(screen.queryByText(/新建任务/)).toBeNull()
  await user.click(button('读写'))
  expect(await screen.findByText(/新建任务/)).toBeTruthy()
  expect(spies.request).toHaveBeenLastCalledWith('PUT', '/api/v2/ai/settings', { mcp_mode: 'write' })
  await user.click(button('关闭'))
  await waitFor(() => expect(screen.queryByText('查找任务')).toBeNull())
  await user.click(button(/同步状态/))
  expect(spies.center).toHaveBeenCalled()
})

test('超出角色上限的权限不可选，被拒绝时保留原设置', async () => {
  spies.request.mockImplementation(async (method: string) => {
    if (method === 'PUT') throw new ApiError(403, 'role_limit', '超出当前账号角色允许的 AI 权限')
    return { mcp_mode: 'read', ceiling: 'read', site_enabled: true, tools: [read], url: 'u' }
  })
  await open(account('readonly'), 'ai')
  await waitFor(() => expect(button('只读').getAttribute('aria-pressed')).toBe('true'))
  expect(button('读写')).toHaveProperty('disabled', true)
  await user.click(button('关闭'))
  expect(await screen.findByText(/超出当前账号角色/)).toBeTruthy()
  expect(button('只读').getAttribute('aria-pressed')).toBe('true')
})

test('子页逐层返回，数据页按需加载，本地工作区说明先连接服务器', async () => {
  await open()
  await user.click(button(/AI 与同步/))
  expect(screen.getByText(/先登录或连接服务器/)).toBeTruthy()
  expect(spies.request).not.toHaveBeenCalled()
  act(() => closePanel())
  await user.click(button(/^数据/))
  expect(await screen.findByText('数据面板')).toBeTruthy()
  act(() => closePanel())
  expect(button('深色')).toBeTruthy()
})

// 浏览器遇到多个 aria-modal 只保留先打开的一层，上层面板会从读屏里消失。
test('叠放的面板只有最上层是模态', async () => {
  await open()
  await user.click(button(/AI 与同步/))
  expect(screen.getAllByRole('dialog').map((d) => d.getAttribute('aria-modal'))).toEqual(['false', 'true'])
  act(() => closePanel())
  expect(screen.getByRole('dialog').getAttribute('aria-modal')).toBe('true')
})
