export interface SyncStatus {
  phase: 'local' | 'idle' | 'syncing' | 'offline' | 'expired' | 'disabled' | 'upgrade'
  pending: number
  conflicts: number
  last_synced_at: string | null
  loading: boolean // 本机还没有这个工作区的任何内容，首次快照未完成
}
export const localStatus: SyncStatus = { phase: 'local', pending: 0, conflicts: 0, last_synced_at: null, loading: false }

export * from './api'
export * from './engine'
