import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { WebSocket } from 'ws'
import { BrowserManager } from '../host/browser/lib/browser.js'
import { registerLive } from '../host/browser/lib/live.js'
import { BrowserView } from '../host/browser/lib/view.js'

/** Exercise real upgrades, including the DSH owner boundary and cancellation. */
async function fixture(t, browser) {
  let route, dispose
  const lifetime = new AbortController()
  let kind = 'owner'
  registerLive({
    webServer: { registerUpgrade(r) { route = r; return () => { route = null } } },
    effect(fn) { dispose = fn() },
  }, '/browser/api/live', browser)
  const http = createServer()
  http.on('upgrade', (req, socket, head) => route.handler(req, socket, head, { principal: { kind }, signal: lifetime.signal }))
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(() => { dispose(); http.close() })
  const host = '127.0.0.1:' + http.address().port
  const connect = (principal = 'owner', origin = 'http://' + host) => {
    kind = principal
    const ws = new WebSocket('ws://' + host + route.path, { origin })
    return ws
  }
  return { connect, lifetime }
}

test('the live socket requires an owner and matching browser origin', async t => {
  const { connect } = await fixture(t, { view() { assert.fail('must not expose the view') } })
  await assert.rejects(once(connect('guest'), 'open'), /403/)
  await assert.rejects(once(connect('owner', 'https://not-the-host.invalid'), 'open'), /403/)
})

test('slow decoders bound the frame backlog while commands and cursor feedback keep flowing', { timeout: 5000 }, async t => {
  let reads = 0
  const { connect, lifetime } = await fixture(t, {
    async view(after) {
      assert.equal(after, reads ? String(reads) : undefined)
      return { version: 'A', frame: { id: String(++reads), data: Buffer.from([reads]).toString('base64') } }
    },
    async control(action) {
      if (action.version !== 'A') throw Object.assign(new Error('stale'), { status: 409 })
      if (action.type === 'hover') return { cursor: 'pointer' }
      if (action.type === 'copy') return 'selected'
    },
  })
  const ws = connect()
  const packets = []
  ws.on('message', (data, binary) => packets.push(binary ? data[0] : JSON.parse(data)))
  const wait = async n => { while (packets.length < n) await delay(4) }
  await wait(3)
  assert.deepEqual(packets, [{ view: { version: 'A' } }, 1, 2])
  const send = (id, type, version = 'A') => ws.send(JSON.stringify({ id, action: { type, version } }))
  send(1, 'hover')
  send(2, 'copy')
  send(3, 'key', 'expired')
  await wait(6)
  assert.equal(reads, 2)
  assert.equal(packets.find(p => p.id === 1).cursor, 'pointer')
  assert.equal(packets.find(p => p.id === 2).selection, 'selected')
  assert.equal(packets.find(p => p.id === 3).status, 409)
  ws.send(JSON.stringify({ painted: true }))
  await wait(7)
  assert.equal(packets.at(-1), 3)
  const closed = once(ws, 'close')
  lifetime.abort()
  await closed
})

test('a resized view rejects late compositor frames and preserves same-document gestures', async () => {
  const cast = new BrowserView()
  const page = { sessionId: 's', async send() {}, surface: { width: 800, height: 500 } }
  const signal = new AbortController().signal
  const old = await cast.watch(page)
  const emit = width => {
    const header = Buffer.alloc(24)
    header.writeUInt32BE(width, 16)
    header.writeUInt32BE(500, 20)
    cast.event('Page.screencastFrame', { sessionId: 2, data: header.toString('base64') }, 's')
  }
  emit(800)
  const frame = (await cast.next(old, undefined, signal)).frame
  const waiting = cast.next(old, frame.id, signal)
  cast.invalidate()
  assert.deepEqual(await waiting, { changed: true })
  assert.equal(cast.accepts(page, old), false)
  assert.equal(cast.current(old), cast.version, 'shortcuts can cross a same-page resize')
  emit(800)
  emit(500)
  const next = await cast.next(cast.version, undefined, signal)
  assert.equal(next.frame.data, frame.data)
  cast.event('Page.navigatedWithinDocument', {}, 's')
  assert.equal(cast.accepts(page, next.version), true)
  cast.event('Page.frameNavigated', { frame: {} }, 's')
  assert.equal(cast.accepts(page, next.version), false)
  assert.notEqual(cast.current(old), cast.version, 'the old shortcut must never cross navigation')
})

test('late frames cannot move the page backwards but a fresh reverse scroll still paints', async t => {
  const cast = new BrowserView()
  t.after(() => cast.reset())
  let acks = 0
  const page = { sessionId: 's', async send(method) { if (method === 'Page.screencastFrameAck') acks++ } }
  const version = await cast.watch(page)
  const emit = (timestamp, y) => cast.event('Page.screencastFrame', {
    sessionId: 1, data: String(y), metadata: { timestamp, scrollOffsetY: y },
  }, 's')
  const signal = new AbortController().signal
  emit(300.040, 90)
  emit(300.024, 45)
  assert.equal((await cast.next(version, undefined, signal)).frame.data, '90')
  emit(300.056, 30)
  assert.equal((await cast.next(version, undefined, signal)).frame.data, '30')
  assert.equal(acks, 3)
})

test('motion preserves device pixels, ignores late frames and restores a lossless still', async t => {
  const cast = new BrowserView()
  t.after(() => cast.reset())
  const calls = []
  const page = { sessionId: 's', surface: { width: 1200, height: 800 },
    async send(method, params) { calls.push({ method, params }) } }
  const signal = AbortSignal.timeout(2000)
  const version = await cast.watch(page)
  const emit = data => cast.event('Page.screencastFrame', { sessionId: 1, data: data.toString('base64') }, 's')
  const formats = () => calls.filter(c => c.method === 'Page.startScreencast').map(c => c.params.format)
  const png = Buffer.alloc(24)
  png.writeUInt32BE(1200, 16)
  png.writeUInt32BE(800, 20)
  emit(png)
  cast.motion()
  assert.deepEqual(formats(), ['png'], 'a small text frame remains lossless')
  const busy = Buffer.concat([png, Buffer.alloc(100000)])
  emit(busy)
  cast.motion()
  cast.motion()
  assert.deepEqual(formats(), ['png', 'jpeg'])
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xc0, 0, 17, 8, 3, 32, 4, 176])
  emit(jpeg)
  const wrongSize = Buffer.from(jpeg)
  wrongSize.writeUInt16BE(480, 15)
  emit(wrongSize)
  emit(png)
  const read = () => cast.next(version, undefined, signal)
  assert.equal((await read()).frame.data, jpeg.toString('base64'))
  await delay(240)
  assert.deepEqual(formats(), ['png', 'jpeg', 'png'])
  emit(png)
  emit(jpeg)
  assert.equal((await read()).frame.data, png.toString('base64'))
  assert.ok(cast.accepts(page, version), 'a format change is not a new input target')
  assert.equal(calls.filter(c => c.method === 'Page.screencastFrameAck').length, 7)
  assert.equal(calls.some(c => c.method === 'Page.captureScreenshot'), false)
  emit(busy)
  cast.motion()
  cast.reset()
  await delay(200)
  assert.equal(formats().at(-1), 'jpeg', 'an idle timer never restarts the previous page')
})

test('scaled thumb dragging has a single scroll owner and leaves edge clicks alone', async t => {
  const cast = new BrowserView()
  t.after(() => cast.reset())
  const calls = []
  const page = {
    sessionId: 's', surfaceScale: 2, scrollbarCSS: 'active',
    async send(method, params) {
      calls.push({ method, params })
      if (method === 'Page.getLayoutMetrics') return {
        cssLayoutViewport: { clientWidth: 395, clientHeight: 500, pageX: 0, pageY: 120 },
        cssContentSize: { width: 395, height: 2500 },
      }
    },
  }
  const version = await cast.watch(page)
  const view = { viewportWidth: 400, viewportHeight: 500 }
  const point = (type, x, y) => cast.pointer(page, { type, version, x: x / 400, y: y / 500 }, view)
  const types = () => calls.filter(c => c.method === 'Input.dispatchMouseEvent').map(c => c.params.type)
  await point('down', 398, 40)
  await point('move', 398, 68)
  await point('move', 396, 97)
  await point('up', 395, 97)
  assert.deepEqual(types(), [], 'a simultaneous native drag would fight the absolute scroll position')
  const targets = calls.filter(c => c.method === 'Runtime.evaluate').map(c => Number(/top: (\d+)/.exec(c.params.expression)[1]))
  assert.deepEqual(targets, [260, 405])
  await point('down', 389, 70)
  await point('up', 389, 70)
  await point('down', 399, 420)
  await point('up', 399, 420)
  assert.deepEqual(types(), ['mouseMoved', 'mousePressed', 'mouseReleased', 'mouseMoved', 'mousePressed', 'mouseReleased'])
})

test('runtimes without JPEG support continue streaming in PNG', async t => {
  const cast = new BrowserView()
  t.after(() => cast.reset())
  const formats = []
  const page = { sessionId: 's', async send(method, params) {
    if (method !== 'Page.startScreencast') return
    formats.push(params.format)
    if (params.format === 'jpeg') throw new Error('unsupported')
  } }
  const version = await cast.watch(page)
  const send = data => cast.event('Page.screencastFrame', { sessionId: 2, data }, 's')
  send('A'.repeat(145000))
  cast.motion(false)
  await delay(5)
  send('B'.repeat(145000))
  cast.motion()
  assert.deepEqual(formats, ['png', 'jpeg', 'png'])
  const state = await cast.next(version, undefined, new AbortController().signal)
  assert.equal(state.fallback, false)
  assert.ok(state.frame.data.startsWith('B'))
})

const real = { skip: !process.env.YUKARI_TEST_CHROME, timeout: 30000 }

function liveBrowser(t) {
  const browser = new BrowserManager({
    executablePath: process.env.YUKARI_TEST_CHROME, viewportWidth: 1280, viewportHeight: 900,
    startTimeoutMs: 10000, navigationTimeoutMs: 5000, allowLocalUrls: true, settleMs: 0,
  })
  t.after(() => browser.dispose())
  const signal = AbortSignal.timeout(20000)
  const read = async (after, predicate = () => true) => {
    while (!signal.aborted) {
      const view = await browser.view(after, signal)
      if (view?.frame && predicate(view)) return view
      await delay(10)
    }
    assert.fail('timed out waiting for a matching frame')
  }
  return { browser, read }
}

test('real Chromium keeps fractional-density frames, page coordinates and agent actions aligned', real, async t => {
  const { browser, read } = liveBrowser(t)
  assert.equal(await browser.view(undefined, new AbortController().signal), null, 'opening a viewer alone never starts a browser')
  const html = '<!doctype html><meta charset="utf-8"><style>body{height:3000px}#q{position:fixed;top:300px;left:250px;width:55px;height:38px}</style>' +
    '<input id=q><button onclick="q.value+=1">add</button><script>window.onpointerdown=e=>window.last=[e.clientX,e.clientY]</script>'
  await browser.control({ type: 'start', url: 'data:text/html,' + encodeURIComponent(html) })
  const first = await read()
  await browser.control({ type: 'resize', version: first.version, width: 343, height: 412, dpr: 1.8, zoom: 1 })
  const state = await read(first.frame.id, v => v.version !== first.version)
  const size = ({ frame }) => {
    const data = Buffer.from(frame.data, 'base64')
    assert.equal(data.readUInt32BE(0), 0x89504e47)
    assert.deepEqual([data.readUInt32BE(16), data.readUInt32BE(20)], [617, 742])
  }
  size(state)
  const send = (type, args = {}) => browser.control({ type, version: state.version, ...args })
  const point = { x: 275 / 343, y: 320 / 412 }
  await assert.rejects(browser.control({ type: 'down', ...point, version: first.version }), { status: 409 })
  await send('down', point)
  await send('up', point)
  await send('key', { key: 'A', text: 'A', shift: true })
  await send('text', { text: '中文' })
  assert.deepEqual(await browser.evaluate('[innerWidth,innerHeight,...last,q.value]'), [343, 412, 275, 320, 'A中文'])
  size(await read(state.frame.id))
  await browser.click({ selector: 'button' })
  assert.equal(await browser.evaluate('q.value'), 'A中文1')
  const shot = await browser.screenshot({ scale: 2 })
  assert.deepEqual([shot.width, shot.height], [686, 824])
  await send('wheel', { x: 0.5, y: 0.5, deltaX: 0, deltaY: 150 })
  for (let i = 0; i < 40 && await browser.evaluate('scrollY') === 0; i++) await delay(25)
  assert.ok(await browser.evaluate('scrollY') > 0)
  await send('click', point)
  assert.deepEqual(await browser.evaluate('last'), [275, 320])
  size(await read())
  await browser.evaluate("history.pushState({}, '', '#next')")
  const history = await read(undefined, v => v.canBack)
  assert.equal(history.version, state.version, 'same-document history preserves keyboard focus')
  await send('back')
  await read(undefined, v => v.canForward)
  await send('new')
  const fresh = await read(undefined, v => v.active !== state.active)
  assert.equal(fresh.tabs.length, 2)
  await browser.control({ type: 'close', version: fresh.version })
  const original = await read(undefined, v => v.active === state.active)
  size(original)
  await browser.evaluate("window.open('about:blank', '_blank'); true")
  const popup = await read(undefined, v => v.active !== state.active)
  assert.equal(popup.tabs.length, 2, 'opening a new window from a page follows the new target')
  await browser.control({ type: 'close', version: popup.version })
  await read(undefined, v => v.active === state.active)
})

test('Chromium draws draggable sidebar scrollbars on both axes and restores them after navigation', real, async t => {
  const { browser, read } = liveBrowser(t)
  const html = '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'">' +
    '<textarea rows="5" cols="20">' + 'hello world\n'.repeat(24) + '</textarea>' +
    '<table width="1150" height="1500" bgcolor="orange"><tr><td>scroll</td></tr></table>'
  const url = 'data:text/html,' + encodeURIComponent(html)
  await browser.open(url)
  const first = await read()
  const size = { width: 343, height: 481, dpr: 1.8, zoom: 1 }
  await browser.control({ type: 'resize', version: first.version, ...size, dark: true })
  const { version } = await read(first.frame.id, v => v.version !== first.version)
  const send = (type, args) => browser.control({ type, version, ...args })
  const bars = () => browser.evaluate(`[
    innerWidth - document.documentElement.clientWidth,
    innerHeight - document.documentElement.clientHeight,
    getComputedStyle(document.querySelector('textarea'), '::-webkit-scrollbar-thumb').backgroundColor,
    getComputedStyle(document.querySelector('textarea'), '::-webkit-scrollbar').width,
    document.querySelectorAll('style').length
  ]`)
  const check = async color => {
    for (let i = 0; i < 40; i++) {
      const result = await bars()
      if (result[0] === 5 && result[1] === 5 && result[2] === color) break
      await delay(20)
    }
    assert.deepEqual(await bars(), [5, 5, color, '5px', 0])
  }
  await check('rgb(84, 85, 87)')
  await send('wheel', { x: 85 / 343, y: 35 / 481, deltaX: 0, deltaY: 51 })
  const scroll = () => browser.evaluate('[scrollX, scrollY, document.querySelector("textarea").scrollTop]')
  for (let i = 0; i < 40 && (await scroll())[2] === 0; i++) await delay(20)
  assert.deepEqual(await scroll(), [0, 0, 51])
  const drag = (x, y, dx, dy) => {
    const at = i => ({ x: (x + dx * i) / 343, y: (y + dy * i) / 481 })
    return Promise.all([send('down', at(0)), send('move', at(1)), send('move', at(2)), send('up', at(2))])
  }
  await drag(340, 42, 0, 44)
  await drag(40, 478, 44, 0)
  // The compositor applies thumb movement after CDP acknowledges mouseUp.
  for (let i = 0; i < 40 && (await scroll()).slice(0, 2).some(p => p === 0); i++) await delay(20)
  const [x, y] = await scroll()
  const target = await browser.evaluate(`[Math.round(88 * document.documentElement.scrollWidth / document.documentElement.clientWidth),
    Math.round(88 * document.documentElement.scrollHeight / document.documentElement.clientHeight)]`)
  assert.deepEqual([x, y], target, 'drag distance follows CSS pixels even when messages are coalesced')
  await send('hover', { x: 0.5, y: 0.5 })
  await send('resize', { ...size, dark: false })
  await check('rgb(229, 229, 229)')
  assert.deepEqual(await scroll(), [x, y, 51], 'changing the host theme preserves scroll offsets')
  await browser.open(url + '2')
  await read(undefined, v => v.version !== version)
  await check('rgb(229, 229, 229)')
  await assert.rejects(send('wheel', { x: 0.5, y: 0.5, deltaX: 0, deltaY: 10 }), { status: 409 })
})
