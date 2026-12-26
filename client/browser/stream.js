/** One visible sidebar owns one cancellable stream and its ordered command channel. */
function openCast(screen, onView, onFailure) {
  const controller = new AbortController()
  const { signal } = controller
  const pending = new Map()
  let socket, live, polling, httpTail, handshake, pollTimer, retryTimer
  let retryMs = 300, blocked = false, state, id = 0
  let lastState, painted, drawing = false, waiting
  const publish = next => {
    if (lastState === next) return
    lastState = next
    onView(next)
  }
  const receive = next => {
    state = next
    if (!next || next.refused || next.manual || next.version === painted) publish(next)
    else if (live && !polling) publish({ ...next, painted: false })
  }
  // Decode off the React path. Only the newest pending frame is useful.
  // Match the action version to the pixels the user actually sees.
  const draw = async (blob, ack, source) => {
    if (drawing) {
      waiting?.ack()
      waiting = { blob, ack, source, version: state?.version }
      return
    }
    const version = state?.version
    drawing = true
    try {
      const bitmap = await createImageBitmap(blob)
      const canvas = screen.current
      if (!canvas || signal.aborted || source !== (live ?? polling) || !state || state.refused || state.manual || version !== state.version) {
        bitmap.close()
        return
      }
      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) canvas.style.setProperty('--aspect', String(bitmap.width / bitmap.height))
      if (canvas.width !== bitmap.width) canvas.width = bitmap.width
      if (canvas.height !== bitmap.height) canvas.height = bitmap.height
      const renderer = canvas.getContext('bitmaprenderer')
      if (renderer) renderer.transferFromImageBitmap(bitmap)
      else {
        canvas.getContext('2d').drawImage(bitmap, 0, 0)
        bitmap.close()
      }
      painted = version
      publish(state)
    } catch (error) {
      if (!signal.aborted) onFailure(error)
    } finally {
      ack()
      drawing = false
      const next = waiting
      waiting = undefined
      if (next && !signal.aborted && next.source === (live ?? polling) && next.version === state?.version) draw(next.blob, next.ack, next.source)
      else next?.ack()
    }
  }

  // Old hosts keep HTTP. A reconnect takes over only after it has pixels
  // (or an explicit empty/refused view), never just because the socket opened.
  const stopPolling = () => {
    polling?.abort()
    polling = undefined
    clearTimeout(pollTimer)
  }
  const startPolling = () => {
    if (polling || signal.aborted) return
    const source = polling = new AbortController()
    let previous, lastMeta
    const poll = async () => {
      try {
        const { view } = await getJson(API.browser + '/view?after=' + (previous || ''), source.signal)
        if (source.signal.aborted) return
        if (!view?.changed) {
          const { frame, ...meta } = view ?? {}
          if (!view || meta.version !== state?.version) previous = undefined
          const key = JSON.stringify(view ? meta : null)
          if (key !== lastMeta) receive(view ? meta : null)
          lastMeta = key
          if (frame) {
            previous = frame.id
            const bytes = Uint8Array.fromBase64?.(frame.data) ?? Uint8Array.from(atob(frame.data), c => c.charCodeAt(0))
            draw(new Blob([bytes]), () => {}, source)
          }
        }
        pollTimer = setTimeout(poll, !view || view.refused || view.manual ? 900 : 0)
      } catch (error) {
        if (source.signal.aborted) return
        lastMeta = undefined
        onFailure(error)
        if (error.off || error.status === 401 || error.status === 403) {
          blocked = true
          clearTimeout(retryTimer)
        } else pollTimer = setTimeout(poll, 2500)
      }
    }
    poll()
  }

  const disconnected = () => new DOMException('Disconnected', 'AbortError')
  const timeoutError = () => new Error('浏览器响应超时，请稍后重试')
  const budgetFor = action => action?.type === 'start' ? 45000 : 25000
  const sendLive = (target, action, budget = budgetFor(action)) => new Promise((resolve, reject) => {
    if (signal.aborted || live !== target || target.readyState !== 1) return reject(disconnected())
    if (budget <= 0) return reject(timeoutError())
    const key = ++id
    const timer = setTimeout(() => {
      if (!pending.delete(key)) return
      reject(timeoutError())
    }, budget)
    try {
      target.send(JSON.stringify({ id: key, action }))
    } catch (error) {
      clearTimeout(timer)
      return reject(error)
    }
    pending.set(key, {
      resolve: value => { clearTimeout(timer); resolve(value) },
      reject: error => { clearTimeout(timer); reject(error) },
    })
  })
  const isInputAction = action => ['hover', 'move', 'down', 'up', 'click', 'wheel', 'key', 'text', 'copy', 'cut', 'selectAll', 'undo', 'redo', 'cursor'].includes(action?.type)
  const send = action => {
    if (signal.aborted) return Promise.reject(signal.reason)
    const target = live
    // Keep input ordered across reconnects while letting toolbar commands bypass a stalled HTTP fallback POST.
    if (target && (!httpTail || !isInputAction(action))) return sendLive(target, action)
    const budget = budgetFor(action)
    // The pending navigation cannot finish until its dialog is answered.
    const previous = action.type === 'leave' ? undefined : httpTail
    const expires = Date.now() + budget
    const run = () => {
      if (signal.aborted) throw disconnected()
      const remaining = previous ? Math.min(budget, expires - Date.now()) : budget
      if (remaining <= 0) throw timeoutError()
      if (target) return sendLive(target, action, remaining)
      const local = new AbortController()
      let timedOut = false
      const onParentAbort = () => local.abort(signal.reason)
      signal.addEventListener('abort', onParentAbort, { once: true })
      const timer = setTimeout(() => { timedOut = true; local.abort(timeoutError()) }, remaining)
      return postJson(API.browser + '/control', action, local.signal).catch(error => {
        if (timedOut && !signal.aborted) throw timeoutError()
        throw error
      }).finally(() => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onParentAbort)
      })
    }
    const request = previous ? previous.then(run) : run()
    if (target || action.type === 'leave') return request
    const done = httpTail = request.catch(() => {})
    done.then(() => { if (httpTail === done) httpTail = undefined })
    return request
  }
  const discard = () => {
    for (const call of pending.values()) call.reject(disconnected())
    pending.clear()
  }
  const fallback = () => {
    clearTimeout(handshake)
    socket = live = undefined
    discard()
    if (signal.aborted || blocked) return
    startPolling()
    retryTimer = setTimeout(connect, retryMs)
    retryMs = Math.min(retryMs * 2, 15000)
  }
  const connect = () => {
    if (signal.aborted || blocked || socket) return
    const url = new URL(API.browser + '/live', location.href)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    let target, metadata
    try { target = socket = new WebSocket(url) } catch { return fallback() }
    const ack = () => {
      if (target === live && target.readyState === 1) target.send('{"painted":true}')
    }
    const activate = () => {
      if (target === live) return
      clearTimeout(handshake)
      stopPolling()
      retryMs = 300
      live = target
      receive(metadata)
    }
    const arm = ms => {
      clearTimeout(handshake)
      handshake = setTimeout(() => {
        if (socket !== target) return
        fallback()
        target.close()
      }, ms)
    }
    arm(6000)
    target.onopen = () => { if (socket === target && !live) arm(15000) }
    target.onmessage = event => {
      if (signal.aborted || socket !== target) return
      if (typeof event.data !== 'string') {
        if (!metadata) return target.close()
        activate()
        return void draw(event.data, ack, target)
      }
      let message
      try { message = JSON.parse(event.data) } catch { return target.close() }
      if ('view' in message) {
        metadata = message.view
        if (live === target) receive(metadata)
        else if (!metadata || metadata.refused || metadata.manual) activate()
        return
      }
      const call = pending.get(message.id)
      pending.delete(message.id)
      if (message.ok) call?.resolve(message)
      else call?.reject(Object.assign(new Error(message.error), message))
    }
    target.onclose = () => { if (socket === target) fallback() }
  }
  connect()
  return {
    send,
    close() {
      controller.abort()
      clearTimeout(retryTimer)
      clearTimeout(handshake)
      stopPolling()
      discard()
      const target = socket
      live = socket = undefined
      target?.close()
    },
  }
}
