import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// React detects composition and modern input support at import time.
const bootstrap = new JSDOM('<!doctype html><body>')
globalThis.window = bootstrap.window
globalThis.document = bootstrap.window.document
const { mountPanel } = await import('./ui-dom-harness.mjs')
bootstrap.window.close()

async function sidebar(t, routes = {}) {
  let socket, visible = true, drawn = 0, acknowledgements = 0
  const actions = []
  const registry = { register: () => () => {} }
  const panel = mountPanel(routes, { services: { sidebarRightTabs: registry } })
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
  return { ...panel, socket, currentSocket: () => socket, actions, render, hide: () => { visible = false },
    drawn: () => drawn, acknowledgements: () => acknowledgements }
}

test('address bar only sends a Google query on submit and preserves navigation targets', async t => {
  const { socket, actions, window, container, tick, waitFor } = await sidebar(t)
  const field = container.querySelector('input[name=address]')
  const submit = async (text, type = 'open') => {
    const count = actions.length
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(field, text)
    field.dispatchEvent(new window.InputEvent('input', { bubbles: true }))
    await tick()
    assert.equal(actions.length, count, 'editing does not send a URL or a search')
    field.form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
    await tick()
    if (!text.trim()) return assert.equal(actions.length, count)
    assert.equal(actions.length, count + 1)
    assert.equal(actions.at(-1).type, type)
    return actions.at(-1).url
  }
  const search = async (text, type) => {
    const url = new URL(await submit(text, type))
    assert.equal(url.origin + url.pathname, 'https://www.google.com/search')
    assert.deepEqual([...url.searchParams], [['q', text.trim()]])
    assert.equal(url.hash, '')
  }
  await submit('   ')
  await search('  中文 C++ & # ?  ', 'start')
  socket.receive({ view: { active: 'a', version: 'v1', tabs: [{ id: 'a', url: 'about:blank' }] } })
  socket.receive(new Blob())
  assert.ok(await waitFor(() => actions.some(a => a.type === 'resize')))
  for (const text of ['google', '北京天气', '123', '1.2', 'v0.9.7', 'site:example.com', 'hello world.com', 'a@b.com']) await search(text)
  for (const [value, url] of [
    ['example.com', 'https://example.com/'],
    ['example.net:8443/a?b=1#top', 'https://example.net:8443/a?b=1#top'],
    ['例子.测试/首页', new URL('https://例子.测试/首页').href],
    ['//example.com/a', 'https://example.com/a'],
    ['localhost:443', 'http://localhost:443/'],
    ['localhost:31783', 'http://localhost:31783/'],
    ['127.0.0.1/test', 'http://127.0.0.1/test'],
    ['[::1]:3000/foo', 'http://[::1]:3000/foo'],
    ['8.8.8.8', 'https://8.8.8.8/'],
  ]) assert.equal(await submit(value), url)
  for (const url of ['https://example.com/a?q=a+b', 'http://internal', 'about:blank', 'file:///test', 'data:text/plain,hi', 'javascript:void(0)']) {
    assert.equal(await submit(url), url, 'explicit protocols stay subject to host checks')
  }
})

test('the real sidebar aligns its controls, composition, wheel and touch with the displayed frame', async t => {
  const { socket, actions, window, container, waitFor, tick, render, hide, drawn, acknowledgements } = await sidebar(t)
  const state = { active: 'tab', version: 'v1', tabs: [{ id: 'tab', url: 'https://example.com', title: 'sample' }] }
  socket.receive({ view: state })
  socket.receive(new Blob())
  const has = type => actions.some(a => a.type === type)
  assert.ok(await waitFor(() => has('resize')))
  assert.deepEqual(actions[0], { type: 'resize', version: 'v1', width: 343, height: 412, dpr: 1.8, zoom: 1, desktop: false, dark: false })
  assert.equal(acknowledgements(), 1)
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
  const oversize = new window.Event('paste', { bubbles: true, cancelable: true })
  oversize.clipboardData = { getData: () => '粘'.repeat(16385) }
  input.dispatchEvent(oversize)
  assert.ok(await waitFor(() => container.textContent.includes('bTextTooLong')))
  assert.equal(actions.filter(a => a.type === 'text').length, 2, 'no partial paste')
  await tick()
  const wheel = deltaY => canvas.dispatchEvent(new window.WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true }))
  assert.equal(wheel(12), false, 'wheel scrolling never moves the chat')
  wheel(14)
  wheel(19)
  wheel(21)
  assert.deepEqual(actions.filter(a => a.type === 'wheel').map(a => a.deltaY), [50, 12, 14], 'two requests can be pending')
  await tick()
  assert.deepEqual(actions.filter(a => a.type === 'wheel').map(a => a.deltaY), [50, 12, 14, 40])
  socket.receive({ view: { ...state, version: 'v2' } })
  socket.receive(new Blob())
  assert.ok(await waitFor(() => drawn() === 2))
  await tick()
  assert.equal(input === container.querySelector('textarea'), true, 'resize keeps the IME target mounted')
  assert.equal(actions.filter(a => a.type === 'resize').length, 1)
  window.document.body.setAttribute('data-ds-dark-theme', '')
  assert.ok(await waitFor(() => actions.at(-1).type === 'resize' && actions.at(-1).dark === true),
    'a host theme change reaches the current document without a sidebar resize')
  hide()
  await render()
  assert.equal(socket.readyState, 3)
})

test('reconnect keeps HTTP input ordered until the first live frame and ignores the old channel', async t => {
  const http = []
  const state = { active: 'tab', version: 'v1', tabs: [{ id: 'tab', url: 'https://example.com', title: 'sample' }] }
  let polling, complete, finish
  const panel = await sidebar(t, {
    '/browser/api/view': (_url, init) => {
      polling = init.signal
      return new Promise(resolve => { finish = resolve })
    },
    '/browser/api/control': (_url, init) => {
      http.push(JSON.parse(init.body))
      return new Promise(resolve => { complete = resolve })
    },
  })
  const { window, container, socket, currentSocket, waitFor, actions, tick, drawn } = panel
  socket.receive({ view: state })
  socket.receive(new Blob())
  assert.ok(await waitFor(() => actions.some(a => a.type === 'resize')))
  const paste = text => {
    const event = new window.Event('paste', { bubbles: true, cancelable: true })
    event.clipboardData = { getData: () => text }
    container.querySelector('textarea').dispatchEvent(event)
  }
  socket.close()
  assert.ok(await waitFor(() => polling && currentSocket() !== socket))
  const fresh = currentSocket()
  fresh.receive({ view: state })
  assert.equal(polling.aborted, false)
  paste('first')
  assert.equal(http[0].text, 'first')
  fresh.receive(new Blob())
  assert.ok(await waitFor(() => drawn() === 2))
  assert.equal(polling.aborted, true)
  paste('next')
  await tick()
  assert.deepEqual(actions.filter(a => a.type === 'text'), [])
  complete({ ok: true })
  assert.ok(await waitFor(() => actions.some(a => a.text === 'next')))
  finish({ view: null })
  socket.receive({ view: null })
  await tick()
  assert.equal(http.length, 1)
  assert.deepEqual(actions.filter(a => a.type === 'text').map(a => a.text), ['next'])
  assert.ok(container.querySelector('textarea'))
})
