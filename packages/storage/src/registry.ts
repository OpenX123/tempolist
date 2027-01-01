// 注册库：本机记住的工作区、当前活动项和设备标识。任务内容在各工作区自己的库里。
import { DEFAULT_ZONE, RuleError, newId } from '@tempolist/domain'
import Dexie from 'dexie'
import type { Table } from 'dexie'
import type { WorkspaceInfo } from './index'
import { localInfo } from './info'
import { migrateTokens, seal, unseal } from './vault'
import type { StoredWorkspace } from './vault'

const db = new Dexie('tempolist') as Dexie & { workspaces: Table<StoredWorkspace, string>; meta: Table<{ key: string; value: string | null }, string> }
db.version(1).stores({ workspaces: 'key', meta: 'key' })

export async function listWorkspaces(): Promise<WorkspaceInfo[]> {
  await migrateTokens(db.workspaces)
  const rows = await db.workspaces.toArray()
  return (await Promise.all(rows.map(unseal))).sort((a, b) => a.created_at.localeCompare(b.created_at))
}
export async function getWorkspace(key: string): Promise<WorkspaceInfo | undefined> {
  const row = await db.workspaces.get(key)
  return row && unseal(row)
}
export async function saveWorkspace(info: WorkspaceInfo): Promise<void> {
  await db.workspaces.put(await seal(info))
}
export async function getActiveKey(): Promise<string | null> {
  return (await db.meta.get('active'))?.value ?? null
}
export async function setActiveKey(key: string | null): Promise<void> {
  await db.meta.put({ key: 'active', value: key })
}
export function deviceId(): Promise<string> {
  return db.transaction('rw', db.meta, async () => {
    const saved = (await db.meta.get('device_id'))?.value
    if (saved) return saved
    const value = newId()
    await db.meta.put({ key: 'device_id', value })
    return value
  })
}
export async function createLocalWorkspace(timezone = DEFAULT_ZONE): Promise<WorkspaceInfo> {
  const info = localInfo(timezone)
  await saveWorkspace(info)
  return info
}
// 迟到的同步状态或时区响应只能更新原会话，绝不能把已退出的令牌重新写回去。
async function patchAccount(info: WorkspaceInfo, patch: Pick<WorkspaceInfo, 'auth'> | Pick<WorkspaceInfo, 'timezone'>) {
  if (!info.token) return
  await db.transaction('rw', db.workspaces, async () => {
    const row = await db.workspaces.get(info.key)
    if (row && (await Dexie.waitFor(unseal(row))).token === info.token) {
      await db.workspaces.update(info.key, patch)
    }
  })
}

export async function setAuth(info: WorkspaceInfo, auth: WorkspaceInfo['auth']): Promise<void> {
  info.auth = auth
  await patchAccount(info, { auth })
}

export async function saveTimezone(info: WorkspaceInfo, timezone: string): Promise<void> {
  await patchAccount(info, { timezone })
}

/** 退出与登录按注册库排队。在释放身份前，先让对应的任务库拦住旧窗口的写入。 */
export async function endSession(info: WorkspaceInfo, clear: boolean, lockCache: () => Promise<void>) {
  await db.transaction('rw', db.workspaces, db.meta, async () => {
    const row = await db.workspaces.get(info.key)
    if (!row || row.kind !== 'account' || !info.token || (await Dexie.waitFor(unseal(row))).token !== info.token) {
      throw new RuleError('session_changed', '登录状态已变化，请重新打开账号设置')
    }
    if (clear) await db.workspaces.delete(info.key)
    else await db.workspaces.put(await Dexie.waitFor(seal({ ...info, auth: 'locked', token: null })))
    if (await getActiveKey() === info.key) await setActiveKey(null)
    await Dexie.waitFor(Dexie.ignoreTransaction(lockCache))
  })
}
