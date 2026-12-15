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

test('real Chromium keeps fractional-density frames, page coordinates and agent actions aligned', {
  skip: !process.env.YUKARI_TEST_CHROME, timeout: 30000,
}, async t => {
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
    }
    assert.fail('timed out waiting for a matching frame')
  }
  assert.equal(await browser.view(undefined, signal), null, 'opening a viewer alone never starts a browser')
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
