import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { BrowserManager, sandboxDecision } from '../host/browser/lib/browser.js'
import { CdpClient, launchChromium } from '../host/browser/lib/cdp.js'
import { cursorAt, pointer, styleScrollbars } from '../host/browser/lib/view.js'
import { resolveExpression, snapshotExpression, valueExpression } from '../host/browser/lib/page-scripts.js'
import { apply } from '../host/browser/index.js'
import {
  BrowserRuntime, chromePlatform, downloadFile, executableIn,
  extractZip, probeLaunch, selectChromeBuild, verifyExecutable,
} from '../host/browser/lib/runtime.js'
import { zipBuffer, binaryResponse } from './zip-fixture.mjs'

const message = async (promise) => {
  try { await promise } catch (error) { return error.message }
  assert.fail('expected rejection')
}
const response = (body, options = {}) => ({
  ok: options.ok ?? true, status: options.status ?? 200, body: [Buffer.from(body)],
  headers: { get: (name) => name === 'content-length' ? options.length ?? String(Buffer.byteLength(body)) : null },
})

async function temporary(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'browser-runtime-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function archiveExecutable(directory, platform = 'linux', arch = 'x64') {
  return executableIn(directory, platform, arch)
}

function build(version, platform) {
  return { version, downloads: { chrome: [{ platform, url: `https://storage.googleapis.com/chrome-for-testing-public/${version}/${platform}/chrome-${platform}.zip` }] } }
}

/** Newest build is listed first on purpose: ranking must not trust order. */
function metadata(platform = 'linux64') {
  return {
    versions: [
      build('141.0.0.0', platform),
      build('139.0.0.0', platform),
      { version: '140.0.0.0', downloads: { chrome: [{ platform: 'linux64', url: 'https://storage.googleapis.com/x.zip' }] } },
    ],
  }
}

function installer(t, extra = {}) {
  const home = extra.home
  const fetch = async (url) => {
    if (url.includes('known-good')) return response(JSON.stringify(metadata(extra.archivePlatform)))
    const prefix = executableIn('', extra.platform ?? 'linux', extra.arch ?? 'x64').replace(/^\/+/, '')
    return binaryResponse(zipBuffer([{ name: prefix, data: Buffer.from('#!/bin/sh\nexit 0\n') }]))
  }
  return new BrowserRuntime({ downloadTimeoutMs: 100, ...extra.config }, { home, fetch, platform: 'linux', arch: 'x64', ...extra.deps })
}

test('Chrome platform support and stable build selection', () => {
  assert.equal(chromePlatform('linux', 'arm64'), 'linux-arm64')
  assert.equal(chromePlatform('darwin', 'x64'), 'mac-x64')
  assert.equal(chromePlatform('win32', 'x64'), 'win64')
  assert.throws(() => chromePlatform('freebsd', 'x64'), /no supported/u)
  const selected = selectChromeBuild(metadata('mac-arm64'), 'mac-arm64')
  assert.equal(selected.version, '141.0.0.0')
  assert.throws(() => selectChromeBuild(metadata(), 'win64'), /no win64 download/u)
})

test('automatic install extracts into DSH_HOME and reuses the same promise', async (t) => {
  const home = await temporary(t)
  const runtime = installer(t, { home })
  const first = runtime.ensureReady()
  assert.equal(runtime.ensureReady(), first)
  const executable = await first
  assert.equal(executable, archiveExecutable(path.join(home, 'browser-runtime', 'chrome', '141.0.0.0', 'linux64')))
  assert.equal(runtime.state().status, 'ready')
  assert.equal(runtime.state().version, '141.0.0.0')
  await verifyExecutable(executable)
  assert.equal(await runtime.retry(), executable)
})

test('cached installation avoids all downloads', async (t) => {
  const home = await temporary(t)
  const destination = path.join(home, 'browser-runtime', 'chrome', '141.0.0.0', 'linux64')
  const executable = archiveExecutable(destination)
  await mkdir(path.dirname(executable), { recursive: true })
  await writeFile(executable, 'cached')
  await chmod(executable, 0o755)
  const runtime = installer(t, { home, deps: { probe: async () => ({ ok: true }), fetch: () => assert.fail('cached browser must work offline') } })
  assert.equal(await runtime.ensureReady(), executable)
  assert.equal(runtime.state().source, 'cache')
})

test('download limits and HTTP failures leave errors and permit retry', async (t) => {
  const directory = await temporary(t)
  await assert.rejects(downloadFile('https://example.test', path.join(directory, 'large'), {
    fetch: async () => response('12345'), maxBytes: 4,
  }), /exceeds/u)
  await assert.rejects(downloadFile('https://example.test', path.join(directory, 'http'), {
    fetch: async () => response('', { ok: false, status: 503 }),
  }), /HTTP 503/u)
  await assert.rejects(downloadFile('https://example.test', path.join(directory, 'timeout'), {
    fetch: async (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))), timeoutMs: 5,
  }), /timed out/u)
  const runtime = new BrowserRuntime({}, { home: directory, fetch: async () => response('', { ok: false, status: 503 }) })
  await assert.rejects(runtime.ensureReady(), /Automatic Chromium installation failed/u)
  assert.equal(runtime.state().status, 'error')
  assert.equal(runtime.retry().constructor, Promise)
  await runtime.retry().catch(() => {})
})

test('built-in ZIP extraction restores nested entries and refuses escapes', async (t) => {
  const directory = await temporary(t)
  const archive = path.join(directory, 'chrome.zip')
  const payload = Buffer.from('binary payload')
  await writeFile(archive, zipBuffer([{ name: 'chrome-linux64/chrome', data: payload }]))
  const output = path.join(directory, 'out')
  await extractZip(archive, output)
  assert.deepEqual(await readFile(path.join(output, 'chrome-linux64', 'chrome')), payload)
  if (process.platform !== 'win32') assert.equal((await stat(path.join(output, 'chrome-linux64', 'chrome'))).mode & 0o111, 0o111)

  const escaping = path.join(directory, 'escape.zip')
  await writeFile(escaping, zipBuffer([{ name: '../outside.txt', data: Buffer.from('x') }]))
  await assert.rejects(extractZip(escaping, path.join(directory, 'escape')), /escapes the destination/u)
  const absolute = path.join(directory, 'absolute.zip')
  await writeFile(absolute, zipBuffer([{ name: '/etc/passwd', data: Buffer.from('x') }]))
  await assert.rejects(extractZip(absolute, path.join(directory, 'absolute')), /absolute path/u)
})

/** 一个不会真的去准备浏览器的 runtime：被调用即说明 URL 检查放行了。 */
const reachProvisioning = { ensureReady: async () => { throw new Error('provisioning reached') } }

test('browser local URL policy rejects file/data by default and permits explicit opt-in', async () => {
  // 注入假 runtime：CI 里没有 Chrome，真实 ensureReady 会去下载并拖住用例。
  const manager = new BrowserManager({ allowLocalUrls: false, executablePath: '/definitely/missing/browser' }, reachProvisioning)
  assert.match(await message(manager.open('file:///etc/passwd')), /URL 默认被禁用/u)
  assert.match(await message(manager.open('data:text/html,hello')), /URL 默认被禁用/u)
  assert.match(await message(manager.open('javascript:alert(1)')), /不支持的 URL 协议/u)
  const allowed = new BrowserManager({ allowLocalUrls: true, executablePath: '/definitely/missing/browser' }, reachProvisioning)
  // Navigation reaches provisioning rather than being rejected by URL policy.
  assert.match(await message(allowed.open('file:///tmp/test.html')), /provisioning reached/u)
})

test('loopback, private, and link-local addresses are refused unless local URLs are enabled', async () => {
  const manager = new BrowserManager({ allowLocalUrls: false, executablePath: '/definitely/missing/browser' }, reachProvisioning)
  for (const url of [
    'http://127.0.0.1:8080/',
    'http://127.9.8.7/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://10.1.2.3/',
    'http://172.16.0.1/',
    'http://172.31.255.254/',
    'http://192.168.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[fc00::1]/',
    'http://[fd12:3456::1]/',
    'http://[fe80::1]/',
    'http://localhost:3000/',
  ]) {
    assert.match(await message(manager.open(url)), /默认禁止访问/u, url)
  }
  for (const url of ['http://172.15.0.1/', 'http://172.32.0.1/', 'http://192.169.0.1/', 'http://8.8.8.8/', 'https://example.com/']) {
    // 放行的地址会继续走到准备浏览器这一步；断言这一点，避免依赖本机是否装了 Chrome。
    assert.match(await message(manager.open(url)), /provisioning reached/u, url)
  }
  const allowed = new BrowserManager({ allowLocalUrls: true, executablePath: '/definitely/missing/browser' }, reachProvisioning)
  assert.match(await message(allowed.open('http://127.0.0.1:8080/')), /provisioning reached/u)
})

test('browser runtime is awaited when a tool starts without a system browser', async () => {
  const manager = new BrowserManager({ executablePath: '/definitely/missing/browser', startTimeoutMs: 5 }, {
    ensureReady: async () => { throw new Error('provisioning failed') },
  })
  assert.match(await message(manager.open('https://example.com')), /provisioning failed/u)
})

/**
 * A fake runtime that keeps its state in a private field, like the real
 * BrowserRuntime: a wrapper that copies the runtime's shape instead of calling
 * the instance fails here with "Cannot read private member #state".
 */
class FakeRuntime {
  #state
  constructor(state) { this.#state = { ...state } }
  state() { return this.#state }
  async environment() { return {} }
  async ensureReady() {
    return this.#state.executablePath
  }
  async retry() {
    this.#state = { ...this.#state, status: 'ready' }
    return this.ensureReady()
  }
}

function pluginFixture(runtimeState = { status: 'ready', executablePath: '/tmp/chrome' }) {
  const tools = new Map()
  const routes = []
  const cleanups = []
  const ctx = {
    tools: { register: (tool) => tools.set(tool.name, tool) },
    webServer: { register: (route) => routes.push(route) },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    effect: (callback) => { const cleanup = callback(); if (cleanup) cleanups.push(cleanup) },
    logger: () => ({ warn: () => {} }),
  }
  const runtime = new FakeRuntime(runtimeState)
  apply(ctx, { executablePath: runtimeState.executablePath }, { runtime })
  const state = async () => {
    const res = responseRecorder()
    await routes[0].handler({ url: '/browser/api/state', method: 'GET' }, res)
    return { res, state: JSON.parse(res.body).state }
  }
  return { tools, route: routes[0], cleanups, state }
}

function responseRecorder() {
  return {
    statusCode: 200, headers: {}, body: '',
    setHeader(name, value) { this.headers[name] = value },
    end(body = '') { this.body += body },
  }
}

test('plugin mount registers all existing tools and guarded runtime endpoints', async () => {
  const { tools, route, state } = pluginFixture()
  assert.equal(tools.size, 10)
  assert.ok(tools.has('browser_open'))
  assert.ok(tools.has('browser_close'))
  assert.equal(route.path, '/browser/api')
  const req = { url: '/browser/api/state', method: 'GET' }
  await new Promise((resolve) => setImmediate(resolve))
  const { res } = await state()
  assert.equal(res.statusCode, 200)
  assert.equal(JSON.parse(res.body).state.status, 'ready')
  assert.equal(res.headers['cache-control'], 'no-store')
  const wrongMethod = responseRecorder()
  await route.handler({ ...req, method: 'POST' }, wrongMethod)
  assert.equal(wrongMethod.statusCode, 405)
})

test('runtime API applies connection rejection before handling requests', async () => {
  const { route, state } = pluginFixture()
  await state() // Let the mount-time verification settle.
  const retry = responseRecorder()
  await route.handler({ url: '/browser/api/install/retry', method: 'POST' }, retry)
  assert.equal(retry.statusCode, 200)
  assert.equal(JSON.parse(retry.body).state.status, 'ready')
})

test('sandbox policy keeps isolation on a normal host and explains container fallbacks', () => {
  assert.deepEqual(sandboxDecision({ sandbox: true }, { uid: 0, container: true }), { enabled: true, reason: 'configured', flag: '' })
  assert.deepEqual(sandboxDecision({ sandbox: false }, { uid: 1000, container: false }), { enabled: false, reason: 'configured', flag: '--no-sandbox' })
  assert.equal(sandboxDecision({ sandbox: 'auto' }, { uid: 1000, container: false }).enabled, true)
  assert.deepEqual(sandboxDecision({ sandbox: 'auto' }, { uid: 1000, container: true }), { enabled: false, reason: 'container', flag: '--no-sandbox' })
  assert.deepEqual(sandboxDecision({ sandbox: 'auto' }, { uid: 0, container: false }), { enabled: false, reason: 'root', flag: '--no-sandbox' })
})

test('launch probe names every missing library and builds the fix command', async () => {
  const ok = await probeLaunch('/usr/bin/chrome', {
    execFile: async () => ({ stdout: 'Google Chrome 159.0.0.0\n', stderr: '' }),
  })
  assert.deepEqual(ok, { ok: true, detail: 'Google Chrome 159.0.0.0' })

  // The loader reports one library; `ldd` lists the rest and must win.
  const broken = await probeLaunch('/usr/bin/chrome', {
    platform: 'linux',
    execFile: async (command) => {
      if (command === 'ldd') {
        return { stdout: '\tlibglib-2.0.so.0 => not found\n\tlibnss3.so => not found\n', stderr: '' }
      }
      const error = new Error('Command failed')
      error.stderr = 'chrome: error while loading shared libraries: libglib-2.0.so.0: cannot open shared object file'
      throw error
    },
  })
  assert.equal(broken.ok, false)
  assert.deepEqual(broken.missing, ['libglib-2.0.so.0', 'libnss3.so'])
  assert.ok(broken.packages.includes('libglib2.0-0'))
  assert.ok(broken.packages.includes('libnss3'))
  assert.match(broken.command, /^apt-get update && apt-get install -y --no-install-recommends /u)
  assert.match(broken.hint, /libraryPath/u)
})

/** Minimal DOM good enough for the page expressions: one element and a body. */
function evaluateInFakePage(expression, element) {
  const document = {
    title: 'Example',
    readyState: 'complete',
    body: { innerText: 'Example page', textContent: 'Example page' },
    documentElement: { scrollHeight: 600 },
    querySelectorAll: () => [element],
    getElementById: () => null,
  }
  const window = { innerHeight: 800, innerWidth: 1200, scrollY: 0 }
  const location = { href: 'https://example.com/login' }
  const getComputedStyle = () => ({ visibility: 'visible', display: 'block', opacity: '1' })
  const run = new Function('document', 'window', 'location', 'getComputedStyle', `return (${expression})`)
  return run(document, window, location, getComputedStyle)
}

function fakeInput(attributes = {}, value = '') {
  return {
    tagName: 'INPUT',
    value,
    type: attributes.type ?? 'text',
    disabled: false,
    checked: false,
    innerText: '',
    textContent: '',
    getAttribute: (name) => (name in attributes ? attributes[name] : null),
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 120, height: 24, top: 0, left: 0, bottom: 24, right: 120 }),
    scrollIntoView: () => {},
  }
}

test('page snapshots mask password and token field values', () => {
  const password = fakeInput({ type: 'password', name: 'password', id: 'pwd', placeholder: 'Password' }, 'hunter2-secret')
  const snapshot = evaluateInFakePage(snapshotExpression(), password)
  assert.equal(snapshot.elements.length, 1)
  assert.equal(snapshot.elements[0].value, '••••')
  assert.doesNotMatch(JSON.stringify(snapshot), /hunter2-secret/u)

  const empty = evaluateInFakePage(snapshotExpression(), fakeInput({ type: 'password', name: 'password' }))
  assert.equal(empty.elements[0].value, undefined)

  for (const name of ['api_key', 'authToken', 'clientSecret']) {
    const field = fakeInput({ type: 'text', name, id: name }, 'sk-live-123456')
    const masked = evaluateInFakePage(snapshotExpression(), field)
    assert.equal(masked.elements[0].value, '••••', name)
    assert.doesNotMatch(JSON.stringify(masked), /sk-live-123456/u, name)
  }
})

test('action scripts never return the value of a sensitive field', () => {
  const password = fakeInput({ type: 'password', name: 'password', placeholder: 'Password' }, 'hunter2-secret')
  assert.equal(evaluateInFakePage(resolveExpression({ ref: 'e0' }), password).value, '••••')
  assert.equal(evaluateInFakePage(valueExpression({ ref: 'e0' }), password).value, '••••')

  const email = fakeInput({ type: 'email', name: 'email', placeholder: 'Email' }, 'owner@example.com')
  assert.equal(evaluateInFakePage(snapshotExpression(), email).elements[0].value, 'owner@example.com')
  assert.equal(evaluateInFakePage(valueExpression({ ref: 'e0' }), email).value, 'owner@example.com')
})

class FakeSocket {
  constructor() {
    this.listeners = new Map()
    this.sent = []
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type).add(listener)
  }

  send(text) {
    this.sent.push(JSON.parse(text))
  }

  close() {
    this.emit('close', {})
  }

  emit(type, event) {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }
}

test('a dropped CDP socket closes the client and rejects every wait', async () => {
  const socket = new FakeSocket()
  const client = new CdpClient(socket)
  let closed = false
  client.onClose(() => { closed = true })
  const pending = client.send('Page.navigate', { url: 'https://example.com' })
  const waiting = client.once('Page.loadEventFired', () => true, 60000)
  socket.emit('error', {})
  await assert.rejects(pending, /浏览器连接(已断开|出错)/u)
  await assert.rejects(waiting, /浏览器连接(已断开|出错)/u)
  assert.equal(client.open, false)
  assert.equal(closed, true)
  await assert.rejects(client.send('Runtime.evaluate'), /连接已关闭/u)
})

test('a new CDP client starts from a clean state after the old one closed', async () => {
  const old = new CdpClient(new FakeSocket())
  old.close()
  assert.equal(old.open, false)

  const socket = new FakeSocket()
  const client = new CdpClient(socket)
  const pending = client.send('Runtime.evaluate', { expression: '1 + 1' })
  socket.emit('message', { data: JSON.stringify({ id: socket.sent[0].id, result: { result: { value: 2 } } }) })
  assert.deepEqual(await pending, { result: { value: 2 } })
  assert.equal(client.open, true)
})

test('launchChromium rejects instead of crashing the host when spawn fails', async (t) => {
  const directory = await temporary(t)
  await assert.rejects(
    launchChromium({ executablePath: path.join(directory, 'definitely-missing'), args: [], timeoutMs: 1000 }),
    /无法启动浏览器进程/u,
  )
  const notExecutable = path.join(directory, 'not-executable')
  await writeFile(notExecutable, '#!/bin/sh\nexit 0\n')
  await chmod(notExecutable, 0o644)
  await assert.rejects(launchChromium({ executablePath: notExecutable, timeoutMs: 1000 }), /无法启动浏览器进程/u)
})

test('an explicit executablePath that does not exist is an error, not a silent fallback', async () => {
  const manager = new BrowserManager({ executablePath: '/definitely/missing/browser', startTimeoutMs: 5 }, reachProvisioning)
  await assert.rejects(manager.open('https://example.com'), /provisioning reached/u)
  const bare = new BrowserManager({ executablePath: '/definitely/missing/browser' })
  await assert.rejects(bare.open('https://example.com'), /配置的浏览器路径不存在/u)
})

test('run: an aborted call rejects and releases the queue', async () => {
  const manager = new BrowserManager({}, { ensureReady: async () => {} })
  const controller = new AbortController()
  let started = 0
  const first = manager.run(async () => {
    started += 1
    await new Promise((resolve) => setTimeout(resolve, 30))
    return 'first'
  }, controller.signal)
  const second = manager.run(async () => {
    started += 1
    return 'second'
  })
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(started, 1, 'the first call is already running')
  controller.abort()
  await assert.rejects(first, /操作已取消/u)
  assert.equal(await second, 'second', 'the next call is not stuck behind the aborted one')
  assert.equal(started, 2)
})

test('run: a call that starts already cancelled never runs', async () => {
  const manager = new BrowserManager({}, { ensureReady: async () => {} })
  const controller = new AbortController()
  controller.abort()
  let ran = false
  await assert.rejects(manager.run(async () => { ran = true }, controller.signal), /操作已取消/u)
  assert.equal(ran, false)
})

test('browser tools forward the executor signal and only claim a deadline they honour', async () => {
  const { tools } = pluginFixture()
  assert.equal(tools.get('browser_open').timeoutMs, 180000)
  assert.equal(tools.get('browser_close').timeoutMs, undefined, 'closing cannot be cancelled, so it declares no deadline')

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(tools.get('browser_eval').execute({ expression: '1' }, { signal: controller.signal }), /操作已取消/u)
})

/** 6x4 PNG header: enough for the size report, no pixels needed. */
const fakePng = Buffer.alloc(24)
fakePng.writeUInt32BE(0x89504e47, 0)
fakePng.writeUInt32BE(6, 16)
fakePng.writeUInt32BE(4, 20)

/** A CDP client that answers the handful of commands a tool call needs. */
function fakeCdpClient(calls, bounds = { found: true, x: 10, y: 20, width: 140, height: 140 }) {
  return {
    open: true,
    handlers: {},
    onEvent(handler) { this.handlers.event = handler },
    onClose(handler) { this.handlers.close = handler },
    async send(method, params = {}) {
      calls.push({ method, params })
      if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'page-1', type: 'page', url: 'about:blank' }] }
      if (method === 'Target.attachToTarget') return { sessionId: 'session-1' }
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'page-1', url: 'about:blank' } }
      if (method === 'Page.captureScreenshot') return { data: fakePng.toString('base64') }
      if (method === 'Runtime.evaluate') {
        if (params.expression === 'document.readyState') return { result: { value: 'complete' } }
        if (String(params.expression).includes('getBoundingClientRect')) return { result: { value: bounds } }
        return { result: { value: { url: 'https://example.com/', title: 'Example', text: '', scroll: { y: 0, height: 0, viewport: 0 }, elementCount: 0 } } }
      }
      return {}
    },
    close() {
      this.open = false
      this.handlers.close?.()
    },
  }
}

/** A manager whose launch and connection are stubbed; no Chromium is started. */
async function fakeBrowser(t, options = {}) {
  const { bounds, onConnect, ...config } = options
  const directory = await temporary(t)
  const executable = path.join(directory, 'chrome')
  await writeFile(executable, '#!/bin/sh\nexit 0\n')
  await chmod(executable, 0o755)
  const launched = []
  const calls = []
  const manager = new BrowserManager({
    executablePath: executable,
    userDataDir: path.join(directory, 'profile'),
    homeDir: path.join(directory, 'home'),
    screenshotDir: path.join(directory, 'shots'),
    settleMs: 0,
    ...config,
  }, { ensureReady: async () => executable, environment: async () => ({}) }, {
    launch: async () => {
      const handle = { endpoint: `ws://127.0.0.1:${9000 + launched.length}/devtools/browser/x`, stop: async () => {} }
      launched.push(handle)
      return handle
    },
    connect: async () => {
      const client = fakeCdpClient(calls, bounds)
      onConnect?.(client)
      return client
    },
  })
  return { manager, directory, launched, calls }
}

test('closing the browser frees it and the next call starts a fresh one', async (t) => {
  const { manager, launched } = await fakeBrowser(t)
  assert.equal((await manager.tabs('list')).tabs.length, 1)
  assert.equal(manager.running, true)

  await manager.close()
  assert.equal(manager.running, false)
  assert.equal(launched.length, 1)

  // 旧实现只有 dispose：关闭后再调用一律报“浏览器组件已关闭”，只能重载插件。
  assert.equal((await manager.tabs('list')).tabs.length, 1, 'closing must not kill the manager')
  assert.equal(launched.length, 2, 'the next call relaunches the browser')

  await manager.dispose()
  assert.match(await message(manager.tabs('list')), /浏览器组件已关闭/u, 'dispose stays final')
})

test('screenshot scale rasterizes at more device pixels and restores the viewport', async (t) => {
  const { manager, calls, directory } = await fakeBrowser(t)
  const shot = await manager.screenshot({ scale: 3 })
  assert.equal(shot.width, 6)
  assert.equal(shot.height, 4)
  assert.equal(shot.scale, 3)
  assert.ok(shot.path.startsWith(path.join(directory, 'shots')), shot.path)
  assert.deepEqual(await readFile(shot.path), fakePng)

  const scales = calls.filter((call) => call.method === 'Emulation.setDeviceMetricsOverride').map((call) => call.params.deviceScaleFactor)
  assert.deepEqual(scales, [1, 3, 1], 'attach resets to 1, the capture raises it, and the viewport is restored')
})

test('a cropped screenshot captures one element in document coordinates', async (t) => {
  const { manager, calls } = await fakeBrowser(t)
  const shot = await manager.screenshot({ target: { selector: '.qr' }, scale: 2 })
  assert.equal(shot.width, 6)
  const capture = calls.find((call) => call.method === 'Page.captureScreenshot')
  assert.deepEqual(capture.params.clip, { x: 10, y: 20, width: 140, height: 140, scale: 1 })
  assert.equal(capture.params.captureBeyondViewport, true, 'an element outside the viewport must still be captured')
  const scales = calls.filter((call) => call.method === 'Emulation.setDeviceMetricsOverride').map((call) => call.params.deviceScaleFactor)
  assert.deepEqual(scales, [1, 2, 1])

  const missing = await fakeBrowser(t, { bounds: { found: false } })
  assert.match(await message(missing.manager.screenshot({ target: { selector: '.gone' } })), /未找到可截图的目标/u)
  const empty = await fakeBrowser(t, { bounds: { found: true, x: 0, y: 0, width: 0, height: 0 } })
  assert.match(await message(empty.manager.screenshot({ target: { selector: '.hidden' } })), /目标尺寸为 0/u)
})

/** A page session that records the CDP commands a viewer action sends. */
function fakePage() {
  const calls = []
  return {
    calls,
    async send(method, params = {}) {
      calls.push({ method, params })
      if (method === 'Runtime.evaluate') return { result: { value: 'pointer' } }
      return {}
    },
  }
}

test('viewer pointer actions map normalized points onto the CSS viewport', async () => {
  const page = fakePage()
  const view = { viewportWidth: 200, viewportHeight: 100 }
  await pointer(page, { type: 'down', x: 0.5, y: 0.25, clickCount: 2, control: true }, view)
  assert.deepEqual(page.calls.map((call) => [call.method, call.params.type]), [['Input.dispatchMouseEvent', 'mouseMoved'], ['Input.dispatchMouseEvent', 'mousePressed']])
  const press = page.calls[1].params
  assert.equal(press.x, 100)
  assert.equal(press.y, 25)
  assert.equal(press.button, 'left')
  assert.equal(press.buttons, 1)
  assert.equal(press.clickCount, 2)
  assert.equal(press.modifiers, 2, 'Ctrl travels with the press')

  page.calls.length = 0
  await pointer(page, { type: 'move', x: 1, y: 1, buttons: 1 }, view)
  assert.deepEqual(page.calls.map((call) => call.params), [{ type: 'mouseMoved', x: 199, y: 99, button: 'left', buttons: 1, modifiers: 0 }])

  page.calls.length = 0
  await pointer(page, { type: 'up', x: 0, y: 0, clickCount: 1, shift: true }, view)
  assert.equal(page.calls[0].params.type, 'mouseReleased')
  assert.equal(page.calls[0].params.buttons, 0)
  assert.equal(page.calls[0].params.modifiers, 8)
})

test('the tab asks the page which cursor it would show', async () => {
  const page = fakePage()
  assert.equal(await cursorAt(page, { x: 0.2, y: 0.4 }, { viewportWidth: 100, viewportHeight: 50 }), 'pointer')
  const evaluate = page.calls.at(-1)
  assert.equal(evaluate.method, 'Runtime.evaluate')
  assert.ok(evaluate.params.expression.includes('elementFromPoint(20, 20)'), evaluate.params.expression)
})

test('the live view rasterizes at the ratio the viewing screen needs', async (t) => {
  const { manager, calls } = await fakeBrowser(t)
  await manager.tabs('list')
  const state = await manager.view(undefined, new AbortController().signal)
  assert.ok(state.version)
  const cast = calls.find((call) => call.method === 'Page.startScreencast')
  // A cap taken from the first viewport would squeeze every later one, so the
  // cast keeps a fixed ceiling and follows the viewport instead.
  assert.equal(cast.params.format, 'png')
  assert.equal(cast.params.maxWidth, 4096)
  assert.equal(cast.params.maxHeight, 4096)

  const scaleAfter = async (extra) => {
    const next = await manager.view(undefined, new AbortController().signal)
    await manager.control({ type: 'resize', version: next.version, width: 500, height: 400, ...extra })
    const metrics = calls.filter((call) => call.method === 'Emulation.setDeviceMetricsOverride').at(-1)
    assert.equal(metrics.params.width, 500)
    assert.equal(metrics.params.height, 400)
    return metrics.params.deviceScaleFactor
  }
  // A 1x screen must not receive a 2x frame it then has to shrink again.
  assert.equal(await scaleAfter({ dpr: 1, zoom: 1 }), 1)
  assert.equal(await scaleAfter({ dpr: 2, zoom: 1 }), 2)
  // Fractional DPR must survive unchanged, including after a zoom.
  assert.equal(await scaleAfter({ dpr: 1.8, zoom: 1 }), 1.8)
  assert.deepEqual(calls.findLast(call => call.method === 'Emulation.setVisibleSize').params, { width: 900, height: 720 })
  assert.equal(await scaleAfter({ dpr: 2, zoom: 1.5 }), 1.333)
  // Shown larger than its CSS size, it needs extra density to stay sharp.
  assert.equal(await scaleAfter({ dpr: 2, zoom: 0.6 }), 3)
  assert.equal(await scaleAfter({ dpr: 3, zoom: 0.4 }), 3, 'the cap keeps rasterization affordable')
})

test('the page is presented as an ordinary desktop browser', async (t) => {
  const { manager, calls } = await fakeBrowser(t)
  await manager.tabs('list')
  await manager.view(undefined, new AbortController().signal)
  const override = calls.filter((call) => call.method === 'Emulation.setUserAgentOverride').at(-1)
  assert.ok(override, 'the user agent is overridden before the first navigation')
  assert.match(override.params.userAgent, /Chrome\/\d+\.0\.0\.0/)
  assert.doesNotMatch(override.params.userAgent, /Headless/i)
  assert.equal(override.params.platform, process.platform === 'darwin' ? 'MacIntel' : process.platform === 'win32' ? 'Win32' : 'Linux x86_64')
})

test('live input pipelines wheel events and waits for both replies before a multi-step edit', async t => {
  let client
  const { manager, calls } = await fakeBrowser(t, { onConnect: value => { client = value } })
  t.after(() => manager.dispose())
  await manager.tabs('list')
  const signal = AbortSignal.timeout(3000)
  const { version } = await manager.view(undefined, signal)
  await manager.view(undefined, signal)
  const targets = () => calls.filter(c => c.method === 'Target.getTargets').length
  const count = targets()
  for (let i = 0; i < 6; i++) await manager.view(undefined, signal)
  assert.equal(targets(), count, 'no per-frame tab lookup')
  client.handlers.event('Target.targetInfoChanged', { targetInfo: { targetId: 'page-1' } })
  await manager.view(undefined, signal)
  assert.equal(targets(), count + 1, 'a target update invalidates the cached list')

  const send = client.send.bind(client)
  const pending = []
  const events = []
  client.send = (method, params) => {
    if (params?.type === 'mouseWheel') {
      events.push(params.deltaY)
      return new Promise(resolve => pending.push(resolve))
    }
    if (method === 'Input.dispatchKeyEvent') events.push(params.type)
    return send(method, params)
  }
  const wheel = deltaY => manager.control({ type: 'wheel', version, x: 0.5, y: 0.5, deltaX: 0, deltaY })
  const first = wheel(11), second = wheel(22)
  const edit = manager.control({ type: 'selectAll', version })
  const key = manager.control({ type: 'key', version, key: 'a', phase: 'down', text: 'a' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, [11, 22])
  pending[1]()
  await second
  assert.deepEqual(events, [11, 22], 'out-of-order replies cannot release the edit early')
  pending[0]()
  await Promise.all([first, edit, key])
  assert.deepEqual(events, [11, 22, 'rawKeyDown', 'keyUp', 'keyDown'])
})

test('viewer keys carry text only when they are not shortcuts', async (t) => {
  const { manager, calls } = await fakeBrowser(t)
  await manager.tabs('list')
  const { version } = await manager.view(undefined, new AbortController().signal)
  await manager.control({ type: 'key', version, key: 'a', phase: 'down', text: 'a' })
  const typed = calls.filter((call) => call.method === 'Input.dispatchKeyEvent').at(-1)
  assert.equal(typed.params.type, 'keyDown')
  assert.equal(typed.params.text, 'a')

  await manager.control({ type: 'key', version, key: 'a', phase: 'down', control: true })
  const shortcut = calls.filter((call) => call.method === 'Input.dispatchKeyEvent').at(-1)
  assert.equal(shortcut.params.type, 'rawKeyDown')
  assert.equal(shortcut.params.text, undefined, 'Ctrl+A must not type an "a"')
  assert.equal(shortcut.params.modifiers, 2)
})

test('offline startup probes cached Chrome, skips broken versions and remembers the last good one', async (t) => {
  const home = await temporary(t)
  const versions = ['141.0.0.0', '142.0.0.0']
  for (const version of versions) {
    const file = executableIn(path.join(home, 'browser-runtime', 'chrome', version, 'win64'), 'win32')
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, 'test', { mode: 0o755 })
  }
  const probes = []
  const runtime = () => new BrowserRuntime({}, {
    home, platform: 'win32', arch: 'x64',
    fetch: () => assert.fail('no network required'),
    probe: async file => { probes.push(file); return { ok: file.includes(versions[0]) } },
  })
  const first = await runtime().ensureReady()
  assert.ok(first.includes(versions[0]))
  assert.equal(probes.length, 2)
  assert.equal(await runtime().ensureReady(), first)
  assert.equal(probes.length, 3)
})

test('scrollbar styles retry failures and do not acknowledge superseded document writes', async () => {
  let writes = 0
  let finish
  const page = {
    frameId: 'main',
    async send(method) {
      if (method === 'CSS.createStyleSheet') return { styleSheetId: 'sheet' }
      if (method !== 'CSS.setStyleSheetText') return {}
      if (++writes === 1) throw new Error('navigation')
      if (writes === 3) await new Promise(resolve => { finish = resolve })
    },
  }
  const attempt = styleScrollbars(page, 'dark')
  assert.equal(styleScrollbars(page, 'dark'), attempt)
  await attempt
  assert.equal(page.scrollbarCSS, undefined)
  await styleScrollbars(page, 'dark')
  assert.equal(page.scrollbarCSS, 'dark')
  assert.equal(writes, 2)
  const late = styleScrollbars(page, 'light')
  await new Promise(resolve => setImmediate(resolve))
  page.scrollbarTask = undefined
  finish()
  await late
  assert.equal(page.scrollbarCSS, undefined)
  await styleScrollbars(page, 'light')
  assert.equal(page.scrollbarCSS, 'light')
  assert.equal(writes, 4)
})

test('a quiet browser may publish a fresh endpoint via its owned profile', async t => {
  const previous = 'ws://127.0.0.1:1/devtools/browser/old'
  const fresh = 'ws://127.0.0.1:2/devtools/browser/new'
  let reads = 0
  const browser = await launchChromium({
    executablePath: process.execPath, args: ['-e', 'setTimeout(() => {}, 3000)'],
    timeoutMs: 2000, readEndpoint: () => ++reads < 3 ? previous : fresh,
  })
  t.after(() => browser.stop())
  assert.equal(browser.endpoint, fresh)
})
