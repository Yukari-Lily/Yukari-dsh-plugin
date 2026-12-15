import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// React detects composition and modern input support at import time.
const bootstrap = new JSDOM('<!doctype html><body>')
globalThis.window = bootstrap.window
globalThis.document = bootstrap.window.document
const { mountPanel } = await import('./ui-dom-harness.mjs')
bootstrap.window.close()

test('the real sidebar aligns its controls, composition, wheel and touch with the displayed frame', async t => {
  let socket, visible = true, drawn = 0, acknowledgements = 0
  const actions = []
  const registry = { register: () => () => {} }
  const panel = mountPanel({}, { services: { sidebarRightTabs: registry } })
  const { window, container, waitFor, tick } = panel
  const set = (key, value) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original)
      else delete globalThis[key]
    })
  }
  set('location', window.location)
  set('WebSocket', class {
    constructor(url) {
      this.url = url.href
      this.readyState = 1
      socket = this
      queueMicrotask(() => this.onopen())
    }
    send(text) {
      const { painted, id, action } = JSON.parse(text)
      if (painted) { acknowledgements++; return }
      actions.push(action)
      queueMicrotask(() => this.receive({ id, ok: true, cursor: 'pointer' }))
    }
    receive(value) { this.onmessage({ data: value instanceof Blob ? value : JSON.stringify(value) }) }
    close() { this.readyState = 3; this.onclose() }
  })
  set('createImageBitmap', async () => ({ width: 617, height: 742, close() {} }))
  const box = { width: 343, height: 412, left: 5, top: 10 }
  window.devicePixelRatio = 1.8
  window.HTMLElement.prototype.getBoundingClientRect = () => box
  window.HTMLCanvasElement.prototype.getContext = () => ({ transferFromImageBitmap() { drawn++ } })
  const render = () => panel.renderSlot('yukari-dsh-plugin/browser', { useTabInfo: () => ({ tab: { visible } }) })
  t.after(panel.close)
  await render()
  assert.ok(await waitFor(() => socket))
  assert.equal(socket.url, 'ws://127.0.0.1/browser/api/live')
  socket.receive({ view: null })
  assert.ok(await waitFor(() => container.textContent.includes('bStart')))
  assert.equal(actions.length, 0)
  const state = { active: 'tab', version: 'v1', tabs: [{ id: 'tab', url: 'https://example.com', title: 'sample' }] }
  socket.receive({ view: state })
  socket.receive(new Blob())
  const has = type => actions.some(a => a.type === type)
  assert.ok(await waitFor(() => has('resize')))
  assert.deepEqual(actions[0], { type: 'resize', version: 'v1', width: 343, height: 412, dpr: 1.8, zoom: 1, desktop: false })
  assert.equal(acknowledgements, 1)
  const canvas = container.querySelector('canvas')
  const input = container.querySelector('textarea')
  assert.deepEqual([canvas.width, canvas.height], [617, 742])
  assert.equal(container.querySelectorAll('.yk-castTabs').length, 0)
  const pointer = (type, y) => {
    const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: 176.5, clientY: y })
    Object.assign(event, { isPrimary: true, pointerType: 'touch', pointerId: 1 })
    canvas.dispatchEvent(event)
  }
  canvas.setPointerCapture = () => {}
  pointer('pointerdown', 216)
  pointer('pointermove', 166)
  pointer('pointerup', 166)
  assert.deepEqual(actions.at(-1), { type: 'wheel', version: 'v1', x: 0.5, y: 156 / 412, deltaX: 0, deltaY: 50 })
  assert.equal(has('down') || has('click'), false)
  pointer('pointerdown', 216)
  pointer('pointerup', 216)
  assert.equal(actions.at(-1).type, 'click')
  input.value = '组合'
  input.dispatchEvent(new window.InputEvent('input', { bubbles: true, isComposing: true }))
  assert.equal(has('text'), false)
  input.dispatchEvent(new window.CompositionEvent('compositionend', { bubbles: true, data: '组合' }))
  const paste = new window.Event('paste', { bubbles: true, cancelable: true })
  paste.clipboardData = { getData: () => '粘贴' }
  input.dispatchEvent(paste)
  assert.deepEqual(actions.filter(a => a.type === 'text').map(a => a.text), ['组合', '粘贴'])
  const wheel = deltaY => canvas.dispatchEvent(new window.WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true }))
  assert.equal(wheel(12), false, 'wheel scrolling never moves the chat')
  wheel(14)
  wheel(19)
  await tick()
  assert.deepEqual(actions.filter(a => a.type === 'wheel').map(a => a.deltaY), [50, 12, 33])
  socket.receive({ view: { ...state, version: 'v2' } })
  socket.receive(new Blob())
  assert.ok(await waitFor(() => drawn === 2))
  await tick()
  assert.equal(input === container.querySelector('textarea'), true, 'resize keeps the IME target mounted')
  assert.equal(actions.filter(a => a.type === 'resize').length, 1)
  visible = false
  await render()
  assert.equal(socket.readyState, 3)
})
