// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { localNow } from '@tempolist/domain'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const spies = vi.hoisted(() => {
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  return { accounts: vi.fn(), center: vi.fn(), request: vi.fn() }
})
vi.mock('../src/account', () => ({ openAccounts: spies.accounts, Accounts: () => <p>本机工作区列表</p> }))
vi.mock('../src/sync', () => ({ openSyncCenter: spies.center }))
vi.mock('../src/transfer', () => ({ DataSettings: () => <p>数据面板</p> }))
vi.mock('@tempolist/sync', async (original) => ({ ...(await original<object>()), createApi: () => ({ request: spies.request }) }))
const { TryBar } = await import('../src/settings/TryBar')
const { useTrial } = await import('../src/settings/theme')
const { openSettings } = await import('../src/settings/Settings')
const { SecurityNotice } = await import('../src/account/SecurityEvents')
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
  render(<><TryBar /><PanelHost /><ToastHost /></>)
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
  expect(button('深色').getAttribute('aria-pressed')).toBe('true')
  await user.click(button('任务与检查项'))
  expect(screen.queryByRole('switch', { name: '手机加号靠左' })).toBeNull()
  for (const name of ['显示侧栏计数', '显示已完成', '显示描述', '手机悬浮添加按钮', '手机加号靠左']) await user.click(screen.getByRole('switch', { name }))
  const want = { theme: 'dark', accent: '#268f85', showCounts: false, showCompleted: false, showDescription: true, floatingAdd: true, fabLeft: true }
  expect(useApp.getState().prefs).toMatchObject(want)
  expect(await repo.getMeta('prefs')).toMatchObject(want)
  expect(screen.getByRole('switch', { name: '显示描述' }).getAttribute('aria-checked')).toBe('true')
})

test('时区可手动选择，也可使用系统时区', async () => {
  const repo = await open()
  await user.click(button('账号与工作区'))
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
  await user.click(button('账号与工作区'))
  expect(screen.getByText('小林')).toBeTruthy()
  expect(screen.queryByRole('link', { name: /管理后台/ })).toBeNull()
  expect(screen.getByText('本机工作区列表')).toBeTruthy()
  await user.click(button('关于'))
  expect(screen.queryByRole('link', { name: /管理后台/ })).toBeNull()
  cleanup()
  await open(account('admin'))
  await user.click(button('关于'))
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

test('设置同框切换，数据页按需加载，本地工作区说明先连接服务器', async () => {
  await open()
  await user.click(button('AI 接入'))
  expect(screen.getByText('需要账号工作区')).toBeTruthy()
  expect(spies.request).not.toHaveBeenCalled()
  await user.click(button('连接自部署站点'))
  expect(spies.accounts).toHaveBeenCalledWith(true)
  await user.click(button('备份与迁移'))
  expect(await screen.findByText('数据面板')).toBeTruthy()
  expect(screen.getAllByRole('dialog')).toHaveLength(1)
  await user.click(button('外观'))
  expect(button('深色')).toBeTruthy()
})

// 浏览器遇到多个 aria-modal 只保留先打开的一层，上层面板会从读屏里消失。
test('叠放的面板只有最上层是模态', async () => {
  await open()
  await user.click(button('关于'))
  await user.click(button('快捷键'))
  expect(screen.getAllByRole('dialog').map((d) => d.getAttribute('aria-modal'))).toEqual(['false', 'true'])
  act(() => closePanel())
  expect(screen.getByRole('dialog').getAttribute('aria-modal')).toBe('true')
})

test('试用时不保存，撤销保留原外观，确认写入主题和明暗模式', async () => {
  const repo = await open()
  expect(document.querySelectorAll('.st-gallery .st-choose')).toHaveLength(15)
  await user.click(button('展开试用'))
  await user.click(button('GitHub'))
  expect(useTrial.getState().preview?.look).toBe('GitHub')
  expect(useApp.getState().prefs.look).toBeUndefined()
  await user.click(button('还原试用前的外观'))
  expect(useTrial.getState().preview).toBeNull()
  act(() => openSettings())
  await user.click(button('展开试用'))
  await user.click(button('新芽'))
  await user.click(button('切换明暗模式'))
  await user.click(button('完成'))
  expect(await repo.getMeta('prefs')).toMatchObject({ look: '新芽', theme: 'dark' })
})

test('任务设置保留日历独立选项，完成音效类型和开关持久化', async () => {
  const repo = await open()
  await user.click(button('任务与检查项'))
  await user.click(screen.getByRole('switch', { name: '显示农历' }))
  await user.click(screen.getByRole('switch', { name: '显示节日' }))
  await user.click(button('完成音效'))
  await user.click(button('清脆确认'))
  await user.click(screen.getByRole('switch', { name: '完成任务时播放音效' }))
  expect(await repo.getMeta('prefs')).toMatchObject({ calendar: { lunar: false, holiday: false }, soundKind: 1, sound: false })
})

test('提醒条仅显示未读数，稍后不标已读，新事件会再次提醒，切到本地不显示', async () => {
  const start = vi.fn()
  const page = (id: string) => ({ items: [{ id, title: '设备名称' }], unread: 1 })
  spies.request.mockResolvedValueOnce(page('one')).mockResolvedValueOnce(page('two'))
  await activate(memoryRepo(undefined, account()))
  render(<SecurityNotice open={start}/>)
  await screen.findByText('有 1 条未读安全提醒')
  expect(screen.queryByText('设备名称')).toBeNull()
  await user.click(button('稍后'))
  expect(screen.queryByRole('status')).toBeNull()
  window.dispatchEvent(new Event('online'))
  await user.click(await screen.findByRole('button', { name: '查看' }))
  expect(start).toHaveBeenCalledOnce()
  expect(spies.request.mock.calls.every(([method]) => method === 'GET')).toBe(true)
  await act(() => activate(memoryRepo()))
  expect(screen.queryByRole('status')).toBeNull()
})

test('安全提醒按页查看，标记已读仅提交当前页未读项，保留更早的未读数', async () => {
  const path = '/api/v2/auth/security-events'
  const event = { id: 'new', title: '新设备登录', message: '请确认这次登录', created_at: '2026-12-31T18:20:00Z', read_at: null }
  spies.request.mockImplementation(async (_method: string, route: string) => {
    if (route === path) return { items: [event, { ...event, id: 'read', title: '密码已修改', read_at: event.created_at }], unread: 2, has_more: true }
    if (route === path + '/read') return { unread: 1 }
    if (route === path + '?before=read') return { items: [{ ...event, id: 'old', title: '新增 AI 授权' }], unread: 1, has_more: false }
    return { items: [] }
  })
  await open(account())
  await user.click(button('账号安全'))
  await user.click(button('查看安全提醒'))
  await screen.findByText('新设备登录')
  expect(screen.getByText('2 条未读')).toBeTruthy()
  await user.click(button('本页标为已读'))
  await screen.findByText('1 条未读')
  expect(spies.request.mock.calls.find(c => c[1] === path + '/read')?.slice(0, 3)).toEqual(['POST', path + '/read', { ids: ['new'] }])
  await user.click(button('更早提醒'))
  await screen.findByText('新增 AI 授权')
  expect(screen.queryByText('新设备登录')).toBeNull()
  await user.click(button('返回账号安全'))
  expect(button('紧急撤销')).toBeTruthy()
})

test('账号安全在同一面板确认退出其他设备，取消不发送删除请求', async () => {
  spies.request.mockImplementation(async (method: string, path: string) => {
    if (path === '/api/v2/auth/sessions') return { items: [
      { id: 'one', current: true, device_name: '这台电脑', created_at: '2026-12-30T00:00:00Z' },
      { id: 'two', current: false, device_name: '其他手机', created_at: '2026-12-28T00:00:00Z' },
    ] }
    if (path === '/api/v2/auth/me') return { email_verified: false }
    if (path === '/api/v2/capabilities') return { mail_enabled: true }
    if (method === 'DELETE') return
    throw new Error(path)
  })
  await open(account())
  await user.click(button('账号安全'))
  await user.click(await screen.findByRole('button', { name: '退出 其他手机' }))
  expect(screen.getAllByRole('dialog')).toHaveLength(1)
  await user.click(button('取消'))
  expect(spies.request).not.toHaveBeenCalledWith('DELETE', '/api/v2/auth/sessions/two')
  await user.click(button('退出 其他手机'))
  await user.click(button('退出设备'))
  expect(spies.request).toHaveBeenCalledWith('DELETE', '/api/v2/auth/sessions/two')
  await user.click(button('紧急撤销'))
  expect(screen.getByLabelText('当前密码')).toBeTruthy()
  await user.click(button('返回账号安全'))
  expect(spies.request.mock.calls.some(([, path]) => path === '/api/v2/auth/revoke-all')).toBe(false)
  await user.click(button('修改密码'))
  expect(screen.getByLabelText('原密码')).toBeTruthy()
  await user.click(button('返回账号安全'))
  await user.click(button('确认邮箱'))
  expect(button('发送确认码')).toBeTruthy()
})
