// 浏览器仅在内存中使用明文会话。密钥不可导出，独立于工作区记录。仍需 CSP 防止同源脚本滥用密钥。
import Dexie from 'dexie'
import type { Table } from 'dexie'
import type { WorkspaceInfo } from './index'

type Envelope = { iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer }
export type StoredWorkspace = Omit<WorkspaceInfo, 'token'> & { token?: string | null; sealed?: Envelope }
const keys = new Dexie('tempolist-credentials')
keys.version(1).stores({ keys: '' })
const table = keys.table<CryptoKey, string>('keys')
const text = new TextEncoder()

function deviceKey() {
  return Dexie.ignoreTransaction(async () => {
    const current = await table.get('session')
    if (current) return current
    const candidate = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    return keys.transaction('rw', table, async () => {
      // 两个标签首次登录时只能选用同一把密钥。
      const other = await table.get('session')
      if (other) return other
      await table.put(candidate, 'session')
      return candidate
    })
  })
}

function params(row: StoredWorkspace, iv: Uint8Array<ArrayBuffer>) {
  const binding = JSON.stringify([row.key, row.server_url, row.instance_id, row.workspace_id, row.user?.id])
  return { name: 'AES-GCM', iv, additionalData: text.encode(binding) }
}

export async function seal(info: WorkspaceInfo): Promise<StoredWorkspace> {
  const { token, ...row } = info
  if (!token || row.auth === 'locked') return row
  if (!crypto.subtle) throw new Error('浏览器无法安全保存登录，请通过 HTTPS 访问')
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = await crypto.subtle.encrypt(params(row, iv), await deviceKey(), text.encode(token))
  return { ...row, sealed: { iv, data } }
}

export async function unseal(record: StoredWorkspace): Promise<WorkspaceInfo> {
  const { sealed, token, ...row } = record
  if (row.auth === 'locked') return { ...row, token: null }
  if (!sealed) return { ...row, token: token ?? null }
  try {
    const data = await crypto.subtle.decrypt(params(row, sealed.iv), await deviceKey(), sealed.data)
    return { ...row, token: new TextDecoder().decode(data) }
  } catch {
    // 清理过浏览器密钥或记录被替换时，保留缓存和待发队列，重新登录后再同步。
    return { ...row, auth: 'expired', token: null }
  }
}

export async function migrateTokens(workspaces: Table<StoredWorkspace, string>) {
  for (const old of await workspaces.filter(row => !!row.token).toArray()) {
    const replacement = await seal({ ...old, token: old.token! }).catch(() => null)
    // 仅更新仍属于同一次登录的记录，不覆盖另一标签刚完成的退出或时区修改。
    await workspaces.where('key').equals(old.key).modify(row => {
      if (row.token !== old.token || row.server_url !== old.server_url) return
      delete row.token
      if (replacement?.sealed) row.sealed = replacement.sealed
      else if (row.auth !== 'locked') row.auth = 'expired'
    })
  }
}
