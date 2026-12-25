import { v4, v5 } from 'uuid'

// crypto.randomUUID 只在安全上下文可用，局域网 http 自部署时没有，因此用 uuid 包。
export const newId = (): string => v4()
/** 重复任务的下一项 ID 由前一项推出。多端各自离线完成时得到同一个 ID，只会留下一条。 */
export const successorId = (taskId: string): string => v5('next', taskId)
export const successorItemId = (nextTaskId: string, itemId: string): string => v5(itemId, nextTaskId)
export const nowIso = (): string => new Date().toISOString()
