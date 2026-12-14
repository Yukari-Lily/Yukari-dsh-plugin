import { randomUUID } from 'node:crypto'
import { appError } from '../../shared/http.js'

// One cast per manager. A slow client only ever reads the latest JPEG. Long
// polls wait outside the tool queue so input can produce the next frame.
export class BrowserView {
  #page
  #timer
  #frame
  #waiters = new Set()
  #fallback = false
  #version = randomUUID()
  #capturedAt = 0
  #sharpTimer

  get version() { return this.#version }

  refuse() {
    if (this.#page) this.reset()
  }

  reset() {
    clearTimeout(this.#timer)
    clearTimeout(this.#sharpTimer)
    if (this.#page && !this.#fallback) this.#page.send('Page.stopScreencast').catch(() => {})
    this.#page = this.#frame = undefined
    this.#version = randomUUID()
    this.#wake()
  }

  /**
   * Keep the cast running but make earlier commands stale.
   *
   * A viewport change leaves the picture valid (the next repaint covers it) and
   * only invalidates input aimed at the old size, so the tab does not blink
   * while the sidebar is being dragged.
   */
  invalidate() {
    this.#version = randomUUID()
    this.#wake()
  }

  #wake() {
    for (const resolve of this.#waiters) resolve()
    this.#waiters.clear()
  }

  event(method, params, sessionId) {
    const page = this.#page
    if (!page || page.sessionId !== sessionId) return
    if ((method === 'Page.frameNavigated' && !params.frame.parentId) || method === 'Page.navigatedWithinDocument') {
      this.reset()
    } else if (method === 'Page.screencastFrame') {
      page.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {})
      // Chrome emits this frame at the viewport's CSS size: instant, but soft
      // on a screen with more device pixels than that. Show it at once so a
      // drag or a scroll follows the pointer, then replace it with a capture
      // at the real device ratio once the page settles.
      this.#frame = { id: randomUUID(), data: params.data }
      this.#scheduleSharp()
      this.#wake()
    }
  }

  /** Note that input changed the page, so the next poll takes a new frame. */
  touch() {
    this.#wake()
  }

  /** Take the sharp frame once the page stops repainting. */
  #scheduleSharp() {
    clearTimeout(this.#sharpTimer)
    this.#sharpTimer = setTimeout(() => { this.#capture().catch(() => undefined) }, 160)
    this.#sharpTimer.unref?.()
  }

  /** Capture the viewport at the page's device pixel ratio. */
  async #capture() {
    const page = this.#page
    if (!page) return
    // A page that keeps repainting would reset this pass over and over; the
    // floor keeps a burst from rasterizing more often than it is worth.
    const wait = this.#capturedAt + 60 - Date.now()
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
    if (this.#page !== page) return
    try {
      const { data } = await page.send('Page.captureScreenshot', { format: 'jpeg', quality: 85 })
      this.#frame = { id: randomUUID(), data }
      this.#capturedAt = Date.now()
      this.#wake()
    } catch {
      // A page mid-navigation can refuse; the previous frame stays on screen.
    }
  }

  /**
   * Start (or keep) the cast for one page.
   *
   * The frame is captured in device pixels: a viewport of w×h at scale 2 comes
   * back as a 2w×2h JPEG, which the tab shows at its CSS size — that is what
   * keeps text crisp on a HiDPI screen instead of upscaling a 1x frame.
   * @param page - attached page to cast.
   * @param view - CSS viewport size and the device pixel ratio it renders at.
   */
  async watch(page, view = {}) {
    const width = Number.isFinite(view.viewportWidth) ? view.viewportWidth : 1280
    const height = Number.isFinite(view.viewportHeight) ? view.viewportHeight : 900
    const scale = Number.isFinite(view.scale) ? view.scale : 1
    const maxWidth = Math.min(4096, Math.round(width * scale))
    const maxHeight = Math.min(4096, Math.round(height * scale))
    if (this.#page !== page) {
      this.reset()
      this.#page = page
      this.#fallback = false
      try {
        await page.send('Page.startScreencast', {
          format: 'jpeg',
          quality: 85,
          maxWidth,
          maxHeight,
        })
      } catch {
        this.#fallback = true
      }
    }
    if (this.#page !== page) return null
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => this.reset(), 5000)
    this.#timer.unref()
    const version = this.version
    if (this.#fallback || !this.#frame) await this.#capture()
    return version
  }

  async next(version, after, signal) {
    if (this.version === version && this.#frame?.id === after && !signal.aborted) {
      if (this.#waiters.size >= 16) throw appError('Too many viewers', null, null, 429)
      await new Promise(resolve => {
        const done = () => {
          clearTimeout(timer)
          this.#waiters.delete(done)
          signal.removeEventListener('abort', done)
          resolve()
        }
        const timer = setTimeout(done, 1000)
        this.#waiters.add(done)
        signal.addEventListener('abort', done, { once: true })
      })
    }
    if (this.version !== version) return { changed: true }
    // Without a cast there are no repaint events, so the poll itself has to
    // take a frame every time it finds the previous one still current.
    if (this.#fallback && this.#frame?.id === after) await this.#capture()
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
    await send('mouseMoved', { ...at, modifiers: mask })
    return send('mousePressed', { ...at, button, buttons: held, clickCount, modifiers: mask })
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
