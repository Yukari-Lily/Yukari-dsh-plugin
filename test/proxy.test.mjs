import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { register } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import { parseNodeInput, parseNodesInput } from '../host/proxy/lib/ss-uri.js'
import { METHOD_NAMES } from '../host/proxy/lib/shadowsocks.js'

// The controller imports egress.js, which needs `undici`; these tests never
// enable the proxy, so a stub stands in when dependencies are not installed.
try {
  import.meta.resolve('undici')
} catch {
  const stub = 'export class Agent {} export class Pool {} export class ProxyAgent {} let dispatcher = null; export const getGlobalDispatcher = () => dispatcher; export const setGlobalDispatcher = (value) => { dispatcher = value }'
  const hooks = `export async function resolve(specifier, context, next) {
    if (specifier === 'undici') return { url: ${JSON.stringify(`data:text/javascript,${encodeURIComponent(stub)}`)}, shortCircuit: true }
    return next(specifier, context)
  }`
  register(`data:text/javascript,${encodeURIComponent(hooks)}`)
}
const { ProxyController } = await import('../host/proxy/lib/controller.js')
const { LocalProxy } = await import('../host/proxy/lib/local-proxy.js')

const b64 = (text) => Buffer.from(text, 'utf8').toString('base64')
const b64url = (text) => b64(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

const SIP002 = `ss://${b64url('aes-256-gcm:pass/one+')}@1.2.3.4:8388#HK%2001`
const PLAIN = 'ss://aes-128-gcm:p%40ss@[2001:db8::1]:8443/?#V6 node'
const LEGACY = `ss://${b64('chacha20-ietf-poly1305:legacy@host.example:1234')}#Legacy`
const RC4 = `ss://${b64('rc4-md5:x')}@rc4.example:1`

/** Fresh temp state file per controller test. */
async function tempStateFile(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ss-proxy-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return path.join(directory, 'ss-proxy.json')
}

test('parseNodesInput: several ss:// lines (SIP002 base64, plain, legacy)', () => {
  const { nodes, skipped } = parseNodesInput(`my nodes:\n${SIP002}\n\n  ${PLAIN}\n${LEGACY}\n`, METHOD_NAMES)
  assert.equal(skipped, 0)
  assert.deepEqual(nodes, [
    { server: '1.2.3.4', port: 8388, method: 'aes-256-gcm', password: 'pass/one+', name: 'HK 01' },
    { server: '2001:db8::1', port: 8443, method: 'aes-128-gcm', password: 'p@ss', name: 'V6 node' },
    { server: 'host.example', port: 1234, method: 'chacha20-ietf-poly1305', password: 'legacy', name: 'Legacy' },
  ])
})

test('parseNodesInput: links on one line separated by spaces', () => {
  const { nodes } = parseNodesInput(`${SIP002} ${LEGACY}`, METHOD_NAMES)
  assert.deepEqual(nodes.map((node) => node.name), ['HK 01', 'Legacy'])
})

test('parseNodesInput: base64 subscription with mixed schemes', () => {
  const blob = b64([SIP002, 'vmess://eyJhZGQiOiJ4In0=', 'trojan://pw@t.example:443#T', RC4, LEGACY].join('\n'))
  const wrapped = blob.replace(/(.{40})/g, '$1\n')
  const { nodes, skipped } = parseNodesInput(wrapped, METHOD_NAMES)
  assert.equal(nodes.length, 2)
  assert.equal(skipped, 3)
  assert.equal(nodes[1].server, 'host.example')
  // base64url without padding is accepted too.
  assert.equal(parseNodesInput(b64url(SIP002), METHOD_NAMES).nodes[0].password, 'pass/one+')
})

test('parseNodesInput: base64 JSON accepts legal surrounding whitespace', () => {
  const json = JSON.stringify([{ name: 'HK', server: 'example.com', port: 8388, cipher: 'aes-256-gcm', password: 'secret' }])
  const { nodes } = parseNodesInput(b64(`\n  ${json}\n`), METHOD_NAMES)
  assert.deepEqual(nodes.map((node) => node.name), ['HK'])
})

test('parseNodesInput: Clash YAML flow-map entries', () => {
  const yaml = [
    'port: 7890',
    'proxies:',
    '  - {name: "HK 01", type: ss, server: a.b.c, port: 443, cipher: aes-256-gcm, password: "x, y"}',
    '  - {name: VM, type: vmess, server: v.example, port: 443, uuid: abc}',
    "  - {name: 'Obfs', type: ss, server: o.example, port: 1, cipher: aes-256-gcm, password: p, plugin: obfs, plugin-opts: {mode: tls}}",
    'proxy-groups:',
    '  - name: G',
    '    type: select',
  ].join('\n')
  const { nodes, skipped } = parseNodesInput(yaml, METHOD_NAMES)
  assert.deepEqual(nodes, [{ server: 'a.b.c', port: 443, method: 'aes-256-gcm', password: 'x, y', name: 'HK 01' }])
  assert.equal(skipped, 2)
})

test('parseNodesInput: Clash YAML block-style entries', () => {
  const yaml = [
    'proxies:',
    '- name: "SG 01"   # comment',
    '  type: ss',
    '  server: sg.example',
    '  port: 8443',
    '  cipher: chacha20-ietf-poly1305',
    "  password: 'it''s #secret'",
    '  udp: true',
    '- name: Plug',
    '  type: ss',
    '  server: p.example',
    '  port: 1',
    '  cipher: aes-128-gcm',
    '  password: x',
    '  plugin: v2ray-plugin',
    '  plugin-opts:',
    '    mode: websocket',
    '- name: R',
    '  type: ss',
    '  server: r.example',
    '  port: 2',
    '  cipher: rc4-md5',
    '  password: y',
    '-',
    '  name: Late',
    '  type: ss',
    '  server: late.example',
    '  port: 3',
    '  cipher: aes-128-gcm',
    '  password: 12345',
    'rules:',
    '  - MATCH,DIRECT',
  ].join('\n')
  const { nodes, skipped } = parseNodesInput(yaml, METHOD_NAMES)
  assert.deepEqual(nodes, [
    { server: 'sg.example', port: 8443, method: 'chacha20-ietf-poly1305', password: "it's #secret", name: 'SG 01' },
    { server: 'late.example', port: 3, method: 'aes-128-gcm', password: '12345', name: 'Late' },
  ])
  assert.equal(skipped, 2)
})

test('parseNodesInput: JSON-style flow maps without spaces after the colon', () => {
  // A provider may emit strict JSON objects inside a YAML block list. The
  // common indentation must survive the trim, or only the first item is read.
  const indented = [
    '  - {"name":"HK 01","type":"ss","server":"1.2.3.4","port":8388,"cipher":"aes-128-gcm","password":"one","udp":true}',
    '  - {"name":"HK 02","type":"ss","server":"5.6.7.8","port":13101,"cipher":"aes-256-gcm","password":"two","udp":true}',
  ].join('\n')
  const { nodes, skipped } = parseNodesInput(indented, METHOD_NAMES)
  assert.equal(skipped, 0)
  assert.deepEqual(nodes.map((node) => node.name), ['HK 01', 'HK 02'])
  assert.deepEqual(nodes.map((node) => node.port), [8388, 13101])

  const withHeader = parseNodesInput(`proxies:\n${indented}`, METHOD_NAMES)
  assert.deepEqual(withHeader.nodes.map((node) => node.name), ['HK 01', 'HK 02'])

  // A Shadowsocks 2022 cipher is a different protocol: skip it, keep the rest.
  const mixed = parseNodesInput(
    `${indented}\n  - {"name":"SS2022","type":"ss","server":"9.9.9.9","port":60002,"cipher":"2022-blake3-aes-128-gcm","password":"three"}`,
    METHOD_NAMES,
  )
  assert.deepEqual(mixed.nodes.map((node) => node.name), ['HK 01', 'HK 02'])
  assert.equal(mixed.skipped, 1)
})

test('parseNodesInput: JSON { proxies: [...] } and pasted objects', () => {
  const json = JSON.stringify({
    proxies: [
      { name: 'J1', type: 'ss', server: 'j.example', port: 1, cipher: 'AES-256-GCM', password: 'pw' },
      { name: 'T', type: 'trojan', server: 't.example', port: 443, password: 'pw' },
    ],
  })
  const parsed = parseNodesInput(json, METHOD_NAMES)
  assert.deepEqual(parsed.nodes, [{ server: 'j.example', port: 1, method: 'aes-256-gcm', password: 'pw', name: 'J1' }])
  assert.equal(parsed.skipped, 1)
  const pasted = '{"server":"a.example","port":2,"method":"aes-128-gcm","password":"a"}\n{"server":"b.example","port":3,"cipher":"aes-128-gcm","password":"b"}'
  assert.deepEqual(parseNodesInput(pasted, METHOD_NAMES).nodes.map((node) => node.server), ['a.example', 'b.example'])
})

test('parseNodesInput: unsupported cipher is skipped, not fatal', () => {
  const { nodes, skipped } = parseNodesInput(`${RC4}\n${SIP002}`, METHOD_NAMES)
  assert.equal(nodes.length, 1)
  assert.equal(skipped, 1)
})

test('parseNodesInput: nothing usable throws with the skipped count', () => {
  assert.throws(() => parseNodesInput(`vmess://abc\n${RC4}`, METHOD_NAMES), /skipped 2/)
  assert.throws(() => parseNodesInput('hello there', METHOD_NAMES), /expected ss:\/\/ links/)
  assert.throws(() => parseNodesInput('', METHOD_NAMES), /paste/)
})

test('parseNodeInput: still returns the first node', () => {
  assert.equal(parseNodeInput(`${LEGACY}\n${SIP002}`, METHOD_NAMES).server, 'host.example')
})

test('controller: import adds nodes, dedupes, and activates the first', async (t) => {
  const stateFile = await tempStateFile(t)
  const controller = new ProxyController({ config: { stateFile } })
  await controller.init()
  const first = await controller.importNodes(`${SIP002}\n${LEGACY}\n${RC4}`)
  assert.equal(first.added, 2)
  assert.equal(first.updated, 0)
  assert.equal(first.skipped, 1)
  assert.equal(first.state.nodes.length, 2)
  assert.equal(first.state.activeId, first.state.nodes[0].id)
  assert.equal(first.state.node.server, '1.2.3.4')
  assert.equal(first.state.nodes[0].active, true)

  const renamed = SIP002.replace('#HK%2001', '#Hong Kong')
  const second = await controller.importNodes(`${renamed}\n${PLAIN}`)
  assert.equal(second.added, 1)
  assert.equal(second.updated, 1)
  assert.equal(second.state.nodes.length, 3)
  assert.equal(second.state.nodes[0].name, 'Hong Kong')
  assert.equal(second.state.activeId, first.state.activeId)

  const saved = JSON.parse(await readFile(stateFile, 'utf8'))
  assert.equal(saved.nodes.length, 3)
  assert.equal(saved.activeId, first.state.activeId)
  assert.equal(saved.nodes[0].password, 'pass/one+')

  // A second controller on the same file resumes the same list.
  const reloaded = new ProxyController({ config: { stateFile } })
  await reloaded.init()
  assert.deepEqual(reloaded.state().nodes, controller.state().nodes)
})

test('controller: select and remove', async (t) => {
  const stateFile = await tempStateFile(t)
  const controller = new ProxyController({ config: { stateFile } })
  await controller.init()
  const { state } = await controller.importNodes(`${SIP002}\n${LEGACY}\n${PLAIN}`)
  const [a, b, c] = state.nodes.map((node) => node.id)

  const selected = await controller.select(b)
  assert.equal(selected.activeId, b)
  assert.equal(selected.node.server, 'host.example')
  assert.deepEqual(selected.nodes.map((node) => node.active), [false, true, false])
  await assert.rejects(controller.select('nope'), /unknown node/)
  assert.equal(controller.state().activeId, b)

  const removed = await controller.removeNode(b)
  assert.deepEqual(removed.nodes.map((node) => node.id), [a, c])
  assert.equal(removed.activeId, a)
  const other = await controller.removeNode(c)
  assert.equal(other.activeId, a)
  const empty = await controller.removeNode(a)
  assert.equal(empty.activeId, null)
  assert.deepEqual(empty.nodes, [])
  assert.deepEqual(empty.node, { server: '', port: 8388, method: 'aes-256-gcm', hasPassword: false })
  await assert.rejects(controller.enable(), (error) => {
    assert.equal(error.appCode, 'proxy-no-nodes', 'the panel can translate this failure')
    return /add a Shadowsocks node first/.test(error.message)
  })
})

test('controller: configure edits a node by id or creates the first one', async (t) => {
  const stateFile = await tempStateFile(t)
  const controller = new ProxyController({ config: { stateFile } })
  await controller.init()
  const created = await controller.configure({ server: 'new.example', port: 9000, method: 'aes-128-gcm', password: 'pw', localPort: 18000 })
  assert.equal(created.nodes.length, 1)
  assert.equal(created.nodes[0].name, 'new.example')
  assert.equal(created.activeId, created.nodes[0].id)
  assert.equal(created.localPort, 18000)

  const { state } = await controller.importNodes(LEGACY)
  const legacyId = state.nodes[1].id
  const edited = await controller.configure({ id: legacyId, name: 'Renamed', port: 4321 })
  assert.equal(edited.nodes[1].name, 'Renamed')
  assert.equal(edited.nodes[1].port, 4321)
  assert.equal(edited.activeId, created.activeId)
  await assert.rejects(controller.configure({ id: 'missing', port: 1 }), /unknown node/)

  const reset = await controller.reset()
  assert.deepEqual(reset.nodes, [])
  assert.equal(reset.activeId, null)
})

test('controller: init migrates the legacy single node', async (t) => {
  const stateFile = await tempStateFile(t)
  await writeFile(stateFile, JSON.stringify({ enabled: false, node: { server: 'old.example', port: 1234, method: 'aes-128-gcm', password: 'oldpw' }, localPort: 17999 }))
  const controller = new ProxyController({ config: { stateFile } })
  await controller.init()
  const state = controller.state()
  assert.equal(state.nodes.length, 1)
  assert.equal(state.nodes[0].name, 'old.example')
  assert.equal(state.nodes[0].hasPassword, true)
  assert.equal(state.activeId, state.nodes[0].id)
  assert.deepEqual(state.node, { server: 'old.example', port: 1234, method: 'aes-128-gcm', hasPassword: true })
  assert.equal(state.localPort, 17999)
  const saved = JSON.parse(await readFile(stateFile, 'utf8'))
  assert.equal(saved.node, undefined)
  assert.equal(saved.nodes[0].password, 'oldpw')
  assert.equal(saved.activeId, state.activeId)
})

test('controller: state() never carries passwords', async (t) => {
  const stateFile = await tempStateFile(t)
  const controller = new ProxyController({ config: { stateFile } })
  await controller.init()
  const result = await controller.importNodes(`${SIP002}\n${LEGACY}\n${PLAIN}`)
  const text = JSON.stringify([result, controller.state()])
  for (const secret of ['pass/one+', 'legacy', 'p@ss']) assert.equal(text.includes(`"${secret}"`), false)
  assert.equal(/"password"/.test(text), false)
})

/** Reserve an unused loopback port, then release it for the controller. */
async function unusedPort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

const healthyProbe = async () => ({ ok: true, status: 204, ms: 1, at: new Date().toISOString() })

/** Poll until `check()` is true, or fail the test after `timeoutMs`. */
async function waitFor(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail('condition did not become true in time')
}

test('controller: a failed enable restores direct egress and persists off', async (t) => {
  const stateFile = await tempStateFile(t)
  const localPort = await unusedPort()
  const controller = new ProxyController({
    config: { stateFile, localPort },
    probeThrough: async () => { throw new Error('bad node credentials') },
  })
  t.after(() => controller.dispose())
  await controller.importNodes(SIP002)
  await assert.rejects(controller.enable(), /bad node credentials/)
  assert.equal(controller.state().enabled, false)
  assert.equal(controller.state().running, false)
  assert.equal(controller.state().egress, null)
  assert.match(controller.state().lastError, /disabled automatically.*bad node credentials/)
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).enabled, false)
  await controller.dispose()
})

test('controller: startup with an incomplete saved node turns the saved route off', async (t) => {
  const stateFile = await tempStateFile(t)
  await writeFile(stateFile, JSON.stringify({
    enabled: true,
    activeId: 'broken',
    nodes: [{ id: 'broken', server: 'node.example', port: 8388, method: 'aes-256-gcm', password: '' }],
  }))
  const controller = new ProxyController({ config: { stateFile } })
  await controller.init()
  t.after(() => controller.dispose())
  assert.equal(controller.state().enabled, false)
  assert.equal(controller.state().running, false)
  assert.equal(controller.state().egress, null)
  assert.match(controller.state().lastError, /disabled automatically/)
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).enabled, false)
})

test('controller: a failed reconnect at startup keeps the saved intent', async (t) => {
  // A restart races the network: one ECONNRESET used to clear `enabled` and leave
  // every later request direct (which in this deployment means none at all).
  const stateFile = await tempStateFile(t)
  const localPort = await unusedPort()
  await writeFile(stateFile, JSON.stringify({
    enabled: true,
    activeId: 'n1',
    localPort,
    nodes: [{ id: 'n1', server: 'node.example', port: 8388, method: 'aes-256-gcm', password: 'secret' }],
  }))
  const controller = new ProxyController({
    config: { stateFile },
    restoreRetryMs: [0, 20, 20],
    probeThrough: async () => { throw new Error('read ECONNRESET') },
  })
  t.after(() => controller.dispose())
  await controller.init()
  assert.equal(await controller.settle(), false, 'every attempt failed')
  assert.equal(controller.state().enabled, true, 'the saved intent survives a transient failure')
  assert.equal(controller.state().running, false)
  assert.equal(controller.state().egress, null)
  assert.match(controller.state().lastError, /已保留启用状态/)
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).enabled, true)

  // 端口必须留着：宿主把子进程钉在这个端口上，关掉它们就彻底断网。
  const target = await loopbackServer(t)
  assert.equal(controller.state().direct, true, 'a direct listener survives the failed reconnect')
  assert.match(await through(localPort, target), /seen \/hello/)
})

test('controller: the startup reconnect recovers on a later attempt', async (t) => {
  const stateFile = await tempStateFile(t)
  const localPort = await unusedPort()
  await writeFile(stateFile, JSON.stringify({
    enabled: true,
    activeId: 'n1',
    localPort,
    nodes: [{ id: 'n1', server: 'node.example', port: 8388, method: 'aes-256-gcm', password: 'secret' }],
  }))
  let attempts = 0
  const controller = new ProxyController({
    config: { stateFile },
    restoreRetryMs: [0, 20, 20],
    probeThrough: async () => {
      attempts += 1
      if (attempts === 1) throw new Error('read ECONNRESET')
      return healthyProbe()
    },
  })
  t.after(() => controller.dispose())
  await controller.init()
  assert.equal(await controller.settle(), true)
  assert.equal(controller.state().running, true)
  assert.equal(controller.state().enabled, true)
  await controller.dispose()
  assert.equal(controller.state().running, false)
})

test('controller: malformed targets do not probe or disable the active node', async t => {
  const calls = []
  const controller = new ProxyController({
    config: { stateFile: await tempStateFile(t), localPort: await unusedPort() },
    probeThrough: async (_, target) => { calls.push(target); return healthyProbe() },
  })
  t.after(() => controller.dispose())
  await controller.importNodes(SIP002)
  await controller.enable()
  calls.length = 0
  for (const target of ['host:bad', 'host:0', 'host:65536', ':80', 'http://example.org', '[oops]:42']) {
    await assert.rejects(controller.testAll(target), { appCode: 'proxy-target-invalid' })
    await assert.rejects(controller.test(target), { appCode: 'proxy-target-invalid' })
  }
  assert.deepEqual(calls, [])
  assert.equal(controller.state().running, true)
  await controller.testAll('[::1]:8080')
  assert.deepEqual(calls, [{ host: '::1', port: 8080 }])
})

test('controller: an active probe failure closes the route; another node does not', async (t) => {
  const stateFile = await tempStateFile(t)
  const localPort = await unusedPort()
  let fail = false
  const controller = new ProxyController({
    config: { stateFile, localPort },
    probeThrough: async () => {
      if (fail) throw new Error('upstream unavailable')
      return healthyProbe()
    },
  })
  t.after(() => controller.dispose())
  const { state } = await controller.importNodes(`${SIP002}\n${LEGACY}`)
  const [active, other] = state.nodes.map((node) => node.id)
  await controller.enable()
  assert.equal(controller.state().running, true)
  fail = true
  await assert.rejects(controller.test(undefined, other), /upstream unavailable/)
  assert.equal(controller.state().enabled, true, 'a standby node failure leaves the active route alone')
  assert.equal(controller.state().running, true)
  await assert.rejects(controller.test(undefined, active), /upstream unavailable/)
  assert.equal(controller.state().enabled, false)
  assert.equal(controller.state().running, false)
  assert.equal(controller.state().egress, null)
})

test('controller: a running upstream failure closes the route and a stale error is ignored', async (t) => {
  const stateFile = await tempStateFile(t)
  const localPort = await unusedPort()
  const controller = new ProxyController({ config: { stateFile, localPort }, probeThrough: healthyProbe })
  t.after(() => controller.dispose())
  const { state } = await controller.importNodes(SIP002)
  // The node answered the probe at enable time but now refuses every tunnel,
  // which is exactly the failure a single startup check cannot catch.
  await controller.configure({ id: state.nodes[0].id, server: '127.0.0.1', port: 1 })
  await controller.enable()
  const client = net.connect({ host: '127.0.0.1', port: localPort })
  t.after(() => client.destroy())
  await new Promise((resolve, reject) => client.once('connect', resolve).once('error', reject))
  client.end('CONNECT invalid.example:443 HTTP/1.1\r\nHost: invalid.example:443\r\n\r\n')
  await waitFor(() => controller.state().enabled === false)
  assert.equal(controller.state().running, false)
  assert.equal(controller.state().egress, null)
  assert.match(controller.state().lastError, /disabled automatically/)
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).enabled, false)
  await controller.enable()
  assert.equal(controller.state().enabled, true, 'a late callback from the old sockets cannot close this new route')
  assert.equal(controller.state().running, true)
})

test('controller: selecting an unusable node keeps the previous healthy route', async (t) => {
  const stateFile = await tempStateFile(t)
  const localPort = await unusedPort()
  const controller = new ProxyController({
    config: { stateFile, localPort },
    probeThrough: async (node) => {
      if (node.server === 'host.example') throw new Error('new node failed')
      return healthyProbe()
    },
  })
  t.after(() => controller.dispose())
  const { state } = await controller.importNodes(`${SIP002}\n${LEGACY}`)
  const [active, other] = state.nodes.map((node) => node.id)
  await controller.enable()
  await assert.rejects(controller.select(other), /new node failed/)
  assert.equal(controller.state().enabled, true)
  assert.equal(controller.state().running, true)
  assert.equal(controller.state().activeId, active)
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).enabled, true)
})

test('controller: the health watchdog closes a route whose node stops answering', async (t) => {
  const stateFile = await tempStateFile(t)
  const localPort = await unusedPort()
  let healthy = true
  const controller = new ProxyController({
    config: { stateFile, localPort },
    watchdogIntervalMs: 25,
    probeThrough: async () => {
      if (!healthy) throw new Error('node stopped answering')
      return healthyProbe()
    },
  })
  t.after(() => controller.dispose())
  await controller.importNodes(SIP002)
  await controller.enable()
  assert.equal(controller.state().running, true)
  healthy = false
  // The in-memory flag flips before the atomic write lands; wait for both.
  const persistedOff = () => {
    try {
      return JSON.parse(readFileSync(stateFile, 'utf8')).enabled === false
    } catch {
      return false
    }
  }
  await waitFor(() => controller.state().enabled === false && persistedOff())
  assert.equal(controller.state().running, false)
  assert.equal(controller.state().egress, null)
  assert.match(controller.state().lastError, /health checks failed/)
})

test('controller: a restart clears inherited proxy variables that point at the dead port', async (t) => {
  const stateFile = await tempStateFile(t)
  const saved = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    ALL_PROXY: process.env.ALL_PROXY,
    NO_PROXY: process.env.NO_PROXY,
    NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY,
    CORPORATE_PROXY: process.env.CORPORATE_PROXY,
  }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = value
    }
  })
  await writeFile(stateFile, JSON.stringify({ enabled: false, nodes: [], localPort: 17890 }))
  process.env.HTTP_PROXY = 'http://127.0.0.1:17890'
  process.env.http_proxy = 'http://127.0.0.1:17890'
  process.env.HTTPS_PROXY = 'http://corp.example:3128'
  process.env.NO_PROXY = 'localhost,127.0.0.1'
  process.env.NODE_USE_ENV_PROXY = '1'
  const controller = new ProxyController({ config: { stateFile } })
  await controller.init()
  assert.equal(process.env.HTTP_PROXY, undefined, 'the dead self-referential route is gone')
  assert.equal(process.env.http_proxy, undefined)
  assert.equal(process.env.NODE_USE_ENV_PROXY, '1', 'a remaining corporate route keeps its environment flag')
  assert.equal(process.env.HTTPS_PROXY, 'http://corp.example:3128', 'an unrelated proxy is left alone')
  assert.equal(process.env.NO_PROXY, 'localhost,127.0.0.1', 'the direct list is left alone')
})

test('egress: local and private destinations bypass the node without a list entry', async () => {
  // 节点看不到本机与局域网，把这些地址写进可配置名单只会让每个安装都抄一遍：
  // 判断写死在代码里，名单只管用户自己的域名后缀。
  const { isBypassed } = await import('../host/proxy/lib/egress.js')
  for (const host of ['localhost', 'app.localhost', '127.0.0.1', '10.1.2.3', '172.16.0.9', '172.31.255.1', '192.168.1.1', '169.254.169.254', '[::1]', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1']) {
    assert.equal(isBypassed(host, ''), true, host)
  }
  assert.equal(isBypassed('example.com', ''), false)
  assert.equal(isBypassed('172.15.0.1', ''), false, '172.15 is outside the private range')
  assert.equal(isBypassed('pages.example.com', 'example.com'), true, 'the configured list still applies')
})

test('egress: dispose restores direct access instead of a self-referential proxy', async (t) => {
  const { installEgress } = await import('../host/proxy/lib/egress.js')
  const saved = { HTTP_PROXY: process.env.HTTP_PROXY, http_proxy: process.env.http_proxy }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = value
    }
  })
  const port = await unusedPort()
  process.env.HTTP_PROXY = `http://127.0.0.1:${port}`
  process.env.http_proxy = `http://127.0.0.1:${port}`
  const egress = await installEgress({ port, bypass: 'localhost' })
  assert.equal(process.env.HTTP_PROXY, `http://127.0.0.1:${port}`)
  await egress.dispose()
  assert.equal(process.env.HTTP_PROXY, undefined, 'restoring a dead self-route would break every request')
  assert.equal(process.env.http_proxy, undefined)
})

test('egress: dispose never overwrites a dispatcher installed by a newer owner', async (t) => {
  const { installEgress } = await import('../host/proxy/lib/egress.js')
  const { Agent, getGlobalDispatcher, setGlobalDispatcher } = await import('undici')
  const original = getGlobalDispatcher()
  const replacement = new Agent()
  const names = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY']
  const saved = new Map(names.map((name) => [name, process.env[name]]))
  t.after(async () => {
    setGlobalDispatcher(original)
    await replacement.close?.()
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name)
      else process.env[name] = value
    }
  })
  const port = await unusedPort()
  const egress = await installEgress({ port, bypass: 'localhost' })
  setGlobalDispatcher(replacement)
  await egress.dispose()
  assert.equal(getGlobalDispatcher(), replacement, 'the update-time direct dispatcher stays installed')
})

test('controller: turning the route off clears proxy variables for our own port', async (t) => {
  const stateFile = await tempStateFile(t)
  const controller = new ProxyController({ config: { stateFile } })
  await controller.init()
  const port = controller.state().localPort
  const names = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']
  const saved = new Map([...names, 'NODE_USE_ENV_PROXY'].map((name) => [name, process.env[name]]))
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name)
      else process.env[name] = value
    }
  })
  for (const name of names) process.env[name] = `http://127.0.0.1:${port}`
  process.env.NODE_USE_ENV_PROXY = '1'

  await controller.disable()

  for (const name of names) assert.equal(process.env[name], undefined, `${name} would send children into a dead port`)
  assert.equal(process.env.NODE_USE_ENV_PROXY, undefined)
})

/** Ask a local HTTP server for one page through a proxy port. */
async function through(proxyPort, targetPort, targetPath = '/hello') {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: proxyPort }, () => {
      socket.write(`GET http://127.0.0.1:${targetPort}${targetPath} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: close\r\n\r\n`)
    })
    let text = ''
    socket.setEncoding('latin1')
    socket.on('data', (chunk) => { text += chunk })
    socket.on('end', () => resolve(text))
    socket.on('error', reject)
  })
}

/** One loopback HTTP server for the direct-forwarding cases. */
async function loopbackServer(t) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`seen ${req.url}`)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return server.address().port
}

test('local proxy: direct mode forwards without a node', async (t) => {
  const target = await loopbackServer(t)
  const proxy = new LocalProxy({ resolveNode: () => null })
  const port = await proxy.listen(0)
  t.after(() => proxy.close())
  const reply = await through(port, target)
  assert.match(reply, /seen \/hello/)
})

/** Resolve with the connection error instead of failing the test on it. */
function refused(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    socket.on('connect', () => {
      socket.destroy()
      reject(new Error('expected the port to stay closed'))
    })
    socket.on('error', resolve)
  })
}

test('controller: a route that is off takes no port when nothing was pinned to it', async (t) => {
  // 新装：没有状态、没有继承的代理变量，就不该占端口。
  const stateFile = await tempStateFile(t)
  const localPort = await unusedPort()
  await writeFile(stateFile, JSON.stringify({ enabled: false, localPort, nodes: [], activeId: null }))
  const controller = new ProxyController({ config: { stateFile } })
  await controller.init()
  t.after(() => controller.dispose())
  assert.equal(controller.state().enabled, false)
  assert.equal(controller.state().direct, false, 'no listener is started')
  const error = await refused(localPort)
  assert.equal(error.code, 'ECONNREFUSED')
})

test('controller: a route that is off answers directly when a child was pinned to its port', async (t) => {
  // A host captures its proxy environment at boot. With nothing listening the
  // child loses its network; an inherited pointer keeps a direct listener alive.
  const target = await loopbackServer(t)
  const stateFile = await tempStateFile(t)
  const localPort = await unusedPort()
  await writeFile(stateFile, JSON.stringify({ enabled: false, localPort, nodes: [], activeId: null }))
  const saved = process.env.HTTP_PROXY
  process.env.HTTP_PROXY = `http://127.0.0.1:${localPort}`
  t.after(() => {
    if (saved === undefined) delete process.env.HTTP_PROXY
    else process.env.HTTP_PROXY = saved
  })
  const controller = new ProxyController({ config: { stateFile } })
  await controller.init()
  t.after(() => controller.dispose())
  assert.equal(controller.state().enabled, false)
  assert.equal(controller.state().running, false, 'no node is in use')
  assert.equal(controller.state().direct, true, 'but the port forwards directly')
  assert.match(await through(localPort, target), /seen \/hello/)
})

test('controller: turning the route off returns to direct forwarding', async (t) => {
  const stateFile = await tempStateFile(t)
  const localPort = await unusedPort()
  const controller = new ProxyController({
    config: { stateFile, localPort },
    probeThrough: async () => healthyProbe(),
  })
  t.after(() => controller.dispose())
  await controller.importNodes(SIP002)
  await controller.enable()
  assert.equal(controller.state().running, true)
  assert.equal(controller.state().direct, false)
  await controller.disable()
  assert.equal(controller.state().enabled, false)
  assert.equal(controller.state().direct, true)
  assert.equal(controller.state().egress, null, 'the Host itself goes direct again')
})

/** A fake Shadowsocks node: the test decides how each connection misbehaves. */
async function fakeNode(t, onConnection) {
  const sockets = new Set()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    onConnection(socket)
  })
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    return new Promise((resolve) => server.close(resolve))
  })
  return server.address().port
}

/** Send one CONNECT and resolve when that connection is closed. */
function connectAndWaitForClose(proxyPort, target = 'target.example:443') {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: proxyPort }, () => {
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`)
    })
    socket.on('error', () => {})
    socket.on('data', () => {})
    socket.on('close', resolve)
    socket.on('timeout', () => reject(new Error('the tunnel did not close')))
  })
}

test('local proxy: one reset destination fails that connection only, not the route', async (t) => {
  // The node accepts, then resets while the destination is being reached. That
  // used to fail the whole route closed and drop every later request to direct.
  const nodePort = await fakeNode(t, (socket) => {
    socket.once('data', () => socket.resetAndDestroy())
  })
  const failures = []
  const proxy = new LocalProxy({
    resolveNode: () => ({ server: '127.0.0.1', port: nodePort, method: 'aes-256-gcm', password: 'pw' }),
    onFailure: (error) => failures.push(error),
  })
  const port = await proxy.listen(0)
  t.after(() => proxy.close())

  await connectAndWaitForClose(port)
  await waitFor(() => proxy.stats().failures >= 1)
  assert.deepEqual(failures, [], 'a destination reset must not reach the lifecycle owner')
})

test('local proxy: a node that fails the AEAD check reports a node-level failure', async (t) => {
  // Garbage after the salt cannot authenticate: every destination would fail,
  // so this one is the node's failure and has to reach the lifecycle owner.
  const nodePort = await fakeNode(t, (socket) => {
    socket.once('data', () => socket.write(Buffer.alloc(64, 0x7f)))
  })
  const failures = []
  const proxy = new LocalProxy({
    resolveNode: () => ({ server: '127.0.0.1', port: nodePort, method: 'aes-256-gcm', password: 'pw' }),
    onFailure: (error) => failures.push(error),
  })
  const port = await proxy.listen(0)
  t.after(() => proxy.close())

  await connectAndWaitForClose(port)
  await waitFor(() => failures.length === 1)
  assert.match(failures[0].message, /authenticat|state|error/i)
})

test('local proxy: a local destination is dialed directly even with a node configured', async (t) => {
  // 会话里 curl 打到 172.26.0.2 拿到 502：请求被送进隧道，节点到达不了那个地址。
  // 目标在本机或局域网时固定直连，和名单、节点是否启用都无关。
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('direct')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const target = server.address().port
  const failures = []
  const proxy = new LocalProxy({
    // 连不上的节点：只要请求进了隧道，这里就是 502。
    resolveNode: () => ({ server: '127.0.0.1', port: 1, method: 'aes-256-gcm', password: 'pw' }),
    onFailure: (error) => failures.push(error),
  })
  const port = await proxy.listen(0)
  t.after(() => proxy.close())

  const reply = await new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.write(`GET http://127.0.0.1:${target}/local HTTP/1.1\r\nHost: 127.0.0.1:${target}\r\nConnection: close\r\n\r\n`)
    })
    let text = ''
    socket.on('data', (chunk) => { text += chunk.toString('latin1') })
    socket.on('error', reject)
    socket.on('close', () => resolve(text))
  })
  assert.match(reply, /200 OK/)
  assert.match(reply, /\r\n\r\n[^]*direct/)
  assert.deepEqual(failures, [], 'a direct local dial is not a node failure')
})

test('local proxy: absolute-form forwarding strips every proxy-* header', async (t) => {
  const seen = []
  const server = http.createServer((req, res) => {
    seen.push(req.headers)
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const target = server.address().port
  const proxy = new LocalProxy({ resolveNode: () => null })
  const port = await proxy.listen(0)
  t.after(() => proxy.close())

  const reply = await new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.write([
        `GET http://127.0.0.1:${target}/x HTTP/1.1`,
        `Host: 127.0.0.1:${target}`,
        'Proxy-Connection: keep-alive',
        'Proxy-Authorization: Basic c2VjcmV0',
        'Proxy-Authenticate: none',
        'X-Keep: yes',
        'Connection: close',
        '',
        '',
      ].join('\r\n'))
    })
    let text = ''
    socket.setEncoding('latin1')
    socket.on('data', (chunk) => { text += chunk })
    socket.on('end', () => resolve(text))
    socket.on('error', reject)
  })
  assert.match(reply, /^HTTP\/1\.1 200/)
  assert.equal(seen[0]['x-keep'], 'yes')
  for (const name of Object.keys(seen[0])) {
    assert.equal(name.startsWith('proxy-'), false, `${name} leaked to the destination`)
  }
})

test('local proxy: a request head larger than 64KB is refused', async (t) => {
  const proxy = new LocalProxy({ resolveNode: () => null })
  const port = await proxy.listen(0)
  t.after(() => proxy.close())

  const socket = net.connect({ host: '127.0.0.1', port })
  t.after(() => socket.destroy())
  socket.on('error', () => {})
  await new Promise((resolve, reject) => socket.once('connect', resolve).once('error', reject))
  const closed = new Promise((resolve) => socket.once('close', resolve))
  let timer
  const refused = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('the oversized head was not refused')), 1500)
  })
  // Never terminated: without a ceiling the reader would keep buffering.
  socket.write(`GET http://example.com/ HTTP/1.1\r\nX-Pad: ${'a'.repeat(70 * 1024)}\r\nX-Tail: `)
  try {
    await Promise.race([closed, refused])
  } finally {
    clearTimeout(timer)
  }
  await waitFor(() => proxy.stats().failures >= 1)
})

test('controller: two concurrent enables share one listener and keep the route on', async (t) => {
  const stateFile = await tempStateFile(t)
  const localPort = await unusedPort()
  const controller = new ProxyController({ config: { stateFile, localPort }, probeThrough: healthyProbe })
  t.after(() => controller.dispose())
  await controller.importNodes(SIP002)

  const [first, second] = await Promise.all([controller.enable(), controller.enable()])
  assert.equal(first.running, true)
  assert.equal(second.running, true)
  assert.equal(controller.state().enabled, true)
  assert.equal(controller.state().listenerError, null)
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).enabled, true)
})

test('controller: dispose waits for an in-flight enable and leaves nothing installed', async (t) => {
  const stateFile = await tempStateFile(t)
  const localPort = await unusedPort()
  let release = () => {}
  const gate = new Promise((resolve) => { release = resolve })
  const controller = new ProxyController({
    config: { stateFile, localPort },
    probeThrough: async () => {
      await gate
      return healthyProbe()
    },
  })
  t.after(() => controller.dispose())
  await controller.importNodes(SIP002)

  const order = []
  const enabling = controller.enable().then(
    () => order.push('enable'),
    (error) => {
      order.push('enable-abandoned')
      return error
    },
  )
  // Let the enable reach its probe, then unload while it is still waiting.
  await new Promise((resolve) => setTimeout(resolve, 20))
  const disposing = controller.dispose().then(() => order.push('dispose'))
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual(order, [], 'dispose must wait for the in-flight enable')
  release()
  const outcome = await enabling
  await disposing
  assert.deepEqual(order, ['enable-abandoned', 'dispose'])
  assert.ok(outcome instanceof Error, `the in-flight enable must be abandoned, got ${outcome}`)
  assert.equal(controller.state().egress, null)
  assert.equal(controller.state().enabled, false)
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).enabled, false)
})

test('controller: a corrupt state file is set aside instead of overwritten', async (t) => {
  const stateFile = await tempStateFile(t)
  const localPort = await unusedPort()
  await writeFile(stateFile, '{ not json')
  const controller = new ProxyController({ config: { stateFile, localPort } })
  t.after(() => controller.dispose())
  await controller.init()

  const state = controller.state()
  assert.deepEqual(state.nodes, [])
  assert.match(state.lastError, /已备份/)
  const directory = path.dirname(stateFile)
  const backups = (await readdir(directory)).filter((name) => name.includes('.corrupt-'))
  assert.equal(backups.length, 1)
  assert.match(backups[0], /^ss-proxy\.json\.corrupt-\d{4}-\d{2}-\d{2}T[\d-]+Z$/)
  assert.equal(await readFile(path.join(directory, backups[0]), 'utf8'), '{ not json')

  // The empty state continues normally, and the next write lands in a fresh file.
  const imported = await controller.importNodes(SIP002)
  assert.equal(imported.added, 1)
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).nodes.length, 1)
})

test('controller: a state file that cannot be written makes import and enable fail', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ss-proxy-save-'))
  const stateFile = path.join(directory, 'ss-proxy.json')
  const localPort = await unusedPort()
  const controller = new ProxyController({ config: { stateFile, localPort }, probeThrough: healthyProbe })
  t.after(() => controller.dispose())
  await controller.init()
  // Turning the directory into a regular file makes every later save fail.
  await rm(directory, { recursive: true, force: true })
  await writeFile(directory, 'not a directory')
  t.after(() => rm(directory, { recursive: true, force: true }))

  await assert.rejects(controller.importNodes(SIP002), /无法保存代理设置/)
  assert.match(controller.state().lastError, /无法保存代理设置/)
  assert.deepEqual(controller.state().nodes, [])
  await assert.rejects(controller.enable(), (e) => e.appCode === 'proxy-no-nodes')
  await assert.rejects(controller.configure({ server: 'unsaved.example', password: 'discard' }), /无法保存代理设置/)
  await rm(directory)
  await controller.configure({ bypass: 'example.org' })
  assert.deepEqual(controller.state().nodes, [])
  assert.deepEqual(JSON.parse(await readFile(stateFile, 'utf8')).nodes, [])
  const reload = new ProxyController({ config: { stateFile } })
  t.after(() => reload.dispose())
  await reload.init()
  assert.deepEqual(reload.state().nodes, [])
  assert.equal(reload.state().bypass, 'example.org')
  assert.equal(controller.state().egress, null)
})

test('controller: a failing health check never escapes as an unhandled rejection', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ss-proxy-watchdog-'))
  const stateFile = path.join(directory, 'ss-proxy.json')
  const localPort = await unusedPort()
  const logs = []
  const rejections = []
  const onRejection = (reason) => rejections.push(reason)
  process.on('unhandledRejection', onRejection)
  t.after(() => process.off('unhandledRejection', onRejection))
  let healthy = true
  const controller = new ProxyController({
    config: { stateFile, localPort },
    watchdogIntervalMs: 15,
    log: (message) => logs.push(message),
    probeThrough: async () => {
      if (!healthy) throw new Error('node stopped answering')
      return healthyProbe()
    },
  })
  t.after(() => controller.dispose())
  await controller.importNodes(SIP002)
  await controller.enable()
  // Break the directory: the automatic shutdown then cannot save its state, so
  // the tick itself rejects. A timer callback must log that, not drop it.
  await rm(directory, { recursive: true, force: true })
  await writeFile(directory, 'not a directory')
  t.after(() => rm(directory, { force: true }))

  healthy = false
  await waitFor(() => logs.some((message) => message.includes('health check crashed')))
  assert.deepEqual(rejections, [])
})

test('a busy replacement port restores the active route and its persistent configuration', async (t) => {
  const stateFile = await tempStateFile(t)
  const localPort = await unusedPort()
  const controller = new ProxyController({ config: { stateFile, localPort }, probeThrough: healthyProbe })
  t.after(() => controller.dispose())
  await controller.importNodes(SIP002)
  await controller.enable()
  const other = net.createServer()
  await new Promise((resolve, reject) => other.listen(0, '127.0.0.1', resolve).once('error', reject))
  t.after(() => other.close())
  await assert.rejects(controller.configure({ localPort: other.address().port }), (e) => e.appCode === 'proxy-port-busy')
  assert.equal(controller.listenerPort, localPort)
  assert.equal(controller.state().running, true)
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).localPort, localPort)
})
