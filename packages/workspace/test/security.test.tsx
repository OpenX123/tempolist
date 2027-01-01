// @vitest-environment jsdom
// 登录用户自助修改密码、管理设备、确认邮箱。确认邮箱后才能用邮件找回（ACC-04）。
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { openSecurity } from '../src/account/Security'
import { devInfo, memoryRepo } from '../src/dev'
import { activate, deactivate } from '../src/store'
import { PanelHost, ToastHost } from '../src/ui'

let mail = true
let verified = false
let sessions = [
  { id: 's1', device_name: '这台电脑', created_at: '2026-12-20T00:00:00.000Z', expires_at: '2027-03-20T00:00:00.000Z', current: true },
  { id: 's2', device_name: '旧手机', created_at: '2026-11-01T00:00:00.000Z', expires_at: '2027-02-01T00:00:00.000Z', current: false },
]
const sent: [string, any][] = []
const reply = (status: number, body?: unknown) => new Response(status === 204 ? null : JSON.stringify(body), { status })

beforeEach(async () => {
  mail = true
  verified = false
  sent.length = 0
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = `${init.method} ${url.replace('https://todo.test/api/v2', '')}`
    const body = init.body ? JSON.parse(init.body as string) : undefined
    sent.push([path, body])
    if (path === 'GET /capabilities') return reply(200, { mail_enabled: mail })
    if (path === 'GET /auth/me') return reply(200, { email_verified: verified })
    if (path === 'GET /auth/sessions') return reply(200, { items: sessions })
    if (path === 'DELETE /auth/sessions/s2') { sessions = sessions.filter((s) => s.id !== 's2'); return reply(204) }
    if (path === 'POST /auth/revoke-all') return reply(204)
    if (path === 'POST /auth/password') return body.old === 'old password' ? reply(204) : reply(400, { detail: { code: 'bad_password', message: '原密码不正确' } })
    if (path === 'POST /auth/verify-email') { verified = body.code === 'CODE'; return body.code && !verified ? reply(400, { detail: { code: 'code_invalid', message: '确认码无效' } }) : reply(200, { email_verified: verified }) }
    throw new Error(path)
  })
  await activate(memoryRepo(undefined, { ...devInfo, kind: 'account', server_url: 'https://todo.test', token: 't', user: { id: 'u', email: 'a@example.com', name: 'A', role: 'standard' } }))
  render(<><PanelHost /><ToastHost /></>)
})
afterEach(() => { cleanup(); deactivate(); vi.unstubAllGlobals() })

test('原密码不对时保留输入并提示，正确后修改成功', async () => {
  openSecurity()
  const old = await screen.findByLabelText<HTMLInputElement>('原密码')
  await userEvent.type(old, 'wrong')
  await userEvent.type(screen.getByLabelText('新密码'), 'brand new password')
  await userEvent.click(screen.getByRole('button', { name: '修改密码' }))
  expect((await screen.findByRole('alert')).textContent).toContain('原密码不正确')
  expect(old.value).toBe('wrong')
  await userEvent.clear(old)
  await userEvent.type(old, 'old password')
  await userEvent.click(screen.getByRole('button', { name: '修改密码' }))
  await waitFor(() => expect(document.getElementById('notify')!.textContent).toContain('密码已修改'))
  expect(screen.getByLabelText<HTMLInputElement>('原密码').value).toBe('')
})

test('只让选中的设备退出，当前设备不提供退出', async () => {
  openSecurity()
  await screen.findByText('旧手机')
  expect(screen.getAllByRole('button', { name: /^退出/ })).toHaveLength(1)
  await userEvent.click(screen.getByRole('button', { name: '退出 旧手机' }))
  await waitFor(() => expect(screen.queryByText('旧手机')).toBeNull())
  expect(screen.getByText('这台电脑')).toBeTruthy()
})

test('确认邮箱后显示已确认，站点没有邮件服务时说明改由管理员重置', async () => {
  openSecurity()
  await userEvent.click(await screen.findByRole('button', { name: '发送确认码' }))
  await userEvent.type(await screen.findByLabelText('确认码'), 'CODE')
  await userEvent.click(screen.getByRole('button', { name: '确认邮箱' }))
  await screen.findByText(/已确认，忘记密码时可用邮件找回/)

  cleanup(); mail = false; verified = false
  render(<PanelHost />)
  openSecurity()
  await screen.findAllByText(/本站未配置邮件/)
})

test('紧急撤销需要确认密码，提示当前设备会保留', async () => {
  openSecurity()
  await userEvent.click(await screen.findByRole('button', { name: '紧急撤销' }))
  expect(screen.getByText(/保留当前设备/)).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: '取消撤销' }))
  expect(screen.queryByLabelText('当前密码')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: '紧急撤销' }))
  expect(sent.some(([p]) => p === 'POST /auth/revoke-all')).toBe(false)
  await userEvent.type(screen.getByLabelText('当前密码'), 'example-pass')
  await userEvent.click(screen.getByRole('button', { name: '确认撤销' }))
  await waitFor(() => expect(sent).toContainEqual(['POST /auth/revoke-all', { password: 'example-pass' }]))
  expect(screen.queryByLabelText('当前密码')).toBeNull()
})
