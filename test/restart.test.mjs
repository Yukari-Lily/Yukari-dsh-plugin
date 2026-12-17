import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { planRestart, scheduleRestart } from '../host/runtime/lib/restart.js'
import { busyLabel, runExclusive } from '../host/shared/busy.js'

test('invalid custom commands fail before scheduling any restart', () => {
  assert.throws(() => planRestart({ mode: 'command', command: ' ' }), { appCode: 'restart-command-required' })
  assert.throws(() => scheduleRestart({ strategy: 'command' }), { appCode: 'restart-command-required' })
  assert.equal(busyLabel(), null)
})

test('the private command reaches the executor once and the journal contains no command or argv', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'yk-restart-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const journalFile = path.join(home, 'log')
  const child = new EventEmitter()
  const started = once(child, 'started')
  child.unref = () => child.emit('started')
  const command = 'custom restart with private arguments'
  const plan = planRestart({ mode: 'auto', command })
  assert.equal(JSON.stringify(plan).includes(command), false)
  let invocation
  const spawn = (...args) => { invocation = args; return child }
  const ack = scheduleRestart(plan, { delayMs: 0, journalFile, spawn })
  assert.equal(ack.strategy, 'command')
  assert.throws(() => scheduleRestart(plan, { spawn }), { appCode: 'restart-queued' })
  await assert.rejects(runExclusive('install', async () => {}), { status: 409 })
  await started
  assert.deepEqual(invocation.slice(0, 2), ['sh', ['-c', command]])
  child.emit('error', new Error('test failure'))
  assert.equal(busyLabel(), null)
  let journal = ''
  for (let i = 0; i < 100; i++) {
    journal = await readFile(journalFile, 'utf8').catch(() => '')
    if (journal.trim().split('\n').length === 2) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.match(journal, /"failed"/)
  assert.doesNotMatch(journal, /private arguments|"command":|"argv":/)
})
