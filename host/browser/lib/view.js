import { randomUUID } from 'node:crypto'
import { appError } from '../../shared/http.js'

// One compositor stream per active tab. A slow viewer reads only the newest
// frame. Waiting and encoding never use the tool or input queues.
export class BrowserView {
  #page
  #timer
  #frame
  #waiters = new Set()
  #fallback = false
  #version = randomUUID()
  #beforeResize
  #mismatches = 0

  get version() { return this.#version }

  accepts(page, version) {
    return this.#page === page && this.#version === version
  }

  refuse() {
    if (this.#page) this.reset()
  }

  reset() {
    clearTimeout(this.#timer)
    if (this.#page && !this.#fallback) this.#page.send('Page.stopScreencast').catch(() => {})
    this.#page = undefined
    this.invalidate()
  }

  /** Keep casting, but never pair a pre-resize image with new coordinates. */
  invalidate() {
    this.#beforeResize = this.#page ? this.#version : undefined
    this.#mismatches = 0
    this.#frame = undefined
    this.#version = randomUUID()
    this.touch()
  }

  /** Non-positional commands remain valid over one resize of this document. */
  current(version) {
    return version && version === this.#beforeResize ? this.#version : version
  }

  touch() {
    for (const done of this.#waiters) done()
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
      if (this.#fallback || page.resizing) return
      // An already-encoded frame may arrive after a resize or a tool screenshot.
      if (page.surface) {
        const header = Buffer.from(params.data.slice(0, 32), 'base64')
        if (header.length < 24 || header.readUInt32BE(16) !== page.surface.width ||
          header.readUInt32BE(20) !== page.surface.height) {
          // Some runtimes ignore visible-size overrides. Do not leave the
          // sidebar frozen on a single still when the stream never matches.
          if (++this.#mismatches >= 4) {
            this.#fallback = true
            page.send('Page.stopScreencast').catch(() => {})
            this.touch()
          }
          return
        }
        this.#mismatches = 0
      }
      this.#publish(params.data)
    }
  }

  #publish(data) {
    if (!data || this.#frame?.data === data) return
    this.#frame = { id: randomUUID(), data }
    this.touch()
  }

  async #capture() {
    const version = this.version
    const frame = this.#frame
    try {
      const { data } = await this.#page.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true })
      if (this.version === version && this.#frame === frame) this.#publish(data)
    } catch { /* navigation can interrupt a still */ }
  }

  async watch(page) {
    if (this.#page !== page || (page.legacySurface && !this.#fallback)) {
      this.reset()
      this.#page = page
      this.#fallback = !!page.legacySurface
      if (!this.#fallback) {
        try {
          await page.send('Page.startScreencast', { format: 'png', maxWidth: 4096, maxHeight: 4096 })
        } catch {
          if (this.#page === page) this.#fallback = true
        }
      }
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
        const timer = setTimeout(done, this.#fallback ? 100 : !this.#frame ? 250 : 1000)
        this.#waiters.add(done)
        signal.addEventListener('abort', done, { once: true })
      })
      // Only request a still if the compositor hasn't delivered a first frame.
      // Chrome temporarily modifies device metrics while taking a screenshot.
      // Finish that transaction before advertising a new click/resize target.
      if (!signal.aborted && this.version === version && (this.#fallback || !this.#frame)) {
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
  const send = (type, params) => page.send('Input.dispatchMouseEvent', { type, ...params })
  const at = pointOf(action, view)
  const mask = modifiers(action)
  const button = action.button === 'right' ? 'right' : action.button === 'middle' ? 'middle' : 'left'
  const held = action.buttons === undefined ? (button === 'left' ? 1 : button === 'right' ? 2 : 4) : action.buttons
  if (action.type === 'hover') return send('mouseMoved', { ...at, modifiers: mask })
  if (action.type === 'move') return send('mouseMoved', { ...at, button: held ? button : 'none', buttons: held, modifiers: mask })
  if (action.type === 'wheel') {
    const { deltaX, deltaY } = action
    if (![deltaX, deltaY].every(n => Number.isFinite(n) && Math.abs(n) <= 10000)) throw new Error('Invalid wheel delta')
    return send('mouseWheel', { ...at, deltaX, deltaY, modifiers: mask })
  }
  if (action.type === 'down') {
    const clickCount = Number.isInteger(action.clickCount) && action.clickCount > 0 ? Math.min(3, action.clickCount) : 1
    // CDP preserves message order. Submit both events without a round trip
    // between positioning the mouse and pressing the button.
    return Promise.all([
      send('mouseMoved', { ...at, modifiers: mask }),
      send('mousePressed', { ...at, button, buttons: held, clickCount, modifiers: mask }),
    ])
  }
  if (action.type === 'up') {
    const clickCount = Number.isInteger(action.clickCount) && action.clickCount > 0 ? Math.min(3, action.clickCount) : 1
    return send('mouseReleased', { ...at, button, buttons: 0, clickCount, modifiers: mask })
  }
  const end = action.end ? pointOf(action.end, view) : at
  const click = { button, clickCount: action.double === true ? 2 : 1, modifiers: mask }
  await send('mouseMoved', at)
  await send('mousePressed', { ...at, ...click, buttons: 1 })
  try {
    if (action.end) {
      for (let i = 1; i <= 8; i++) {
        await send('mouseMoved', { x: at.x + (end.x - at.x) * i / 8, y: at.y + (end.y - at.y) * i / 8, button, buttons: 1, modifiers: mask })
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
  }).then(result => result?.result?.value)
  return typeof value === 'string' && value !== '' ? value : null
}
