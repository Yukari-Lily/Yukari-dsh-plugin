import { WebSocketServer, WebSocket } from 'ws'
import { BODY_LIMITS, messageOf } from '../../shared/http.js'

/** HTTP fallback and the live transport return the same small, explicit reply. */
export async function dispatch(browser, action, signal) {
  const result = await browser.control(action, signal)
  if (action.type === 'copy' || action.type === 'cut') return { ok: true, selection: result }
  if (action.type === 'hover') return { ok: true, cursor: result?.cursor ?? null }
  if (action.type === 'cursor') return { ok: true, cursor: result ?? null }
  return { ok: true }
}

/**
 * Upgrade on the host's own port. Retain DSH's owner admission and lifetime.
 * No Chromium endpoint, session token or extra listening port is exposed.
 */
export function registerLive(ctx, path, browser) {
  if (!ctx.webServer.registerUpgrade) return
  ctx.effect(() => {
    const server = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: BODY_LIMITS.normal })
    const remove = ctx.webServer.registerUpgrade({
      path,
      handler(req, socket, head, admitted) {
        const peer = admitted ?? ctx.connection.admit(req)?.peer
        let origin
        try { origin = new URL(req.headers.origin) } catch { /* reject absent/opaque origins */ }
        if (peer?.principal?.kind !== 'owner' || peer.signal?.aborted ||
          !origin || !['https:', 'http:'].includes(origin.protocol) || origin.host !== req.headers.host) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
          return
        }
        if (server.clients.size >= 16) return socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n')
        browser.noteClientLanguage?.(req.headers?.['accept-language'])
        server.handleUpgrade(req, socket, head, ws => connect(ws, browser, peer.signal))
      },
    })
    return () => {
      remove()
      for (const client of server.clients) client.terminate()
      server.close()
    }
  }, 'browser: live')
}

/**
 * Metadata changes rarely. Each image is a single binary message. At most two
 * frames can be on the wire or decoding, so a slow reader skips obsolete frames
 * without blocking input, other viewers, or the agent.
 */
function connect(ws, browser, lifetime) {
  const controller = new AbortController()
  const { signal } = controller
  let pending = 0
  let frames = 0
  let wake
  const wait = ms => new Promise(resolve => {
    const timer = setTimeout(() => wake?.(), ms)
    wake = () => { clearTimeout(timer); wake = undefined; resolve() }
  })
  const terminate = () => ws.terminate()
  const send = message => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message))
  }
  let alive = true
  const heartbeat = setInterval(() => {
    if (!alive) return terminate()
    alive = false
    if (ws.readyState === WebSocket.OPEN) ws.ping()
  }, 20000)
  heartbeat.unref()
  const offState = browser.onStateChange?.(() => wake?.())
  ws.on('pong', () => { alive = true })
  ws.on('error', terminate)
  ws.once('close', () => {
    clearInterval(heartbeat)
    offState?.()
    controller.abort()
    wake?.()
    lifetime?.removeEventListener('abort', terminate)
  })
  lifetime?.addEventListener('abort', terminate, { once: true })
  if (lifetime?.aborted) return terminate()
  ws.on('message', (data, binary) => {
    if (binary) return ws.close(1003)
    let request
    try { request = JSON.parse(data) } catch { return ws.close(1007) }
    if (request?.painted === true) {
      frames = Math.max(0, frames - 1)
      wake?.()
      return
    }
    const { id, action } = request ?? {}
    if (!Number.isSafeInteger(id) || typeof action?.type !== 'string' || pending >= 128) return ws.close(1008)
    pending++
    // The manager orders events on its input lane. Do not wait for a network
    // reply to one event before accepting the next key or pointer release.
    dispatch(browser, action, signal).then(
      reply => send({ id, ...reply }),
      error => send({ id, ok: false, status: error.status ?? 400, error: messageOf(error) }),
    ).finally(() => { pending--; wake?.() })
  })

  async function pump() {
    let after
    let last
    const announce = view => {
      if (signal.aborted || ws.readyState !== WebSocket.OPEN) return
      const metadata = JSON.stringify({ view })
      if (metadata !== last) {
        ws.send(metadata)
        last = metadata
      }
    }
    let lastAck = Date.now()
    while (ws.readyState === WebSocket.OPEN && !signal.aborted) {
      if (frames >= 2) {
        if (Date.now() - lastAck > 15000) return terminate()
        await wait(1000)
        continue
      }
      lastAck = Date.now()
      let announced = false
      const view = await browser.view(after, signal, state => { announce(state); announced = true })
      if (signal.aborted || ws.readyState !== WebSocket.OPEN) return
      if (view?.changed) continue
      const { frame, ...state } = view ?? {}
      if (!announced) announce(view ? state : null)
      if (!view || view.refused || view.manual) {
        after = undefined
        await wait(900)
      } else if (frame) {
        frames++
        ws.send(Buffer.from(frame.data, 'base64'))
        after = frame.id
      }
    }
  }
  pump().catch(() => ws.close(1011))
}
