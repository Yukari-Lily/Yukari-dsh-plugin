import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { BrowserManager, buildUserAgentOverride, launchWithSandbox, normalizeAcceptLanguage, sandboxDecision } from '../host/browser/lib/browser.js'
import { displayMode, PageSessions } from '../host/browser/lib/desktop.js'
import { CdpClient, launchChromium, virtualScreen } from '../host/browser/lib/cdp.js'
import { clickDwell, pointerPath, wheelSteps } from '../host/browser/lib/human.js'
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

function metadata(platform = 'linux64') {
  return {
    channels: {
      Canary: build('143.0.0.0', platform),
      Beta: build('142.0.0.0', platform),
      Stable: build('141.0.0.0', platform),
    },
  }
}

function installer(t, extra = {}) {
  const home = extra.home
  const fetch = async (url) => {
    if (url.includes('known-good')) {
      assert.ok(url.endsWith('/last-known-good-versions-with-downloads.json'))
      return response(JSON.stringify(metadata(extra.archivePlatform)))
    }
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
  const noStable = metadata()
  delete noStable.channels.Stable
  assert.throws(() => selectChromeBuild(noStable, 'linux64'), /Stable metadata/u)
  const unexpected = metadata()
  unexpected.channels.Stable.downloads.chrome[0].url = 'https://storage.googleapis.com/other/file.zip'
  assert.throws(() => selectChromeBuild(unexpected, 'linux64'), /no linux64 download/u)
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
  const listeners = process.listenerCount('exit')
  const manager = new BrowserManager({ executablePath: '/definitely/missing/browser', startTimeoutMs: 5 }, {
    ensureReady: async () => { throw new Error('provisioning failed') },
  })
  assert.match(await message(manager.open('https://example.com')), /provisioning failed/u)
  assert.equal(process.listenerCount('exit'), listeners, 'a failed launch must release the temporary profile cleanup')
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

function pluginFixture(runtimeState = { status: 'ready', executablePath: '/tmp/chrome' }, config = {}) {
  const tools = new Map()
  const routes = []
  const cleanups = []
  const ctx = {
    tools: { register: (tool) => tools.set(tool.name, tool) },
    webServer: { register(route) { routes.push(route); return () => { routes.length = 0 } } },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    effect: (callback) => { const cleanup = callback(); if (cleanup) cleanups.push(cleanup) },
    logger: () => ({ warn: () => {} }),
  }
  const runtime = new FakeRuntime(runtimeState)
  apply(ctx, { executablePath: runtimeState.executablePath, ...config }, { runtime })
  const state = async () => {
    const res = responseRecorder()
    await routes[0].handler({ url: '/browser/api/state', method: 'GET' }, res, { principal: { kind: 'owner' } })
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
  assert.equal(JSON.parse(res.body).state.persistentProfile, false)
  assert.equal(JSON.parse(res.body).state.running, false)
  assert.equal(res.headers['cache-control'], 'no-store')
  const wrongMethod = responseRecorder()
  await route.handler({ ...req, method: 'POST' }, wrongMethod, { principal: { kind: 'owner' } })
  assert.equal(wrongMethod.statusCode, 405)
})

test('site storage is opt-in and the close tool describes the selected profile', async t => {
  for (const settings of [{ persistProfile: true }, { userDataDir: 'my-test-profile' }]) {
    const { tools, state, cleanups } = pluginFixture(undefined, settings)
    t.after(async () => { for (const stop of cleanups) await stop() })
    assert.equal((await state()).state.persistentProfile, true)
    assert.match(tools.get('browser_close').description, /Saved site data will remain/)
  }
})

test('runtime API applies connection rejection before handling requests', async () => {
  const { route, state } = pluginFixture()
  await state() // Let the mount-time verification settle.
  const retry = responseRecorder()
  await route.handler({ url: '/browser/api/install/retry', method: 'POST' }, retry, { principal: { kind: 'owner' } })
  assert.equal(retry.statusCode, 200)
  assert.equal(JSON.parse(retry.body).state.status, 'ready')
})

test('sandbox policy keeps isolation on a normal host and explains container fallbacks', () => {
  assert.deepEqual(sandboxDecision({ sandbox: true }, { uid: 0, container: true }), { enabled: true, reason: 'configured', flag: '' })
  assert.deepEqual(sandboxDecision({ sandbox: false }, { uid: 1000, container: false }), { enabled: false, reason: 'configured', flag: '--no-sandbox' })
  assert.equal(sandboxDecision({ sandbox: 'auto' }, { uid: 1000, container: false }).enabled, true)
  assert.deepEqual(sandboxDecision({ sandbox: 'auto' }, { uid: 1000, container: true }), { enabled: true, reason: 'container', flag: '' })
  assert.deepEqual(sandboxDecision({ sandbox: 'auto' }, { uid: 0, container: false }), { enabled: false, reason: 'root', flag: '--no-sandbox' })
})

test('only auto mode in a container can retry an explicit sandbox startup failure', async () => {
  const attempts = []
  const options = { args: ['about:blank'] }
  const policy = (sandbox, container) => sandboxDecision({ sandbox }, { uid: 1000, container })
  const fail = code => async ({ args }) => {
    attempts.push(args)
    if (args.includes('--no-sandbox')) return { ready: true }
    throw Object.assign(new Error('startup failed'), { code })
  }
  const unavailable = fail('sandbox-unavailable')
  const { browser, sandbox } = await launchWithSandbox(unavailable, options, policy('auto', true))
  assert.equal(browser.ready, true)
  assert.equal(sandbox.enabled, false)
  assert.deepEqual(attempts, [['about:blank'], ['--no-sandbox', 'about:blank']])
  await assert.rejects(launchWithSandbox(unavailable, options, policy(true, true)), /startup failed/)
  await assert.rejects(launchWithSandbox(unavailable, options, policy('auto', false)), /startup failed/)
  await assert.rejects(launchWithSandbox(fail('other'), options, policy('auto', true)), /startup failed/)
  assert.equal(attempts.length, 5)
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
  const click = evaluateInFakePage(resolveExpression({ ref: 'e0' }), password)
  assert.equal(click.info.value, undefined)
  assert.doesNotMatch(JSON.stringify(click.info), /hunter2-secret/u)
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
      if (method === 'Storage.getCookies') return { cookies: [] }
      if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'page-1', type: 'page', url: 'about:blank' }] }
      if (method === 'Target.attachToTarget') return { sessionId: 'session-1' }
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'page-1', url: 'about:blank' } }
      if (method === 'Page.captureScreenshot') return { data: fakePng.toString('base64') }
      if (method === 'Runtime.callFunctionOn') {
        return { result: { value: params.functionDeclaration.includes('this.check()') ? true : bounds } }
      }
      if (method === 'Runtime.evaluate') {
        if (params.returnByValue === false) return { result: { objectId: 'click-target' } }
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
    launch: async options => {
      const handle = { options, endpoint: `ws://127.0.0.1:${9000 + launched.length}/devtools/browser/x`, stop: async () => {} }
      launched.push(handle)
      return handle
    },
    connect: async () => {
      const client = fakeCdpClient(calls, bounds)
      onConnect?.(client)
      return client
    },
  })
  t.after(() => manager.dispose())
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

test('adopted browsers also receive Browser.close during dispose', async (t) => {
  const directory = await temporary(t)
  const profileDir = path.join(directory, 'profile')
  await mkdir(profileDir, { recursive: true })
  const calls = []
  const portFile = path.join(profileDir, 'DevToolsActivePort')
  await writeFile(portFile, '9222\n/devtools/browser/adopted-test\n')
  const origConnect = CdpClient.connect
  CdpClient.connect = async () => fakeCdpClient(calls)
  t.after(() => { CdpClient.connect = origConnect })
  const manager = new BrowserManager({
    userDataDir: profileDir,
    homeDir: path.join(directory, 'home'),
    settleMs: 0,
  }, { ensureReady: async () => '' })
  await manager.tabs('list')
  await manager.dispose()
  assert.ok(calls.some(call => call.method === 'Browser.close'), 'adopted browser must receive Browser.close on dispose')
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
  assert.deepEqual(scales, [2, 3, 2], 'attach matches nativeScale (2), the capture raises it, and the viewport is restored')
})

test('a cropped screenshot captures one element in document coordinates', async (t) => {
  const { manager, calls } = await fakeBrowser(t)
  const shot = await manager.screenshot({ target: { selector: '.qr' }, scale: 2 })
  assert.equal(shot.width, 6)
  const capture = calls.find((call) => call.method === 'Page.captureScreenshot')
  assert.deepEqual(capture.params.clip, { x: 10, y: 20, width: 140, height: 140, scale: 1 })
  assert.equal(capture.params.captureBeyondViewport, true, 'an element outside the viewport must still be captured')
  const scales = calls.filter((call) => call.method === 'Emulation.setDeviceMetricsOverride').map((call) => call.params.deviceScaleFactor)
  assert.deepEqual(scales, [2], 'scale=2 already matches nativeScale without extra viewport churn')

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

test('viewer pointer events carry the original event age as a CDP timestamp', async () => {
  const page = fakePage()
  const view = { viewportWidth: 200, viewportHeight: 100 }
  const before = Date.now()
  await pointer(page, { type: 'move', x: 0.5, y: 0.5, buttons: 0, age: 120 }, view)
  const stamp = page.calls[0].params.timestamp
  assert.ok(Number.isFinite(stamp))
  assert.ok(Math.abs(stamp * 1000 - (before - 120)) < 200, 'timestamp keeps the original event time, not receive time')
  page.calls.length = 0
  await pointer(page, { type: 'move', x: 0.5, y: 0.5, buttons: 0 }, view)
  assert.equal('timestamp' in page.calls[0].params, false)
})

test('human pointer paths stay in bounds, end exactly on target and keep their total duration', () => {
  const seeded = () => {
    let state = 7
    return () => (state = state * 16807 % 2147483647) / 2147483647
  }
  const path = pointerPath({ x: 20, y: 30 }, { x: 600, y: 400 }, { width: 800, height: 600 }, seeded())
  assert.ok(path.length >= 14)
  assert.deepEqual([path.at(-1).x, path.at(-1).y], [600, 400])
  for (const point of path) {
    assert.ok(point.x >= 0 && point.x <= 799)
    assert.ok(point.y >= 0 && point.y <= 599)
    assert.ok(point.delay >= 0)
  }
  assert.ok(path.reduce((sum, point) => sum + point.delay, 0) <= 600)
  assert.deepEqual(pointerPath({ x: 20, y: 30 }, { x: 600, y: 400 }, { width: 800, height: 600 }, seeded()), path)

  const micro = pointerPath({ x: 10, y: 10 }, { x: 10, y: 10 }, { width: 800, height: 600 }, seeded())
  assert.ok(micro.length >= 2)
  assert.deepEqual([micro.at(-1).x, micro.at(-1).y], [10, 10])

  const dwell = clickDwell(seeded())
  assert.ok(dwell.beforePress >= 60 && dwell.beforePress <= 140)
  assert.ok(dwell.hold >= 55 && dwell.hold <= 120)

  const steps = wheelSteps(0, 150, seeded())
  assert.ok(steps.length >= 3 && steps.length <= 6)
  assert.equal(steps.reduce((sum, step) => sum + step.deltaY, 0), 150)
  assert.ok(steps.every(step => step.delay > 0))
  assert.deepEqual(wheelSteps(0, 0), [])
})

test('agent clicks approach the target along a path before pressing and release even on errors', async t => {
  let client
  const { manager, calls } = await fakeBrowser(t, {
    displayMode: 'headed', viewportWidth: 1280, viewportHeight: 900, onConnect: value => { client = value },
  })
  await manager.tabs('list')
  await manager.click({ selector: 'button' })
  const mouse = calls.filter(call => call.method === 'Input.dispatchMouseEvent')
  const pressIndex = mouse.findIndex(call => call.params.type === 'mousePressed')
  assert.ok(pressIndex > 1, 'motion precedes the press')
  assert.ok(mouse.slice(0, pressIndex).every(call => call.params.type === 'mouseMoved'))
  assert.ok(pressIndex >= 14, 'the click never teleports straight to the element')
  assert.deepEqual([mouse[pressIndex - 1].params.x, mouse[pressIndex - 1].params.y], [10, 20])
  assert.equal(mouse.at(-1).params.type, 'mouseReleased')
  assert.equal(mouse.at(-1).params.buttons, 0)

  const send = client.send.bind(client)
  client.send = async (method, params = {}) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') throw new Error('release failed')
    return send(method, params)
  }
  calls.length = 0
  await assert.rejects(manager.click({ selector: 'button' }), /release failed/u)
  assert.ok(calls.some(call => call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mousePressed'))
  assert.ok(calls.some(call => call.method === 'Runtime.releaseObject'))
})

test('a viewer can interrupt an approaching agent without a stray press or release', async t => {
  let version, interrupted = false
  const { manager, calls } = await fakeBrowser(t, {
    onConnect(client) {
      const send = client.send.bind(client)
      client.send = async (method, params) => {
        if (!interrupted && method === 'Input.dispatchMouseEvent') {
          interrupted = true
          await manager.control({ type: 'text', text: 'hello', version })
        }
        return send(method, params)
      }
    },
  })
  await manager.tabs('list')
  version = (await manager.view(undefined, AbortSignal.timeout(2000))).version
  await assert.rejects(manager.run(() => manager.click({ ref: 'e0' })), /点击已取消/)
  assert.ok(calls.some(call => call.method === 'Input.insertText'))
  assert.ok(calls.some(call => call.method === 'Runtime.releaseObject'))
  assert.ok(calls.filter(call => call.method === 'Input.dispatchMouseEvent').every(call => call.params.type === 'mouseMoved'))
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
  // Headless/virtual displays lock deviceScaleFactor to nativeScale (2 by default)
  // so Chromium never rescales cross-origin iframe viewports or shifts clicks.
  assert.equal(await scaleAfter({ dpr: 1, zoom: 1 }), 2)
  assert.equal(await scaleAfter({ dpr: 2, zoom: 1 }), 2)
  assert.equal(await scaleAfter({ dpr: 1.8, zoom: 1 }), 2)
  assert.equal(await scaleAfter({ dpr: 2, zoom: 1.5 }), 2)
  assert.equal(await scaleAfter({ dpr: 2, zoom: 0.6 }), 2)
  assert.equal(calls.some(call => call.method === 'Emulation.setVisibleSize'), false)
  // Physical headed monitors still follow fractional DPR/zoom directly.
  const headed = await fakeBrowser(t, { displayMode: 'headed' })
  await headed.manager.tabs('list')
  const hv = await headed.manager.view(undefined, new AbortController().signal)
  await headed.manager.control({ type: 'resize', version: hv.version, width: 500, height: 400, dpr: 1.8, zoom: 1 })
  assert.equal(headed.calls.filter(c => c.method === 'Emulation.setDeviceMetricsOverride').at(-1).params.deviceScaleFactor, 1.8)
  assert.deepEqual(headed.calls.findLast(call => call.method === 'Emulation.setVisibleSize').params, { width: 900, height: 720 })
})

test('desktop availability and explicit choices select a compatible browser', () => {
  const mode = (platform, env = {}, config = {}, path = 'chrome') => displayMode(config, path, platform, env)
  assert.equal(mode('win32'), 'headless')
  assert.equal(mode('win32', { SESSIONNAME: 'Services' }), 'headless')
  assert.equal(mode('darwin'), 'headed')
  assert.equal(mode('linux'), 'headless')
  assert.equal(mode('linux', { WAYLAND_DISPLAY: 'wayland-0' }), 'headed')
  assert.equal(mode('linux', { DISPLAY: ':1' }), 'headed')
  const container = { DSH_BROWSER_VIRTUAL_DISPLAY: '1' }
  assert.equal(mode('linux', container), 'virtual')
  assert.equal(mode('linux', { ...container, DISPLAY: ':0' }), 'headed')
  assert.equal(mode('linux', container, { displayMode: 'headless' }), 'headless')
  assert.equal(mode('linux', container, { arguments: ['--headless'] }), 'headless')
  assert.equal(mode('linux', container, {}, '/usr/bin/chrome-headless-shell'), 'headless')
  assert.equal(mode('linux', {}, { displayMode: 'virtual' }), 'virtual')
  assert.equal(mode('win32', container), 'headless')
  assert.equal(mode('win32', {}, { displayMode: 'headed' }), 'headed')
  assert.equal(mode('win32', {}, { displayMode: 'headless' }), 'headless')
  assert.equal(mode('win32', {}, { arguments: ['--headless=new'] }), 'headless')
  assert.equal(mode('linux', {}, { displayMode: 'headed' }), 'headed')
  assert.equal(mode('win32', {}, {}, 'C:/chrome-headless-shell.exe'), 'headless')
})

test('desktop Chrome uses its native identity, GPU and a restricted RTC network policy', async t => {
  const { manager, calls, launched } = await fakeBrowser(t, { displayMode: 'headed' })
  await manager.control({ type: 'start' })
  const { headed, args } = launched[0].options
  assert.equal(headed, true)
  assert.equal(args.some(arg => /headless|^--disable-gpu$|force-device-scale|run-all-compositor/.test(arg)), false)
  assert.equal(args.includes('--disable-gpu-compositing'), process.platform === 'win32')
  assert.equal(args.includes('--no-startup-window'), process.platform === 'win32')
  assert.ok(args.includes('--disable-blink-features=AutomationControlled'))
  assert.ok(args.includes('--force-webrtc-ip-handling-policy'))
  assert.ok(args.includes('--webrtc-ip-handling-policy=disable_non_proxied_udp'))
  assert.ok(args.includes('--lang=ja-JP'))
  assert.equal(calls.some(call => call.method === 'Page.addScriptToEvaluateOnNewDocument'), false)
  assert.equal(calls.some(call => call.method === 'Emulation.setUserAgentOverride'), false)
})

test('opt-in blockWebRtcApi deletes peer APIs in pages and subframes', async t => {
  const { manager, calls } = await fakeBrowser(t, { displayMode: 'headed', blockWebRtcApi: true })
  await manager.control({ type: 'start' })
  assert.ok(calls.some(call => call.method === 'Page.addScriptToEvaluateOnNewDocument'))
  assert.ok(calls.some(call => call.method === 'Target.setAutoAttach' && call.params?.filter?.[0]?.type === 'iframe'))
})

test('headless mode strips HeadlessChrome and sends matching Client Hints without wiping userAgentData', async t => {
  const override = buildUserAgentOverride(
    {
      product: 'Chrome/159.0.8154.59',
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36',
    },
    '',
    { headless: true, platform: 'linux', acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8' },
  )
  assert.equal(override.userAgent, 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36')
  assert.equal(override.acceptLanguage, 'zh-CN,zh,en')
  assert.equal(override.platform, 'Linux x86_64')
  assert.equal(override.userAgentMetadata.platform, 'Linux')
  assert.equal(override.userAgentMetadata.platformVersion, '')
  assert.ok(override.userAgentMetadata.brands.some(b => b.brand === 'Google Chrome' && b.version === '159'))
  assert.ok(override.userAgentMetadata.fullVersionList.some(b => b.brand === 'Google Chrome' && b.version === '159.0.8154.59'))

  const edgeOverride = buildUserAgentOverride(
    {
      product: 'Edg/132.0.2957.115',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/132.0.0.0 Safari/537.36 Edg/132.0.0.0',
    },
    '',
    { headless: true, platform: 'win32', acceptLanguage: 'ja-JP,ja,en' },
  )
  assert.doesNotMatch(edgeOverride.userAgent, /Headless(Chrome|Edg)/i)
  assert.ok(edgeOverride.userAgentMetadata.brands.some(b => b.brand === 'Microsoft Edge' && b.version === '132'))

  const { manager, calls, launched } = await fakeBrowser(t, { displayMode: 'headless', userAgent: 'Example/1' })
  await manager.control({ type: 'start' })
  const { headed, args } = launched[0].options
  assert.equal(headed, false)
  assert.ok(args.includes('--headless=new'))
  assert.equal(args.includes('--run-all-compositor-stages-before-draw'), false)
  assert.ok(args.includes('--disable-blink-features=AutomationControlled'))
  assert.ok(args.includes('--force-webrtc-ip-handling-policy'))
  assert.deepEqual(calls.find(c => c.method === 'Emulation.setUserAgentOverride').params, { userAgent: 'Example/1' })
  const view = await manager.view(undefined, AbortSignal.timeout(2000))
  await assert.rejects(manager.control({ type: 'window', version: view.version }), /没有可用/)
})

test('CdpClient failSession rejects hung session commands immediately and PageSessions retries after failure', async () => {
  const socket = new FakeSocket()
  const client = new CdpClient(socket)
  const pendingPage = client.send('Page.enable', {}, 's-1', 60000)
  const other = client.send('Runtime.evaluate', { expression: '1' }, 's-2', 60000)
  client.failSession('s-1', '目标已分离')
  await assert.rejects(pendingPage, /Page\.enable: 目标已分离/u)
  const otherMsg = socket.sent.find(m => m.sessionId === 's-2')
  socket.emit('message', { data: JSON.stringify({ id: otherMsg.id, result: { result: { value: 1 } } }) })
  assert.deepEqual(await other, { result: { value: 1 } })

  let attempts = 0
  const fakeClient = {
    async send(method) {
      if (method === 'Target.attachToTarget') return { sessionId: attempts === 0 ? 'bad-s' : 'good-s' }
      if (method === 'Page.enable' && attempts++ === 0) throw new Error('Page.enable timed out')
      return {}
    },
  }
  const sessions = new PageSessions(fakeClient, { blockWebRtcApi: false })
  await assert.rejects(sessions.attach('tab-1'), /无法初始化浏览器页面/u)
  assert.equal(await sessions.attach('tab-1'), 'good-s')
})

test('client Accept-Language is validated and followed before and after launch unless pinned', async t => {
  assert.equal(normalizeAcceptLanguage('ja-JP,ja;q=0.9,en;q=0.8'), 'ja-JP,ja,en')
  assert.equal(normalizeAcceptLanguage('bad\r\nheader'), undefined)

  const { manager, calls, launched } = await fakeBrowser(t, { displayMode: 'virtual' })
  manager.noteClientLanguage('ja-JP,ja;q=0.9,en-US;q=0.8')
  await manager.control({ type: 'start' })
  assert.ok(launched[0].options.args.includes('--lang=ja-JP'))
  assert.equal(launched[0].options.args.includes('--password-store=basic'), process.platform === 'linux')

  manager.noteClientLanguage('en-US,en;q=0.9')
  await new Promise(resolve => setImmediate(resolve))
  const override = calls.findLast(c => c.method === 'Emulation.setUserAgentOverride')?.params
  assert.equal(override?.acceptLanguage, 'en-US,en')
  assert.ok(override?.userAgentMetadata?.brands?.some(b => b.brand === 'Google Chrome'))

  const pinned = await fakeBrowser(t, { displayMode: 'virtual', acceptLanguage: 'zh-CN,zh;q=0.9' })
  pinned.manager.noteClientLanguage('fr-FR,fr;q=0.9')
  await pinned.manager.control({ type: 'start' })
  assert.ok(pinned.launched[0].options.args.includes('--lang=zh-CN'))
})

test('explicit scale and language stay consistent with the launch flags across resizes', async t => {
  assert.equal(virtualScreen(1.5), '2880x1620x24')
  assert.equal(virtualScreen(2), '3840x2160x24')
  assert.equal(virtualScreen(Infinity), '1920x1080x24')
  const { manager, calls, launched } = await fakeBrowser(t, {
    displayMode: 'headless', acceptLanguage: 'zh-CN,zh',
    arguments: ['--force-device-scale-factor=1.5', '--accept-lang=fr-FR,fr'],
  })
  await manager.tabs('list')
  manager.noteClientLanguage('en-US')
  const { version } = await manager.view(undefined, AbortSignal.timeout(2000))
  await manager.control({ type: 'resize', width: 430, height: 800, dpr: 3, zoom: 1, version })
  assert.equal(launched[0].options.virtualScale, 1.5)
  assert.deepEqual(launched[0].options.args.filter(a => a.startsWith('--force-device-scale-factor')), ['--force-device-scale-factor=1.5'])
  assert.equal(calls.findLast(c => c.method === 'Emulation.setUserAgentOverride').params.acceptLanguage, 'fr-FR,fr')
  assert.equal(calls.findLast(c => c.method === 'Emulation.setDeviceMetricsOverride').params.deviceScaleFactor, 1.5)
})

test('headless and virtual launches enable software WebGL and pin Accept-Language natively', async t => {
  const headless = await fakeBrowser(t, { displayMode: 'headless', acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8' })
  await headless.manager.control({ type: 'start' })
  t.after(() => headless.manager.dispose())
  assert.ok(headless.launched[0].options.args.includes('--enable-unsafe-swiftshader'))
  assert.equal(headless.launched[0].options.args.includes('--ignore-gpu-blocklist'), false)
  assert.ok(headless.launched[0].options.args.includes('--accept-lang=zh-CN,zh,en'))
  assert.ok(headless.launched[0].options.args.includes('--lang=zh-CN'))

  const virtual = await fakeBrowser(t, {
    displayMode: 'virtual',
    arguments: ['--accept-lang=fr-FR'],
  })
  await virtual.manager.control({ type: 'start' })
  t.after(() => virtual.manager.dispose())
  const virtualArgs = virtual.launched[0].options.args
  assert.equal(virtualArgs.filter(arg => arg === '--enable-unsafe-swiftshader').length, 1)
  assert.equal(virtualArgs.filter(arg => arg === '--ignore-gpu-blocklist').length, process.platform === 'linux' ? 1 : 0)
  assert.equal(virtualArgs.includes('--disable-gpu-compositing'), process.platform === 'linux', 'virtual display keeps compositing on fast Skia CPU')
  assert.equal(virtualArgs.filter(arg => arg.startsWith('--accept-lang=')).length, 1)
  assert.ok(virtualArgs.includes('--accept-lang=fr-FR'))
  assert.ok(virtualArgs.includes('--lang=fr-FR'))

  const deduped = await fakeBrowser(t, {
    displayMode: 'virtual',
    arguments: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  })
  await deduped.manager.control({ type: 'start' })
  t.after(() => deduped.manager.dispose())
  assert.equal(deduped.launched[0].options.args.filter(arg => arg === '--enable-unsafe-swiftshader').length, 1)
  assert.equal(deduped.launched[0].options.args.filter(arg => arg === '--ignore-gpu-blocklist').length, 1)

  const headed = await fakeBrowser(t, { displayMode: 'headed' })
  await headed.manager.control({ type: 'start' })
  t.after(() => headed.manager.dispose())
  assert.equal(headed.launched[0].options.args.some(arg => /enable-unsafe-swiftshader|ignore-gpu-blocklist/.test(arg)), false)
})

test('PageSessions deduplicates concurrent attach and event prepare calls on the same session', async () => {
  let enables = 0
  const fakeClient = {
    async send(method) {
      if (method === 'Page.enable') {
        enables++
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      if (method === 'Target.attachToTarget') return { sessionId: 'same-s' }
      return {}
    },
  }
  const sessions = new PageSessions(fakeClient, { blockWebRtcApi: false })
  sessions.event('Target.attachedToTarget', { sessionId: 'same-s', targetInfo: { targetId: 't1', type: 'page' }, waitingForDebugger: true })
  const [a, b] = await Promise.all([sessions.attach('t1'), sessions.attach('t1')])
  assert.equal(a, 'same-s')
  assert.equal(b, 'same-s')
  assert.equal(enables, 1)
})

test('the Windows installation probe never opens the personal profile', async () => {
  let profile
  const launch = await probeLaunch('chrome.exe', {
    platform: 'win32',
    execFile: async (_, args) => {
      profile = args.find(value => value.startsWith('--user-data-dir=')).slice('--user-data-dir='.length)
      assert.ok(existsSync(profile))
      assert.ok(args.includes('--headless=new'))
      assert.equal(args.at(-1), 'about:blank')
      return { stdout: '<html></html>' }
    },
  })
  assert.equal(launch.ok, true)
  assert.ok(profile && !existsSync(profile))
})

test('live input pipelines wheel events and waits for both replies before a multi-step edit', async t => {
  let client
  const { manager, calls } = await fakeBrowser(t, { onConnect: value => { client = value } })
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

test('a late still cannot restore the previous viewport over a newer resize', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  let version, taking = false, raced = false
  const { manager, calls } = await fakeBrowser(t, { displayMode: 'headless', onConnect(client) {
    const send = client.send.bind(client)
    client.send = async (method, params) => {
      if (method === 'Page.captureScreenshot') {
        taking = true
        started.resolve()
        await release.promise
        taking = false
      }
      if (method === 'Emulation.setDeviceMetricsOverride' && taking) raced = true
      return send(method, params)
    }
  } })
  await manager.control({ type: 'start' })
  const poll = async () => {
    while (!taking) {
      const view = await manager.view(undefined, AbortSignal.timeout(2000), state => { version = state.version })
      if (view.frame || view.changed) return
    }
  }
  const pending = poll()
  await started.promise
  const resize = manager.control({ type: 'resize', version, width: 410, height: 620, dpr: 1.5, zoom: 1 })
  await new Promise(resolve => setImmediate(resolve))
  release.resolve()
  await Promise.all([pending, resize])
  assert.equal(raced, false)
  assert.equal(calls.filter(c => c.method === 'Page.captureScreenshot').length, 1)
  assert.equal(calls.findLast(c => c.method === 'Emulation.setDeviceMetricsOverride').params.width, 410)
})

test('interactive start and new tab default to google.com while agent tabs stay blank and startUrl overrides', async t => {
  const { manager, calls } = await fakeBrowser(t, { displayMode: 'headless' })
  await manager.control({ type: 'start' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.find(c => c.method === 'Page.navigate')?.params?.url, 'https://www.google.com/')

  await manager.control({ type: 'new' })
  assert.equal(calls.findLast(c => c.method === 'Target.createTarget')?.params?.url, 'https://www.google.com/')

  await manager.tabs('new')
  assert.equal(calls.findLast(c => c.method === 'Target.createTarget')?.params?.url, 'about:blank')

  const blank = await fakeBrowser(t, { displayMode: 'headless', startUrl: '' })
  await blank.manager.control({ type: 'start' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(blank.calls.some(c => c.method === 'Page.navigate'), false)
  await blank.manager.control({ type: 'new' })
  assert.equal(blank.calls.findLast(c => c.method === 'Target.createTarget')?.params?.url, 'about:blank')

  const custom = await fakeBrowser(t, { displayMode: 'headless', startUrl: 'https://example.org/' })
  await custom.manager.control({ type: 'start' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(custom.calls.find(c => c.method === 'Page.navigate')?.params?.url, 'https://example.org/')

  const blocked = await fakeBrowser(t, { displayMode: 'headless', startUrl: 'http://127.0.0.1:8080/', allowLocalUrls: false })
  await blocked.manager.control({ type: 'start' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(blocked.calls.some(c => c.method === 'Page.navigate'), false)

  const existing = await fakeBrowser(t, {
    displayMode: 'headless',
    onConnect(client) {
      const send = client.send.bind(client)
      client.send = async (method, params) => {
        if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'page-1', url: 'https://example.com/' } }
        return send(method, params)
      }
    },
  })
  await existing.manager.control({ type: 'start' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(existing.calls.some(c => c.method === 'Page.navigate'), false)
})

test('tabs keep stable order, open next to opener, close to neighbor and bypass stale view checks', async t => {
  let targets = [
    { targetId: 't1', type: 'page', title: 'One', url: 'https://one.test/' },
    { targetId: 't2', type: 'page', title: 'Two', url: 'https://two.test/' },
    { targetId: 't3', type: 'page', title: 'Three', url: 'https://three.test/' },
  ]
  let client
  const { manager, calls } = await fakeBrowser(t, {
    displayMode: 'headed',
    onConnect(c) {
      client = c
      const send = c.send.bind(c)
      c.send = async (method, params = {}) => {
        if (method === 'Target.getTargets') {
          calls.push({ method, params })
          return { targetInfos: [...targets].reverse() }
        }
        if (method === 'Target.attachToTarget') {
          calls.push({ method, params })
          return { sessionId: `s-${params.targetId}` }
        }
        if (method === 'Target.closeTarget') {
          calls.push({ method, params })
          targets = targets.filter(info => info.targetId !== params.targetId)
          // Simulate Chromium emitting targetDestroyed before closeTarget resolves.
          c.handlers.event('Target.targetDestroyed', { targetId: params.targetId })
          return { success: true }
        }
        return send(method, params)
      }
    },
  })
  // Initial list locks reversed snapshot order [t3, t2, t1].
  const initial = (await manager.tabs('list')).tabs.map(tab => tab.index + ':' + tab.url)
  assert.deepEqual(initial, ['0:https://three.test/', '1:https://two.test/', '2:https://one.test/'])

  // Reverse targets again; order must stay [t3, t2, t1].
  targets = [targets[2], targets[0], targets[1]]
  assert.deepEqual((await manager.tabs('list')).tabs.map(tab => tab.url), [
    'https://three.test/', 'https://two.test/', 'https://one.test/',
  ])

  // Popup opened from t2 inserts right after t2 -> [t3, t2, p1, t1].
  targets.push({ targetId: 'p1', type: 'page', title: 'Pop', url: 'https://pop.test/' })
  client.handlers.event('Target.targetCreated', { targetInfo: { targetId: 'p1', type: 'page', openerId: 't2', url: 'https://pop.test/' } })
  assert.deepEqual((await manager.tabs('list')).tabs.map(tab => tab.url), [
    'https://three.test/', 'https://two.test/', 'https://pop.test/', 'https://one.test/',
  ])

  // Interactive select with a stale version succeeds and skips summary evaluation.
  const evalBefore = calls.filter(c => c.method === 'Runtime.evaluate').length
  await manager.control({ type: 'select', id: 't2', version: 'stale-version' })
  assert.equal((await manager.tabs('list')).tabs.find(tab => tab.active)?.url, 'https://two.test/')
  const evalAfterFirst = calls.filter(c => c.method === 'Runtime.evaluate').slice(evalBefore)
  assert.equal(evalAfterFirst.length, 1, 'only first attach measures nativeScale')
  assert.equal(evalAfterFirst[0].params.expression, 'window.devicePixelRatio')

  // Closing active t2 selects its right neighbor p1 (not index 0 = t3) and reuses cached nativeScale.
  const evalBeforeClose = calls.filter(c => c.method === 'Runtime.evaluate').length
  await manager.control({ type: 'close', id: 't2', version: 'stale-version' })
  assert.equal(calls.filter(c => c.method === 'Runtime.evaluate').length, evalBeforeClose)
  const afterCloseActive = (await manager.tabs('list')).tabs
  assert.deepEqual(afterCloseActive.map(tab => tab.url), ['https://three.test/', 'https://pop.test/', 'https://one.test/'])
  assert.equal(afterCloseActive.find(tab => tab.active)?.url, 'https://pop.test/')

  // Closing inactive t3 keeps p1 active without changing focus.
  await manager.control({ type: 'close', id: 't3', version: 'stale-version' })
  assert.equal((await manager.tabs('list')).tabs.find(tab => tab.active)?.url, 'https://pop.test/')

  // Self-closing active p1 (window.close()) moves to remaining neighbor t1.
  targets = targets.filter(info => info.targetId !== 'p1')
  client.handlers.event('Target.targetDestroyed', { targetId: 'p1' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await manager.tabs('list')).tabs.find(tab => tab.active)?.url, 'https://one.test/')

  // Non-interactive tabs('close') omits the closed tab even if getTargets lags.
  const lagTargets = [{ targetId: 'x1', type: 'page', title: 'A', url: 'https://a.test/' }, { targetId: 'x2', type: 'page', title: 'B', url: 'https://b.test/' }]
  const lag = await fakeBrowser(t, {
    displayMode: 'headed',
    onConnect(c) {
      const send = c.send.bind(c)
      c.send = async (method, params = {}) => {
        if (method === 'Target.getTargets') return { targetInfos: lagTargets }
        if (method === 'Target.closeTarget') return { success: true }
        return send(method, params)
      }
    },
  })
  await lag.manager.tabs('new')
  assert.equal(lag.calls.findLast(c => c.method === 'Target.createTarget')?.params?.background, true)
  const closed = await lag.manager.tabs('close', 1)
  assert.deepEqual(closed.tabs.map(tab => tab.url), ['https://a.test/'])
})

test('cancelling a running tool keeps the browser handle, reconnects to the same tab, and close still stops it', async t => {
  let stopped = 0
  let targets = [
    { targetId: 'tab-a', type: 'page', title: 'A', url: 'https://a.test/' },
    { targetId: 'tab-b', type: 'page', title: 'B', url: 'https://b.test/' },
  ]
  const directory = await temporary(t)
  const executable = path.join(directory, 'chrome')
  await writeFile(executable, '#!/bin/sh\nexit 0\n')
  await chmod(executable, 0o755)
  let launches = 0
  let currentClient
  const manager = new BrowserManager({
    executablePath: executable,
    userDataDir: path.join(directory, 'profile'),
    homeDir: path.join(directory, 'home'),
    screenshotDir: path.join(directory, 'shots'),
    settleMs: 0,
  }, { ensureReady: async () => executable, environment: async () => ({}) }, {
    launch: async options => {
      launches++
      return { options, endpoint: 'ws://127.0.0.1:9123/devtools/browser/keep', stop: async () => { stopped++ } }
    },
    connect: async () => {
      const client = currentClient = fakeCdpClient([])
      const send = client.send.bind(client)
      const listeners = []
      client.onClose = (fn) => { listeners.push(fn) }
      client.close = () => {
        client.open = false
        for (const fn of [...listeners]) fn()
      }
      client.send = async (method, params = {}) => {
        if (method === 'Target.getTargets') return { targetInfos: targets }
        if (method === 'Target.attachToTarget') return { sessionId: `s-${params.targetId}` }
        return send(method, params)
      }
      return client
    },
  })
  t.after(() => manager.dispose())
  await manager.tabs('select', 1)
  assert.equal((await manager.tabs('list')).tabs.find(tab => tab.active)?.url, 'https://b.test/')

  const hang = () => new Promise((_resolve, reject) => {
    currentClient.onClose(() => reject(new Error('socket closed')))
  })
  const ac = new AbortController()
  const slow = manager.run(hang, ac.signal)
  await new Promise(resolve => setImmediate(resolve))
  ac.abort()
  await assert.rejects(slow, /操作已取消/)
  assert.equal(manager.hasProcess, true)
  assert.equal(stopped, 0)

  // Next tool call reconnects to the existing process and resumes tab B (no new blank tab).
  const snap = await manager.run(() => manager.snapshot())
  assert.equal(launches, 1)
  assert.equal((await manager.tabs('list')).tabs.find(tab => tab.active)?.url, 'https://b.test/')
  assert.ok(snap)

  // Cancelling again and calling close() must stop the retained process handle.
  const ac2 = new AbortController()
  const slow2 = manager.run(hang, ac2.signal)
  await new Promise(resolve => setImmediate(resolve))
  ac2.abort()
  await assert.rejects(slow2, /操作已取消/)
  assert.equal(manager.hasProcess, true)
  await manager.close()
  assert.equal(stopped, 1)
  assert.equal(manager.hasProcess, false)
})

test('persistent profile saves and clears session cookies on graceful close while temporary profile skips them', async t => {
  const dir = await temporary(t)
  const profile = path.join(dir, 'profile')
  const cookieFile = path.join(profile, 'dsh-session-cookies.json')
  let cookies = [
    { name: 'cookie2', value: 's1', domain: '.goofish.com', path: '/', expires: -1, session: true, httpOnly: true, secure: true, sameSite: 'None' },
    { name: '__Host-id', value: 'h1', domain: 'example.com', path: '/', expires: -1, session: true, secure: true },
    { name: 'unb', value: 'perm', domain: '.goofish.com', path: '/', expires: 1900000000, session: false },
  ]
  const restored = []
  const executable = path.join(dir, 'chrome')
  await writeFile(executable, '#!/bin/sh\nexit 0\n')
  await chmod(executable, 0o755)
  const make = (userDataDir) => new BrowserManager({
    executablePath: executable,
    userDataDir,
    homeDir: path.join(dir, 'home'),
    screenshotDir: path.join(dir, 'shots'),
    settleMs: 0,
  }, { ensureReady: async () => executable, environment: async () => ({}) }, {
    launch: async options => ({ options, endpoint: 'ws://127.0.0.1:9124/devtools/browser/ck', stop: async () => {} }),
    connect: async () => {
      const client = fakeCdpClient([])
      const send = client.send.bind(client)
      client.send = async (method, params = {}) => {
        if (method === 'Storage.getCookies') return { cookies }
        if (method === 'Storage.setCookies') { restored.push(...params.cookies); return {} }
        return send(method, params)
      }
      return client
    },
  })

  const first = make(profile)
  await first.tabs('list')
  await first.close()
  assert.equal(existsSync(cookieFile), true)

  const second = make(profile)
  await second.tabs('list')
  assert.deepEqual(restored.map(c => c.name), ['cookie2', '__Host-id'])
  assert.equal(restored.find(c => c.name === '__Host-id').url, 'https://example.com/')
  assert.equal(restored.find(c => c.name === '__Host-id').domain, undefined)
  // Logging out clears session cookies -> file is removed on next close.
  cookies = [{ name: 'unb', value: 'perm', domain: '.goofish.com', path: '/', expires: 1900000000, session: false }]
  await second.close()
  assert.equal(existsSync(cookieFile), false)

  const temp = make(undefined)
  t.after(() => temp.dispose())
  await temp.tabs('list')
  await temp.close()
  assert.equal(existsSync(cookieFile), false)
})

test('expired and consumed cookie snapshots are never replayed after a failed save', async t => {
  const dir = await temporary(t)
  const profile = path.join(dir, 'profile')
  const cookieFile = path.join(profile, 'dsh-session-cookies.json')
  const executable = path.join(dir, 'chrome')
  await writeFile(executable, '#!/bin/sh\nexit 0\n')
  await chmod(executable, 0o755)
  const { mkdirSync, writeFileSync } = await import('node:fs')
  mkdirSync(profile, { recursive: true })
  const staleAt = Date.now() - 15 * 24 * 60 * 60 * 1000
  writeFileSync(cookieFile, JSON.stringify({
    version: 1,
    savedAt: staleAt,
    cookies: [{ name: 'cookie2', value: 'old', domain: '.goofish.com', path: '/', expires: -1, session: true }],
  }))
  const restored = []
  let failGetCookies = false
  const make = () => new BrowserManager({
    executablePath: executable,
    userDataDir: profile,
    homeDir: path.join(dir, 'home'),
    screenshotDir: path.join(dir, 'shots'),
    settleMs: 0,
  }, { ensureReady: async () => executable, environment: async () => ({}) }, {
    launch: async options => ({ options, endpoint: 'ws://127.0.0.1:9125/devtools/browser/ck2', stop: async () => {} }),
    connect: async () => {
      const client = fakeCdpClient([])
      const send = client.send.bind(client)
      client.send = async (method, params = {}) => {
        if (method === 'Storage.getCookies') {
          if (failGetCookies) throw new Error('getCookies boom')
          return { cookies: [{ name: 'cookie2', value: 'fresh', domain: '.goofish.com', path: '/', expires: -1, session: true }] }
        }
        if (method === 'Storage.setCookies') { restored.push(...params.cookies); return {} }
        return send(method, params)
      }
      return client
    },
  })

  const expired = make()
  await expired.tabs('list')
  assert.deepEqual(restored, [])
  assert.equal(existsSync(cookieFile), false)
  // Save fresh cookie, then a failing getCookies must leave no replayable file.
  await expired.close()
  assert.equal(existsSync(cookieFile), true)

  const warnings = []
  const origWarn = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  t.after(() => { console.warn = origWarn })
  const second = make()
  await second.tabs('list')
  assert.equal(restored.length, 1)
  assert.equal(existsSync(cookieFile), false)
  failGetCookies = true
  await second.close()
  assert.equal(existsSync(cookieFile), false)
  const third = make()
  await third.tabs('list')
  assert.equal(restored.length, 1)
  await third.close()
  assert.ok(warnings.some(line => line.includes('getCookies boom')), `expected warning, got: ${warnings.join('; ')}`)
})

test('closing a viewer drops its queued actions without cancelling the agent or losing a release', async t => {
  const { manager, calls } = await fakeBrowser(t)
  await manager.tabs('list')
  const { version, active } = await manager.view(undefined, AbortSignal.timeout(2000))
  const gate = Promise.withResolvers()
  const agent = manager.run(() => gate.promise)
  const viewer = new AbortController()
  const point = { version, x: 0.5, y: 0.5 }
  await manager.control({ ...point, type: 'down' }, viewer.signal)
  const close = manager.control({ type: 'close', id: active, version }, viewer.signal)
  const type = manager.control({ type: 'text', text: 'late', version }, viewer.signal)
  const up = manager.control({ ...point, type: 'up' }, viewer.signal)
  viewer.abort()
  gate.resolve('done')
  await Promise.all([close, type].map(job => assert.rejects(job, { name: 'AbortError' })))
  await up
  assert.equal(await agent, 'done')
  assert.ok(manager.running)
  assert.equal(calls.some(c => ['Target.closeTarget', 'Input.insertText'].includes(c.method)), false)
  assert.equal(calls.findLast(c => c.method === 'Input.dispatchMouseEvent').params.type, 'mouseReleased')
})

test('queued navigation cannot land on a newly selected tab and hot input has a short deadline', async t => {
  const sent = []
  const { manager } = await fakeBrowser(t, {
    onConnect(client) {
      const send = client.send.bind(client)
      client.send = async (method, params, sessionId, timeout) => {
        if (method === 'Target.getTargets') return { targetInfos: ['a', 'b'].map(targetId => ({ type: 'page', url: 'https://example.org/', targetId })) }
        if (method === 'Target.attachToTarget') return { sessionId: 'session-' + params.targetId }
        sent.push({ method, sessionId, timeout })
        return send(method, params)
      }
    },
  })
  await manager.tabs('list')
  const { version, active } = await manager.view(undefined, AbortSignal.timeout(2000))
  assert.equal(active, 'a')
  await manager.control({ type: 'text', text: 'a', version })
  await manager.control({ type: 'key', key: 'Enter', version })
  await manager.control({ type: 'copy', version })
  await manager.control({ type: 'move', x: 0.3, y: 0.2, version })
  for (const method of ['Input.insertText', 'Input.dispatchKeyEvent', 'Runtime.evaluate', 'Input.dispatchMouseEvent']) {
    assert.ok(sent.findLast(call => call.method === method)?.timeout <= 3000, method)
  }
  const switched = manager.control({ type: 'select', id: 'b', version })
  const commands = ['back', 'forward', 'reload', 'open'].map(type =>
    assert.rejects(manager.control({ type, version, expectedTargetId: 'a', url: 'https://example.org/second' }), { status: 409 }))
  await Promise.all([switched, ...commands])
  assert.equal(sent.some(call => ['Page.reload', 'Page.navigate', 'Page.navigateToHistoryEntry'].includes(call.method)), false)
})

test('toolbar navigation ignores stale versions, dialogs unblock, resize skips awaiting CSS, and landing falls back to target URL', async t => {
  const dir = await temporary(t)
  const executable = path.join(dir, 'chrome')
  await writeFile(executable, '#!/bin/sh\nexit 0\n')
  await chmod(executable, 0o755)
  const handledDialogs = []
  let cssStarted = false
  let evalFails = false
  let navigated = 0
  let reloaded = 0
  let historyNavs = 0
  let currentClient
  const manager = new BrowserManager({
    executablePath: executable,
    homeDir: path.join(dir, 'home'),
    screenshotDir: path.join(dir, 'shots'),
    settleMs: 0,
  }, { ensureReady: async () => executable, environment: async () => ({}) }, {
    launch: async options => ({ options, endpoint: 'ws://127.0.0.1:9126/devtools/browser/unfreeze', stop: async () => {} }),
    connect: async () => {
      const client = currentClient = fakeCdpClient([])
      const send = client.send.bind(client)
      client.send = async (method, params = {}, sessionId, timeoutMs) => {
        if (method === 'Target.getTargets') {
          return { targetInfos: [{ targetId: 't1', type: 'page', title: 'One', url: 'https://example.com/' }] }
        }
        if (method === 'Target.getTargetInfo') {
          return { targetInfo: { targetId: 't1', type: 'page', url: 'https://example.com/' } }
        }
        if (method === 'Target.attachToTarget') return { sessionId: 's-t1' }
        if (method === 'Page.handleJavaScriptDialog') {
          handledDialogs.push(params)
          return {}
        }
        if (method === 'Page.getNavigationHistory') {
          return { currentIndex: 1, entries: [{ id: 1, url: 'https://prev.example/' }, { id: 2, url: 'https://example.com/' }] }
        }
        if (method === 'Page.navigateToHistoryEntry') { historyNavs++; return {} }
        if (method === 'Page.reload') { reloaded++; return {} }
        if (method === 'Page.navigate') { navigated++; return { frameId: 'f1' } }
        if (method === 'Runtime.evaluate' && params.expression === 'location.href' && evalFails) {
          throw new Error('Runtime.evaluate timed out')
        }
        if (method === 'CSS.enable') {
          cssStarted = true
          // Simulate a hung renderer inspector call; resize must not wait for it.
          return new Promise(() => {})
        }
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1' } } }
        if (method === 'DOM.enable') return {}
        if (method === 'Emulation.setDeviceMetricsOverride' || method === 'Emulation.setVisibleSize') {
          assert.equal(timeoutMs, 8000)
          return {}
        }
        return send(method, params, sessionId, timeoutMs)
      }
      return client
    },
  })
  t.after(() => manager.dispose())

  await manager.tabs('list')
  const view = await manager.view(undefined, AbortSignal.timeout(2000))
  assert.ok(view?.version)

  // A stale frame may still address its own tab, never the newly active one.
  for (const type of ['open', 'back', 'forward', 'reload']) {
    const command = { type, url: 'https://example.net/', version: 'stale-version' }
    await assert.rejects(manager.control(command), { status: 409 })
    await assert.rejects(manager.control({ ...command, expectedTargetId: 'another' }), { status: 409 })
  }
  await manager.control({ type: 'back', version: 'stale-version', expectedTargetId: 't1' })
  await manager.control({ type: 'reload', version: 'stale-version', expectedTargetId: 't1' })
  evalFails = true
  await manager.control({ type: 'open', url: 'https://example.com/', version: 'stale-version', expectedTargetId: 't1' })
  assert.equal(historyNavs, 1)
  assert.equal(reloaded, 1)
  assert.equal(navigated, 1)
  await assert.rejects(manager.control({ type: 'down', x: 0.5, y: 0.5, version: 'stale-version' }), { status: 409 })

  // Resize returns immediately even if CSS.enable never settles.
  await manager.control({ type: 'resize', version: view.version, width: 500, height: 600, dpr: 1, zoom: 1, dark: true })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cssStarted, true)

  // No viewer of a background tab can consent to discarding edits.
  currentClient.handlers.event('Page.javascriptDialogOpening', { type: 'alert' }, 's-t1')
  currentClient.handlers.event('Page.javascriptDialogOpening', { type: 'beforeunload' }, 's-other')
  currentClient.handlers.event('Page.javascriptDialogOpening', { type: 'beforeunload' }, 's-t1')
  assert.deepEqual(handledDialogs, [{ accept: false }, { accept: false }])
  const { leaveId } = await manager.view(undefined, AbortSignal.timeout(2000))
  assert.ok(leaveId)
  await assert.rejects(manager.control({ type: 'leave', id: 'old', accept: true }), { status: 409 })
  await manager.control({ type: 'leave', id: leaveId, accept: true })
  await assert.rejects(manager.control({ type: 'leave', id: leaveId, accept: true }), { status: 409 })
  assert.deepEqual(handledDialogs.at(-1), { accept: true })
})

test('stream client enforces command timeout and bypasses a stalled HTTP fallback once WebSocket reconnects', async () => {
  const vm = await import('node:vm')
  const streamSource = await readFile(path.resolve(import.meta.dirname, '..', 'client', 'browser', 'stream.js'), 'utf8')
  const timers = []
  let activeWs
  class FakeWebSocket {
    constructor() {
      this.readyState = 0
      this.sent = []
      activeWs = this
    }
    send(data) { this.sent.push(JSON.parse(data)) }
    close() { this.readyState = 3; this.onclose?.() }
  }
  const origSetTimeout = globalThis.setTimeout
  const sandbox = {
    API: { browser: '/browser/api' },
    location: { href: 'http://localhost:3000/' },
    URL,
    DOMException,
    AbortController,
    WebSocket: FakeWebSocket,
    createImageBitmap: async () => ({ width: 10, height: 10, close() {} }),
    Blob,
    postJson: (_url, _body, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    }),
    getJson: () => new Promise(() => {}),
    setTimeout: (fn, ms) => {
      const handle = origSetTimeout(fn, ms === 25000 ? 30 : ms)
      timers.push(handle)
      return handle
    },
    clearTimeout,
  }
  vm.runInNewContext(`${streamSource}\nthis.openCast = openCast`, sandbox)
  const submitted = []
  const closing = { ...sandbox, postJson: (...args) => {
    submitted.push(args[1].type)
    return sandbox.postJson(...args)
  } }
  vm.runInNewContext(`${streamSource}\nthis.openCast = openCast`, closing)
  const closed = closing.openCast({ current: null }, () => {}, () => {})
  activeWs.onclose?.()
  const hover = closed.send({ type: 'hover' })
  const queued = closed.send({ type: 'close', id: 'tab' })
  const answer = closed.send({ type: 'leave', id: 'dialog', accept: false })
  closed.close()
  await Promise.all([hover, queued, answer].map(request => assert.rejects(request, { name: 'AbortError' })))
  assert.deepEqual(submitted, ['hover', 'leave'])
  const conn = sandbox.openCast({ current: null }, () => {}, () => {})
  try {
    // Force fallback to HTTP with a stalled POST.
    activeWs.onclose?.()
    const stalledHttp = conn.send({ type: 'reload' })
    await assert.rejects(stalledHttp, /浏览器响应超时/)
  } finally {
    conn.close()
    for (const id of timers) clearTimeout(id)
  }

  // Verify a reconnected WebSocket sends immediately without waiting for a stalled HTTP fallback.
  const timersReconnect = []
  const sockets = []
  class ReconnectWebSocket {
    constructor() { this.readyState = 1; this.sent = []; sockets.push(this) }
    send(data) { this.sent.push(JSON.parse(data)) }
    close() { this.readyState = 3 }
  }
  const sandboxReconnect = {
    ...sandbox,
    WebSocket: ReconnectWebSocket,
    setTimeout: (fn, ms) => {
      // Speed up the 300ms reconnect timer and keep command timeout long so stalledHttp stays pending.
      const delay = ms === 300 ? 10 : ms
      const handle = origSetTimeout(fn, delay)
      timersReconnect.push(handle)
      return handle
    },
  }
  vm.runInNewContext(`${streamSource}\nthis.openCast = openCast`, sandboxReconnect)
  const connR = sandboxReconnect.openCast({ current: null }, () => {}, () => {})
  try {
    sockets[0].onclose?.()
    const stalledHttp = connR.send({ type: 'reload' })
    stalledHttp.catch(() => {})
    await new Promise(resolve => origSetTimeout(resolve, 40))
    assert.equal(sockets.length, 2, 'expected reconnect WebSocket')
    sockets[1].onmessage?.({ data: JSON.stringify({ view: null }) })
    const fast = connR.send({ type: 'back' })
    assert.equal(sockets[1].sent[0].action.type, 'back')
    sockets[1].onmessage?.({ data: JSON.stringify({ id: sockets[1].sent[0].id, ok: true }) })
    assert.equal((await fast).ok, true)
  } finally {
    connR.close()
    for (const id of timersReconnect) clearTimeout(id)
  }

  // Test sendLive timeout independently.
  const timers2 = []
  let liveWs
  class FakeWebSocket2 {
    constructor() { this.readyState = 1; this.sent = []; liveWs = this }
    send(data) { this.sent.push(JSON.parse(data)) }
    close() { this.readyState = 3 }
  }
  const sandbox2 = {
    ...sandbox,
    WebSocket: FakeWebSocket2,
    setTimeout: (fn, ms) => {
      const handle = origSetTimeout(fn, ms === 25000 ? 25 : ms)
      timers2.push(handle)
      return handle
    },
  }
  vm.runInNewContext(`${streamSource}\nthis.openCast = openCast`, sandbox2)
  const conn2 = sandbox2.openCast({ current: null }, () => {}, () => {})
  try {
    liveWs.onmessage?.({ data: JSON.stringify({ view: null }) })
    await assert.rejects(conn2.send({ type: 'window' }), /浏览器响应超时/)
    assert.equal(liveWs.sent[0].action.type, 'window')
  } finally {
    conn2.close()
    for (const id of timers2) clearTimeout(id)
  }
})
