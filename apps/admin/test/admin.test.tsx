// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { App } from '../src/App'
import { setSession } from '../src/api'

const boss = { id: 'u-boss', email: 'boss@example.com', name: '站长', role: 'admin' }
let users: { id: string; email: string; name: string; role: string }[]
let sent: { method: string; path: string; body: any }[]
let reply: (method: string, path: string) => [number, unknown] | undefined

// jsdom 没有实现 dialog 的弹出与关闭
HTMLDialogElement.prototype.showModal = function () { this.open = true }
HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new Event('close')) }

beforeEach(() => {
  users = [boss, ...['a', 'b'].map((n) => ({ id: `u-${n}`, email: `${n}@example.com`, name: n, role: 'standard' })),
    { id: 'u-w', email: 'w@example.com', name: 'w', role: 'web' }]
  sent = []
  reply = () => undefined
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, 'http://x')
    const method = init.method ?? 'GET', path = url.pathname.replace('/api/v2', ''), body = init.body ? JSON.parse(String(init.body)) : undefined
    if (method !== 'GET') sent.push({ method, path, body })
    const [status, data] = reply(method, path) ?? serve(method, path, url.searchParams, body)
    return new Response(status === 204 ? null : JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
  }))
})
afterEach(() => { cleanup(); setSession(null); location.hash = ''; vi.unstubAllGlobals(); vi.restoreAllMocks() })

function serve(method: string, path: string, q: URLSearchParams, body: any): [number, unknown] {
  const row = (u: (typeof users)[0]) => ({ ...u, mcp_limit: 'write', created_at: '2026-12-25T00:00:00.000Z', last_seen_at: null })
  if (path === '/auth/login') {
    const user = users.find((u) => u.email === body.email)
    return user ? [200, { token: 't', user, workspace: {}, instance_id: 'i', site_name: '测试站' }] : [401, { detail: { code: 'bad_login', message: '邮箱或密码不正确' } }]
  }
  if (path === '/auth/logout') return [204, null]
  if (path === '/admin/overview') return [200, { users: users.length, writers: 3, disabled: 0, tools: 14, recent: [] }]
  if (path === '/admin/roles') {
    return [200, { items: ['admin', 'standard', 'readonly', 'web', 'disabled'].map((role) => ({ role, sync: true, mcp: 'write', admin: role === 'admin', count: users.filter((u) => u.role === role).length })) }]
  }
  if (path === '/admin/users/roles') {
    users = users.map((u) => (body.ids.includes(u.id) ? { ...u, role: body.role } : u))
    return [200, { changed: body.ids.length }]
  }
  if (path === '/admin/users') {
    const hit = users.filter((u) => (!q.get('role') || u.role === q.get('role')) && u.email.includes(q.get('q') ?? ''))
    return [200, { items: hit.map(row), total: hit.length }]
  }
  if (path.startsWith('/admin/users/') && method === 'PATCH') {
    users = users.map((u) => (path.endsWith(u.id) ? { ...u, role: body.role } : u))
    return [200, row(users.find((u) => path.endsWith(u.id))!)]
  }
  if (path === '/admin/settings') {
    return [200, { site_name: '测试站', registration: 'invite', default_role: 'standard', mcp_enabled: true, access_token_ttl: 3600, rate_limit: 120,
      allowed_tools: ['list_tasks'], site_url: 'http://x', mcp_url: 'http://x/mcp', tools: [{ name: 'list_tasks', write: false }, { name: 'create_task', write: true }], ...body }]
  }
  return [404, { detail: { code: 'not_found', message: path } }]
}

const signedIn = (hash: string) => {
  setSession({ token: 't', user: boss, site_name: '测试站' })
  location.hash = hash
  render(<App />)
  return userEvent.setup()
}
const rowOf = async (email: string) => (await screen.findByText(email)).closest('tr')!

test('登录：管理员进入首页，普通用户得到无权限提示', async () => {
  render(<App />)
  const user = userEvent.setup()
  const enter = async (email: string) => {
    await user.clear(screen.getByLabelText('邮箱'))
    await user.type(screen.getByLabelText('邮箱'), email)
    await user.clear(screen.getByLabelText('密码'))
    await user.type(screen.getByLabelText('密码'), 'secret-pass{Enter}')
  }
  await enter('nobody@example.com')
  expect((await screen.findByRole('alert')).textContent).toContain('邮箱或密码不正确')
  await enter('a@example.com')
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('没有管理后台权限'))
  expect(sessionStorage.length).toBe(0)
  await enter('boss@example.com')
  expect(await screen.findByText('用户总数')).toBeTruthy()
  const login = sent.find((x) => x.path === '/auth/login')!
  expect(login.body.device_id).toMatch(/^[0-9a-f-]{36}$/)
  expect(JSON.stringify(sessionStorage)).not.toContain('secret-pass')
  expect(screen.getByRole('link', { name: '返回清单' }).getAttribute('href')).toBe('/')
})

test('筛选标准用户并把其中一个改为只读', async () => {
  const user = signedIn('users')
  await rowOf('w@example.com')
  await user.selectOptions(screen.getByLabelText('用户角色'), '标准用户')
  await user.click(screen.getByRole('button', { name: '查询' }))
  await waitFor(() => expect(screen.queryByText('w@example.com')).toBeNull())
  await user.click(within(await rowOf('a@example.com')).getByRole('button', { name: '修改' }))
  const dialog = screen.getByRole('dialog')
  await user.selectOptions(within(dialog).getByLabelText('用户角色'), 'readonly')
  await user.click(within(dialog).getByRole('button', { name: '确定' }))
  await waitFor(() => expect(screen.queryByText('a@example.com')).toBeNull())
  expect(sent).toEqual([{ method: 'PATCH', path: '/admin/users/u-a', body: { role: 'readonly' } }])
  expect(screen.getByText('b@example.com')).toBeTruthy()
})

test('不能选中或修改自己，服务端拒绝时提示原因', async () => {
  const user = signedIn('users')
  const mine = within(await rowOf(boss.email))
  expect(mine.queryByRole('button', { name: '修改' })).toBeNull()
  expect((mine.getByRole('checkbox') as HTMLInputElement).disabled).toBe(true)
  await user.click(screen.getByRole('checkbox', { name: '全选本页' }))
  expect((mine.getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
  reply = (_, path) => (path === '/admin/users/roles' ? [409, { detail: { code: 'self_forbidden', message: '不能修改自己的角色' } }] : undefined)
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  await user.click(screen.getByRole('button', { name: '批量授权 (3)' }))
  await user.selectOptions(within(screen.getByRole('dialog')).getByLabelText('用户角色'), 'disabled')
  await user.click(screen.getByRole('button', { name: '确定' }))
  expect((await screen.findByRole('alert')).textContent).toContain('不能修改自己的角色')
  expect(sent[0].body.ids).not.toContain(boss.id)
})

test('批量停用需要确认，取消则不提交', async () => {
  const user = signedIn('users')
  await user.click(within(await rowOf('a@example.com')).getByRole('checkbox'))
  await user.click(within(await rowOf('b@example.com')).getByRole('checkbox'))
  await user.click(screen.getByRole('button', { name: '批量授权 (2)' }))
  await user.selectOptions(within(screen.getByRole('dialog')).getByLabelText('用户角色'), 'disabled')
  const ask = vi.spyOn(window, 'confirm').mockReturnValue(false)
  await user.click(screen.getByRole('button', { name: '确定' }))
  expect(ask).toHaveBeenCalledOnce()
  expect(sent).toEqual([])
  ask.mockReturnValue(true)
  await user.click(screen.getByRole('button', { name: '确定' }))
  await waitFor(() => expect(sent).toEqual([{ method: 'POST', path: '/admin/users/roles', body: { ids: ['u-a', 'u-b'], role: 'disabled' } }]))
})

test('请求上限只接受 1 到 3000 的整数', async () => {
  const user = signedIn('strategy')
  const input = await screen.findByLabelText('每用户每分钟请求上限')
  for (const bad of ['0', '3001', '1.5']) {
    await user.clear(input)
    await user.type(input, bad)
    await user.click(screen.getByRole('button', { name: '保存策略' }))
    expect(screen.getByRole('alert').textContent).toContain('1 至 3000 的整数')
  }
  expect(sent).toEqual([])
  await user.clear(input)
  await user.type(input, '3000')
  await user.click(screen.getByRole('button', { name: '保存策略' }))
  await waitFor(() => expect(sent[0].body.rate_limit).toBe(3000))
})

test('会话失效后回到登录页并清除本机会话', async () => {
  reply = (_, path) => (path === '/admin/overview' ? [401, { detail: { code: 'unauthenticated', message: '登录已失效，请重新登录' } }] : undefined)
  signedIn('home')
  expect((await screen.findByRole('alert')).textContent).toContain('登录已失效')
  expect(sessionStorage.length).toBe(0)
})
