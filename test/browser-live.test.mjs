import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { WebSocket } from 'ws'
import { CdpClient, launchChromium } from '../host/browser/lib/cdp.js'
import { BrowserManager } from '../host/browser/lib/browser.js'
import { registerLive } from '../host/browser/lib/live.js'
import { BrowserView, castSurface } from '../host/browser/lib/view.js'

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
  cast.invalidate()
  assert.equal(cast.current(old), cast.version, 'fast toolbar actions survive consecutive resizes')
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

test('large surfaces cap both encoders, clip stills at the scroll offset and recover after resize', async t => {
  const cast = new BrowserView()
  t.after(() => cast.reset())
  const calls = []
  const page = {
    sessionId: 's', surface: castSurface(1280, 1400, 3, 3),
    async send(method, params) {
      calls.push({ method, params })
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { pageX: 23, pageY: 714 } }
      if (method === 'Page.captureScreenshot') return { data: 'still' }
    },
  }
  const signal = AbortSignal.timeout(3000)
  const emit = (width, height) => {
    const header = Buffer.alloc(24)
    header.writeUInt32BE(width, 16)
    header.writeUInt32BE(height, 20)
    cast.event('Page.screencastFrame', { sessionId: 1, data: header.toString('base64') }, 's')
  }
  const start = () => calls.findLast(c => c.method === 'Page.startScreencast').params
  const version = await cast.watch(page)
  const { maxWidth, maxHeight } = start()
  assert.ok(maxWidth <= 4096 && maxHeight <= 4096 && maxWidth * maxHeight <= 8388608)
  for (let i = 0; i < 6; i++) emit(page.surface.width, page.surface.height)
  assert.equal((await cast.next(version, undefined, signal)).fallback, false)
  cast.motion()
  assert.deepEqual(start(), { format: 'jpeg', quality: 82, maxWidth, maxHeight })
  page.surface = castSurface(2200, 1200, 2, 2)
  cast.invalidate()
  assert.equal(start().format, 'png')
  for (let i = 0; i < 4; i++) emit(888, 777)
  await cast.watch(page)
  const still = await cast.next(cast.version, undefined, signal)
  assert.equal(still.fallback, true)
  assert.equal(still.frame.data, 'still')
  const { clip } = calls.findLast(c => c.method === 'Page.captureScreenshot').params
  assert.deepEqual(clip, { ...page.surface.clip, x: 23, y: 714 })
  assert.ok(clip.scale < 1)
  page.surface = castSurface(500, 700, 2, 2)
  cast.invalidate()
  assert.deepEqual(start(), { format: 'png', maxWidth: 4096, maxHeight: 4096 })
  emit(1000, 1400)
  const resumed = await cast.next(cast.version, undefined, signal)
  assert.equal(resumed.fallback, false)
  assert.notEqual(resumed.frame.data, 'still')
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
  await delay(580)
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
  await delay(580)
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

const real = { skip: !process.env.YUKARI_TEST_CHROME, timeout: 45000 }

function liveBrowser(t, displayMode = 'headless', dependencies, extraConfig = {}) {
  const browser = new BrowserManager({
    displayMode,
    executablePath: process.env.YUKARI_TEST_CHROME, viewportWidth: 1280, viewportHeight: 900,
    startTimeoutMs: 30000, navigationTimeoutMs: 5000, allowLocalUrls: true, settleMs: 0, startUrl: '',
    ...extraConfig,
  }, undefined, dependencies)
  t.after(() => browser.dispose())
  const signal = AbortSignal.timeout(40000)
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
    // Headless locks deviceScaleFactor to nativeScale (2), keeping 1:1 OOPIF viewports.
    assert.deepEqual([data.readUInt32BE(16), data.readUInt32BE(20)], [686, 824])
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

test('a wide high-DPI cast preserves layout, scroll position and click coordinates when narrowed', real, async t => {
  const { browser, read } = liveBrowser(t, 'headless', undefined, { viewportWidth: 2200, viewportHeight: 1200 })
  const html = '<body style="height:4000px"><script>onpointerdown=e=>window.last=[e.clientX,e.clientY]</script>'
  await browser.open('data:text/html,' + encodeURIComponent(html))
  await browser.evaluate('scrollTo(0, 1200)')
  let state = await read()
  for (const [width, height] of [[2200, 1200], [500, 700]]) {
    if (state.width !== width) {
      await browser.control({ type: 'resize', version: state.version, width, height, dpr: 2 })
      state = await read(state.frame.id, v => v.version !== state.version)
    }
    const buffer = Buffer.from(state.frame.data, 'base64')
    const w = buffer.readUInt32BE(16), h = buffer.readUInt32BE(20)
    assert.equal(state.fallback, false)
    assert.ok(w <= 4096 && h <= 4096 && w * h <= 8388608, `oversized frame ${w} × ${h}`)
    assert.ok(w >= width * 1.75 && Math.abs(w / h - width / height) < 0.002)
    await browser.control({ type: 'click', version: state.version, x: 0.5, y: 0.5 })
    assert.deepEqual(await browser.evaluate('[innerWidth,innerHeight,scrollY,devicePixelRatio,...last]'),
      [width, height, 1200, 2, width / 2, height / 2])
  }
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
  const drag = async (x, y, dx, dy) => {
    const at = i => ({ x: (x + dx * i) / 343, y: (y + dy * i) / 481 })
    await send('down', at(0))
    await send('move', at(1))
    await send('move', at(2))
    await delay(20)
    await send('up', at(2))
  }
  await drag(340, 42, 0, 44)
  await drag(40, 478, 44, 0)
  // The compositor applies thumb movement after CDP acknowledges mouseUp.
  const target = await browser.evaluate(`[Math.round(88 * document.documentElement.scrollWidth / document.documentElement.clientWidth),
    Math.round(88 * document.documentElement.scrollHeight / document.documentElement.clientHeight)]`)
  let [x, y] = await scroll()
  for (let i = 0; i < 40 && (Math.abs(x - target[0]) > 0.5 || Math.abs(y - target[1]) > 0.5); i++) {
    await delay(20)
    ;[x, y] = await scroll()
  }
  assert.ok(Math.abs(x - target[0]) <= 0.5 && Math.abs(y - target[1]) <= 0.5,
    `drag distance follows CSS pixels even when messages are coalesced: got [${x}, ${y}], expected [${target[0]}, ${target[1]}]`)
  await send('hover', { x: 0.5, y: 0.5 })
  await send('resize', { ...size, dark: false })
  await check('rgb(229, 229, 229)')
  assert.deepEqual(await scroll(), [x, y, 51], 'changing the host theme preserves scroll offsets')
  await browser.open(url + '2')
  await read(undefined, v => v.version !== version)
  await check('rgb(229, 229, 229)')
  await assert.rejects(send('wheel', { x: 0.5, y: 0.5, deltaX: 0, deltaY: 10 }), { status: 409 })
})

test('headless Chrome hides automation markers and preserves Client Hints and WebRTC APIs by default', real, async t => {
  const { browser } = liveBrowser(t, 'headless')
  let seenAcceptLanguage = ''
  const server = createServer((req, res) => {
    if (req.url === '/lang') seenAcceptLanguage = String(req.headers['accept-language'] ?? '')
    res.setHeader('Content-Type', 'text/html')
    if (req.url === '/frame') {
      res.end(`<script>parent.postMessage({
        ua: navigator.userAgent,
        langs: navigator.languages,
        brands: navigator.userAgentData?.brands?.map(b => b.brand) ?? []
      }, '*')</script>`)
      return
    }
    res.end(`<title>identity</title><script>window.fres=null; onmessage=e=>window.fres=e.data</script>
      <iframe src="http://localhost:${server.address().port}/frame"></iframe>`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  await browser.open('http://127.0.0.1:' + server.address().port + '/')
  for (let i = 0; i < 40 && !await browser.evaluate('!!window.fres'); i++) await delay(50)
  const info = await browser.evaluate(`(async () => ({
    ua: navigator.userAgent,
    webdriver: navigator.webdriver,
    languages: navigator.languages,
    screen: [screen.width, screen.height],
    rtc: typeof RTCPeerConnection,
    brands: navigator.userAgentData?.brands?.map(b => b.brand) ?? [],
    platform: (await navigator.userAgentData?.getHighEntropyValues(['platform']))?.platform ?? '',
    frame: window.fres,
  }))()`)
  assert.doesNotMatch(info.ua, /HeadlessChrome/i)
  assert.equal(info.webdriver, false)
  assert.deepEqual(info.screen, [1920, 1080])
  assert.equal(info.rtc, 'function')
  assert.ok(info.brands.includes('Google Chrome'))
  assert.ok(info.platform.length > 0)
  assert.doesNotMatch(info.frame.ua, /HeadlessChrome/i)
  assert.deepEqual(info.frame.langs, info.languages)
  assert.ok(info.frame.brands.includes('Google Chrome'))
  browser.noteClientLanguage('ja-JP,ja;q=0.9,en-US;q=0.8')
  await delay(50)
  await browser.open('http://127.0.0.1:' + server.address().port + '/lang')
  const langInfo = await browser.evaluate(`(async () => ({
    languages: navigator.languages,
    brands: navigator.userAgentData?.brands?.map(b => b.brand) ?? [],
  }))()`)
  assert.deepEqual(langInfo.languages, ['ja-JP', 'ja', 'en-US'])
  assert.match(seenAcceptLanguage, /^ja-JP,ja;q=0\.9,en-US;q=0\.8$/)
  assert.ok(langInfo.brands.includes('Google Chrome'))
})

test('real browser exposes software WebGL and the configured language by default', real, async t => {
  const mode = process.platform === 'linux' && process.env.YUKARI_TEST_VIRTUAL === '1' ? 'virtual' : 'headless'
  const { browser } = liveBrowser(t, mode, undefined, { acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8' })
  await browser.open('data:text/html,<button id="b">go</button>')
  const info = await browser.evaluate(`(() => {
    const gl = document.createElement('canvas').getContext('webgl')
    const gl2 = document.createElement('canvas').getContext('webgl2')
    const ext = gl && gl.getExtension('WEBGL_debug_renderer_info')
    return {
      webgl: !!gl,
      webgl2: !!gl2,
      renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : '',
      languages: navigator.languages,
    }
  })()`)
  assert.equal(info.webgl, true, 'software WebGL is available without extra launch flags')
  assert.equal(info.webgl2, true)
  assert.ok(String(info.renderer).length > 0)
  assert.deepEqual(info.languages, ['zh-CN', 'zh', 'en'])
})

test('a real beforeunload decision can keep the draft or unblock the pending navigation', real, async t => {
  const { browser, read } = liveBrowser(t)
  await browser.open('data:text/html,' + encodeURIComponent(
    '<input id=q value=draft><script>onbeforeunload=e=>{e.preventDefault();e.returnValue=true}</script>'))
  const { version, active } = await read()
  await browser.control({ type: 'click', x: 0.5, y: 0.5, version })
  for (const accept of [false, true]) {
    const navigation = browser.control({ type: 'open', url: 'about:blank', version, expectedTargetId: active })
    const answer = async () => {
      const signal = AbortSignal.timeout(5000)
      while (!signal.aborted) {
        const state = await browser.view(undefined, signal)
        if (state?.leaveId) return browser.control({ type: 'leave', id: state.leaveId, accept })
        await delay(20)
      }
      assert.fail('missing beforeunload prompt')
    }
    await Promise.all([navigation, answer()])
    if (accept) assert.equal(await browser.evaluate('location.href'), 'about:blank')
    else assert.equal(await browser.evaluate('q.value'), 'draft')
  }
})

test('agent clicks arrive as a human mouse path with a held press', real, async t => {
  const { browser } = liveBrowser(t)
  const html = '<button id="b" style="position:fixed;left:200px;top:200px;width:80px;height:40px">go</button>' +
    '<script>window.ev=[];for (const t of ["mousemove","mousedown","mouseup"]) addEventListener(t, e => ev.push({t, ts: e.timeStamp, x: e.clientX, y: e.clientY, trusted: e.isTrusted}), true)</script>'
  await browser.open('data:text/html,' + encodeURIComponent(html))
  await browser.click({ selector: '#b' })
  const events = await browser.evaluate('window.ev')
  const moves = events.filter(event => event.t === 'mousemove')
  const down = events.find(event => event.t === 'mousedown')
  const up = events.find(event => event.t === 'mouseup')
  assert.ok(moves.length > 6, 'the pointer travels instead of teleporting')
  assert.ok(events.every(event => event.trusted))
  assert.ok(down && up)
  assert.ok(moves.at(-1).ts <= down.ts)
  assert.ok(up.ts - down.ts >= 30, 'the button is held for a human duration')
})

test('an agent never presses a moved, covered, disabled or replaced target', real, async t => {
  const { browser } = liveBrowser(t)
  const html = '<button id="target"><span>go</span></button><script>window.presses=0; onmousedown=()=>presses++</script>'
  await browser.open('data:text/html,' + encodeURIComponent(html))
  for (const change of [
    'target.style.marginLeft="400px"',
    'target.replaceWith(target.cloneNode(true))',
    'target.disabled=true',
    'document.body.insertAdjacentHTML("beforeend", "<div style=position:fixed;inset:0></div>")',
  ]) {
    await browser.evaluate(`document.body.innerHTML='<button id="target"><span>go</span></button>';
      addEventListener('mousemove', () => { ${change} }, { once: true }); true`)
    await assert.rejects(browser.click({ selector: '#target' }), /点击目标/)
    assert.equal(await browser.evaluate('presses'), 0)
  }
  await browser.evaluate('document.querySelector("div").remove()')
  await browser.click({ ref: 'e0' })
  assert.equal(await browser.evaluate('presses'), 1, 'the nested span is a valid hit')
})

test('opt-in blockWebRtcApi disables peer APIs before the first script in a page, cross-site frame and popup', real, async t => {
  const { browser } = liveBrowser(t, 'headless', undefined, { blockWebRtcApi: true })
  const probe = `<script>
    window.rtc = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel'].some(k => {
      try { new window[k](); return true } catch { return typeof window[k] === 'function' }
    })
  </script>`
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html')
    if (req.url === '/frame') return res.end(probe + '<script>parent.postMessage({frame: rtc}, "*")</script>')
    if (req.url === '/popup') return res.end(probe + '<script>opener.postMessage({popup: rtc}, "*")</script>')
    res.end(probe + `<script>window.results = {main: rtc}; onmessage = e => Object.assign(results, e.data)</script>
      <iframe src="http://localhost:${server.address().port}/frame"></iframe>`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  await browser.open('http://127.0.0.1:' + server.address().port + '/')
  await browser.evaluate("window.open('/popup', '_blank'); true")
  for (let i = 0; i < 100 && !await browser.evaluate("'popup' in results && 'frame' in results"); i++) await delay(30)
  assert.deepEqual(await browser.evaluate('results'), { main: false, frame: false, popup: false })
  assert.equal(await browser.evaluate(`(() => {
    const f = document.createElement('iframe')
    document.body.append(f)
    return typeof f.contentWindow.RTCPeerConnection
  })()`), 'undefined')
  assert.equal(await browser.evaluate('typeof WebSocket'), 'function')
})

test('headed Chrome refits standalone window, allows agent collaboration and returns to sidebar on close', {
  ...real, skip: real.skip || process.env.YUKARI_TEST_HEADED !== '1',
}, async t => {
  let client
  const { browser, read } = liveBrowser(t, 'headed', {
    connect: async (...args) => (client = await CdpClient.connect(...args)),
  })
  // Paint the new position explicitly. Clicking an empty area after blur
  // need not repaint anything, and identical frames are intentionally dropped.
  const html = '<!doctype html><meta charset="utf-8"><input id=q value="原值"><output id=coords></output>' +
    '<script>onpointerdown=e=>{window.last=[e.clientX,e.clientY];coords.textContent=last.join(",")}</script>'
  const pageUrl = 'data:text/html,' + encodeURIComponent(html)
  await browser.open(pageUrl)
  const first = await read()
  assert.equal(first.headed, true)
  const size = { width: 343, height: 612, dpr: 2, zoom: 1 }
  await browser.control({ type: 'resize', ...size, version: first.version })
  const state = await read(first.frame.id, v => v.version !== first.version)
  const check = async view => {
    assert.equal(view.fallback, false, 'the hidden window must keep streaming')
    const bytes = Buffer.from(view.frame.data, 'base64')
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20)
    // A 1.5x monitor paints whole DIPs. One physical pixel of rounding is expected.
    assert.ok(Math.abs(width - 686) <= 1 && Math.abs(height - 1224) <= 1, `unexpected frame ${width} × ${height}`)
    assert.deepEqual(await browser.evaluate('[innerWidth, innerHeight]'), [343, 612])
  }
  await check(state)
  const point = { type: 'click', x: 83 / 343, y: 21 / 612, version: state.version }
  await browser.control(point)
  assert.deepEqual(await browser.evaluate('last.map(Math.round)'), [83, 21])
  await browser.evaluate('q.value="切换前"; q.blur(); true')
  await browser.control({ type: 'window', version: state.version })
  const manual = await browser.view(undefined, AbortSignal.timeout(2000))
  assert.deepEqual(Object.keys(manual).sort(), ['manual', 'version'])
  assert.ok(manual.manual)
  // Sidebar canvas input stays rejected while hidden, but agent tools collaborate freely.
  await assert.rejects(browser.control(point), { status: 409 })
  await assert.rejects(browser.control({ type: 'resume', version: state.version }), { status: 409 })
  const snap = await browser.run(() => browser.snapshot())
  assert.ok(snap.url.startsWith('data:text/html'))
  const { bounds } = await client.send('Browser.getWindowForTarget', { targetId: state.active })
  assert.notEqual(bounds.windowState, 'minimized')
  const { sessionId } = await client.send('Target.attachToTarget', { targetId: state.active, flatten: true })
  const { result } = await client.send('Runtime.evaluate', {
    expression: '[innerWidth,innerHeight,q.value,typeof RTCPeerConnection]', returnByValue: true,
  }, sessionId)
  assert.ok(result.value[0] > 800, `standalone window should fill width, got ${result.value[0]}`)
  assert.deepEqual(result.value.slice(2), ['切换前', 'function'])
  await client.send('Runtime.evaluate', { expression: 'q.value="窗口编辑"; true' }, sessionId)
  await client.send('Target.detachFromTarget', { sessionId })
  await browser.control({ type: 'resume', version: manual.version })
  const restored = await read()
  assert.equal(restored.active, state.active)
  assert.notEqual(restored.version, state.version)
  await check(restored)
  assert.equal(await browser.evaluate('q.value'), '窗口编辑')
  assert.deepEqual(await browser.evaluate('[document.visibilityState, document.hasFocus()]'), ['visible', true],
    'returning to the sidebar must restore focus emulation so the hidden page stays responsive')
  const shot = await browser.screenshot({})
  assert.ok(shot.bytes > 0, 'screenshot must succeed on a minimized headed window without timing out')
  await browser.control({ ...point, version: restored.version, y: 72 / 612 })
  assert.deepEqual(await browser.evaluate('last.map(Math.round)'), [83, 72])
  const painted = await read(restored.frame.id)
  assert.equal(painted.fallback, false)

  // Second handoff from an already-normal hidden window must still clear setVisibleSize.
  await browser.control({ type: 'window', version: painted.version })
  const manual2 = await browser.view(undefined, AbortSignal.timeout(2000))
  assert.ok(manual2.manual)
  const dims2 = await browser.evaluate('[innerWidth, innerHeight]')
  assert.ok(dims2[0] > 800 && dims2[0] > dims2[1], `second handoff stayed portrait: ${dims2}`)

  // Closing the standalone window returns to the sidebar and keeps the browser running with the tab restored.
  await client.send('Target.closeTarget', { targetId: painted.active })
  let back
  for (let i = 0; i < 80; i++) {
    const v = await browser.view(undefined, AbortSignal.timeout(2000))
    if (v && !v.manual && v.active) { back = v; break }
    await delay(50)
  }
  assert.ok(back, 'closing the standalone window should automatically return to the sidebar')
  assert.equal(browser.running, true, 'closing the standalone window must keep the browser alive')
  assert.notEqual(back.active, painted.active)
  assert.equal(back.tabs.find(tab => tab.id === back.active).url, pageUrl)
  assert.equal(await browser.evaluate('typeof RTCPeerConnection'), 'function')
})

test('viewer disconnect releases the stream while the agent keeps working on the same tab', real, async t => {
  const virtual = process.platform === 'linux' && process.env.YUKARI_TEST_VIRTUAL === '1'
  let handle, stopped = false
  const { browser, read } = liveBrowser(t, virtual ? 'virtual' : 'headless', {
    launch: async options => {
      if (virtual) {
        assert.ok(options.headed && options.virtual)
        assert.equal(options.args.some(arg => arg.startsWith('--headless')), false)
      }
      return (handle = await launchChromium(options))
    },
    connect: async (...args) => {
      const client = await CdpClient.connect(...args)
      const send = client.send.bind(client)
      client.send = (method, ...rest) => {
        if (method === 'Page.stopScreencast') stopped = true
        return send(method, ...rest)
      }
      return client
    },
  })
  const html = '<input id=q><button id=go onclick="document.title=q.value">confirm</button>'
  await browser.open('data:text/html,' + encodeURIComponent(html))
  const { connect, lifetime } = await fixture(t, browser)
  const ws = connect()
  const first = await new Promise((resolve, reject) => {
    let state
    ws.on('error', reject)
    ws.on('message', (data, binary) => {
      if (binary) resolve(state)
      else state = JSON.parse(data).view
    })
  })
  assert.equal(first.displayMode, virtual ? 'virtual' : 'headless')
  assert.equal(first.headed, false, 'a server display must not offer local takeover')
  if (virtual) {
    assert.deepEqual(await browser.evaluate('[screen.width,screen.height]'), [1920, 1080])
    await assert.rejects(browser.control({ type: 'window', version: first.version }), /没有可用/)
  }
  const closed = once(ws, 'close')
  lifetime.abort()
  await closed
  stopped = false
  for (let i = 0; !stopped && i < 90; i++) await delay(100)
  assert.ok(stopped, 'the inactive sidebar must stop capturing frames')
  assert.ok(browser.running)
  await browser.run(() => browser.type({ selector: '#q' }, 'done'))
  await browser.run(() => browser.click({ selector: '#go' }))
  assert.equal((await browser.run(() => browser.snapshot())).title, 'done')
  assert.equal(await browser.evaluate('typeof RTCPeerConnection'), 'function')
  const back = await read()
  assert.equal(back.active, first.active)
  assert.equal(back.tabs.find(tab => tab.id === first.active).title, 'done')
  await browser.control({ type: 'close', version: back.version, id: back.active })
  if (virtual) {
    for (let i = 0; handle.process.exitCode === null && i < 100; i++) await delay(50)
    assert.notEqual(handle.process.exitCode, null, 'the display wrapper must exit with its last window')
  }
})

test('an explicitly retained profile keeps local site data across a clean stop', real, async t => {
  const server = createServer((req, res) => {
    if (req.url === '/login') {
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': ['cookie2=sess-kept; Path=/; HttpOnly; SameSite=Lax', '_tb_token_=tok-kept; Path=/'] })
      res.end('<title>logged in</title>')
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(req.headers.cookie || '')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const userDataDir = await mkdtemp(path.join(tmpdir(), 'retained-profile-'))
  const browser = new BrowserManager({
    executablePath: process.env.YUKARI_TEST_CHROME,
    displayMode: process.env.YUKARI_TEST_VIRTUAL === '1' ? 'virtual' : 'headless',
    viewportWidth: 800, viewportHeight: 600, userDataDir, startTimeoutMs: 30000,
    navigationTimeoutMs: 5000, allowLocalUrls: true, settleMs: 0,
  })
  t.after(async () => {
    await browser.dispose()
    server.close()
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const url = 'http://127.0.0.1:' + server.address().port
  await browser.open(url + '/login')
  await browser.evaluate('localStorage.setItem("fixture", "kept")')
  await browser.close()
  assert.equal(browser.running, false)
  await browser.open(url + '/check')
  assert.equal(await browser.evaluate('localStorage.getItem("fixture")'), 'kept')
  const cookieHeader = await browser.evaluate('document.body.innerText')
  assert.match(cookieHeader, /cookie2=sess-kept/)
  assert.match(cookieHeader, /_tb_token_=tok-kept/)
})

test('target=_blank popups open fast without 15s deadlock or leaking HeadlessChrome', real, async t => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    if (req.url === '/child') {
      res.end('<title>Child</title><script>window.info={ua:navigator.userAgent,langs:[...navigator.languages],wd:navigator.webdriver,rtc:typeof RTCPeerConnection}</script>child')
    } else {
      res.end('<title>Parent</title><a id=lnk href="/child" target="_blank">open</a>')
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { browser, read } = liveBrowser(t, 'headless', undefined, { acceptLanguage: 'ja-JP,ja;q=0.9,en;q=0.8' })
  t.after(() => server.close())
  await browser.open('http://127.0.0.1:' + server.address().port)
  const first = await read()
  const t0 = Date.now()
  await browser.click({ selector: '#lnk' })
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 5000, `target=_blank click took ${elapsed} ms`)
  const popup = await read(undefined, v => v.active !== first.active)
  assert.equal(popup.tabs.length, 2)
  const info = await browser.evaluate('window.info')
  assert.doesNotMatch(info.ua, /Headless/i)
  assert.deepEqual(info.langs, ['ja-JP', 'ja', 'en'])
  assert.equal(info.wd, false)
  assert.equal(info.rtc, 'function')
})

test('cross-origin iframe keeps exact 1:1 viewport and receives trusted clicks at DPR 2, 1.5, 1 and desktop width', real, async t => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    if (req.url === '/frame') {
      res.end(`<!doctype html><html style="height:100%"><body style="margin:0;height:100%;display:flex;align-items:center;justify-content:center">
        <button id=btn style="width:120px;height:36px">OK</button><script>
        document.getElementById('btn').addEventListener('click', e => {
          parent.postMessage({ type: 'click', x: e.clientX, y: e.clientY, isTrusted: e.isTrusted, w: innerWidth, h: innerHeight, dpr: devicePixelRatio }, '*')
        })
        parent.postMessage({ type: 'ready' }, '*')
      </script></body></html>`)
      return
    }
    const port = server.address().port
    res.end(`<!doctype html><body style="margin:0;padding:120px 0 0 50px">
      <iframe src="http://localhost:${port}/frame" style="border:0;width:300px;height:65px;display:block"></iframe>
      <script>window.log=[]; window.addEventListener('message', e => window.log.push(e.data))</script></body>`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const { browser, read } = liveBrowser(t, 'headless', undefined, { viewScale: 2 })
  await browser.open('http://127.0.0.1:' + server.address().port + '/')
  for (let i = 0; i < 40 && !(await browser.evaluate('window.log.length > 0')); i++) await delay(50)

  for (const [label, opts, vw, vh] of [
    ['dpr=2', { width: 420, height: 650, dpr: 2, zoom: 1 }, 420, 650],
    ['dpr=1.5', { width: 420, height: 650, dpr: 1.5, zoom: 1 }, 420, 650],
    ['dpr=1', { width: 420, height: 650, dpr: 1, zoom: 1 }, 420, 650],
    ['desktop', { width: 420, height: 650, dpr: 1, zoom: 3, desktop: true }, 1280, 900],
  ]) {
    const before = await read()
    const sizeChanged = before.width !== vw || before.height !== vh
    await browser.control({ type: 'resize', version: before.version, ...opts })
    const state = sizeChanged ? await read(before.frame?.id, v => v.version !== before.version) : before
    await browser.evaluate('window.log = []')
    const pt = { x: 200 / vw, y: 152.5 / vh, version: state.version }
    await browser.control({ type: 'down', ...pt, button: 'left', buttons: 1, clickCount: 1 })
    await browser.control({ type: 'up', ...pt, button: 'left', buttons: 0, clickCount: 1 })
    for (let i = 0; i < 20 && !(await browser.evaluate('window.log.length > 0')); i++) await delay(25)
    const log = await browser.evaluate('window.log')
    assert.equal(log.length, 1, `expected OOPIF click for ${label}, got ${JSON.stringify(log)}`)
    assert.equal(log[0].type, 'click')
    assert.equal(log[0].isTrusted, true)
    assert.deepEqual([log[0].w, log[0].h], [300, 65], `OOPIF viewport distorted for ${label}`)
  }
})
