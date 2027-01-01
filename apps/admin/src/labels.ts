export type Role = 'admin' | 'standard' | 'readonly' | 'web' | 'disabled'
export type Limit = 'write' | 'read' | 'off'

export const ROLES: Record<Role, string> = { admin: '超级管理员', standard: '标准用户', readonly: '只读用户', web: '网页用户', disabled: '停用用户' }
export const ROLE_NOTES: Record<Role, string> = {
  admin: '管理账号与站点策略，不能查看他人任务',
  standard: '使用自己的清单，可授权 AI 查询和修改',
  readonly: '可手动编辑自己的清单，AI 只能查询',
  web: '可手动编辑自己的清单，不开放 AI 接入',
  disabled: '暂停同步和 AI 调用，云端数据与设备副本都保留',
}
export const LIMITS: Record<Limit, string> = { write: '读写', read: '只读', off: '关闭' }
export const ROLE_LIMIT: Record<Role, string> = { admin: 'MCP 读写', standard: 'MCP 读写', readonly: 'MCP 只读', web: 'MCP 关闭', disabled: '暂停云端访问' }
export const REGISTRATION = { closed: '关闭注册', invite: '邀请码', open: '自由注册' }
export const TTL = { 900: '15 分钟', 3600: '1 小时', 86400: '24 小时' }
export const ACTIONS: Record<string, string> = {
  'user.role': '用户授权', 'user.reset': '密码重置', 'invite.create': '创建邀请', 'invite.revoke': '作废邀请',
  'settings.update': '参数设置', 'credential.revoke': '吊销授权',
}
export const SETTINGS: Record<string, string> = {
  login_origin: '默认服务地址', site_name: '站点名称', registration: '注册方式', default_role: '新用户默认权限', mcp_enabled: '启用 MCP',
  access_token_ttl: '访问令牌有效期', rate_limit: '每分钟请求上限', allowed_tools: '允许调用的工具',
}
export const RESULTS = { ok: '成功', denied: '拒绝', error: '失败' }
export const REASONS: Record<string, string> = {
  site: '站点策略限制', role: '账号角色限制', personal: '个人设置限制', credential: '不在授权范围', expired: '授权已过期', revoked: '授权已吊销',
  rate_limit: '超过请求上限', invalid: '参数无效', unknown_tool: '没有这个工具', conflict: '任务已被其他设备修改', internal: '服务器内部错误',
}
export const TOOL_NAMES: Record<string, string> = {
  list_task_lists: '列出清单与标签', list_tasks: '查找任务', get_task: '读取任务详情', calendar_tasks: '按日期区间查询日程',
  task_stats: '统计个人任务', create_task: '新建任务', update_task: '修改任务', batch_update: '批量更新',
  complete_task: '完成任务', reopen_task: '重开任务', trash_task: '移入垃圾桶', restore_task: '从垃圾桶恢复',
  save_list: '保存清单', save_tag: '保存标签',
}
export const TOOLS: Record<string, string> = {
  list_task_lists: '列出清单、标签和当前时间',
  list_tasks: '按关键词、清单、优先级或日期查找任务，默认只含未完成',
  get_task: '读取一条任务的描述、检查项、重复和子任务编号',
  calendar_tasks: '按日期区间查询日程，含已完成，不含垃圾桶',
  task_stats: '按状态统计个人任务，不含示例和垃圾桶',
  create_task: '新建任务，同一请求重试不会重复创建',
  update_task: '只修改传入的字段，未传字段保留',
  batch_update: '对最多 30 条任务统一调整日期、清单或优先级，失败则全部取消',
  complete_task: '完成任务，重复任务生成下一次',
  reopen_task: '重新打开已完成或已放弃的任务',
  trash_task: '核对编号和标题后移入垃圾桶，可恢复',
  restore_task: '从垃圾桶恢复任务',
  save_list: '新建清单或修改清单名称',
  save_tag: '新建标签或重命名标签',
}

export const time = (t: string | null) => (t ? new Date(t).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }) : '')

/** 工具清单只写增减，十几个名字并排看不出改了哪个。 */
export function describeTools(before: string[], after: string[]): string {
  const added = after.filter((t) => !before.includes(t)), removed = before.filter((t) => !after.includes(t))
  return [added.length && `启用 ${added.join('、')}`, removed.length && `停用 ${removed.join('、')}`].filter(Boolean).join('，')
}

/** 日志前后值转成可读文字。未知结构原样显示，不丢信息。 */
export function describe(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value !== 'object') return String(value)
  return Object.entries(value).map(([k, v]) => {
    if (k === 'login_origin' && !v) return '跟随客户端配置'
    if (k === 'role' || k === 'default_role') return ROLES[v as Role] ?? String(v)
    if (k === 'registration') return REGISTRATION[v as keyof typeof REGISTRATION] ?? String(v)
    if (k === 'access_token_ttl') return TTL[v as keyof typeof TTL] ?? String(v)
    if (k === 'status') return { active: '有效', expired: '已作废', revoked: '已吊销' }[String(v)] ?? String(v)
    if (k === 'expires_at') return `${time(v as string)} 到期`
    if (typeof v === 'boolean') return v ? '开启' : '关闭'
    if (Array.isArray(v)) return `${v.length} 项`
    return typeof v === 'object' ? JSON.stringify(v) : String(v)
  }).join('，')
}
