/**
 * Github: persisted GitHub push credentials for the harness.
 *
 * The component owns a 0600 token file and a small git credential helper
 * scoped to `https://github.com`. The panel talks to this JSON API; the agent
 * uses ordinary `git push` through bash, which picks the helper up from the
 * include this component adds to the global git config.
 *
 * 同一个 include 还会带上可选的提交签名配置：一把本机 ed25519 密钥的**公钥路径**，
 * 加上 `gpg.format=ssh` 与 `commit.gpgsign`。私钥不出 `$DSH_HOME/github/signing/`，
 * 公钥登记到 GitHub 后提交才会显示 Verified。
 *
 * 装配时还会往运行时上下文注入一段事实（`lib/prompt.js`）：凭据由 git 凭据助手
 * 提供，不在 `gh`、环境变量与 SSH 密钥里。会话里的模型看不到这个组件，少了这句
 * 就会去查上面三条途径，然后断定没有权限。
 * @module yukari-dsh-plugin/github
 */
import path from 'node:path'
import { markMounted } from '../shared/mounted.js'
import { resolveDshHome } from '../shared/home.js'
import { migratePath } from '../shared/migrate.js'
import { LEGACY_DIRECTORY } from './lib/store.js'
import { GitHubController } from './lib/controller.js'
import { installPrompt } from './lib/prompt.js'
import { BODY_LIMITS, guardRoute, readJsonBody, sendJson } from '../shared/http.js'

/** JSON API prefix served to the Web panel. */
export const API_PATH = '/github/api'

/** Services this component needs. */
export const inject = ['systemPrompt', 'webServer', 'connection']

/** Read the custom header as one string. */
function tokenHeader(req) {
  const raw = req.headers['x-yukari-github-token']
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' ? value : ''
}

/** Turn any thrown value into a message. */
const messageOf = (error) => (error instanceof Error ? error.message : String(error))

/**
 * Register the Host half.
 * @param ctx - plugin context.
 */
export function apply(ctx) {
  markMounted(ctx, 'github')
  const log = (message) => {
    try {
      ctx.logger?.('github')?.warn?.(message)
    } catch {
      // A missing logger must not break the component.
    }
  }
  // Older versions kept this state under `yukari-github/`. Move it before the
  // controller resolves its paths, so a working token survives the rename.
  const dshHome = resolveDshHome()
  migratePath(path.join(dshHome, LEGACY_DIRECTORY), path.join(dshHome, 'github'))
  const controller = new GitHubController({ log })
  const refreshPrompt = installPrompt(ctx)

  ctx.effect(
    async () => {
      await controller.init()
      // 装配时同步读这段文本，启动后先填一次；读状态失败只影响这一段。
      try {
        refreshPrompt(await controller.state())
      } catch (error) {
        log(`could not read the state for the prompt: ${messageOf(error)}`)
      }
      return () => controller.dispose()
    },
    'yukari-github: lifecycle',
  )

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: API_PATH,
        handler: guardRoute(ctx, async (req, res) => {
          const url = new URL(String(req.url), 'http://localhost')
          const action = url.pathname.slice(API_PATH.length).replace(/^\/+|\/+$/g, '')

          /** 动作返回的就是最新状态：先刷新注入段，再回包。 */
          const sendState = (state) => {
            refreshPrompt(state)
            sendJson(res, 200, { ok: true, state })
          }

          if (action === 'state') {
            if (req.method !== 'GET') {
              sendJson(res, 405, { ok: false, error: 'use GET' })
              return
            }
            sendState(await controller.state())
            return
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'use POST' })
            return
          }
          const body = await readJsonBody(req, BODY_LIMITS.small)
          if (action === 'token') {
            sendState(await controller.saveToken(tokenHeader(req)))
            return
          }
          if (action === 'verify') {
            sendState(await controller.verify())
            return
          }
          if (action === 'repo') {
            sendJson(res, 200, { ok: true, repo: await controller.checkRepo(String(body.repo ?? '')) })
            return
          }
          if (action === 'install') {
            sendState(await controller.install())
            return
          }
          if (action === 'enable-signing') {
            sendState(await controller.enableSigning())
            return
          }
          if (action === 'disable-signing') {
            sendState(await controller.disableSigning())
            return
          }
          if (action === 'signing-manual') {
            sendState(await controller.markSigningManual())
            return
          }
          if (action === 'clear') {
            sendState(await controller.clear())
            return
          }
          sendJson(res, 404, { ok: false, error: `unknown action "${action}"` })
        }),
      }),
    `yukari-github: ${API_PATH}/*`,
  )
}
