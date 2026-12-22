import { CdpError } from './cdp.js'

/** Choose the mode on the DSH machine. A remote viewer may have a different desktop. */
export function displayMode(config, executable, platform = process.platform, env = process.env) {
  const shell = /(?:^|[\\/])(?:chrome-)?headless[-_]shell(?:\.exe)?$/i.test(executable)
  const headless = config.arguments?.some(arg => /^--(?:headless(?:=|$)|ozone-platform=headless$)/.test(arg))
  if (shell || headless || config.displayMode === 'headless') return 'headless'
  if (config.displayMode === 'headed') return 'headed'
  if (platform === 'linux' && (config.displayMode === 'virtual' ||
    (!env.DISPLAY && !env.WAYLAND_DISPLAY && env.DSH_BROWSER_VIRTUAL_DISPLAY === '1'))) return 'virtual'
  if (platform === 'win32') return 'headless'
  if (platform === 'darwin' && !env.SSH_CONNECTION) return 'headed'
  return env.DISPLAY || env.WAYLAND_DISPLAY ? 'headed' : 'headless'
}

// The network policy alone still permits relayed connections. Remove the
// peer APIs in the page world before site scripts can create a connection.
// Media playback, WebSockets and other non-RTC APIs remain available.
const BLOCK_RTC = `(() => {
  for (const key of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection',
    'RTCIceGatherer', 'RTCIceTransport', 'RTCDtlsTransport', 'RTCSctpTransport',
    'RTCQuicTransport', 'RTCDataChannel']) Reflect.deleteProperty(globalThis, key)
})()`

const autoAttach = (type, waitForDebuggerOnStart = true) => ({
  autoAttach: true, waitForDebuggerOnStart, flatten: true, filter: [{ type }],
})

const INIT_TIMEOUT_MS = 15000
const STOP_TIMEOUT_MS = 3000

/**
 * Reuse the automatic page sessions for control and pre-document overrides.
 * Only block WebRTC globals or pause OOPIF subframes when explicitly opted in,
 * so normal pages keep native APIs and cannot deadlock on cross-site iframes.
 */
export class PageSessions {
  #client
  #pages = new Map()
  #preparing = new Map()
  #sessions = new Set()
  #userAgentOverride = null
  #blockWebRtcApi = false

  constructor(client, options = {}) {
    this.#client = client
    if (typeof options === 'string') {
      this.#userAgentOverride = options ? { userAgent: options } : null
    } else {
      this.#blockWebRtcApi = options?.blockWebRtcApi === true
      this.#userAgentOverride = options?.userAgentOverride ?? (options?.userAgent ? { userAgent: options.userAgent } : null)
    }
  }

  #normalizeOverride(value) {
    if (!value) return null
    if (typeof value === 'string') return value ? { userAgent: value } : null
    return typeof value.userAgent === 'string' && value.userAgent.length > 0 ? value : null
  }

  async setUserAgentOverride(override) {
    const next = this.#normalizeOverride(override)
    this.#userAgentOverride = next
    const payload = next ?? { userAgent: '' }
    await Promise.all([...this.#sessions].map(async id => {
      try { await this.#client.send('Emulation.setUserAgentOverride', payload, id, INIT_TIMEOUT_MS) }
      catch (error) { if (this.#sessions.has(id)) throw error }
    }))
  }

  setUserAgent(userAgent) {
    return this.setUserAgentOverride(userAgent ? { userAgent } : null)
  }

  #needsPreDocumentHook() {
    return this.#blockWebRtcApi || this.#userAgentOverride !== null
  }

  start() {
    return this.#client.send('Target.setAutoAttach', autoAttach('page', this.#needsPreDocumentHook()), undefined, INIT_TIMEOUT_MS)
  }

  event(method, params) {
    const { sessionId, targetInfo } = params
    if (method === 'Target.attachedToTarget') {
      const targetId = targetInfo?.targetId
      const type = targetInfo?.type ?? 'page'
      const isPage = type === 'page'
      const ready = this.#prepare(sessionId, params.waitingForDebugger, isPage ? targetId : undefined, isPage)
      if (isPage && targetId) this.#pages.set(targetId, { sessionId, ready })
      // A background tab may disappear before anything awaits its session.
      ready.catch(() => {})
    } else if (method === 'Target.detachedFromTarget') {
      this.#sessions.delete(sessionId)
      this.#preparing.delete(sessionId)
      for (const [id, page] of this.#pages) {
        if (page.sessionId === sessionId) this.#pages.delete(id)
      }
    } else if (method === 'Target.targetDestroyed') {
      const known = this.#pages.get(params.targetId)
      if (known) this.#preparing.delete(known.sessionId)
      this.#pages.delete(params.targetId)
    }
  }

  #prepare(sessionId, paused, targetId, isPage = true) {
    const existing = this.#preparing.get(sessionId)
    if (existing) {
      if (paused) this.#client.send('Runtime.runIfWaitingForDebugger', {}, sessionId, STOP_TIMEOUT_MS).catch(() => {})
      return existing
    }
    const task = this.#runPrepare(sessionId, paused, targetId, isPage)
    this.#preparing.set(sessionId, task)
    const cleanup = () => {
      if (this.#preparing.get(sessionId) === task) this.#preparing.delete(sessionId)
    }
    task.then(cleanup, cleanup)
    return task
  }

  async #runPrepare(sessionId, paused, targetId, isPage = true) {
    const send = (method, params = {}, timeoutMs = INIT_TIMEOUT_MS) => this.#client.send(method, params, sessionId, timeoutMs)
    try {
      // Pipeline pre-document commands before unpausing in the same turn. On
      // Chrome 159, awaiting Emulation.setUserAgentOverride or Page.enable
      // before Runtime.runIfWaitingForDebugger deadlocks target="_blank" popups
      // for the full INIT_TIMEOUT_MS, while pipelining preserves CDP order and
      // applies overrides before the first document script runs (~15-35 ms).
      const tasks = []
      if (this.#userAgentOverride !== null) {
        tasks.push(send('Emulation.setUserAgentOverride', this.#userAgentOverride))
      }
      // Cross-origin iframes only need Page.enable when WebRTC API deletion is
      // enabled; skipping it avoids OOPIF Page.enable timeouts/deadlocks.
      if (isPage || this.#blockWebRtcApi) {
        tasks.push(send('Page.enable'))
      }
      if (this.#blockWebRtcApi) {
        tasks.push(
          send('Page.addScriptToEvaluateOnNewDocument', { source: BLOCK_RTC, runImmediately: true }),
          send('Target.setAutoAttach', autoAttach('iframe', true)),
        )
      } else if (this.#userAgentOverride !== null) {
        // Attach OOPIFs without Page.enable so Turnstile/reCAPTCHA iframes get
        // matching navigator.userAgent and navigator.languages before scripts run.
        tasks.push(send('Target.setAutoAttach', autoAttach('iframe', true)))
      }
      if (paused) {
        tasks.push(send('Runtime.runIfWaitingForDebugger', {}, STOP_TIMEOUT_MS).catch(() => {}))
      }
      if (tasks.length > 0) await Promise.all(tasks)
      this.#sessions.add(sessionId)
      return sessionId
    } catch (error) {
      this.#sessions.delete(sessionId)
      // Do not cache a rejected ready promise forever for this tab: allow the
      // next attach() to retry instead of permanently failing every tool call.
      if (targetId && this.#pages.get(targetId)?.sessionId === sessionId) {
        this.#pages.delete(targetId)
      }
      if (this.#blockWebRtcApi) {
        // Never release a waiting page into an unprotected first navigation.
        await send('Page.stopLoading', {}, STOP_TIMEOUT_MS).catch(() => {})
        throw new CdpError('无法初始化网页的 WebRTC 限制 · ' + error.message)
      }
      throw new CdpError('无法初始化浏览器页面 · ' + error.message)
    } finally {
      if (paused) await send('Runtime.runIfWaitingForDebugger', {}, STOP_TIMEOUT_MS).catch(() => {})
    }
  }

  async attach(targetId) {
    const known = this.#pages.get(targetId)
    if (known) return known.ready
    // Some CDP implementations report an existing target before auto-attach.
    const { sessionId } = await this.#client.send('Target.attachToTarget', { targetId, flatten: true }, undefined, INIT_TIMEOUT_MS)
    const page = this.#pages.get(targetId)
    if (page?.sessionId === sessionId) return page.ready
    const ready = this.#prepare(sessionId, false, targetId)
    this.#pages.set(targetId, { sessionId, ready })
    return ready
  }
}
