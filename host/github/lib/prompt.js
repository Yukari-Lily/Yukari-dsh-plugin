/**
 * GitHub 能力段：把「本机 git 已接入 github.com」写进运行时上下文。
 *
 * 会话里的模型只能看到 git 的配置文件，看不到这个组件。缺了这段话，它会去查
 * `gh`、环境变量和 SSH 密钥，查不到就断定没有权限——实际的凭据由 git 凭据助手
 * 提供，上面三条途径本来就查不到。
 * @module yukari-dsh-plugin/github/prompt
 */

/** 段名，与 purge / rules 的命名方式一致。 */
export const PROMPT_CONTEXT = 'yukari:github-credentials'

/** 排在宿主的审批策略（115）之后、子会话委派（120）之前。 */
export const PROMPT_ORDER = 118

/** 后半句：凭据查不到的三个地方，以及唯一有效的确认方式。 */
const HOW_TO_CHECK =
  '该凭据由 git 凭据助手提供，不在环境变量、gh、~/.git-credentials 与 SSH 密钥中，用这些途径判断会得出「没有权限」的错误结论；如需确认，执行 git ls-remote <仓库地址>。'

/**
 * 把控制器状态渲染成注入文本。
 * @param state - `GitHubController#state()` 的返回值。
 * @returns 注入文本；凭据没装好时是空串。
 */
export function renderPrompt(state) {
  if (state?.configured !== true || state?.git?.helperInstalled !== true) return ''
  const account = state.account ?? null
  if (account?.expired === true) {
    return 'GitHub 令牌已过期：github.com 的 clone 与 push 会失败，请在面板的 GitHub 页重新填写令牌并验证。'
  }
  const details = []
  if (account !== null) details.push(`账号 ${account.login}`)
  if (account?.expiresAt !== null && account?.expiresAt !== undefined) details.push(`令牌有效期至 ${account.expiresAt}`)
  const scope = details.length === 0 ? '' : `（${details.join('，')}）`
  return [
    `GitHub 凭据已就绪：本机 git 已为 github.com 安装凭据助手${scope}，clone 与 push 直接执行 git 命令即可。`,
    HOW_TO_CHECK,
  ].join('\n')
}

/**
 * 注册运行时上下文段。
 * @param ctx - 组件上下文。
 * @returns 用控制器状态刷新注入文本的函数；传 null 表示没有可用状态。
 */
export function installPrompt(ctx) {
  let text = ''
  try {
    const dispose = ctx.systemPrompt?.context?.({
      name: PROMPT_CONTEXT,
      order: PROMPT_ORDER,
      required: true,
      interpolate: false,
      text: () => text,
    })
    if (typeof dispose === 'function' && typeof ctx.effect === 'function') {
      ctx.effect(() => dispose, 'yukari-github:prompt')
    }
  } catch (error) {
    ctx.logger?.warn?.(`yukari-github: 注入段注册失败: ${error?.message ?? error}`)
  }
  return (state) => {
    text = renderPrompt(state)
  }
}
