// 直接检查 IndexedDB 中的记录，不能只用会自动解密的公开接口验收。
import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { afterAll, expect, it } from 'vitest'
import { localInfo } from '../src/info'
import { listWorkspaces, saveWorkspace } from '../src/registry'
import type { WorkspaceInfo } from '../src/index'

const disk = new Dexie('tempolist')
disk.version(1).stores({ workspaces: 'key', meta: 'key' })
const rows = disk.table('workspaces')
const account = (): WorkspaceInfo => ({
  ...localInfo('Asia/Shanghai'), kind: 'account', server_url: 'https://example.test', token: crypto.randomUUID(),
})
afterAll(() => disk.close())

it('浏览器会话落盘不留明文，错配站点和工作区不能使用原凭据', async () => {
  const a = account()
  await saveWorkspace(a)
  const raw = await rows.get(a.key)
  expect('token' in raw).toBe(false)
  expect(JSON.stringify(raw).includes(a.token!)).toBe(false)
  expect((await listWorkspaces()).find(x => x.key === a.key)?.token === a.token).toBe(true)
  await rows.put({ ...raw, server_url: 'https://other.test' })
  await rows.put({ ...raw, key: 'other' })
  for (const record of await listWorkspaces()) {
    if (record.key === a.key || record.key === 'other') expect(record.token === null && record.auth === 'expired').toBe(true)
  }
})

it('升级时清掉旧明文，退出后不保留密文，旧退出记录不能恢复登录', async () => {
  const a = account()
  await rows.put(a)
  const loaded = (await listWorkspaces()).find(x => x.key === a.key)!
  expect(loaded.token === a.token).toBe(true)
  const raw = await rows.get(a.key)
  expect('token' in raw).toBe(false)
  expect(Boolean(raw.sealed)).toBe(true)
  await saveWorkspace({ ...loaded, token: null, auth: 'expired' })
  expect(Boolean((await rows.get(a.key)).sealed)).toBe(false)
  expect((await listWorkspaces()).find(x => x.key === a.key)?.token === null).toBe(true)
})

it('设备密钥不可导出，密钥丢失后保留工作区并要求重新登录', async () => {
  const a = account()
  await saveWorkspace(a)
  const credentials = new Dexie('tempolist-credentials')
  credentials.version(1).stores({ keys: '' })
  try {
    const keys = credentials.table('keys')
    expect((await keys.get('session')).extractable).toBe(false)
    await keys.delete('session')
    const saved = (await listWorkspaces()).find(x => x.key === a.key)
    expect(saved?.auth).toBe('expired')
    expect(saved?.token === null).toBe(true)
    const login = { ...a, token: crypto.randomUUID() }
    await saveWorkspace(login)
    expect((await listWorkspaces()).find(x => x.key === a.key)?.token === login.token).toBe(true)
  } finally {
    credentials.close()
  }
})
