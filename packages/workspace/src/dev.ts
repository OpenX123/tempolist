// 仅供开发页和组件测试：内存工作区与示例数据。不进入正式构建。
import { addDays, applyLocal, completeTask, create, createTask, emptyState, localNow, mergeChanges, newId } from '@tempolist/domain'
import type { Change, Mutation, State, TaskDraft } from '@tempolist/domain'
import type { Repo, WorkspaceInfo } from '@tempolist/storage'

export const devInfo: WorkspaceInfo = {
  key: 'dev', kind: 'local', workspace_id: 'dev', timezone: 'Asia/Shanghai', created_at: '2026-12-01T00:00:00.000Z', server_url: null,
  instance_id: null, site_name: null, user: null, token: null, auth: 'ok', migrated_to: null,
}
export interface MemoryRepo extends Repo { state: State; commits: Mutation[][]; failNext: boolean; push(changes: Change[]): void }
export function memoryRepo(state: State = emptyState(), info: WorkspaceInfo = devInfo): MemoryRepo {
  const meta = new Map<string, unknown>()
  const listeners = new Set<(c: Change[]) => void>()
  return {
    info, state, commits: [], failNext: false,
    async load() { return this.state },
    async commit(mutations) {
      if (this.failNext) { this.failNext = false; throw new Error('QuotaExceededError') }
      const changes = applyLocal(this.state, mutations)
      this.state = mergeChanges(this.state, changes)
      this.commits.push(mutations)
      return changes
    },
    /** 模拟他端变更到达。 */
    push(changes) { this.state = mergeChanges(this.state, changes); listeners.forEach((l) => l(changes)) },
    subscribe(l) { listeners.add(l); return () => listeners.delete(l) },
    async getMeta<T>(k: string) { return meta.get(k) as T | undefined },
    async setMeta(k, v) { meta.set(k, v) },
    close() {},
  }
}

export function seed(today = localNow('Asia/Shanghai').day): State {
  let s = emptyState()
  const go = (m: Mutation[]) => { s = mergeChanges(s, applyLocal(s, m)); return m[0].id }
  const lists = ([['工作项目', '💼', '#5f89fa'], ['个人事务', '🏡', '#f7ae51'], ['学习成长', '📚', '#9979e4'], ['健康运动', '🏃', '#4abe99'], ['旅行计划', '🏝️', '#ea7988']] as const)
    .map(([name, icon, color], i) => go([create('list', { name, icon, color, sort_order: i })]))
  const tags = Object.fromEntries((['产品', '会议', '开发', '阅读', '健身'] as const).map((name, i) =>
    [name, go([create('tag', { name, color: ['#6589ee', '#f5ac55', '#9470e6', '#49b493', '#df7a99'][i], sort_order: i })])]))
  const add = (title: string, list: number, off: number | null, start = '', priority = 0, end = '', tag = '', more: Partial<TaskDraft> = {}) =>
    go(createTask(s, {
      title, list_id: list ? lists[list - 1] : null, due_date: off === null ? null : addDays(today, off), start_time: start || null,
      end_time: end || null, priority: priority as 0, tag_ids: tag ? [tags[tag]] : [], remind_before: start ? 0 : null, ...more,
    }, 'Asia/Shanghai'))
  add('整理本周产品迭代计划', 1, 0, '09:30', 3, '11:00', '产品', { description: '梳理这周的用户反馈和研发进度，确认下个版本的优先级。', checklist: ['整理用户反馈与需求', '确认本周开发排期', '更新迭代文档', '同步给项目组'] })
  add('设计评审会', 1, 0, '14:00', 2, '15:00', '会议', { description: '和设计团队一起确认移动端交互细节。' })
  add('跟进测试环境部署', 1, 0, '16:30', 0, '17:00', '开发')
  add('取快递', 2, 0, '18:00')
  add('给阳台的绿植浇水', 2, 0, '', 0, '', '', { repeat: 'daily' })
  add('阅读《深度工作》30 分钟', 3, 0, '21:30', 1, '22:00', '阅读', { repeat: 'daily' })
  add('力量训练 · 胸肩', 4, 0, '19:30', 2, '20:30', '健身', { checklist: ['哑铃卧推', '坐姿推肩', '侧平举', '放松拉伸'] })
  const reply = add('回复合作方邮件', 1, 0, '09:00')
  go(completeTask(s, reply))
  add('产品数据复盘', 1, 1, '10:00', 3, '11:30', '产品')
  add('预约洗车', 2, 1, '15:00', 0, '16:00')
  add('提交版本测试报告', 1, 2, '16:00', 3, '17:00', '开发')
  add('周末骑行', 4, 2, '09:00', 1, '11:00')
  add('备份手机照片', 2, 4, '19:00')
  add('技术分享会', 1, 5, '14:00', 2, '16:00', '开发')
  add('看看新款机械键盘', 0, null)
  add('整理灵感收藏夹', 0, null)
  add('研究下次旅行的住宿', 5, null)
  add('统计服务器流量', 1, null, '', 1)
  add('归档上月账单', 2, -2, '11:00', 0, '11:30')
  go([create('filter', { name: '重要的工作', criteria: { list_id: lists[0], tag_id: null, priority: 3, date: null }, sort_order: 0 }, newId())])
  return s
}
