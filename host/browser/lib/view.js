import { randomUUID } from 'node:crypto'
import { appError } from '../../shared/http.js'

const FRAME_EDGE = 4096
const FRAME_PIXELS = 8 * 1024 * 1024

export function frameScale(width, height) {
  return Math.min(FRAME_EDGE / width, FRAME_EDGE / height, Math.sqrt(FRAME_PIXELS / (width * height)))
}

// Limit the encoded frame, not a server browser's device scale. Changing
// the latter moves cross-origin frames relative to the top-level document.
export function castSurface(width, height, factor, nativeScale) {
  const w = Math.round(width * factor)
  const h = Math.round(height * factor)
  if (!(w > 0 && h > 0)) return
  const tolerance = nativeScale === 1 ? 0 : Math.ceil(nativeScale / 2)
  const budget = frameScale(w, h)
  if (budget >= 1) return { width: w, height: h, tolerance }
  const maxWidth = Math.max(1, Math.floor(w * budget))
  const maxHeight = Math.max(1, Math.floor(h * budget))
  // Chrome fits into both integer limits while preserving the aspect ratio.
  const scale = Math.min(maxWidth / w, maxHeight / h)
  return {
    width: Math.round(w * scale), height: Math.round(h * scale),
    tolerance: Math.max(1, tolerance), maxWidth, maxHeight, clip: { width, height, scale },
  }
}

// Only inspect the header, not a multi-megabyte image on every resize check.
// Chromium encodes JPEG dimensions in the first start-of-frame segment.
function matchesSurface(data, jpeg, { width, height, tolerance = 0 }) {
  // Desktop Chromium rounds to whole device-independent pixels before the
  // screen scale is applied. A fractional monitor can differ by one pixel.
  const same = (w, h) => Math.abs(w - width) <= tolerance && Math.abs(h - height) <= tolerance
  const header = Buffer.from(data.slice(0, jpeg ? 1368 : 32), 'base64')
  if (!jpeg) return header.length >= 24 && same(header.readUInt32BE(16), header.readUInt32BE(20))
  for (let i = 2; i + 8 < header.length && header[i] === 0xff;) {
    const marker = header[i + 1]
    if (marker >= 0xc0 && marker <= 0xc2) {
      return same(header.readUInt16BE(i + 7), header.readUInt16BE(i + 5))
    }
    i += 2 + header.readUInt16BE(i + 2)
  }
  return false
}

// Match the sidebar's 5px L2 thumbs. Size in layout pixels so desktop-fit
// and browser zoom keep the same draggable width in the viewer.
export function scrollbarStyle(dark, zoom) {
  const width = Math.round(5 * (Number.isFinite(zoom) ? Math.min(8, Math.max(0.5, zoom)) : 1) * 10) / 10
  return `
    ::-webkit-scrollbar { width:${width}px; height:${width}px; background:transparent }
    ::-webkit-scrollbar-button { display:none }
    ::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background:transparent }
    ::-webkit-scrollbar-thumb { border:0; border-radius:999px; background:${dark ? '#545557' : '#e5e5e5'} }
    ::-webkit-scrollbar-thumb:vertical { min-height:24px }
    ::-webkit-scrollbar-thumb:horizontal { min-width:24px }
    ::-webkit-scrollbar-thumb:hover { background-color:${dark ? '#65676b' : '#d4d4d4'} }
  `
}

// An inspector sheet changes the actual Chromium scrollbars without page
// scripts, DOM nodes or a second, simulated scroll position. The CSS domain
// can be expensive on complex pages, so subscribe only while installing it.
export function styleScrollbars(page, css) {
  if (!css || page.scrollbarCSS === css || page.scrollbarTask?.css === css) return page.styling
  const task = page.scrollbarTask = { css }
  page.scrollbarCSS = undefined
  const install = async () => {
    const send = (method, params, timeoutMs = 5000) => page.send(method, params, timeoutMs)
    if (task !== page.scrollbarTask) return
    const frameId = page.frameId ?? (await send('Page.getFrameTree')).frameTree?.frame?.id
    if (!frameId || task !== page.scrollbarTask) return
    await send('DOM.enable')
    try {
      await send('CSS.enable')
      if (task !== page.scrollbarTask) return
      const { styleSheetId } = await send('CSS.createStyleSheet', { frameId })
      if (task !== page.scrollbarTask) return
      await send('CSS.setStyleSheetText', { styleSheetId, text: css })
      if (task === page.scrollbarTask) page.scrollbarCSS = css
    } finally {
      await send('CSS.disable', undefined, 2000).catch(() => {})
      await send('DOM.disable', undefined, 2000).catch(() => {})
    }
  }
  // Serialize inspector sessions. Navigation invalidates the task even when the frame id is reused.
  page.styling = (page.styling ?? Promise.resolve()).then(install).catch(() => {}).finally(() => {
    if (page.scrollbarTask !== task) return
    page.scrollbarTask = undefined
    page.scrollbarRetryAt = page.scrollbarCSS ? 0 : Date.now() + 1000
  })
  return page.styling
}

// One compositor stream per active tab. A slow viewer reads only the newest
// frame. Waiting and encoding never use the tool or input queues.
export class BrowserView {
  #page
  #timer
  #frame
  #waiters = new Set()
  #fallback = false
  #version = randomUUID()
  #beforeResize = new Set()
  #stillAt = 0
  #thumb
  #mismatches = 0
  #idle
  #stream
  #timestamp
  #pngOnly = false
  #lastChange = 0
  #changes = 0

  get version() { return this.#version }

  accepts(page, version) {
    return this.#page === page && this.#version === version
  }

  watching(page) {
    return this.#page === page && !!this.#stream
  }

  refuse() {
    if (this.#page) this.reset()
  }

  reset() {
    clearTimeout(this.#timer)
    clearTimeout(this.#idle)
    this.#idle = this.#stream = undefined
    this.#pngOnly = false
    if (this.#page && !this.#fallback) this.#page.send('Page.stopScreencast').catch(() => {})
    this.#page = undefined
    this.invalidate()
  }

  /** Keep casting, but never pair a pre-resize image with new coordinates. */
  invalidate() {
    if (this.#page) {
      this.#beforeResize.add(this.#version)
      if (this.#beforeResize.size > 8) this.#beforeResize.delete(this.#beforeResize.values().next().value)
      const { maxWidth, maxHeight } = this.#page.surface ?? {}
      if (!this.#page.legacySurface && (this.#fallback || this.#stream?.maxWidth !== maxWidth || this.#stream?.maxHeight !== maxHeight)) {
        clearTimeout(this.#idle)
        this.#idle = undefined
        this.#fallback = false
        void this.#start(this.#page, false)
      }
    } else this.#beforeResize.clear()
    this.#stillAt = Date.now() + 180
    this.#mismatches = 0
    this.#thumb = undefined
    this.#timestamp = undefined
    this.#frame = undefined
    this.#version = randomUUID()
    this.touch()
  }

  /** A resize burst can outrun the display. Navigation clears every old version. */
  current(version) {
    return this.#beforeResize.has(version) ? this.#version : version
  }

  touch() {
    for (const done of this.#waiters) done()
  }

  // Intercept only confirmed root thumbs on scaled surfaces. Sending a
  // second, native press would make Chromium pull the thumb back mid-drag.
  async pointer(page, action, view) {
    if (action.type === 'down') {
      this.#thumb = undefined
      if (edgePress(action) && page.surfaceScale !== 1 && page.scrollbarCSS && (!action.button || action.button === 'left')) {
        const layout = await page.send('Page.getLayoutMetrics', {}, 1500).catch(() => null)
        if (!this.accepts(page, action.version)) throw appError('Page changed', 'browser-stale', null, 409)
        this.#thumb = layout && rootThumb(layout, pointOf(action, view))
        if (this.#thumb) return
      }
    }
    const thumb = this.#thumb
    if (thumb && (action.type === 'move' || action.type === 'up')) {
      if (action.type === 'up') this.#thumb = undefined
      const at = pointOf(action, view)
      const target = Math.round(thumb.offset + (at[thumb.axis] - thumb.start) * thumb.ratio)
      if (target === thumb.last) return
      thumb.last = target
      const axis = thumb.axis === 'y' ? 'top' : 'left'
      return page.send('Runtime.evaluate', {
        expression: `window.scrollTo({ ${axis}: ${target}, behavior: "instant" })`,
      }, 2000)
    }
    return pointer(page, action, view)
  }

  // Keep the same viewport and device pixels throughout a gesture. Large
  // lossless frames can take several refresh intervals to encode on busy pages.
  motion(continuous = true) {
    const page = this.#page
    if (!page || page.resizing || this.#fallback || this.#pngOnly || !this.#frame) return
    if (this.#idle) return this.#idle.refresh()
    const large = page.surface && page.surface.width * page.surface.height >= 2_500_000
    // Most text pages stay lossless. A PNG above ~96 KB (128K base64 chars)
    // can cost a full refresh interval even on a single click or keystroke.
    if (this.#frame.data.length < 128_000 && !(continuous && large)) return
    this.#start(page, true)
    this.#idle = setTimeout(() => {
      this.#idle = undefined
      this.#start(page, false)
    }, 500)
    this.#idle.unref()
  }

  async #start(page, jpeg) {
    // Stop and start in order without waiting a network round trip. Chrome
    // emits a fresh still on start even when the page has stopped painting.
    if (this.#stream) page.send('Page.stopScreencast').catch(() => {})
    const { maxWidth, maxHeight } = page.surface ?? {}
    const stream = this.#stream = { jpeg, maxWidth, maxHeight }
    this.#lastChange = 0
    this.#changes = 0
    try {
      const format = jpeg ? { format: 'jpeg', quality: 82 } : { format: 'png' }
      await page.send('Page.startScreencast', {
        ...format, maxWidth: maxWidth ?? FRAME_EDGE, maxHeight: maxHeight ?? FRAME_EDGE,
      }, 8000)
    } catch {
      if (stream !== this.#stream) return
      if (jpeg) {
        clearTimeout(this.#idle)
        this.#idle = undefined
        this.#pngOnly = true
        return this.#start(page, false)
      }
      this.#fallback = true
      this.#stream = undefined
      this.touch()
    }
  }

  event(method, params, sessionId) {
    const page = this.#page
    if (!page || page.sessionId !== sessionId) return
    if (method === 'Page.frameNavigated' && !params.frame.parentId) {
      this.reset()
    } else if (method === 'Page.navigatedWithinDocument') {
      this.touch()
    } else if (method === 'Page.screencastFrame') {
      page.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {})
      if (this.#fallback || page.resizing || page.capturing) return
      // An already-encoded frame may arrive after a resize or a tool screenshot.
      const jpeg = params.data.startsWith('/9j/')
      if (jpeg !== this.#stream?.jpeg) return
      if (page.surface) {
        if (!matchesSurface(params.data, jpeg, page.surface)) {
          // Some runtimes ignore visible-size overrides. Do not leave the
          // sidebar frozen on a single still when the stream never matches.
          if (++this.#mismatches >= 4) {
            clearTimeout(this.#idle)
            this.#idle = this.#stream = undefined
            this.#fallback = true
            page.send('Page.stopScreencast').catch(() => {})
            this.touch()
          }
          return
        }
        this.#mismatches = 0
      }
      // Parallel encodes can finish out of order. Compare capture times, not
      // scroll direction. A large wall-clock adjustment starts a fresh timeline.
      const timestamp = params.metadata?.timestamp
      if (Number.isFinite(timestamp)) {
        if (timestamp < this.#timestamp && this.#timestamp - timestamp < 2) return
        this.#timestamp = timestamp
      }
      if (!this.#publish(params.data)) return
      // Follow smooth scrolling, animation and agent-driven changes too.
      const now = Date.now()
      this.#changes = now - this.#lastChange < 120 ? this.#changes + 1 : 1
      this.#lastChange = now
      if (jpeg || this.#changes >= 3) this.motion()
    }
  }

  #publish(data) {
    if (!data || this.#frame?.data === data) return
    this.#frame = { id: randomUUID(), data }
    this.touch()
    return true
  }

  async #capture() {
    const page = this.#page
    if (!page || page.resizing || page.capturing) return
    if (page.still) return page.still
    const version = this.version
    const frame = this.#frame
    // Chrome temporarily changes device metrics to capture a still. Share
    // one transaction with other viewers and let the next resize await it.
    page.still = this.#still(page, version)
      .then(({ data }) => {
        if (this.version === version && this.#frame === frame) this.#publish(data)
      })
      .catch(() => { /* navigation can interrupt a still */ })
      .finally(() => { page.still = undefined })
    return page.still
  }

  async #still(page, version) {
    const options = { format: 'png', optimizeForSpeed: true }
    if (page.surface?.clip) {
      // A clip is document-relative. Using (0,0) after a scroll can return
      // a blank image or the top of the page under the current coordinates.
      const metrics = await page.send('Page.getLayoutMetrics', {}, 1500)
      if (this.version !== version || page.resizing) return {}
      const { pageX, pageY } = metrics.cssVisualViewport ?? metrics.cssLayoutViewport
      options.captureBeyondViewport = false
      options.clip = { ...page.surface.clip, x: pageX, y: pageY }
    }
    return page.send('Page.captureScreenshot', options, 10000)
  }

  async watch(page) {
    if (this.#page !== page || (page.legacySurface && !this.#fallback)) {
      this.reset()
      this.#page = page
      this.#fallback = !!page.legacySurface
      if (!this.#fallback) await this.#start(page, false)
    }
    if (this.#page !== page) return null
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => this.reset(), 5000)
    this.#timer.unref()
    const version = this.version
    if (this.#fallback && !this.#frame) await this.#capture()
    return version
  }

  async next(version, after, signal) {
    if (this.version === version && (!this.#frame || this.#frame.id === after) && !signal.aborted) {
      if (this.#waiters.size >= 16) throw appError('Too many viewers', null, null, 429)
      await new Promise(resolve => {
        const done = () => {
          clearTimeout(timer)
          this.#waiters.delete(done)
          signal.removeEventListener('abort', done)
          resolve()
        }
        const timer = setTimeout(done, this.#fallback ? 100 : this.#frame ? 1000 : Math.max(16, this.#stillAt - Date.now()))
        this.#waiters.add(done)
        signal.addEventListener('abort', done, { once: true })
      })
      // A metadata event can also wake this waiter. Do not request a second
      // capture while the compositor is already encoding the first frame.
      if (!signal.aborted && this.version === version && (this.#fallback || (!this.#frame && Date.now() >= this.#stillAt))) {
        await this.#capture()
      }
    }
    if (this.version !== version) return { changed: true }
    return { version, frame: this.#frame?.id === after ? undefined : this.#frame, fallback: this.#fallback }
  }
}

/**
 * CDP modifier bits.
 *
 * The browser reads these per event; sending them lets the page apply its own
 * Shift-selection, Ctrl-click and Cmd-shortcut behaviour instead of the tab
 * guessing what the gesture meant.
 */
const MODIFIERS = { alt: 1, control: 2, meta: 4, shift: 8 }

/** Translate the client's modifier flags into the protocol bit mask. */
export function modifiers(flags = {}) {
  let mask = 0
  if (flags.alt === true) mask |= MODIFIERS.alt
  if (flags.control === true) mask |= MODIFIERS.control
  if (flags.meta === true) mask |= MODIFIERS.meta
  if (flags.shift === true) mask |= MODIFIERS.shift
  return mask
}

/** Map a normalized coordinate onto the CSS viewport. */
function coordinate(value, size) {
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error('Invalid viewport coordinate')
  return Math.min(size - 1, Math.max(0, Math.floor(value * size)))
}

/** One normalized point in CSS pixels. */
function pointOf(action, view) {
  return {
    x: coordinate(action.x, view.viewportWidth),
    y: coordinate(action.y, view.viewportHeight),
  }
}

// Only a press near the viewport edge can start a root scrollbar drag.
// Other presses, including normal text selection, need no layout round trip.
export function edgePress(action) {
  return action.type === 'down' && (action.x >= 0.95 || action.y >= 0.95)
}

// With an emulated surface Chromium multiplies a native thumb's travel by
// the backing scale again. Anchor a confirmed drag to the initial CSS scroll
// offset. Absolute targets also tolerate coalesced or skipped pointer moves.
function rootThumb({ cssLayoutViewport: box, cssContentSize: size }, at) {
  if (!box || !size) return
  const vertical = at.x >= box.clientWidth && at.y < box.clientHeight
  if (!vertical && !(at.y >= box.clientHeight && at.x < box.clientWidth)) return
  const axis = vertical ? 'y' : 'x'
  const length = vertical ? box.clientHeight : box.clientWidth
  const content = vertical ? size.height : size.width
  const offset = vertical ? box.pageY : box.pageX
  if (content <= length) return
  const thumb = Math.max(24, length * length / content)
  const ratio = (content - length) / (length - thumb)
  const start = at[axis]
  const grab = start - offset / ratio
  if (grab < -1 || grab > thumb + 1) return
  return { axis, start, offset, ratio, last: offset }
}

/**
 * Dispatch one pointer action onto the page.
 *
 * Press and release are separate calls on purpose: the panel sends the press as
 * soon as the button goes down, so a click lands without waiting for a gesture
 * to finish. `move` carries `buttons` so a drag selects text and moves elements
 * exactly like a real mouse.
 * @param page - attached page.
 * @param action - `hover`, `move`, `down`, `up`, `wheel`, or the legacy `click`.
 * @param view - CSS viewport size.
 */
export async function pointer(page, action, view = { viewportWidth: 1280, viewportHeight: 900 }) {
  // 客户端把事件发生到发送之间的等待作为 age 带来；用它折算成 CDP 的
  // TimeSinceEpoch，页面看到的 event.timeStamp 才能保留人类移动的节奏，
  // 而不是所有采样挤在宿主收到消息的那一刻。
  const age = Number(action.age)
  const timestamp = Number.isFinite(age) && age >= 0 && age <= 10000
    ? (Date.now() - age) / 1000
    : undefined
  const send = (type, params) => page.send('Input.dispatchMouseEvent', {
    type, ...params, ...(timestamp === undefined ? {} : { timestamp }),
  }, 3000)
  const at = pointOf(action, view)
  const mask = modifiers(action)
  const button = action.button === 'right' ? 'right' : action.button === 'middle' ? 'middle' : 'left'
  const held = action.buttons === undefined ? (button === 'left' ? 1 : button === 'right' ? 2 : 4) : action.buttons
  if (action.type === 'hover') {
    page.pointer = at
    return send('mouseMoved', { ...at, modifiers: mask })
  }
  if (action.type === 'move') {
    page.pointer = at
    return send('mouseMoved', { ...at, button: held ? button : 'none', buttons: held, modifiers: mask })
  }
  if (action.type === 'wheel') {
    const { deltaX, deltaY } = action
    if (![deltaX, deltaY].every(n => Number.isFinite(n) && Math.abs(n) <= 10000)) throw new Error('Invalid wheel delta')
    page.pointer = at
    return send('mouseWheel', { ...at, deltaX, deltaY, modifiers: mask })
  }
  if (action.type === 'down') {
    const clickCount = Number.isInteger(action.clickCount) && action.clickCount > 0 ? Math.min(3, action.clickCount) : 1
    page.pointer = at
    // CDP preserves message order. Submit both events without a round trip
    // between positioning the mouse and pressing the button.
    return Promise.all([
      send('mouseMoved', { ...at, modifiers: mask }),
      send('mousePressed', { ...at, button, buttons: held, clickCount, modifiers: mask }),
    ])
  }
  if (action.type === 'up') {
    const clickCount = Number.isInteger(action.clickCount) && action.clickCount > 0 ? Math.min(3, action.clickCount) : 1
    page.pointer = at
    return send('mouseReleased', { ...at, button, buttons: 0, clickCount, modifiers: mask })
  }
  const end = action.end ? pointOf(action.end, view) : at
  const click = { button, clickCount: action.double === true ? 2 : 1, modifiers: mask }
  page.pointer = end
  await send('mouseMoved', at)
  try {
    await send('mousePressed', { ...at, ...click, buttons: held })
    if (action.end) {
      const deadline = Date.now() + 3000
      for (let i = 1; i <= 8; i++) {
        if (Date.now() >= deadline) throw new Error('拖动已超时，请重试')
        await send('mouseMoved', { x: at.x + (end.x - at.x) * i / 8, y: at.y + (end.y - at.y) * i / 8, button, buttons: held, modifiers: mask })
      }
    }
  } finally {
    await send('mouseReleased', { ...end, ...click, buttons: 0 })
  }
}

/**
 * Report the CSS cursor the page wants at one normalized point.
 *
 * A mirrored cursor is most of what "feels native": the arrow turns into a hand
 * over links and an I-beam over text before you click. One element hit-test per
 * hover is cheap, and the client only asks when the pointer actually moves.
 * @param page - attached page.
 * @param action - normalized point.
 * @param view - CSS viewport size.
 * @returns a CSS cursor keyword, or null when the page names none.
 */
export async function cursorAt(page, action, view = { viewportWidth: 1280, viewportHeight: 900 }) {
  const at = pointOf(action, view)
  const value = await page.send('Runtime.evaluate', {
    expression: `(() => {
      const el = document.elementFromPoint(${at.x}, ${at.y})
      if (!el) return ''
      const cursor = getComputedStyle(el).cursor || ''
      return /^[-a-z]+$/.test(cursor) ? cursor : ''
    })()`,
    returnByValue: true,
  }, 3000).then(result => result?.result?.value)
  return typeof value === 'string' && value !== '' ? value : null
}
