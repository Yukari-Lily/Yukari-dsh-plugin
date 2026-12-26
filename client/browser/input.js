const castFlags = e => ({ alt: e.altKey, control: e.ctrlKey, meta: e.metaKey, shift: e.shiftKey })

// Leading events go out immediately. Keep at most two requests in flight,
// accumulating wheel distance and replacing obsolete pointer positions so
// clicks and drags never stall behind a backlog of stale hovers.
function castMotion(send, onHover) {
  let pending, latest, inFlight = 0
  const withAge = args => {
    if (typeof args?.t !== 'number') return args
    const { t, ...rest } = args
    return { ...rest, age: Math.max(0, Math.round(performance.now() - t)) }
  }
  const flush = (boundary = false) => {
    if (!pending || (!boundary && inFlight >= 2)) return
    const event = latest = pending
    pending = undefined
    inFlight++
    send(event.type, withAge(event.args)).then(reply => {
      if (reply && event === latest && event.type === 'hover') onHover(reply.cursor)
    }).finally(() => {
      inFlight--
      if (inFlight < 2) flush()
    })
  }
  return {
    push(type, args) {
      if (type === 'wheel' && pending) {
        args.deltaX += pending.args.deltaX
        args.deltaY += pending.args.deltaY
      }
      pending = { type, args }
      if (inFlight < 2) flush()
    },
    // The last held sample must be enqueued *before* pointerup, even if
    // the previous two samples have not been acknowledged yet.
    finish: () => flush(true),
    clear() { pending = latest = undefined },
  }
}

/** Translate local mouse, touch and keyboard gestures into page events. */
function useCastInput({ stage, screen, input, address, send, version, zoomBy }) {
  const drag = React.useRef(null)
  const last = React.useRef(null)
  const wheel = React.useMemo(() => castMotion(send), [version])
  const move = React.useMemo(() => castMotion(send, cursor => {
    if (screen.current && !drag.current) screen.current.style.cursor = cursor || 'default'
  }), [version])
  const ageOf = e => Math.max(0, Math.round(performance.now() - e.timeStamp))
  const point = e => {
    const box = screen.current.getBoundingClientRect()
    const unit = value => Math.max(0, Math.min(1, value))
    return { x: unit((e.clientX - box.left) / box.width), y: unit((e.clientY - box.top) / box.height) }
  }
  React.useEffect(() => {
    const el = stage.current
    if (!el || !version) return
    // React delegates wheel passively. Listen directly so only the
    // controlled page scrolls, even under a fast trackpad gesture.
    const scroll = e => {
      if (e.target !== screen.current) return
      e.preventDefault()
      if (e.ctrlKey) return zoomBy(e.deltaY < 0 ? 1 : -1)
      const by = e.deltaMode === 1 ? 30 : e.deltaMode === 2 ? el.clientHeight : 1
      wheel.push('wheel', { ...point(e), ...castFlags(e), deltaX: e.deltaX * by, deltaY: e.deltaY * by })
    }
    el.addEventListener('wheel', scroll, { passive: false })
    return () => {
      el.removeEventListener('wheel', scroll)
      wheel.clear()
      move.clear()
      drag.current = null
    }
  }, [version])

  const focusAt = e => {
    const field = input.current
    if (!field) return
    // Place the IME candidate window beside the clicked field.
    const box = stage.current.getBoundingClientRect()
    field.style.left = Math.max(0, Math.min(box.width - 1, e.clientX - box.left)) + 'px'
    field.style.top = Math.max(0, Math.min(box.height - 1, e.clientY - box.top)) + 'px'
    field.focus({ preventScroll: true })
  }
  const release = (e, cancel = false) => {
    const down = drag.current
    if (!down || down.id !== e.pointerId) return
    drag.current = null
    if (down.version !== version) return
    if (!down.touch) move.finish()
    wheel.finish()
    if (down.touch) {
      if (!cancel && !down.scroll) {
        focusAt(e)
        send('click', { ...point(e), double: down.clickCount === 2, age: ageOf(e) })
      }
    } else {
      send('up', { ...point(e), ...castFlags(e), button: down.button, clickCount: down.clickCount, age: ageOf(e) })
    }
  }
  const canvasProps = {
    onContextMenu: e => e.preventDefault(),
    onPointerDown: e => {
      if (!version || !e.isPrimary || e.button < 0 || e.button > 2) return
      e.preventDefault()
      e.currentTarget.setPointerCapture(e.pointerId)
      move.finish()
      wheel.finish()
      const prev = last.current
      const repeat = prev?.version === version && Date.now() - prev.time < 400 &&
        Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 5 && prev.button === e.button
      const clickCount = repeat ? Math.min(3, prev.count + 1) : 1
      last.current = { time: Date.now(), x: e.clientX, y: e.clientY, count: clickCount, version, button: e.button }
      const button = ['left', 'middle', 'right'][e.button]
      const touch = e.pointerType === 'touch'
      drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, version, touch, button, clickCount }
      if (touch) return
      focusAt(e)
      send('down', { ...point(e), ...castFlags(e), button, buttons: e.buttons, clickCount, age: ageOf(e) })
    },
    onPointerMove: e => {
      if (!version || !e.isPrimary) return
      const down = drag.current
      if (down?.touch) {
        const deltaX = down.x - e.clientX, deltaY = down.y - e.clientY
        if (down.scroll || Math.hypot(deltaX, deltaY) > 4) {
          wheel.push('wheel', { ...point(e), deltaX, deltaY })
          Object.assign(down, { x: e.clientX, y: e.clientY, scroll: true })
        }
      } else if (down) {
        move.push('move', { ...point(e), ...castFlags(e), button: down.button, buttons: e.buttons, t: e.timeStamp })
      } else if (e.pointerType !== 'touch') move.push('hover', { ...point(e), ...castFlags(e), t: e.timeStamp })
    },
    onPointerUp: e => release(e),
    onPointerCancel: e => release(e, true),
    onLostPointerCapture: e => release(e, true),
  }

  const keyboard = e => {
    e.stopPropagation()
    if (e.nativeEvent.isComposing || e.keyCode === 229 || e.key === 'Process' || e.key === 'Dead') return
    const down = e.type === 'keydown'
    const shortcut = e.ctrlKey || e.metaKey
    const key = e.key.toLowerCase()
    // Let the browser deliver its trusted paste event to the local textarea.
    if (shortcut && key === 'v') return
    e.preventDefault()
    if (shortcut && key === 'l') {
      if (down) { address.current?.focus(); address.current?.select() }
      return
    }
    if (shortcut && ['=', '+', '-', '0'].includes(key)) return down && zoomBy(key === '0' ? 0 : key === '-' ? -1 : 1)
    if (shortcut && ['c', 'x', 'a', 'z', 'y'].includes(key)) {
      const action = key === 'c' ? 'copy' : key === 'x' ? 'cut' : key === 'a' ? 'selectAll' : e.shiftKey || key === 'y' ? 'redo' : 'undo'
      return down && send(action)
    }
    if (e.altKey && ['ArrowLeft', 'ArrowRight'].includes(e.key)) return down && send(e.key === 'ArrowLeft' ? 'back' : 'forward')
    const text = down && !shortcut && !e.altKey && e.key.length === 1 ? e.key : undefined
    send('key', { key: e.key, code: e.code, vk: e.keyCode, text, phase: down ? 'down' : 'up', ...castFlags(e) })
  }
  const insert = el => {
    if (el.value) send('text', { text: el.value })
    el.value = ''
  }
  const inputProps = {
    onKeyDown: keyboard, onKeyUp: keyboard,
    onPaste: e => {
      e.preventDefault()
      e.stopPropagation()
      const text = e.clipboardData.getData('text/plain')
      if (text) send('text', { text })
    },
    onInput: e => { if (!e.nativeEvent.isComposing) insert(e.currentTarget) },
    onCompositionEnd: e => insert(e.currentTarget),
  }
  return { canvasProps, inputProps }
}
