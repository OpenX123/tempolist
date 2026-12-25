export type Client = 'Claude Code' | 'Codex'
export type Method = 'OAuth' | '个人令牌'

/** 交给 AI 的一行指令，以及可以自行核对的终端命令。codex mcp add 会静默覆盖同名服务，所以命令总是先 get。 */
export function setup(client: Client, method: Method, url: string): { command: string; instruction: string } {
  const claude = client === 'Claude Code'
  const oauth = method === 'OAuth'
  const cli = claude ? 'claude' : 'codex'
  const add = claude
    ? oauth
      ? `add --transport http --scope user shixu ${url}`
      : `add-json --scope project shixu '{"type":"http","url":"${url}","headers":{"Authorization":"Bearer \${SHIXU_MCP_TOKEN}"}}'`
    : `add shixu --url ${url}${oauth ? '' : ' --bearer-token-env-var SHIXU_MCP_TOKEN'}`
  const command = `${cli} mcp get shixu || ${cli} mcp ${add}`
  const auth = oauth
    ? `添加后如果没有自动打开授权页，就运行「${cli} mcp login shixu」，由我本人在浏览器核对账号和工具后确认。我拒绝或没有完成授权时，如实报告尚未接入。`
    : '令牌由我自己配置在本机环境变量 SHIXU_MCP_TOKEN，不要询问、读取、打印或写入它的值，缺少时停止并告诉我。'
  return {
    command,
    instruction: `请在本机为 ${client} 接入时序清单的 MCP 服务，服务名 shixu，地址 ${url}，认证方式为${oauth ? ' OAuth' : '个人令牌'}。`
      + `先运行「${cli} mcp get shixu」检查同名服务。地址和认证方式都一致就直接复用。有任何不同就停止并报告差异，不要覆盖、修改或删除它。没有同名服务时再运行「${command}」。${auth}`
      + '接入后只调用 list_task_lists，只报告连接结果和清单数量，不要新建或修改任务。没有这个工具时，提示我补选查询权限。工具还没加载时，提示我重开会话。',
  }
}

/** 兑换配对码并直接写入当前终端的环境变量，令牌不会显示出来。 */
export const redeem = (server: string, code: string) =>
  `export SHIXU_MCP_TOKEN="$(curl -fsS ${server}/api/v2/pair -H 'Content-Type: application/json' -d '{"code":"${code}"}' | sed -n 's/.*"token":"\\([^"]*\\)".*/\\1/p')"`
