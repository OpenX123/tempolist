// @vitest-environment jsdom
// 安装版（macOS、安卓）与网页不同的界面行为。编号对应 docs/04-功能规范/06-原生提醒与升级.md。
import { addDays, createTask } from '@tempolist/domain'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { NotifyStatus, OpenedTask, Shell } from '../src/shell'

const disk = vi.hoisted(() => {
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  return { list: [] as any[], error: null as Error | null }
})
vi.mock('@tempolist/storage', async (original) => ({ ...(await original<object>()), listWorkspaces: async () => { if (disk.error) throw disk.error; return disk.list }, deviceId: async () => 'device-1',
  openRepo: async () => ({ ...useApp.getState().repo!, close() {} }) }))
const { AccountGate, openAccounts } = await import('../src/account')
const { signIn } = await import('../src/account/session')
const { devInfo, memoryRepo } = await import('../src/dev')
const { openReminders, startReminders } = await import('../src/reminders')
const { openSettings } = await import('../src/settings/Settings')
const { setShell } = await import('../src/shell')
const { activate, deactivate, navigate, run, select, useApp } = await import('../src/store')
const { openMigration } = await import('../src/transfer')
const { Detail } = await import('../src/tasks/Detail')
const { PanelHost, ToastHost, closeTopLayer, useLayer } = await import('../src/ui')

const user = userEvent.setup()
const button = (name: string | RegExp) => screen.getByRole('button', { name })
let status: NotifyStatus
let tap: (t: OpenedTask) => void
const saved: [string, Uint8Array][] = []
const shell: Shell = {
  name: '时序清单 · 测试机', limits: '完全退出后收不到其他设备的改动。',
  notifyStatus: async () => status,
  requestNotify: vi.fn(async () => (status = { ...status, permission: 'granted' })),
  openSystemSettings: vi.fn(async () => {}),
  saveFile: async (name, bytes) => { saved.push([name, bytes]); return true },
  onOpenTask: (cb) => { tap = cb; return () => {} },
}
beforeEach(async () => {
  status = { permission: 'granted', exact: true }
  saved.length = 0
  disk.list = [devInfo]
  setShell(shell)
  await activate(memoryRepo())
  render(<><PanelHost /><ToastHost /></>)
})
afterEach(() => { cleanup(); deactivate(); setShell(null); vi.clearAllMocks(); vi.unstubAllGlobals() })

test('NOT-05 权限不足时说明限制并给出系统设置入口，规则保留', async () => {
  status = { permission: 'denied', exact: false }
  act(() => openSettings())
  await user.click(button(/通知中心/))
  await screen.findByText(/系统已拒绝通知/)
  expect(screen.getByText(/提醒规则仍会保留/)).toBeTruthy()
  await user.click(button('通知权限'))
  await user.click(await screen.findByRole('button', { name: /打开系统通知设置/ }))
  expect(shell.openSystemSettings).toHaveBeenLastCalledWith('notify')
  expect(screen.getByText(/可能延后/)).toBeTruthy()
  await user.click(button(/允许精确提醒/))
  expect(shell.openSystemSettings).toHaveBeenLastCalledWith('exact')
  expect(screen.getByText(shell.limits)).toBeTruthy()
  expect(screen.queryByText(/浏览器|网页/)).toBeNull()
  // 从系统设置改好回来后，不用重开面板
  status = { permission: 'granted', exact: true }
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  await screen.findByText(/系统通知已开启/)
  expect(screen.queryByText(/可能延后/)).toBeNull()
})
test('首次使用时可请求系统通知权限', async () => {
  status = { permission: 'default', exact: true }
  act(() => openReminders())
  await user.click(await screen.findByRole('button', { name: /开启系统通知/ }))
  await screen.findByText(/系统通知已开启/)
})
test('WID-02 从小组件点添加时打开录入面板，默认今天，文字里的日期优先', async () => {
  const stop = startReminders()
  navigate('calendar')
  act(() => tap({ workspace: '', task_id: null, priority: null }))
  await user.type(screen.getByPlaceholderText('准备做什么？'), '交材料{Enter}')
  act(() => tap({ workspace: '', task_id: null, priority: null }))
  await user.type(screen.getByPlaceholderText('准备做什么？'), '明天开会{Enter}')
  const { state, today } = useApp.getState()
  const due = (title: string) => Object.values(state.task).find((t) => t.title === title)?.due_date
  expect([due('交材料'), due('开会')]).toEqual([today, addDays(today, 1)])
  stop()
})
test('WID-05 从四象限小组件点添加时带上那一格的优先级，不自动加日期', async () => {
  const stop = startReminders()
  act(() => tap({ workspace: '', task_id: null, priority: 2 }))
  expect(useApp.getState().module).toBe('quadrants')
  await user.type(screen.getByPlaceholderText('准备做什么？'), '写方案{Enter}')
  const made = Object.values(useApp.getState().state.task).find((t) => t.title === '写方案')!
  expect([made.priority, made.due_date]).toEqual([2, null])
  stop()
})
test('NOT-03 点通知只打开当前工作区的任务', async () => {
  const stop = startReminders()
  let id = ''
  await act(async () => { await run((s) => { const m = createTask(s, { title: '续费' }, 'Asia/Shanghai'); id = m[0].id; return m }) })
  act(() => tap({ workspace: '别的账号', task_id: id, priority: null }))
  expect(useApp.getState().selectedId).toBeNull()
  act(() => tap({ workspace: devInfo.key, task_id: id, priority: null }))
  expect(useApp.getState().selectedId).toBe(id)
  stop()
})
test('安装版默认登录直接打开登录页，另有自部署入口', async () => {
  act(() => openAccounts())
  await screen.findByRole('button', { name: '自部署登录' })
  await user.click(button(/登录或注册/))
  expect(screen.queryByLabelText('服务器地址')).toBeNull()
  expect(location.hash).toBe('#/login?')
  history.replaceState(null, '', '/')
})
test('迁移在应用内登录目标账号，不跳转网页授权', async () => {
  await run((s) => createTask(s, { title: '本地任务' }, 'Asia/Shanghai'))
  act(() => openMigration())
  await user.click(await screen.findByRole('button', { name: /登录或注册/ }))
  await screen.findByLabelText('服务器地址')
  expect(screen.queryByText(/前往授权/)).toBeNull()
})
test('LOC-02 备份由系统保存，取消时不提示已导出', async () => {
  await run((s) => createTask(s, { title: '本地任务' }, 'Asia/Shanghai'))
  act(() => openSettings('data'))
  await user.click(await screen.findByRole('button', { name: /导出备份/ }))
  expect(saved).toHaveLength(0)
  await user.click(button('生成备份'))
  await screen.findByText(/备份已导出/)
  expect(saved[0][0]).toMatch(/^时序清单-.+\.tempolist$/)
  expect(saved[0][1].length).toBeGreaterThan(100)
  useApp.setState({ toast: null })
  const cancel = vi.spyOn(shell, 'saveFile').mockResolvedValue(false)
  await user.click(button('生成备份'))
  await waitFor(() => expect(cancel).toHaveBeenCalled())
  await new Promise((r) => setTimeout(r, 20))
  expect(useApp.getState().toast).toBeNull()
  cancel.mockRestore()
})
test('登录设备显示安装版名称', async () => {
  let sent: any
  vi.stubGlobal('fetch', async (_: string, init: RequestInit) => { sent = JSON.parse(String(init.body)); return Response.json({ detail: { code: 'bad', message: '密码不对' } }, { status: 401 }) })
  await expect(signIn('https://todo.example.com', '/auth/login', {})).rejects.toThrow('密码不对')
  expect(sent.device_name).toBe('时序清单 · 测试机')
})
test('M02 系统返回依次关闭子面板和详情，草稿留在原任务', async () => {
  const ids: string[] = []
  for (const title of ['甲', '乙']) await act(async () => { await run((s) => { const m = createTask(s, { title }, 'Asia/Shanghai'); ids.push(m[0].id); return m }) })
  function Host() {
    const id = useApp((s) => s.selectedId)
    useLayer(!!id, () => select(null))
    return id ? <Detail key={id} taskId={id} /> : null
  }
  render(<Host />)
  act(() => select(ids[0]))
  await user.type(screen.getByLabelText('描述'), '甲的草稿')
  await user.click(button('设置日期'))
  const back = () => { let used!: boolean; act(() => { used = closeTopLayer() }); return used }
  expect(useApp.getState().panels).toHaveLength(1)
  expect(back()).toBe(true)
  expect(useApp.getState().panels).toHaveLength(0)
  expect((screen.getByLabelText('描述') as HTMLTextAreaElement).value).toBe('甲的草稿')
  expect(back()).toBe(true)
  expect(useApp.getState().selectedId).toBeNull()
  expect(back()).toBe(false) // 没有可关的层，安卓退到后台
  act(() => select(ids[1]))
  expect((screen.getByLabelText('描述') as HTMLTextAreaElement).value).toBe('')
  await waitFor(() => expect(useApp.getState().state.task[ids[0]].description).toBe('甲的草稿'))
  expect(useApp.getState().state.task[ids[1]].description).toBe('')
})
test('NOT-05 有了要提醒的任务才请求通知权限，每次启动最多一次', async () => {
  status = { permission: 'default', exact: true }
  const stop = startReminders()
  const add = (draft: object) => act(async () => { await run((s) => createTask(s, { title: '体检', ...draft }, 'Asia/Shanghai')) })
  await add({ due_date: '2999-01-01' })
  await new Promise((r) => setTimeout(r, 20))
  expect(shell.requestNotify).not.toHaveBeenCalled()
  vi.mocked(shell.requestNotify).mockResolvedValue({ permission: 'default', exact: true }) // 用户没有允许
  await add({ due_date: '2999-01-01', start_time: '09:00', remind_before: 0 })
  await waitFor(() => expect(shell.requestNotify).toHaveBeenCalledTimes(1))
  await add({ due_date: '2999-01-02', start_time: '09:00', remind_before: 0 })
  await new Promise((r) => setTimeout(r, 20))
  expect(shell.requestNotify).toHaveBeenCalledTimes(1)
  stop()
})
test('本机数据打不开时说明原因', async () => {
  cleanup()
  disk.error = new Error('本机数据已由更新的版本使用，请升级应用后再打开')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  render(<AccountGate><p>工作区</p></AccountGate>)
  await screen.findByText(/请升级应用后再打开/)
  expect(screen.queryByText(/浏览器/)).toBeNull()
  disk.error = null
  vi.restoreAllMocks()
})
