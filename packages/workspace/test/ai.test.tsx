// @vitest-environment jsdom
// 个人 AI 接入、授权管理、令牌与 OAuth 确认页。编号对应 docs/04-功能规范/05-管理后台与AI接入.md。
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const api = vi.hoisted(() => ({ handle: null as unknown as (call: string, body: any) => unknown, calls: [] as { call: string; body: any; server: string; token: unknown }[] }))
vi.mock('@tempolist/sync', async (original) => {
  const real = await original<typeof import('@tempolist/sync')>()
  return {
    ...real,
    createApi: (server: string, token?: string | null) => ({
      request: async (method: string, path: string, body?: any) => {
        api.calls.push({ call: `${method} ${path}`, body, server, token })
        const result = api.handle(`${method} ${path}`, body)
        if (result instanceof Error) throw result
        return structuredClone(result)
      },
    }),
  }
})
const { ApiError } = await import('@tempolist/sync')
const { AiSettings, default: OAuthConsent } = await import('../src/ai')
const { setup } = await import('../src/ai/setup')
const { devInfo, memoryRepo } = await import('../src/dev')
const { activate, deactivate } = await import('../src/store')

const URL_ = 'https://todo.example.com/mcp'
const tools = [
  { name: 'list_task_lists', title: '查看清单与标签', write: false }, { name: 'list_tasks', title: '查找任务', write: false },
  { name: 'create_task', title: '新建任务', write: true }, { name: 'trash_task', title: '移入垃圾桶', write: true },
]
const settings = { mcp_mode: 'write', ceiling: 'write', site_enabled: true, tools, url: URL_ }
const account = {
  ...devInfo, key: 'a', kind: 'account' as const, server_url: 'https://todo.example.com', site_name: '时序清单', token: 'ts_secret',
  user: { id: 'u', email: 'me@example.com', name: '我', role: 'standard' },
}
const user = userEvent.setup()
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const box = (name: RegExp) => screen.getByRole<HTMLInputElement>('checkbox', { name })
const open = async (info: any = account) => { await activate(memoryRepo(undefined, info)); return render(<AiSettings />) }
let copied: string[]

beforeEach(() => {
  api.calls = []
  api.handle = (call) => (call === 'GET /api/v2/ai/settings' ? settings : [])
  copied = []
  vi.spyOn(navigator.clipboard, 'writeText').mockImplementation(async (t) => void copied.push(t))
})
afterEach(() => { cleanup(); deactivate(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

test.each([
  ['Claude Code', 'OAuth', `claude mcp get shixu || claude mcp add --transport http --scope user shixu ${URL_}`],
  ['Codex', 'OAuth', `codex mcp get shixu || codex mcp add shixu --url ${URL_}`],
  ['Claude Code', '个人令牌', `claude mcp get shixu || claude mcp add-json --scope project shixu '{"type":"http","url":"${URL_}","headers":{"Authorization":"Bearer \${SHIXU_MCP_TOKEN}"}}'`],
  ['Codex', '个人令牌', `codex mcp get shixu || codex mcp add shixu --url ${URL_} --bearer-token-env-var SHIXU_MCP_TOKEN`],
] as const)('I01 %s 用%s：命令不覆盖同名服务，指令一行且先检查再接入', (client, method, command) => {
  const made = setup(client, method, URL_)
  expect(made.command).toBe(command)
  expect(made.instruction).not.toContain('\n')
  for (const part of [URL_, 'shixu', command, '不同', '停止', '不要覆盖', '只调用 list_task_lists', '清单数量']) expect(made.instruction).toContain(part)
  if (method === '个人令牌') expect(made.instruction).toContain('SHIXU_MCP_TOKEN')
  else expect(made.instruction).toContain(client === 'Codex' ? 'codex mcp login shixu' : 'claude mcp login shixu')
})

test('接入页切换客户端和方式，复制内容取服务器的地址且不含会话凭据', async () => {
  await open()
  await screen.findByText(new RegExp('claude mcp add --transport http'))
  await user.click(button('复制给 Claude Code'))
  await user.click(button('Codex'))
  await user.click(button('个人令牌'))
  expect(screen.getByText(/--bearer-token-env-var SHIXU_MCP_TOKEN/)).toBeTruthy()
  await user.click(button('复制给 Codex'))
  expect(copied[0]).toContain('claude mcp add')
  expect(copied[1]).toContain(`codex mcp add shixu --url ${URL_}`)
  expect(copied.join()).not.toContain('ts_secret')
  expect(api.calls[0]).toMatchObject({ server: 'https://todo.example.com', token: 'ts_secret' })
})

test('纯本地工作区说明需要先连接服务器，不发请求', async () => {
  await open(devInfo)
  expect(screen.getByText(/先登录或连接服务器/)).toBeTruthy()
  expect(api.calls).toEqual([])
})

test('B02、I02 令牌默认只勾查询，明文只出现一次', async () => {
  await open()
  await user.click(await screen.findByRole('tab', { name: '个人令牌' }))
  await waitFor(() => expect(box(/查看清单与标签/).checked).toBe(true))
  expect(box(/新建任务/).checked).toBe(false)
  await user.click(box(/查找任务/))
  await user.click(box(/新建任务/))
  await user.type(screen.getByLabelText('名称'), '工作电脑')
  await user.selectOptions(screen.getByLabelText('有效期'), '90 天')
  api.handle = (call) => (call.startsWith('POST') ? { id: '1', token: 'sxp_plain', name: '工作电脑', tools: [], expires_at: null } : [])
  await user.click(button('创建令牌'))
  expect(await screen.findByText('sxp_plain')).toBeTruthy()
  expect(api.calls.at(-1)).toMatchObject({ call: 'POST /api/v2/ai/tokens', body: { name: '工作电脑', days: 90, tools: ['list_task_lists', 'create_task'] } })
  await user.click(button('我已保存'))
  expect(screen.queryByText('sxp_plain')).toBeNull()
  expect(screen.getByRole('tab', { name: '授权管理' }).getAttribute('aria-selected')).toBe('true')
})

test('长期令牌与配对码；失败时保留填写内容', async () => {
  await open()
  await user.click(await screen.findByRole('tab', { name: '个人令牌' }))
  await waitFor(() => box(/查看清单与标签/))
  await user.type(screen.getByLabelText('名称'), '平板')
  await user.selectOptions(screen.getByLabelText('有效期'), '长期有效')
  api.handle = () => new ApiError(403, 'tools_out_of_range', '所选工具超出当前允许范围')
  await user.click(button('生成配对码'))
  expect((await screen.findByRole('alert')).textContent).toContain('超出当前允许范围')
  expect(screen.getByLabelText<HTMLInputElement>('名称').value).toBe('平板')
  api.handle = () => ({ id: '2', code: 'ABCD-EFGH-JKMN', expires_at: '2026-12-25T00:05:00.000Z' })
  await user.click(button('生成配对码'))
  expect(await screen.findByText('ABCD-EFGH-JKMN')).toBeTruthy()
  expect(api.calls.at(-1)).toMatchObject({ call: 'POST /api/v2/ai/pairing', body: { name: '平板', days: null } })
})

test('没有可授权的工具时不能签发', async () => {
  api.handle = () => ({ ...settings, mcp_mode: 'off', tools: [] })
  await open()
  await user.click(await screen.findByRole('tab', { name: '个人令牌' }))
  expect(await screen.findByText(/没有可授权的工具/)).toBeTruthy()
  expect(button('创建令牌')).toHaveProperty('disabled', true)
})

test('I02 授权列表显示状态，吊销需二次确认', async () => {
  const row = { tools: ['list_tasks', 'create_task'], effective_tools: ['list_tasks'], created_at: '2026-12-01T00:00:00.000Z', expires_at: null, last_used_at: null, revoked_at: null, status: 'active' }
  let rows: any[] = [{ ...row, id: 'x', kind: 'oauth', name: 'Codex' }, { ...row, id: 'y', kind: 'pat', name: '旧电脑', status: 'revoked', effective_tools: [] }]
  api.handle = (call) => {
    if (call.startsWith('DELETE')) { rows = rows.map((r) => (call.endsWith(r.id) ? { ...r, status: 'revoked' } : r)); return undefined }
    return call.includes('credentials') ? rows : settings
  }
  await open()
  await user.click(await screen.findByRole('tab', { name: '授权管理' }))
  const codex = within((await screen.findByText('Codex')).closest<HTMLElement>('.aiBox')!)
  expect(codex.getByText(/尚未使用/)).toBeTruthy()
  expect(codex.getByText(/长期/)).toBeTruthy()
  expect(codex.getByText(/1 \/ 2/)).toBeTruthy()
  expect(within(screen.getByText('旧电脑').closest<HTMLElement>('.aiBox')!).queryByRole('button')).toBeNull()
  await user.click(codex.getByRole('button', { name: '吊销' }))
  expect(api.calls.some((c) => c.call.startsWith('DELETE'))).toBe(false)
  await user.click(codex.getByRole('button', { name: '确认吊销' }))
  await waitFor(() => expect(within(screen.getByText('Codex').closest<HTMLElement>('.aiBox')!).queryByRole('button')).toBeNull())
  expect(api.calls.map((c) => c.call)).toContain('DELETE /api/v2/ai/credentials/x')
})

test('AI-08 操作记录可按结果筛选并继续加载', async () => {
  const log = (id: number, more = {}) => ({ id, client_name: 'Codex', tool: 'list_tasks', result: 'ok', reason: '', duration_ms: 3, created_at: '2026-12-25T00:00:00.000Z', ...more })
  api.handle = (call) => {
    if (!call.includes('calls')) return settings
    if (call.includes('result=denied')) return { items: [log(1, { result: 'denied', reason: 'personal', tool: 'create_task' })], has_more: false }
    return call.includes('before=9') ? { items: [log(8, { tool: 'get_task' })], has_more: false } : { items: [log(9)], has_more: true }
  }
  await open()
  await user.click(await screen.findByRole('tab', { name: '操作记录' }))
  expect(await screen.findByText(/list_tasks/)).toBeTruthy()
  await user.click(button('加载更早的记录'))
  expect(await screen.findByText(/get_task/)).toBeTruthy()
  expect(screen.getByText(/list_tasks/)).toBeTruthy()
  await user.selectOptions(screen.getByLabelText('结果'), '已拒绝')
  expect(await screen.findByText(/create_task/)).toBeTruthy()
  expect(screen.getByText(/个人权限/)).toBeTruthy()
  expect(screen.queryByText(/get_task/)).toBeNull()
})

const query = '?response_type=code&client_id=c1&redirect_uri=http%3A%2F%2F127.0.0.1%3A5000%2Fcallback&code_challenge=x&code_challenge_method=S256&resource=r&state=s'
const request = { client_name: 'Codex', redirect_uri: 'http://127.0.0.1:5000/callback', redirect_host: '127.0.0.1', account: 'me@example.com', mcp_mode: 'write', resource: URL_, tools }
async function consent(handle: typeof api.handle = (call) => (call.startsWith('GET') ? request : { redirect: 'http://127.0.0.1:5000/callback?code=1' })) {
  const assign = vi.fn()
  vi.stubGlobal('location', { search: query, assign, origin: 'https://todo.example.com' })
  api.handle = handle
  await activate(memoryRepo(undefined, account))
  render(<OAuthConsent />)
  return assign
}

test('OAuth 确认页显示账号、客户端、回调和范围，写入逐项选择', async () => {
  const assign = await consent()
  expect(await screen.findByText(/me@example.com/)).toBeTruthy()
  expect(screen.getByRole('heading', { name: /Codex/ })).toBeTruthy()
  expect(screen.getByText('http://127.0.0.1:5000/callback')).toBeTruthy()
  expect(api.calls[0].call).toBe(`GET /api/v2/oauth/request${query}`)
  expect([box(/查找任务/).checked, box(/新建任务/).checked, box(/移入垃圾桶/).checked]).toEqual([true, false, false])
  await user.click(box(/新建任务/))
  await user.click(button('允许'))
  await waitFor(() => expect(assign).toHaveBeenCalledWith('http://127.0.0.1:5000/callback?code=1'))
  expect(api.calls.at(-1)).toMatchObject({
    call: 'POST /api/v2/oauth/approve',
    body: { client_id: 'c1', state: 's', resource: 'r', code_challenge: 'x', allow: true, tools: ['list_task_lists', 'list_tasks', 'create_task'] },
  })
})

test('I01 拒绝授权时告知客户端，不带任何工具', async () => {
  const assign = await consent()
  await user.click(await screen.findByRole('button', { name: '拒绝' }))
  await waitFor(() => expect(assign).toHaveBeenCalled())
  expect(api.calls.at(-1)!.body).toMatchObject({ allow: false, tools: [] })
})

test('回调不符时停在本页说明，不跳转也不能同意', async () => {
  const assign = await consent(() => new ApiError(400, 'redirect_mismatch', '回调地址与登记的不一致，已停止授权'))
  expect((await screen.findByRole('alert')).textContent).toContain('回调地址')
  expect(screen.queryByRole('button', { name: '允许' })).toBeNull()
  expect(assign).not.toHaveBeenCalled()
})
