/**
 * 多进程争用更新锁：真的 spawn 子进程，确认同一时刻只有一个持有者。
 *
 * 单进程用例证明不了"两个 Host 同时安装"这件事：锁的意义就在进程边界上。
 * 全部子进程就绪后同时抢锁。收到所有结果后才允许释放，排除启动耗时差异。
 * 陈旧锁和半截锁则必须原样保留，供人工确认。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { acquireUpdateLock } from '../host/runtime/lib/update-guard.js'

const SELF = fileURLToPath(import.meta.url)

// No busy waits or guessed hold time. No contender can start after release.
if (process.env.LOCK_RACE_CHILD === '1') {
  const disconnected = once(process, 'disconnect')
  const start = once(process, 'message')
  process.send('READY')
  await Promise.race([start, disconnected])
  if (!process.connected) process.exit(1)
  let release
  try {
    release = acquireUpdateLock(process.env.LOCK_RACE_HOME)
    process.send('WON')
  } catch (error) {
    process.send(`LOCKED ${error.status} ${error.message}`)
  }
  await disconnected
  release?.()
  process.exit(0)
}

async function race(home, count) {
  const children = Array.from({ length: count }, () => fork(SELF, [], {
    env: { ...process.env, LOCK_RACE_CHILD: '1', LOCK_RACE_HOME: home },
    execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  }))
  const exits = children.map(child => once(child, 'exit'))
  const replies = () => Promise.all(children.map((child, index) => Promise.race([
    once(child, 'message').then(([reply]) => reply),
    exits[index].then(([code]) => { throw new Error(`lock contender exited early (${code})`) }),
  ])))
  try {
    assert.deepEqual(await replies(), Array(count).fill('READY'))
    const results = replies()
    for (const child of children) child.send('START')
    return await results
  } finally {
    for (const child of children) if (child.connected) child.disconnect()
    for (const [code] of await Promise.all(exits)) assert.equal(code, 0)
  }
}

/** 临时 home，用完就删。 */
async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'yk-lock-race-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

const sha1 = (buffer) => createHash('sha1').update(buffer).digest('hex')
const ownerFile = (home) => path.join(home, '.update-lock', 'owner.json')

test('lock race: processes started together yield exactly one holder', async (t) => {
  const home = await fixture(t)
  const results = await race(home, 6)
  const winners = results.filter((output) => output === 'WON')
  const refused = results.filter((output) => output.includes('另一个 Harness 进程'))
  assert.equal(winners.length, 1, `exactly one process may hold the lock, got ${results.join(' | ')}`)
  assert.equal(refused.length, 5, 'every other process must see the live holder')
  assert.equal(results.some((output) => output.includes('未自动删除')), false, 'a lock being held is never read as stale')
  assert.deepEqual(await readdir(path.join(home, '.update-lock')).catch(() => []), [], 'no temporary file survives a round')
})

test('lock race: a released lock is available to the next process', async (t) => {
  const home = await fixture(t)
  const [first] = await race(home, 1)
  assert.equal(first, 'WON')
  const [second] = await race(home, 1)
  assert.equal(second, 'WON', 'the holder released it, so the next attempt succeeds')
})

test('lock race: a stale or half-written lock is refused and left untouched', async (t) => {
  const home = await fixture(t)
  await mkdir(path.join(home, '.update-lock'), { recursive: true })
  for (const body of [JSON.stringify({ pid: 999999, at: 'earlier' }), '{"pid":']) {
    await writeFile(ownerFile(home), body)
    const before = sha1(await readFile(ownerFile(home)))
    const results = await race(home, 4)
    assert.equal(results.filter((output) => output.includes('未自动删除')).length, 4, `every attempt refuses ${body}`)
    assert.equal(results.some((output) => output === 'WON'), false, 'nobody takes over a lock that needs a human decision')
    assert.equal(sha1(await readFile(ownerFile(home))), before, 'the lock file keeps its exact bytes')
    assert.deepEqual(await readdir(path.join(home, '.update-lock')), ['owner.json'], 'each attempt cleaned up its own temporary file')
  }
})

test('lock race: repeated rounds keep one winner per round', async (t) => {
  const home = await fixture(t)
  const winners = []
  for (let round = 0; round < 4; round += 1) {
    const results = await race(home, 4)
    winners.push(results.filter((output) => output === 'WON').length)
  }
  assert.deepEqual(winners, [1, 1, 1, 1], 'a create race must never produce two holders')
})
