import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// React detects composition and modern input support at import time.
const bootstrap = new JSDOM('<!doctype html><body>')
globalThis.window = bootstrap.window
globalThis.document = bootstrap.window.document
const { mountPanel } = await import('./ui-dom-harness.mjs')
bootstrap.window.close()

async function sidebar(t, routes = {}, ready = true) {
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
  if (ready) {
    socket.receive({ view: null })
    assert.ok(await waitFor(() => container.textContent.includes('bStart')))
  }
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

test('mouse motion coalesces obsolete samples and keeps the last one before the press', async t => {
  const { socket, actions, window, container, waitFor } = await sidebar(t)
  const state = { active: 'tab', version: 'v1', tabs: [{ id: 'tab', url: 'https://example.com', title: 'sample' }] }
  socket.receive({ view: state })
  socket.receive(new Blob())
  assert.ok(await waitFor(() => actions.some(action => action.type === 'resize')))
  const canvas = container.querySelector('canvas')
  canvas.setPointerCapture = () => {}
  const pointer = (type, x, y, buttons) => {
    const event = new window.MouseEvent(type, {
      bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons,
    })
    Object.assign(event, { isPrimary: true, pointerType: 'mouse', pointerId: 1 })
    canvas.dispatchEvent(event)
  }
  const before = actions.length
  for (let step = 1; step <= 5; step++) pointer('pointermove', 100 + step * 10, 100 + step * 4, 0)
  pointer('pointerdown', 150, 120, 1)
  pointer('pointerup', 150, 120, 0)
  const sent = actions.slice(before)
  const motion = sent.filter(action => action.type === 'hover' || action.type === 'move')
  assert.ok(motion.length <= 3, `expected obsolete hover samples to coalesce, got ${motion.length}`)
  assert.ok(motion.every(action => Number.isFinite(action.age) && action.age >= 0))
  const down = sent.findIndex(action => action.type === 'down')
  const up = sent.findIndex(action => action.type === 'up')
  assert.ok(down > 0 && up > down, 'press and release dispatch promptly without waiting for a backlog')
  assert.equal(sent[down - 1].type, 'hover', 'the pending hover is delivered before the press')
  assert.equal(sent[down - 1].x, sent[down].x)
  assert.equal(sent[down - 1].y, sent[down].y)
})

test('a saturated gesture delivers its final move and wheel before release, including lost capture', async t => {
  const { socket, actions, window, container, waitFor, tick } = await sidebar(t)
  socket.receive({ view: { active: 'a', version: 'v1', tabs: [{ id: 'a', url: 'https://example.org' }] } })
  socket.receive(new Blob())
  assert.ok(await waitFor(() => actions.some(action => action.type === 'resize')))
  const canvas = container.querySelector('canvas')
  canvas.setPointerCapture = () => {}
  const pointer = (type, clientX) => {
    const e = new window.MouseEvent(type, { bubbles: true, clientX, clientY: 50, button: 0, buttons: type === 'pointerup' ? 0 : 1 })
    Object.assign(e, { isPrimary: true, pointerType: 'mouse', pointerId: 1 })
    canvas.dispatchEvent(e)
  }
  for (const end of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    const first = actions.length
    for (const deltaY of [1, 2, 3, 4]) canvas.dispatchEvent(new window.WheelEvent('wheel', { bubbles: true, deltaY }))
    pointer('pointerdown', 10)
    for (const x of [50, 100, 125, 150]) pointer('pointermove', x)
    pointer(end, 150)
    pointer('lostpointercapture', 150)
    await tick()
    const sent = actions.slice(first)
    assert.deepEqual(sent.map(a => a.type), ['wheel', 'wheel', 'wheel', 'down', 'move', 'move', 'move', 'up'])
    assert.equal(sent[2].deltaY, 7)
    assert.equal(sent.at(-2).x, (150 - 5) / 343)
    assert.equal(sent.at(-2).buttons, 1)
  }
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

test('desktop handoff hides page input immediately and reconnects without a frame', async t => {
  const { container, actions, socket, waitFor, currentSocket, tick } = await sidebar(t)
  const state = { headed: true, active: 'tab', version: 'v1', tabs: [{ id: 'tab', url: 'https://example.org' }] }
  socket.receive({ view: state })
  socket.receive(new Blob())
  const find = key => container.querySelector('[aria-label="' + key + '"]')
  assert.ok(await waitFor(() => find('bWindow')))
  find('bWindow').click()
  assert.ok(await waitFor(() => actions.some(a => a.type === 'window' && a.version === 'v1')))
  socket.receive({ view: { manual: true, version: 'window' } })
  assert.ok(await waitFor(() => container.textContent.includes('bResume')))
  assert.equal(container.querySelector('canvas').hidden, true)
  assert.equal(container.querySelector('textarea'), null)
  assert.equal(container.querySelector('input[name=address]'), null)
  socket.close()
  assert.ok(await waitFor(() => currentSocket() !== socket))
  currentSocket().receive({ view: { manual: true, version: 'reconnected' } })
  await tick()
  container.querySelector('.yk-castEmpty button').click()
  assert.ok(await waitFor(() => actions.some(a => a.type === 'resume' && a.version === 'reconnected')))
  currentSocket().receive({ view: { ...state, headed: false, version: 'v2' } })
  currentSocket().receive(new Blob())
  assert.ok(await waitFor(() => container.querySelector('textarea')))
  assert.equal(find('bWindow'), null)
  assert.equal(container.querySelector('canvas').hidden, false)
})

test('unsaved edits stay by default and each leave decision belongs to its own prompt', async t => {
  const { socket, container, actions, window, waitFor } = await sidebar(t)
  const view = { active: 'a', version: 'v1', tabs: [{ id: 'a', url: 'https://example.org/' }] }
  socket.receive({ view: { ...view, leaveId: 'first' } })
  socket.receive(new Blob())
  const dialog = () => container.querySelector('[role=alertdialog]')
  assert.ok(await waitFor(dialog))
  assert.equal(window.document.activeElement.textContent, 'bStay')
  dialog().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  socket.receive({ view })
  assert.ok(await waitFor(() => !dialog()))
  socket.receive({ view: { ...view, leaveId: 'second' } })
  assert.ok(await waitFor(dialog))
  dialog().querySelector('button:last-child').click()
  assert.deepEqual(actions.filter(a => a.type === 'leave').map(a => [a.id, a.accept]), [['first', false], ['second', true]])
})

test('an address submitted during startup waits for the actual tab and navigates once', async t => {
  const { socket, actions, window, container, tick, waitFor } = await sidebar(t, {}, false)
  const field = container.querySelector('input[name=address]')
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(field, 'example.org')
  field.dispatchEvent(new window.InputEvent('input', { bubbles: true }))
  await tick()
  field.form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
  await tick()
  assert.equal(actions.length, 0)
  const view = { active: 'tab', version: 'initial', tabs: [{ id: 'tab', url: 'https://example.net' }] }
  socket.receive({ view })
  socket.receive(new Blob())
  assert.ok(await waitFor(() => actions.some(action => action.type === 'open')))
  socket.receive({ view })
  await tick()
  assert.deepEqual(actions.filter(a => ['open', 'start'].includes(a.type)), [
    { type: 'open', version: 'initial', expectedTargetId: 'tab', url: 'https://example.org/' },
  ])
  assert.equal(container.querySelector('[aria-label="bNew"]').disabled, false)
  assert.equal(container.querySelector('[aria-label="bReload"]').disabled, false)
})

test('a server display reports its real mode without offering an unreachable window', async t => {
  const { container, actions, socket, waitFor } = await sidebar(t)
  const view = { displayMode: 'virtual', headed: false, active: 'a', version: 'a', tabs: [{ id: 'a', url: 'https://example.org/' }] }
  socket.receive({ view })
  socket.receive(new Blob())
  assert.ok(await waitFor(() => container.querySelector('textarea')))
  container.querySelector('[aria-label="bMore"]').click()
  assert.ok(await waitFor(() => container.textContent.includes('bVirtual')))
  assert.equal(container.querySelector('[aria-label="bWindow"]'), null)
  assert.doesNotMatch(container.textContent, /bWindowShort|bHeadless/)
  assert.match(container.textContent, /bRtcOff/)
  assert.equal(actions.some(a => a.type === 'window'), false)
})

test('live tab switch updates the tab bar immediately while keeping input gated until pixels arrive', async t => {
  const { window, container, actions, socket, waitFor, tick } = await sidebar(t)
  const tabs = [
    { id: 'a', url: 'https://a.test/', title: 'Tab A' },
    { id: 'b', url: 'https://b.test/', title: 'Tab B' },
  ]
  socket.receive({ view: { active: 'a', version: 'v1', tabs } })
  socket.receive(new Blob())
  assert.ok(await waitFor(() => container.querySelector('[aria-current=true]')?.textContent === 'Tab A'))

  socket.receive({ view: { active: 'b', version: 'v2', tabs } })
  assert.ok(await waitFor(() => container.querySelector('[aria-current=true]')?.textContent === 'Tab B'))
  assert.equal(container.querySelector('input[name=address]').value, 'https://b.test/')
  assert.equal(container.querySelector('canvas').hidden, false)
  // Clicks on the canvas must not dispatch against the unpainted tab version.
  const downBefore = actions.filter(a => a.type === 'down').length
  container.querySelector('canvas').dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 50, clientY: 50 }))
  await tick()
  assert.equal(actions.filter(a => a.type === 'down').length, downBefore)

  // Clicking another tab works without waiting for a prior frame.
  container.querySelectorAll('.yk-castTab button:first-child')[0].click()
  assert.ok(await waitFor(() => actions.some(a => a.type === 'select' && a.id === 'a')))

  // Middle-click closes a tab and Ctrl+X dispatches cut once painted.
  container.querySelectorAll('.yk-castTab')[1].dispatchEvent(new window.MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))
  assert.ok(await waitFor(() => actions.some(a => a.type === 'close' && a.id === 'b')))
  socket.receive(new Blob())
  await waitFor(() => container.querySelector('textarea'))
  container.querySelector('textarea').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'x', ctrlKey: true, bubbles: true, cancelable: true }))
  assert.ok(await waitFor(() => actions.some(a => a.type === 'cut')))
})
