// 注册库：本机记住的工作区、当前活动项和设备标识。任务内容在各工作区自己的库里。
import { newId, nowIso } from '@tempolist/domain'
import Dexie from 'dexie'
import type { Table } from 'dexie'
import type { WorkspaceInfo } from './index'

const db = new Dexie('tempolist') as Dexie & { workspaces: Table<WorkspaceInfo, string>; meta: Table<{ key: string; value: string | null }, string> }
db.version(1).stores({ workspaces: 'key', meta: 'key' })

export const accountKey = (instanceId: string, userId: string, workspaceId: string): string => `${instanceId}/${userId}/${workspaceId}`

export async function listWorkspaces(): Promise<WorkspaceInfo[]> {
  return (await db.workspaces.toArray()).sort((a, b) => a.created_at.localeCompare(b.created_at))
}
export async function saveWorkspace(info: WorkspaceInfo): Promise<void> {
  await db.workspaces.put(info)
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
export async function createLocalWorkspace(timezone = Intl.DateTimeFormat().resolvedOptions().timeZone): Promise<WorkspaceInfo> {
  const id = newId()
  const info: WorkspaceInfo = {
    key: id, kind: 'local', workspace_id: id, timezone, created_at: nowIso(), server_url: null, instance_id: null, site_name: null,
    user: null, token: null, auth: 'ok', migrated_to: null,
  }
  await saveWorkspace(info)
  return info
}
/** 记录会话状态。库中令牌已换新时不改，避免旧会话的失效盖掉刚登录的身份。 */
export async function setAuth(info: WorkspaceInfo, auth: WorkspaceInfo['auth']): Promise<void> {
  info.auth = auth
  await db.workspaces.where('key').equals(info.key).modify((w) => { if (w.token === info.token) w.auth = auth })
}
