import test from 'node:test'
import assert from 'node:assert/strict'
import { lastUpdateOf } from '../host/runtime/index.js'

const record = { from: '0.2.1-rc.5', to: '0.2.2-rc.5', at: '2026-11-14T00:00:00.000Z' }

test('an update that became the running version is reported as applied', () => {
  assert.deepEqual(lastUpdateOf(record, '0.2.2-rc.5'), {
    from: '0.2.1-rc.5', to: '0.2.2-rc.5', at: '2026-11-14T00:00:00.000Z', applied: true, missed: false,
  })
})

test('a running version behind the target is a failed update', () => {
  const view = lastUpdateOf(record, '0.2.1-rc.5')
  assert.equal(view.applied, false)
  assert.equal(view.missed, true)
})

test('a record superseded by a newer running version says nothing', () => {
  // 手动升级、镜像重建或后续更新都会把运行版本带到目标之后：旧记录不再解释得通。
  assert.equal(lastUpdateOf(record, '0.3.0-rc.1'), null)
  assert.equal(lastUpdateOf(record, '0.2.2-rc.6'), null)
})

test('an unreadable or empty record is ignored', () => {
  assert.equal(lastUpdateOf(null, '0.3.0-rc.1'), null)
  assert.equal(lastUpdateOf({ from: 'x' }, '0.3.0-rc.1'), null)
  assert.equal(lastUpdateOf({ to: '' }, '0.3.0-rc.1'), null)
})
