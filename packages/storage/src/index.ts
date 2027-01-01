// 本机持久化契约。浏览器实现为 IndexedDB（Dexie），安装版实现见 native.ts。
import type { Change, Mutation, Operation, OpResult, ServerConflict, State } from '@tempolist/domain'

export interface WorkspaceInfo {
  key: string // 本机主键。本地工作区为其 UUID，账号工作区为 instance_id/user_id/workspace_id
  kind: 'local' | 'account'
  workspace_id: string
  timezone: string
  created_at: string
  server_url: string | null
  instance_id: string | null
  site_name: string | null
  user: { id: string; email: string; name: string; role: string } | null
  token: string | null
  auth: 'ok' | 'expired' | 'disabled' | 'locked'
  migrated_to: string | null // 本地工作区已迁入某账号后不再作为日常编辑入口
}

/** 待用户处理的内容。原因可能是同字段冲突、目标已进垃圾桶或被彻底删除、服务端拒绝。 */
export interface StoredConflict {
  id: string
  created_at: string
  mutations: Mutation[] // 本机想要写入但尚未生效的改动
  conflict: ServerConflict
  message: string | null // 非空表示服务端拒绝的原因
  local: Change[] // 本机当时的完整内容。原任务被删后据此恢复为新任务
}
export interface OutboxItem extends Operation {
  n?: number
  created_at: string
  seq: number | null // 已收到回执的提交序号。拉到该序号前仍叠加在界面上，避免内容回退
  local?: Change[] // 目标被他端彻底删除时留下的完整内容
}

export interface Repo {
  readonly info: WorkspaceInfo
  load(): Promise<State>
  /** 实体与待发送操作在同一事务内落盘。失败时抛错且两者都不写入。返回受影响实体的新值。 */
  commit(mutations: Mutation[]): Promise<Change[]>
  /** 其他标签页或同步引擎写入后的变化。自己 commit 的不重复通知。 */
  subscribe(listener: (changes: Change[]) => void): () => void
  getMeta<T>(key: string): Promise<T | undefined>
  setMeta(key: string, value: unknown): Promise<void>
  close(): void
}

/** 同步引擎与同步中心使用。游标存于 meta 的 cursor，未完成首次快照时为 undefined。 */
export interface SyncRepo extends Repo {
  /** 尚未收到回执的操作，按提交先后。 */
  pending(): Promise<OutboxItem[]>
  counts(): Promise<{ pending: number; conflicts: number }>
  /** 确认已生效的操作。只影响待发队列，不推进游标。 */
  acknowledge(results: OpResult[]): Promise<void>
  /** 冲突或被拒的操作出队：相关改动进冲突表，其余改动以新编号留在原位。 */
  setAside(result: OpResult): Promise<void>
  /** 应用 after 之后的完整批次并把游标推进到 cursor，同一事务。游标已不在 after 时忽略。 */
  applyChanges(after: number, changes: Change[], cursor: number): Promise<void>
  replaceSnapshot(items: Pick<Change, 'entity' | 'id' | 'data'>[], version: number): Promise<void>
  conflicts(): Promise<StoredConflict[]>
  /** local 以现值为原始值重新提交，原任务已删时恢复为新任务。remote 丢弃本机候选。 */
  resolve(id: string, choice: 'local' | 'remote'): Promise<void>
  /** 待发队列或冲突有变化，含其他标签页的写入。 */
  onQueue(listener: () => void): () => void
}

export { accountKey } from './info'
export { listWorkspaces, saveWorkspace, setActiveKey, getActiveKey, deviceId, createLocalWorkspace, setAuth, saveTimezone } from './registry'
export { openRepo, logoutWorkspace } from './repo'
