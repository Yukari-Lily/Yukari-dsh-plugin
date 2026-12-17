import test from 'node:test'
import assert from 'node:assert/strict'
import { markMounted, mountedComponents } from '../host/shared/mounted.js'

/** A plugin context whose effect runs now and cleans up on demand. */
function fakeContext() {
  const cleanups = []
  const ctx = {
    effect(callback) {
      const cleanup = callback()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
  }
  return { ctx, cleanups }
}

test('the mounted record follows the Cordis 4 root symbol', () => {
  // 0.3.0：`ctx.root` 已被删除，读取会抛；根上下文只在符号上。
  const root = {}
  const { ctx, cleanups } = fakeContext()
  ctx[Symbol.for('cordis.root')] = root
  Object.defineProperty(ctx, 'root', {
    get() { throw new Error('cannot get property "root" without inject') },
  })

  assert.doesNotThrow(() => markMounted(ctx, 'rules', { at: 'now' }))
  assert.equal(root[Symbol.for('yukari.mounted')].rules.at, 'now')
  assert.equal(mountedComponents(ctx).rules.at, 'now')
  cleanups.forEach((cleanup) => cleanup())
  assert.equal(root[Symbol.for('yukari.mounted')].rules, undefined, 'dispose clears only its own record')
})

test('the mounted record still follows the older instance property', () => {
  // 0.2.2：根上下文是 `ctx.root` 实例属性，没有符号。
  const root = {}
  const { ctx } = fakeContext()
  ctx.root = root
  markMounted(ctx, 'browser', { viewportWidth: 1280 })
  assert.equal(root[Symbol.for('yukari.mounted')].browser.viewportWidth, 1280)
  assert.equal(Object.keys(mountedComponents(ctx)).includes('browser'), true)
})

test('a mounted listener stays an object and reflects port changes', () => {
  const { ctx, cleanups } = fakeContext()
  let port = 12001
  markMounted(ctx, 'proxy', { get localPort() { return port } })
  assert.equal(mountedComponents(ctx).proxy.localPort, 12001)
  port = 12002
  assert.equal(JSON.parse(JSON.stringify(mountedComponents(ctx))).proxy.localPort, 12002)
  cleanups[0]()
  assert.equal(mountedComponents(ctx).proxy, null)
})
