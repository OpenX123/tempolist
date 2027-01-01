// @vitest-environment jsdom
// 启动、登录、切换与独立页面。编号对应 docs/04-功能规范/01-站点与工作区.md。
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { create, emptyState } from '@tempolist/domain'
import type { WorkspaceInfo } from '@tempolist/storage'
import { useEffect } from 'react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const disk = vi.hoisted(() => ({ list: [] as WorkspaceInfo[], active: null as string | null, log: [] as string[], states: {} as Record<string, any> }))
const api = vi.hoisted(() => ({ handle: null as unknown as (server: string, call: string, body: any, token?: string) => unknown, calls: [] as any[] }))
const migration = vi.hoisted(() => ({ open: vi.fn() }))

vi.mock('@tempolist/storage', async () => {
  const { memoryRepo, devInfo } = await import('../src/dev')
  return {
    listWorkspaces: async () => disk.list.map((w) => ({ ...w })),
    saveWorkspace: async (info: WorkspaceInfo) => { disk.list = [...disk.list.filter((w) => w.key !== info.key), info] },
    saveTimezone: async (info: WorkspaceInfo, timezone: string) => {
      disk.list = disk.list.map(w => w.key === info.key ? { ...w, timezone } : w)
    },
    logoutWorkspace: async (info: WorkspaceInfo, clear: boolean) => {
      disk.list = clear ? disk.list.filter(w => w.key !== info.key)
        : disk.list.map(w => w.key === info.key ? { ...w, token: null, auth: 'locked' } : w)
    },
    getActiveKey: async () => disk.active,
    setActiveKey: async (key: string) => { disk.active = key },
    deviceId: async () => 'device-1',
    createLocalWorkspace: async (timezone: string) => {
      const info = { ...devInfo, key: `local-${disk.list.length}`, timezone }
      disk.list.push(info)
      return info
    },
    openRepo: async (info: WorkspaceInfo) => {
      disk.log.push(`open ${info.key}`)
      return { ...memoryRepo(disk.states[info.key], info), close: () => disk.log.push(`close ${info.key}`) }
    },
    setAuth: async (info: WorkspaceInfo, auth: WorkspaceInfo['auth']) => { disk.list = disk.list.map((w) => (w.key === info.key ? { ...w, auth } : w)) },
    accountKey: (...ids: string[]) => ids.join('/'),
  }
})
vi.mock('../src/transfer', () => ({ openMigration: migration.open, default: () => <p>迁移授权页</p> }))
vi.mock('../src/ai', async () => {
  const { useApp } = await import('../src/store')
  return { default: () => <p>AI 授权页 {useApp.getState().info?.user?.email}</p> }
})

const { AccountGate, openAccounts } = await import('../src/account')
const { refreshTimezone, setTimezone, useGate } = await import('../src/account/session')
const { deactivate, useApp } = await import('../src/store')
const { PanelHost, ToastHost } = await import('../src/ui')

const HOME = location.origin
const site = (over = {}) => ({ instance_id: 'site-1', site_name: '小站', setup_done: true, registration: 'invite', mail_enabled: false, public_url: HOME, protocol: 1, min_protocol: 1, ...over })
const signedIn = (user = 'u1', instance = 'site-1', email = 'a@example.com') => ({
  token: `token-${user}`, user: { id: user, email, name: user, role: 'standard' }, workspace: { id: `w-${user}`, timezone: 'Asia/Tokyo' }, instance_id: instance, site_name: '小站',
})
const account = (over: Partial<WorkspaceInfo> = {}): WorkspaceInfo => ({
  key: 'site-1/u1/w-u1', kind: 'account', workspace_id: 'w-u1', timezone: 'Asia/Tokyo', created_at: '2026-01-01T00:00:00.000Z', server_url: HOME, instance_id: 'site-1',
  site_name: '小站', user: { id: 'u1', email: 'a@example.com', name: 'u1', role: 'standard' }, token: 'token-u1', auth: 'ok', migrated_to: null, ...over,
})
const local = (over: Partial<WorkspaceInfo> = {}): WorkspaceInfo => ({ ...account(), key: 'local-x', kind: 'local', server_url: null, instance_id: null, site_name: null, user: null, token: null, ...over })
const withTask = (example = false) => {
  const s = emptyState()
  s.task.t1 = { ...create('task', {} as any).changes, id: 't1', version: 0, title: '本地任务', is_example: example } as any
  return s
}

function Child() {
  const name = useApp((s) => s.info?.key)
  useEffect(() => {
    disk.log.push(`sync ${name}`)
    return () => { disk.log.push(`stop ${name}`) }
  }, [name])
  return <><p>工作区 {name}</p><PanelHost /><ToastHost /></>
}
const start = (url = '/') => {
  history.replaceState(null, '', url)
  return render(<AccountGate><Child /></AccountGate>)
}
/** 让设备报告另一个时区。 */
const deviceIn = (timeZone: string) => {
  const real = Intl.DateTimeFormat.prototype.resolvedOptions
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (this: Intl.DateTimeFormat) { return { ...real.call(this), timeZone } })
}
const user = userEvent.setup()
const field = (name: string | RegExp) => screen.findByLabelText(name)

beforeEach(() => {
  Object.assign(disk, { list: [], active: null, log: [], states: {} })
  api.calls = []
  api.handle = (_, call) => (call === 'GET /capabilities' ? site() : call === 'POST /auth/logout' ? null : signedIn())
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const [server, path] = url.split('/api/v2')
    const call = `${init.method} ${path}`
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    const token = (init.headers as Record<string, string>).Authorization?.replace('Bearer ', '')
    api.calls.push({ server, call, body, token })
    const result = api.handle(server, call, body, token) as any
    if (result?.status) return Response.json({ detail: { code: result.code, message: result.message } }, { status: result.status })
    return result ? Response.json(result) : new Response(null, { status: 204 })
  })
  migration.open.mockClear()
  Element.prototype.scrollIntoView = () => {}
  globalThis.ResizeObserver ??= class { observe() {} disconnect() {} unobserve() {} } as any
})
afterEach(() => { cleanup(); deactivate(); useGate.setState({ phase: 'idle' }); vi.restoreAllMocks() })

test('首次打开直接进入本地工作区，不请求网络也不提示注册', async () => { // LOC-01
  start()
  await screen.findByText('工作区 local-0')
  expect(disk.list).toHaveLength(1)
  expect(useApp.getState().timezone).toBe('Asia/Shanghai')
  expect(disk.active).toBe('local-0')
  expect(api.calls).toEqual([])
  expect(screen.queryByText(/注册|登录/)).toBeNull()
})

test('时区默认上海，不读设备时区，旧版记下的设备时区也不再采用', async () => {
  deviceIn('America/Chicago')
  disk.list = [local({ timezone: 'America/Chicago' })]
  start()
  await screen.findByText('工作区 local-x')
  expect(useApp.getState().timezone).toBe('Asia/Shanghai')
})

test('只有选了使用系统时区才跟随设备，且不改账号时区', async () => {
  deviceIn('America/Chicago')
  disk.list = [account()]
  start()
  await screen.findByText('工作区 site-1/u1/w-u1')
  expect(useApp.getState().timezone).toBe('Asia/Tokyo')
  await act(() => setTimezone('system'))
  expect(useApp.getState().timezone).toBe('America/Chicago')
  expect(api.calls.filter((c) => c.call === 'PATCH /auth/me')).toEqual([])
})

test('账号时区存到服务器并记在本机，失败时不变', async () => {
  disk.list = [account()]
  start()
  await screen.findByText('工作区 site-1/u1/w-u1')
  await act(() => setTimezone('Europe/London'))
  expect(api.calls.find((c) => c.call === 'PATCH /auth/me')).toMatchObject({ body: { timezone: 'Europe/London' }, token: 'token-u1' })
  expect([useApp.getState().timezone, disk.list[0].timezone, disk.list[0].token]).toEqual(['Europe/London', 'Europe/London', 'token-u1'])
  api.handle = () => ({ status: 503, code: 'down', message: '暂时不可用' })
  await expect(setTimezone('Asia/Seoul')).rejects.toThrow('暂时不可用')
  expect([useApp.getState().timezone, disk.list[0].timezone]).toEqual(['Europe/London', 'Europe/London'])
})

test('其他设备改过的账号时区会同步过来，离线时保持原样', async () => {
  disk.list = [account()]
  start()
  await screen.findByText('工作区 site-1/u1/w-u1')
  api.handle = () => ({ ...signedIn(), workspace: { id: 'w-u1', timezone: 'Asia/Shanghai' } })
  await act(() => refreshTimezone())
  expect([useApp.getState().timezone, disk.list[0].timezone]).toEqual(['Asia/Shanghai', 'Asia/Shanghai'])
  api.handle = () => { throw new TypeError('offline') }
  await act(() => refreshTimezone())
  expect(useApp.getState().timezone).toBe('Asia/Shanghai')
})

test('重启后恢复上次的工作区，已迁走的本地工作区不再打开', async () => {
  disk.list = [local({ migrated_to: account().key }), account(), account({ key: 'site-2/u1/w-u1' })]
  disk.active = 'site-2/u1/w-u1'
  const view = start()
  await screen.findByText('工作区 site-2/u1/w-u1')
  view.unmount()
  deactivate()
  useGate.setState({ phase: 'idle' })
  disk.active = 'local-x'
  start()
  await screen.findByText('工作区 site-1/u1/w-u1')
})

test('登录后进入账号工作区，本机有任务时给出迁移入口', async () => {
  disk.list = [local()]
  disk.states['local-x'] = withTask()
  start('/#/login')
  await user.type(await field('邮箱'), 'a@example.com')
  await user.type(await field('密码'), 'long enough')
  await user.click(screen.getByRole('button', { name: '登录' }))
  await screen.findByText('工作区 site-1/u1/w-u1')
  expect(location.hash).toBe('')
  const sent = api.calls.find((c) => c.call === 'POST /auth/login')
  expect(sent.body).toMatchObject({ email: 'a@example.com', password: 'long enough', device_id: 'device-1' })
  expect(disk.list.find((w) => w.kind === 'account')).toMatchObject({ key: 'site-1/u1/w-u1', token: 'token-u1', timezone: 'Asia/Tokyo', server_url: HOME, auth: 'ok' })
  await waitFor(() => expect(migration.open).toHaveBeenCalledTimes(1))
  expect(api.calls.map((c) => c.call)).toEqual(['GET /capabilities', 'POST /auth/login']) // 不自动上传
})

test('本机没有真实任务时不打扰', async () => {
  disk.list = [local(), local({ key: 'old', migrated_to: 'site-1/u1/w-u1' })]
  disk.states['local-x'] = withTask(true)
  disk.states.old = withTask()
  start('/#/login?email=a@example.com')
  await user.type(await field('密码'), 'long enough')
  await user.click(screen.getByRole('button', { name: '登录' }))
  await waitFor(() => expect(disk.log).toContain('close local-x'))
  expect(migration.open).not.toHaveBeenCalled()
})

test('登录失败显示服务端原因并保留输入', async () => {
  api.handle = (_, call) => (call === 'GET /capabilities' ? site() : { status: 401, code: 'bad_credentials', message: '邮箱或密码不正确' })
  start('/#/login')
  await user.type(await field('邮箱'), 'a@example.com')
  await user.type(await field('密码'), 'wrong')
  await user.click(screen.getByRole('button', { name: '登录' }))
  expect((await screen.findByRole('alert')).textContent).toBe('邮箱或密码不正确')
  expect((await field('邮箱') as HTMLInputElement).value).toBe('a@example.com')
  expect(disk.list).toEqual([])
})

test('切换时先停旧同步并关闭旧库，再打开目标', async () => { // ACC-05
  disk.list = [account(), account({ key: 'site-2/u9/w', instance_id: 'site-2', site_name: '公司站', server_url: 'https://work.example.com' })]
  disk.active = 'site-1/u1/w-u1'
  start()
  await screen.findByText('工作区 site-1/u1/w-u1')
  act(() => openAccounts())
  expect(await screen.findAllByText(/a@example\.com/)).toHaveLength(2) // 同邮箱是两个独立身份
  disk.log = []
  await user.click(screen.getByRole('button', { name: /公司站/ }))
  await screen.findByText('工作区 site-2/u9/w')
  expect(disk.log).toEqual(['stop site-1/u1/w-u1', 'close site-1/u1/w-u1', 'open site-2/u9/w', 'sync site-2/u9/w'])
  expect(disk.active).toBe('site-2/u9/w')
  expect(useApp.getState().panels).toEqual([])
})

test.each(['login', 'register', 'reset', 'setup'])('打开陌生站点的 %s 链接需先明确确认实际地址', async (page) => {
  const server = 'https://custom.example.test:8443'
  api.handle = () => site({ setup_done: page !== 'setup' })
  start('/#/' + page + '?' + new URLSearchParams({ server }))
  await screen.findByText(server)
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByLabelText('密码')).toBeNull()
  expect(api.calls).toHaveLength(0)
  await user.click(screen.getByRole('button', { name: '确认并继续' }))
  await field('邮箱')
  expect(api.calls.map(c => c.server)).toEqual([server])
})

test('非回环 HTTP 和带用户信息的地址在连接前明确拒绝', async () => {
  for (const server of ['http://work.example.com', 'https://user@work.example.com', 'http://localhost.example.com']) {
    start('/#/login?' + new URLSearchParams({ server }))
    await screen.findByRole('alert')
    expect(screen.queryByLabelText('密码')).toBeNull()
    expect(api.calls).toHaveLength(0)
    cleanup()
  }
})

test('授权页不能仅凭实例编号把其他域名的令牌发给本站', async () => {
  disk.list = [account({ server_url: 'https://work.example.com' })]
  start('/oauth/authorize?client_id=c1')
  await field('密码')
  expect(api.calls.some(c => c.token)).toBe(false)
})

test('其他站点即使返回相同身份也不能接管原工作区', async () => {
  const old = account({ server_url: 'https://old.example.com' })
  disk.list = [old]
  start('/#/login?server=https://other.example.com&email=a@example.com')
  await user.click(await screen.findByRole('button', { name: '确认并继续' }))
  await user.type(await field('密码'), 'long enough')
  await user.click(screen.getByRole('button', { name: '登录' }))
  expect((await screen.findByRole('alert')).textContent).toContain('工作区已绑定其他站点')
  expect(disk.list).toEqual([old])
  expect(disk.active).toBeNull()
})

test('同域名升级 HTTPS 后重新登录沿用本机工作区', async () => {
  const old = account({ server_url: 'http://work.example.com', token: 'old' })
  disk.list = [old]
  disk.states[old.key] = withTask()
  start('/#/login?server=https://work.example.com&email=a@example.com')
  await user.click(await screen.findByRole('button', { name: '确认并继续' }))
  await user.type(await field('密码'), 'long enough')
  await user.click(screen.getByRole('button', { name: '登录' }))
  await screen.findByText('工作区 ' + old.key)
  expect(disk.list).toEqual([account({ server_url: 'https://work.example.com' })])
  expect(useApp.getState().state.task.t1.title).toBe('本地任务')
  expect(api.calls.every(c => c.server === 'https://work.example.com' && !c.token)).toBe(true)
})

test('同邮箱在另一站点登录另存一份身份', async () => { // ACC-05
  disk.list = [account()]
  api.handle = (server, call) => (call === 'GET /capabilities' ? site({ instance_id: server === HOME ? 'site-1' : 'site-2' }) : signedIn('u1', 'site-2'))
  start(`/#/login?server=${encodeURIComponent('https://work.example.com')}&email=a@example.com`)
  await user.click(await screen.findByRole('button', { name: '确认并继续' }))
  await user.type(await field('密码'), 'long enough')
  await user.click(screen.getByRole('button', { name: '登录' }))
  await screen.findByText('工作区 site-2/u1/w-u1')
  expect(disk.list.map((w) => w.key).sort()).toEqual(['site-1/u1/w-u1', 'site-2/u1/w-u1'])
  expect(disk.list.find((w) => w.instance_id === 'site-1')).toEqual(account())
})

test('会话过期提示重新登录，换身份登录不动原账号', async () => { // ACC-07
  const old = account({ auth: 'expired' })
  disk.list = [old]
  disk.active = old.key
  start()
  await screen.findByText(`工作区 ${old.key}`)
  await user.click(await screen.findByRole('button', { name: '重新登录' }))
  expect((await field('邮箱') as HTMLInputElement).value).toBe('a@example.com')
  api.handle = (_, call) => (call === 'GET /capabilities' ? site() : signedIn('u2', 'site-1', 'b@example.com'))
  await user.clear(await field('邮箱'))
  await user.type(await field('邮箱'), 'b@example.com')
  await user.type(await field('密码'), 'long enough')
  await user.click(screen.getByRole('button', { name: '登录' }))
  await screen.findByText('工作区 site-1/u2/w-u2')
  expect(disk.list.find((w) => w.key === old.key)).toEqual(old)
  await screen.findByText(/a@example\.com.*仍留在原账号/)
})

test('同步中途发现会话失效也会提示', async () => {
  disk.list = [account()]
  start()
  await screen.findByText('工作区 site-1/u1/w-u1')
  expect(screen.queryByRole('button', { name: '重新登录' })).toBeNull()
  act(() => useApp.setState({ sync: { ...useApp.getState().sync, phase: 'expired' } }))
  await screen.findByRole('button', { name: '重新登录' })
  act(() => useApp.setState({ sync: { ...useApp.getState().sync, phase: 'disabled' } }))
  await screen.findByText(/账号已停用/)
})

test('默认退出登录锁定缓存，有未同步任务时禁止清除', async () => {
  disk.list = [account()]
  start()
  await screen.findByText('工作区 site-1/u1/w-u1')
  act(() => { useApp.setState({ sync: { ...useApp.getState().sync, pending: 3 } }); openAccounts() })
  await user.click(await screen.findByRole('button', { name: '退出登录' }))
  await screen.findByText(/3 项还没上传/)
  expect((screen.getByRole('checkbox', { name: /清除/ }) as HTMLInputElement).disabled).toBe(true)
  await user.click(screen.getAllByRole('button', { name: '退出登录' }).at(-1)!)
  await screen.findByText('工作区 local-1')
  await waitFor(() => expect(disk.list.find((w) => w.kind === 'account')).toMatchObject({ key: 'site-1/u1/w-u1', token: null, auth: 'locked' }))
  expect(api.calls).toMatchObject([{ call: 'POST /auth/logout', token: 'token-u1' }])
  act(() => openAccounts())
  await screen.findByText(/已退出登录/, { selector: 'small' })
  await user.click(screen.getByRole('button', { name: /小站/ }))
  await field('密码')
  expect(disk.log.filter(x => x === 'open site-1/u1/w-u1')).toHaveLength(1)
})

test('启动时不会打开旧版已退出的缓存', async () => {
  disk.list = [account({ auth: 'expired', token: null }), local()]
  disk.active = disk.list[0].key
  start()
  await screen.findByText('工作区 local-x')
  expect(disk.log).not.toContain('open site-1/u1/w-u1')
})

test('其他标签退出后立即离开原账号，恢复冻结页面也会重新核对', async () => {
  disk.list = [account(), local()]
  start()
  await screen.findByText('工作区 site-1/u1/w-u1')
  disk.list = [account({ auth: 'locked', token: null }), local()]
  const channel = new BroadcastChannel('tempolist:sign-out')
  channel.postMessage(account().key)
  channel.close()
  await screen.findByText('工作区 local-x')
  expect(disk.log).toContain('close site-1/u1/w-u1')
  disk.list = [account(), local()]
  act(() => openAccounts())
  await user.click(await screen.findByRole('button', { name: /小站/ }))
  await screen.findByText('工作区 site-1/u1/w-u1')
  disk.list = [local()]
  window.dispatchEvent(new Event('pageshow'))
  await screen.findByText('工作区 local-x')
})

test('浏览器拒绝创建广播通道时仍可启动，切回窗口重新核对锁定状态', async () => {
  vi.stubGlobal('BroadcastChannel', class { constructor() { throw new Error('denied') } })
  try {
    disk.list = [account(), local()]
    start()
    await screen.findByText('工作区 site-1/u1/w-u1')
    disk.list = [account({ auth: 'locked', token: null }), local()]
    window.dispatchEvent(new Event('focus'))
    await screen.findByText('工作区 local-x')
  } finally { vi.unstubAllGlobals() }
})

test('退出时可明确选择仅清除本机账号数据', async () => {
  disk.list = [account(), local()]
  start()
  await screen.findByText('工作区 site-1/u1/w-u1')
  act(() => openAccounts())
  await user.click(await screen.findByRole('button', { name: '退出登录' }))
  const clear = screen.getByRole('checkbox', { name: /清除/ }) as HTMLInputElement
  expect(clear.checked).toBe(false)
  await user.click(clear)
  await user.click(screen.getByRole('button', { name: '退出并清除' }))
  await screen.findByText('工作区 local-x')
  expect(disk.list).toEqual([local()])
})

test('初始化向导建立站点并登录', async () => { // ACC-01
  let wrong = true
  api.handle = (_, call) => (call === 'GET /capabilities' ? site({ setup_done: false, public_url: 'https://todo.example.com' })
    : wrong ? { status: 403, code: 'setup_code_invalid', message: '初始化码不正确' } : signedIn())
  start('/#/login') // 未初始化的站点直接引导到初始化
  await user.type(await field('初始化码'), 'aaaa-bbbb-cccc')
  await screen.findByText(/https:\/\/todo\.example\.com/)
  await user.type(await field('你的名字'), '站长')
  await user.type(await field('邮箱'), 'a@example.com')
  await user.type(await field('密码'), 'long enough')
  await user.selectOptions(await field('注册方式'), 'closed')
  await user.click(screen.getByRole('button', { name: '完成设置' }))
  expect((await screen.findByRole('alert')).textContent).toBe('初始化码不正确')
  wrong = false
  await user.click(screen.getByRole('button', { name: '完成设置' }))
  await screen.findByText('工作区 site-1/u1/w-u1')
  expect(api.calls.at(-1)).toMatchObject({ call: 'POST /setup', body: { code: 'aaaa-bbbb-cccc', name: '站长', registration: 'closed', site_name: '小站' } })
  expect(api.calls.at(-1)!.body).not.toHaveProperty('timezone')
})

test('已初始化的站点打开初始化地址时转到登录', async () => {
  start('/#/setup')
  await screen.findByRole('button', { name: '登录' })
  expect(screen.queryByLabelText('初始化码')).toBeNull()
})

test('注册页按站点策略显示', async () => { // ACC-02
  start('/#/register')
  await field('邀请码')
  cleanup()
  api.handle = () => site({ registration: 'open' })
  start('/#/register')
  await field('邮箱')
  expect(screen.queryByLabelText('邀请码')).toBeNull()
  cleanup()
  api.handle = () => site({ registration: 'closed' })
  start('/#/register')
  await screen.findByText(/已关闭注册/)
  expect(screen.queryByLabelText('邮箱')).toBeNull()
})

test('重置链接带入邮箱和重置码，未配置邮件时指向管理员', async () => { // ACC-03、ACC-04
  start('/#/reset?email=a%2Bb%40example.com&code=AAAA-BBBB-CCCC')
  expect((await field('邮箱') as HTMLInputElement).value).toBe('a+b@example.com')
  expect((await field('重置码') as HTMLInputElement).value).toBe('AAAA-BBBB-CCCC')
  expect(screen.getByText('重置后将退出所有设备并撤销 AI 和迁移授权')).toBeTruthy()
  await screen.findByText(/管理员/)
  expect(screen.queryByRole('button', { name: /发送/ })).toBeNull()
  api.handle = (_, call) => (call === 'GET /capabilities' ? site() : null)
  await user.type(await field('新密码'), 'brand new pass')
  await user.click(screen.getByRole('button', { name: '重置密码' }))
  await screen.findByText(/密码已重置/)
  expect((await field('邮箱') as HTMLInputElement).value).toBe('a+b@example.com')
  expect(api.calls.find((c) => c.call === 'POST /auth/reset').body).toEqual({ email: 'a+b@example.com', code: 'AAAA-BBBB-CCCC', password: 'brand new pass' })
})

test('配置了邮件时可以申请重置邮件', async () => { // ACC-04
  api.handle = (_, call) => (call === 'GET /capabilities' ? site({ mail_enabled: true }) : null)
  start('/#/reset')
  await user.type(await field('邮箱'), 'a@example.com')
  await user.click(screen.getByRole('button', { name: '发送重置邮件' }))
  await screen.findByText(/如果这个邮箱已注册并确认过/)
  expect(api.calls.at(-1)).toMatchObject({ call: 'POST /auth/forgot', body: { email: 'a@example.com' } })
})

test('授权页要求先登录本站账号，登录后回到原页面', async () => {
  disk.list = [local(), account({ key: 'site-2/u1/w', instance_id: 'site-2', server_url: 'https://work.example.com' })]
  disk.active = 'local-x'
  start('/oauth/authorize?client_id=c1')
  await user.type(await field('邮箱'), 'a@example.com')
  await user.type(await field('密码'), 'long enough')
  await user.click(screen.getByRole('button', { name: '登录' }))
  await screen.findByText('AI 授权页 a@example.com')
  expect(location.pathname + location.search).toBe('/oauth/authorize?client_id=c1')
  expect(screen.queryByText(/工作区/)).toBeNull()
})

test('授权页沿用本站已登录账号，会话已失效则重新登录', async () => {
  disk.list = [local(), account()]
  disk.active = 'local-x'
  start('/transfer/authorize?x=1')
  await screen.findByText('迁移授权页')
  expect(disk.active).toBe('local-x') // 确认授权不改变下次打开的工作区
  cleanup()
  api.handle = (_, call) => (call === 'GET /capabilities' ? site() : { status: 401, code: 'unauthenticated', message: '登录已失效' })
  start('/transfer/authorize?x=1')
  await field('密码')
  expect(disk.list.find((w) => w.kind === 'account')!.auth).toBe('expired')
})

test('添加服务器先核对地址', async () => {
  disk.list = [local()]
  start()
  await screen.findByText('工作区 local-x')
  act(() => openAccounts())
  await user.click(await screen.findByRole('button', { name: '添加服务器' }))
  const down = api.handle
  api.handle = () => { throw new TypeError('Failed to fetch') }
  await user.type(await field('服务器地址'), 'work.example.com{Enter}')
  expect((await screen.findByRole('alert')).textContent).toMatch(/连接不上/)
  api.handle = () => ({ hello: 1 })
  await user.type(await field('服务器地址'), '{Enter}')
  await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/不是时序清单/))
  api.handle = (server, call) => (server === 'https://work.example.com' ? site({ setup_done: false }) : down(server, call, null))
  await user.type(await field('服务器地址'), '{Enter}')
  await user.click(await screen.findByRole('button', { name: '确认并继续' }))
  await field('初始化码')
  expect(new URLSearchParams(location.hash.split('?')[1]).get('server')).toBe('https://work.example.com')
  await user.click(screen.getByRole('button', { name: '返回' }))
  await screen.findByText('工作区 local-x')
})

test('本机存储打不开时说明并可重试', async () => {
  disk.list = [local()]
  const states = disk.states
  Object.defineProperty(disk, 'states', { configurable: true, get() { throw new Error('blocked') } })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  start()
  await screen.findByText(/打不开本机存储/)
  Object.defineProperty(disk, 'states', { configurable: true, writable: true, value: states })
  await user.click(screen.getByRole('button', { name: '重试' }))
  await screen.findByText('工作区 local-x')
})

test('后台指定的默认站点只影响新登录，不把已有授权转发到其他服务器', async () => {
  api.handle = (server, call) => call === 'GET /capabilities'
    ? site({ login_origin: server === HOME ? 'https://login.example.com' : 'https://ignored.example.com' })
    : signedIn()
  start('/#/login')
  await screen.findByText('https://login.example.com')
  expect(api.calls.map(c => c.server)).toEqual([HOME])
  await user.click(screen.getByRole('button', { name: '确认并继续' }))
  await field('密码')
  expect(api.calls.map(c => c.server)).toEqual([HOME, 'https://login.example.com'])
  expect(screen.queryByLabelText('服务器地址')).toBeNull()
  cleanup()
  api.calls = []
  start('/oauth/authorize?client_id=test')
  await field('密码')
  expect(new Set(api.calls.map(c => c.server))).toEqual(new Set([HOME]))
  expect(screen.queryByText('自部署登录')).toBeNull()
})

test('拒绝后台改址后留在初始站点，不再次跟随改址', async () => {
  api.handle = () => site({ login_origin: 'https://new.example.com' })
  start('/#/register')
  await user.click(await screen.findByRole('button', { name: '切回默认' }))
  await field('密码')
  expect(api.calls.map(c => c.server)).toEqual([HOME, HOME])
})

test('默认站点无法连接时可以直接使用本地工作区', async () => {
  api.handle = () => { throw new TypeError('offline') }
  start('/#/login')
  await screen.findByRole('alert')
  await user.click(screen.getByRole('button', { name: '仅在本机使用' }))
  await screen.findByText('工作区 local-0')
})
