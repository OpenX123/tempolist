import type { Priority } from '@tempolist/domain'

/** 安装版提供的系统能力，由 apps/client 在启动时注入。网页中为 null。 */
export interface NotifyStatus {
  permission: 'granted' | 'denied' | 'default'
  exact: boolean // 能否准点触发。安卓可单独收回精确闹钟权限，其他平台恒为 true
}
export interface OpenedTask {
  workspace: string
  task_id: string | null // 为空表示从小组件点了添加
  priority: Priority | null // 从四象限小组件添加时，那一格的优先级
}
export interface Shell {
  updates?: { version: string; check(): void }
  name: string // 登录设备列表中的名称
  limits: string // 这个平台上提醒做不到的事
  notifyStatus(): Promise<NotifyStatus>
  requestNotify(): Promise<NotifyStatus>
  openSystemSettings(kind: 'notify' | 'exact'): Promise<void>
  /** 由用户选择保存位置。用户取消时返回 false。 */
  saveFile(name: string, bytes: Uint8Array): Promise<boolean>
  /** 用户点了系统通知或小组件。启动前点的在订阅后补发。 */
  onOpenTask(cb: (t: OpenedTask) => void): () => void
}
export let shell: Shell | null = null
export const setShell = (s: Shell | null): void => { shell = s }
