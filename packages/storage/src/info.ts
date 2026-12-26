// 网页版和安装版共用，不涉及存储。
import { newId, nowIso } from '@tempolist/domain'
import type { WorkspaceInfo } from './index'

export const accountKey = (instanceId: string, userId: string, workspaceId: string): string => `${instanceId}/${userId}/${workspaceId}`
export function localInfo(timezone: string): WorkspaceInfo {
  const id = newId()
  return {
    key: id, kind: 'local', workspace_id: id, timezone, created_at: nowIso(), server_url: null, instance_id: null, site_name: null,
    user: null, token: null, auth: 'ok', migrated_to: null,
  }
}
