import test from 'node:test'
import assert from 'node:assert/strict'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createAdmin, MAX_DELETE_IDS, spillDirectory } from '../host/chats/lib/admin.js'
import { createdFilesFromEvents, unsafeDirectoryReason } from '../host/chats/lib/cleanup.js'

const exists = (file) => fs.stat(file).then(() => true, () => false)

/** One DSH-shaped tool call plus its result. */
function toolPair(callId, name, args, text) {
  return [
    { type: 'tool/call', seq: 0, time: 0, data: { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) } },
    { type: 'tool/result', seq: 0, time: 0, data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] } } },
  ]
}

async function fixture(t, options = {}) {
  /** A workspace with no chat living in it: the only case a folder-only delete applies to. */
  const empty = options.empty === true
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'yk-admin-'))
  // 断言一挂也要把临时目录收掉，否则每跑一次失败就漏一个 mkdtemp。
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const ws = path.join(tmp, 'workspace', 'proj1')
  const sessions = path.join(tmp, 'sessions')
  await fs.mkdir(path.join(ws, 'src', 'deep'), { recursive: true })
  await fs.mkdir(sessions, { recursive: true })
  const createdAt = Date.now() - 1000
  const id = 'session-123'
  const artifact = path.join(sessions, 'proj1', id)
  await fs.mkdir(artifact, { recursive: true })
  await fs.writeFile(path.join(artifact, 'session.v3.jsonl.zstd'), 'binary')

  const created = path.join(ws, 'src', 'deep', 'new.txt')
  const createdRelative = path.join(ws, 'notes.md')
  const updated = path.join(ws, 'existing.txt')
  const outside = path.join(tmp, 'outside.txt')
  for (const file of [created, createdRelative, updated, outside]) await fs.writeFile(file, 'x')

  const events = [
    ...toolPair('c1', 'write', { file_path: created, content: 'x' }, 'Created file'),
    ...toolPair('c2', 'str_replace_editor', { command: 'create', path: 'notes.md', file_text: 'x' }, 'File created'),
    ...toolPair('c3', 'write', { file_path: updated, content: 'x' }, 'Updated file'),
    ...toolPair('c4', 'write', { file_path: outside, content: 'x' }, 'Created file'),
  ]
  for (const event of events) event.time = event.type === 'tool/call' ? createdAt : Date.now() + 10
  const header = { id, cwd: ws, createdAt }
  const persistence = {
    root: sessions,
    capabilities: () => ({ delete: true }),
    list: async () => (empty ? [] : [{ header, revision: 'rev-1', sizeBytes: 100, location: { path: path.join(artifact, 'session.v3.jsonl.zstd') } }]),
    open: async () => ({ read: async () => ({ events }), close: async () => {} }),
  }
  const envs = new Map([['env-1', { id: 'env-1', resources: [{ kind: 'dir', path: ws }] }]])
  const live = new Set(options.live ?? [])
  const removedByHost = new Set()
  const calls = []
  const registry = {
    workspaces: [{ id: 'ws-1', title: 'Proj 1', defaultEnvironmentId: 'env-1', sessionIds: [id], detachSession: async () => {} }],
    environments: {
      get: (envId) => envs.get(envId),
      mainDirectory: (envId) => envs.get(envId)?.resources?.[0]?.path ?? '',
    },
    list() {
      return this.workspaces
    },
    deleted: [],
    async delete(wsId) {
      this.deleted.push(wsId)
    },
    async deleteSession(sessionId) {
      calls.push(`deleteSession:${sessionId}`)
      const all = await sessionQuery.listSessions()
      const headers = all.map((record) => record.header)
      const gone = [sessionId]
      const seen = new Set(gone)
      for (let i = 0; i < gone.length; i += 1) {
        for (const h of headers) {
          if ((h.origin === 'subagent' || h.origin === 'side') && h.parentSession === gone[i] && !seen.has(h.id)) {
            seen.add(h.id)
            gone.push(h.id)
          }
        }
      }
      for (const gid of gone) {
        removedByHost.add(gid)
        live.delete(gid)
        const item = (await persistence.list?.())?.find((entry) => entry.header.id === gid)
        const dir = item?.location?.path ? path.dirname(item.location.path) : path.join(sessions, 'proj1', gid)
        await fs.rm(dir, { recursive: true, force: true })
        for (const wsEntry of this.workspaces) {
          if (Array.isArray(wsEntry.sessionIds)) wsEntry.sessionIds = wsEntry.sessionIds.filter((s) => s !== gid)
        }
      }
      return gone
    },
    unarchiveSession: async () => {},
    unpinSession: async () => {},
  }
  const sessionQuery = {
    listSessions: async () => (empty || removedByHost.has(id) ? [] : [{ header, live: live.has(id) }]),
    titleReads: [],
    async readTitleSnapshots(ids) {
      sessionQuery.titleReads.push(ids)
      return ids.map((sessionId) => ({ sessionId, status: 'fulfilled', value: {} }))
    },
  }
  const ctx = {
    sessionQuery,
    sessionPersistence: persistence,
    workspaceRegistry: registry,
    sessions: {
      get: (sessionId) => (live.has(sessionId) ? { id: sessionId } : undefined),
    },
    waterfall: options.waterfall ?? (async () => []),
    sessionProjections: {
      getProjectionsFromCache: () => undefined,
    },
  }
  const admin = createAdmin({ ctx, config: { sessionsRoot: sessions, ...(options.config ?? {}) }, ...(options.fs === undefined ? {} : { fs: options.fs }) })
  return {
    tmp, ws, sessions, artifact, admin, registry, persistence, header, created, createdRelative, updated, outside, events,
    ctx, calls, sessionQuery, live,
  }
}

test('a deleted loaded chat delegates release and removal to workspaceRegistry.deleteSession', async (t) => {
  const f = await fixture(t, { live: ['session-123'] })
  const res = await f.admin.remove({ ids: ['session-123'] })
  assert.equal(res.deleted, 1)
  assert.deepEqual(res.failed, [])
  assert.deepEqual(f.calls, ['deleteSession:session-123'])
  assert.equal(await exists(f.artifact), false, 'the artifact is removed')
  assert.deepEqual(res.state.sessions.map((row) => row.id), [])
})

test('a loaded chat with no artifact yet is deleted through workspaceRegistry.deleteSession', async (t) => {
  const f = await fixture(t)
  const header = { id: 'session-new', cwd: f.ws, createdAt: Date.now() }
  let present = true
  f.live.add('session-new')
  f.ctx.sessionQuery.listSessions = async () => (present ? [{ header, live: true }] : [])
  f.ctx.sessionPersistence = { root: f.sessions, capabilities: () => ({ delete: true }) }
  f.ctx.workspaceRegistry.deleteSession = async (sessionId) => {
    f.calls.push(`deleteSession:${sessionId}`)
    present = false
    f.live.delete(sessionId)
    return [sessionId]
  }
  const admin = createAdmin({ ctx: f.ctx, config: { sessionsRoot: f.sessions } })
  const res = await admin.remove({ ids: ['session-new'] })
  assert.equal(res.deleted, 1, 'nothing on disk to remove, but the row still goes')
  assert.deepEqual(f.calls, ['deleteSession:session-new'])
  assert.deepEqual(res.state.sessions.map((row) => row.id), [])
})

test('the delete asks the host activity waterfall, not the agent status', async (t) => {
  const f = await fixture(t, { live: ['session-123'], waterfall: async () => [{ kind: 'subagent' }] })
  f.ctx.agents = { get: () => ({ status: 'idle' }) }
  const res = await f.admin.remove({ ids: ['session-123'] })
  assert.equal(res.deleted, 0)
  assert.deepEqual(res.failed, [{ id: 'session-123', reason: 'running' }])
  assert.equal(await exists(f.artifact), true, 'the log survives while the host reports work')
  assert.deepEqual(f.calls, [], 'nothing is flushed or detached')
})

test('a chat whose turn is still running stays on disk', async (t) => {
  const f = await fixture(t, { live: ['session-123'], waterfall: async () => [{ kind: 'turn' }] })
  const res = await f.admin.remove({ ids: ['session-123'] })
  assert.equal(res.deleted, 0)
  assert.deepEqual(res.failed, [{ id: 'session-123', reason: 'running' }])
  assert.equal(await exists(f.artifact), true, 'the log survives while a turn is writing to it')
})

test('createdFilesFromEvents keeps only files a file tool reported creating', () => {
  const events = [
    ...toolPair('a', 'write', { file_path: '/w/a.txt' }, '<path>/w/a.txt</path>\n<type>file</type>\n<content>\nCreated file\n</content>'),
    ...toolPair('b', 'write', { file_path: '/w/b.txt' }, 'Updated file'),
    ...toolPair('name', 'write', { file_path: '/w/Created file.txt' }, '<path>/w/Created file.txt</path>\n<type>file</type>\n<content>\nUpdated file\n</content>'),
    ...toolPair('c', 'str_replace_editor', { command: 'create', path: '/w/c.txt' }, 'ok'),
    ...toolPair('d', 'str_replace_editor', { command: 'str_replace', path: '/w/d.txt' }, 'ok'),
    { type: 'tool/call', data: { callId: 'e', name: 'write', arguments: '{"file_path":"/w/e.txt"}' } },
  ]
  assert.deepEqual(createdFilesFromEvents(events, '/w'), [path.resolve('/w/a.txt'), path.resolve('/w/c.txt')])
  assert.deepEqual(createdFilesFromEvents(toolPair('x', 'write', { file_path: 'out.txt' }, 'Created file')), [])
})

test('delete with deleteFiles removes created files only, inside the workspace', async (t) => {
  const f = await fixture(t)
  const res = await f.admin.remove({ ids: ['session-123'], deleteFiles: true })
  assert.equal(res.deleted, 1)
  assert.equal(res.filesDeleted, 2)
  assert.equal(await exists(f.created), false)
  assert.equal(await exists(f.createdRelative), false)
  assert.equal(await exists(path.join(f.ws, 'src')), false, 'emptied directories are pruned')
  assert.equal(await exists(f.updated), true, 'an overwritten file stays')
  assert.equal(await exists(f.outside), true, 'a file outside the workspace stays')
  assert.equal(await exists(f.artifact), false)
  assert.equal(await exists(f.ws), true, 'the workspace itself stays')
})

test('file cleanup keeps edited bytes, same-name replacements and incomplete tool records', async t => {
  const f = await fixture(t)
  await fs.writeFile(f.created, 'y')
  await fs.unlink(f.createdRelative)
  await fs.writeFile(f.createdRelative, 'x')
  const later = new Date(Date.now() + 5000)
  await fs.utimes(f.createdRelative, later, later)
  const unknown = path.join(f.ws, 'unknown.txt')
  await fs.writeFile(unknown, 'x')
  f.events.push(...toolPair('unknown', 'write', { file_path: unknown, content: 'x' }, 'Created file'))
  const result = await f.admin.remove({ ids: [f.header.id], deleteFiles: true })
  assert.equal(result.deleted, 1)
  assert.equal(result.filesDeleted, 0)
  for (const file of [f.created, f.createdRelative, unknown]) {
    assert.ok(result.notes.some(note => note.includes(file)))
    assert.ok(await exists(file))
  }
})

test('workspace delete removes the registered directory and its registration', async (t) => {
  const f = await fixture(t)
  const res = await f.admin.remove({ ids: ['session-123'], deleteWorkspaceDir: true, workspaceId: 'ws-1' })
  assert.equal(res.deleted, 1)
  assert.equal(res.workspaceDirDeleted, true)
  assert.equal(await exists(f.ws), false)
  assert.equal(await exists(f.outside), true)
  assert.deepEqual(f.registry.deleted, ['ws-1'])
  // The success flag already reports this, so no prose note repeats it.
  assert.deepEqual(res.notes, [])
})

test('workspace delete without the folder keeps the directory but drops the registration', async (t) => {
  const f = await fixture(t)
  const res = await f.admin.remove({ ids: ['session-123'], deleteWorkspace: true, workspaceId: 'ws-1' })
  assert.equal(res.workspaceDirDeleted, false)
  assert.equal(res.workspaceRemoved, true)
  assert.equal(await exists(f.ws), true)
  assert.deepEqual(f.registry.deleted, ['ws-1'])
})

test('an empty registered workspace can be deleted with its folder', async (t) => {
  const f = await fixture(t, { empty: true })
  const res = await f.admin.remove({ ids: [], deleteWorkspaceDir: true, workspaceId: 'ws-1' })
  assert.equal(res.workspaceDirDeleted, true)
  assert.equal(await exists(f.ws), false)
})

test('workspace delete refuses a path that is neither registered nor a chat cwd', async (t) => {
  const f = await fixture(t)
  await assert.rejects(() => f.admin.remove({ ids: [], deleteWorkspaceDir: true, workspacePath: f.tmp }), /找不到要删除的工作区/)
  assert.equal(await exists(f.tmp), true)
})

test('unsafeDirectoryReason protects system directories and their ancestors', () => {
  assert.notEqual(unsafeDirectoryReason('/'), null)
  assert.notEqual(unsafeDirectoryReason('/etc'), null)
  assert.notEqual(unsafeDirectoryReason('/data'), null)
  assert.notEqual(unsafeDirectoryReason(os.homedir()), null)
  assert.notEqual(unsafeDirectoryReason(path.dirname(os.homedir())), null)
  assert.equal(unsafeDirectoryReason(path.join(os.tmpdir(), 'yk-some-project')), null)
})

test('a folder delete is refused while chats in it were not selected', async (t) => {
  const f = await fixture(t)
  await assert.rejects(
    () => f.admin.remove({ ids: [], deleteWorkspaceDir: true, workspaceId: 'ws-1' }),
    /未选中/,
  )
  assert.equal(await exists(f.ws), true, 'the folder survives')
})

test('the folder guard compares real paths, so a symlinked cwd still counts as selected elsewhere', async (t) => {
  const f = await fixture(t)
  const link = path.join(f.tmp, 'ws-link')
  await fs.symlink(f.ws, link, process.platform === 'win32' ? 'junction' : 'dir')
  // 未选中的会话用符号链接写法登记 cwd；字符串比较会把它算成不在这个目录里。
  const other = { id: 'session-other', cwd: link, createdAt: Date.now() }
  const ctx = {
    ...f.ctx,
    sessionQuery: { listSessions: async () => [{ header: f.header, live: false }, { header: other, live: false }] },
    sessionPersistence: { root: f.sessions, list: async () => [] },
    workspaceRegistry: {
      list: () => [{ id: 'ws-1', title: 'Proj 1', defaultEnvironmentId: 'env-1', sessionIds: ['session-123', 'session-other'] }],
      environments: {
        get: (id) => (id === 'env-1' ? { id, resources: [{ kind: 'dir', path: f.ws }] } : undefined),
        mainDirectory: (id) => (id === 'env-1' ? f.ws : ''),
      },
    },
  }
  const admin = createAdmin({ ctx, config: { sessionsRoot: f.sessions } })
  await assert.rejects(() => admin.remove({ ids: ['session-123'], deleteWorkspaceDir: true, workspaceId: 'ws-1' }), /未选中/)
  assert.equal(await exists(f.ws), true, 'the real directory survives')
  assert.equal(fsSync.existsSync(link), true)
})

test('a delete request above the id limit is refused instead of truncated', async (t) => {
  const f = await fixture(t)
  const ids = Array.from({ length: MAX_DELETE_IDS + 1 }, (_, index) => `missing-${index}`)
  await assert.rejects(() => f.admin.remove({ ids }), new RegExp(`一次最多删除 ${MAX_DELETE_IDS} 个`))
})

test('snapshot: a chat is listed as stored and dated from its artifact', async (t) => {
  const f = await fixture(t)
  const state = await f.admin.snapshot()
  assert.equal(state.sessions.length, 1)
  const [row] = state.sessions
  assert.equal(row.stored, true)
  assert.equal(row.workspaceId, 'ws-1')
  assert.equal(row.bytes, 100)
  // 后端快照里没有事件计数，行里也不该凭空多一个 0。
  assert.equal('events' in row, false)
  // The artifact file was written just now, so activity cannot precede creation.
  assert.ok(row.updatedAt >= row.createdAt)
})

test('the totals count top-level chats, not the subagent chats nested under them', async (t) => {
  const f = await fixture(t)
  const headers = [
    { id: 'parent', cwd: f.ws, createdAt: 3 },
    { id: 'child', cwd: f.ws, createdAt: 2, origin: 'subagent', parentSession: 'parent' },
    { id: 'other', cwd: f.ws, createdAt: 1 },
  ]
  f.ctx.sessionQuery.listSessions = async () => headers.map((header) => ({ header, live: false }))
  f.ctx.sessionPersistence = { root: f.sessions }
  const admin = createAdmin({ ctx: f.ctx, config: { sessionsRoot: f.sessions } })
  const state = await admin.snapshot()
  // 子会话仍然在列表里（删除要级联），但计数按界面上的一级会话算。
  assert.deepEqual(state.sessions.map((row) => row.id), ['parent', 'child', 'other'])
  assert.equal(state.totals.all, 2)
  assert.equal(state.totals.active, 2)
  assert.equal(state.totals.archived, 0)
  assert.equal(state.totals.bytes, 0)
})

test('the listing hands the panel only real subagent parentage', async (t) => {
  const f = await fixture(t)
  const parent = { id: 'parent', cwd: f.ws, createdAt: 1 }
  const subagent = { id: 'child', cwd: f.ws, createdAt: 2, origin: 'subagent', parentSession: 'parent' }
  // 历史 fork：parentSession 指向源会话，但它不是子智能体，不能被级联删除。
  const fork = { id: 'fork', cwd: f.ws, createdAt: 3, parentSession: 'parent' }
  f.ctx.sessionQuery.listSessions = async () => [parent, subagent, fork].map((header) => ({ header, live: false }))
  const admin = createAdmin({ ctx: f.ctx, config: { sessionsRoot: f.sessions } })
  const state = await admin.snapshot()
  const byId = new Map(state.sessions.map((row) => [row.id, row]))
  assert.equal(byId.get('child').parentSession, 'parent')
  assert.equal(byId.get('fork').parentSession, null)
  assert.equal(byId.get('fork').origin, null)
})

test('a cyclic parent pair is cut and reported instead of recursing forever', async (t) => {
  const f = await fixture(t)
  const one = { id: 'one', cwd: f.ws, createdAt: 1, origin: 'subagent', parentSession: 'two' }
  const two = { id: 'two', cwd: f.ws, createdAt: 2, origin: 'subagent', parentSession: 'one' }
  f.ctx.sessionQuery.listSessions = async () => [one, two].map((header) => ({ header, live: false }))
  const admin = createAdmin({ ctx: f.ctx, config: { sessionsRoot: f.sessions } })
  const state = await admin.snapshot()
  const rooted = state.sessions.filter((row) => row.parentSession === null)
  assert.equal(rooted.length, 1, 'one of the two links is cut so the panel has a root')
  assert.ok(state.warnings.some((warning) => warning.includes('环')))
})

test('deleting a parent takes its subagent chats, never a fork branch', async (t) => {
  const f = await fixture(t)
  const dirs = new Map()
  const headers = [
    { id: 'parent', cwd: f.ws, createdAt: 1 },
    { id: 'child', cwd: f.ws, createdAt: 2, origin: 'subagent', parentSession: 'parent' },
    { id: 'fork', cwd: f.ws, createdAt: 3, parentSession: 'parent' },
  ]
  for (const header of headers) {
    const directory = path.join(f.sessions, 'proj1', header.id)
    dirs.set(header.id, directory)
    await fs.mkdir(directory, { recursive: true })
    await fs.writeFile(path.join(directory, 'session.v3.jsonl.zstd'), 'binary')
  }
  f.ctx.sessionQuery.listSessions = async () => headers.map((header) => ({ header, live: false }))
  f.ctx.sessionPersistence = {
    root: f.sessions,
    capabilities: () => ({ delete: true }),
    list: async () => headers.map((header) => ({
      header, revision: 'r', sizeBytes: 6,
      location: { path: path.join(dirs.get(header.id), 'session.v3.jsonl.zstd') },
    })),
  }
  let records = headers.map((header) => ({ header, live: false, persisted: true }))
  f.ctx.sessionQuery.listSessions = async () => records
  f.ctx.workspaceRegistry.deleteSession = async (sessionId) => {
    const gone = [sessionId, ...headers.filter((h) => h.origin === 'subagent' && h.parentSession === sessionId).map((h) => h.id)]
    records = records.filter((record) => !gone.includes(record.header.id))
    for (const gid of gone) await fs.rm(dirs.get(gid), { recursive: true, force: true })
    return gone
  }
  const admin = createAdmin({ ctx: f.ctx, config: { sessionsRoot: f.sessions } })
  const res = await admin.remove({ ids: ['parent'] })
  assert.deepEqual([...res.ids].sort(), ['child', 'parent'])
  assert.equal(await exists(dirs.get('parent')), false)
  assert.equal(await exists(dirs.get('child')), false)
  assert.equal(await exists(dirs.get('fork')), true, 'the fork branch is an independent chat')
})

test('a lineage deeper than the cap is refused, not walked', async (t) => {
  const f = await fixture(t)
  const headers = []
  for (let index = 0; index < 70; index += 1) {
    headers.push({
      id: `s${index}`,
      cwd: f.ws,
      createdAt: index,
      origin: 'subagent',
      ...(index === 0 ? {} : { parentSession: `s${index - 1}` }),
    })
  }
  f.ctx.sessionQuery.listSessions = async () => headers.map((header) => ({ header, live: false }))
  f.ctx.sessionPersistence = { root: f.sessions, list: async () => [] }
  const admin = createAdmin({ ctx: f.ctx, config: { sessionsRoot: f.sessions } })
  await assert.rejects(() => admin.remove({ ids: ['s0'] }), /64 层/)
})

test('titles are remembered per log revision, so the budget advances through the list', async (t) => {
  const f = await fixture(t)
  const headers = ['a', 'b', 'c'].map((id, index) => ({ id, cwd: f.ws, createdAt: index + 1 }))
  f.ctx.sessionQuery.listSessions = async () => headers.map((header) => ({ header, live: false }))
  f.ctx.sessionQuery.readTitleSnapshots = async (ids) => {
    f.sessionQuery.titleReads.push(ids)
    return ids.map((sessionId) => ({ sessionId, status: 'fulfilled', value: { title: { title: `T-${sessionId}` } } }))
  }
  f.ctx.sessionPersistence = {
    root: f.sessions,
    list: async () => headers.map((header) => ({ header, revision: 'rev-1', sizeBytes: 1 })),
  }
  const admin = createAdmin({ ctx: f.ctx, config: { sessionsRoot: f.sessions, titleBudget: 1 } })
  await admin.snapshot()
  await admin.snapshot()
  const state = await admin.snapshot()
  assert.deepEqual(f.sessionQuery.titleReads, [['a'], ['b'], ['c']])
  assert.deepEqual(state.sessions.map((row) => row.title).sort(), ['T-a', 'T-b', 'T-c'])
  // 日志换了一代才重新读。
  f.ctx.sessionPersistence.list = async () => headers.map((header) => ({ header, revision: 'rev-2', sizeBytes: 1 }))
  await admin.snapshot()
  assert.equal(f.sessionQuery.titleReads.length, 4)
})

test('a delete clears the spill directory', async (t) => {
  const f = await fixture(t)
  const spillRoot = path.join(f.tmp, 'spill')
  const spill = spillDirectory(spillRoot, 'session-123')
  await fs.mkdir(spill, { recursive: true })
  await fs.writeFile(path.join(spill, 'tool-output.txt'), 'x')
  f.ctx.spillStore = { root: spillRoot }
  const res = await f.admin.remove({ ids: ['session-123'] })
  assert.equal(res.deleted, 1)
  assert.equal(await exists(spill), false)
})

test('a spill directory that cannot be removed is only a warning', async (t) => {
  const f = await fixture(t)
  const spillRoot = path.join(f.tmp, 'spill')
  const spill = spillDirectory(spillRoot, 'session-123')
  await fs.mkdir(spill, { recursive: true })
  f.ctx.spillStore = { root: spillRoot }
  const guarded = {
    ...fs,
    rm: async (target, options) => {
      if (target === spill) throw new Error('EACCES: permission denied')
      return fs.rm(target, options)
    },
  }
  const admin = createAdmin({ ctx: f.ctx, config: { sessionsRoot: f.sessions }, fs: guarded })
  const res = await admin.remove({ ids: ['session-123'] })
  assert.equal(res.deleted, 1, '工件本身删掉了')
  assert.equal(await exists(f.artifact), false)
  assert.ok(res.notes.some((note) => note.includes('临时转储目录未清理')), res.notes.join('\n'))
})

test('archive finds workspaceRegistry per call, not when the row loads', async () => {
  // The workspace row initializes after this one; capturing the service at load
  // time left archiving broken for the whole process.
  const archived = new Set()
  const registry = {
    get archivedSessionIds() { return [...archived] },
    async archiveSession(id) { archived.add(id) },
    async unarchiveSession(id) { archived.delete(id) },
  }
  const ctx = { sessionQuery: { listSessions: async () => [] }, waterfall: async () => [] }
  const admin = createAdmin({ ctx, config: {} })
  assert.equal((await admin.snapshot()).canArchive, false)
  ctx.workspaceRegistry = registry
  const result = await admin.setArchived({ id: 's1', archived: true })
  assert.equal(result.archived, true)
  assert.deepEqual([...archived], ['s1'])
  assert.equal((await admin.snapshot()).canArchive, true)
})

test('archiving asks the activity waterfall and only stops work when asked', async () => {
  const archivedCalls = []
  const registry = {
    get archivedSessionIds() { return [] },
    async archiveSession(id, options) { archivedCalls.push([id, options]) },
    async unarchiveSession() {},
  }
  const ctx = {
    sessionQuery: { listSessions: async () => [] },
    workspaceRegistry: registry,
    waterfall: async () => [{ kind: 'turn' }],
  }
  const admin = createAdmin({ ctx, config: {} })
  await assert.rejects(admin.setArchived({ id: 's1', archived: true }), /仍有未结束的工作/)
  assert.deepEqual(archivedCalls, [], '宿主文案不再原样透出，也没有先写归档集合')
  const result = await admin.setArchived({ id: 's1', archived: true, stopActivity: true })
  assert.equal(result.archived, true)
  assert.deepEqual(archivedCalls, [['s1', { stopActivity: true }]])
})

test('a composition without the registry says so instead of pretending to archive', async () => {
  const admin = createAdmin({ ctx: { sessionQuery: { listSessions: async () => [] } }, config: {} })
  const snapshot = await admin.snapshot()
  assert.equal(snapshot.canArchive, false)
  await assert.rejects(admin.setArchived({ id: 's1', archived: true }), /未提供归档能力/)
})

test('a nested chat or independent child workspace prevents every destructive step', async t => {
  const f = await fixture(t, { live: ['session-123'] })
  const child = { id: 'nested', cwd: path.join(f.ws, 'src') }
  const request = { ids: [f.header.id], workspaceId: 'ws-1', deleteWorkspaceDir: true }
  f.sessionQuery.listSessions = async () => [{ header: f.header }, { header: child }]
  await assert.rejects(f.admin.remove(request), /未选中/)
  child.cwd = f.ws + '-sibling'
  f.registry.workspaces.push({ id: 'sub', path: path.join(f.ws, 'src') })
  await assert.rejects(f.admin.remove(request), /工作区/)
  assert.deepEqual(f.calls, [])
  assert.equal(await exists(f.created), true)
  f.registry.workspaces.pop()
  assert.equal((await f.admin.remove(request)).workspaceDirDeleted, true)
})

test('an unsupported durable store or busy release never erases created files', async t => {
  const f = await fixture(t, { live: ['session-123'] })
  const request = { ids: [f.header.id], deleteFiles: true }
  f.persistence.capabilities = () => ({ delete: false })
  const attempt = await f.admin.remove(request)
  assert.equal(attempt.failed[0].reason, 'unsupported-store')
  assert.equal(attempt.state.sessions.length, 1)
  assert.deepEqual(f.calls, [])
  f.persistence.capabilities = () => ({ delete: true })
  f.registry.deleteSession = async () => {
    const error = new Error('in use')
    error.name = 'SessionAlreadyOwnedError'
    throw error
  }
  assert.equal((await f.admin.remove(request)).failed[0].reason, 'delete-busy')
  assert.equal(await exists(f.created), true)
  assert.equal(await exists(f.artifact), true)
})

test('chat selection follows the live preset or the last stored choice, memoized by revision', async t => {
  const { admin, ctx, header, events, persistence, live } = await fixture(t)
  header.agentPreset = 'initial'
  events.push({ type: 'agent-preset/selected', data: { agentPreset: 'chosen' } })
  let revision = 'r1', reads = 0
  persistence.list = async () => [{ header, revision, eventCount: events.length }]
  persistence.open = async () => ({ read: async () => { reads++; return { events } } })
  const selected = async () => (await admin.snapshot()).sessions[0].agentPreset
  assert.equal(await selected(), 'chosen')
  assert.equal(await selected(), 'chosen')
  assert.equal(reads, 1)
  revision = 'r2'
  events.push({ type: 'agent-preset/selected', data: { agentPreset: 'newer' } })
  ctx.sessionProjections = { getProjectionsFromCache: () => ({
    values: { agentPreset: 'chosen' }, asOfSeq: events.length - 1,
    meta: { agentPreset: { seq: events.length - 2 } },
  }) }
  assert.equal(await selected(), 'newer', 'an older row cannot borrow the newer snapshot watermark')
  assert.equal(reads, 2)
  live.add(header.id)
  ctx.agentPresets = { presetForSession: () => 'live' }
  assert.equal(await selected(), 'live')
  assert.equal(reads, 2)
})

test('a locked JSONL preset needs no full history replay, but mismatched rows do', async t => {
  const { admin, ctx, events, persistence } = await fixture(t)
  events.push({ type: 'agent-preset/selected', data: { agentPreset: 'recorded' } })
  let reads = 0, lockSeq = 2
  persistence.open = async () => ({ read: async () => { reads++; return { events } } })
  ctx.sessionProjections = { getProjectionsFromCache: () => ({
    values: { agentPreset: 'locked', agentPresetSelectable: false }, asOfSeq: 3,
    meta: { agentPreset: { seq: 2 }, agentPresetSelectable: { seq: lockSeq } },
  }) }
  const selected = async () => (await admin.snapshot()).sessions[0].agentPreset
  assert.equal(await selected(), 'locked')
  assert.equal(reads, 0)
  lockSeq = 3
  assert.equal(await selected(), 'recorded')
  assert.equal(reads, 1)
})

test('reads all DSH 0.4.0 environment directories, tracks membership only by sessionIds, and rejects missing dirs in strict delete', async t => {
  const { admin, ctx } = await fixture(t)
  const dir = ctx.workspaceRegistry.environments.mainDirectory('env-1')
  const extraDir = path.join(path.dirname(dir), 'extra-dir')
  await fs.mkdir(extraDir, { recursive: true })
  const sessionId = ctx.workspaceRegistry.workspaces[0].sessionIds[0]
  ctx.workspaceRegistry.workspaces = [{ id: 'ws-4', title: 'Proj V4', defaultEnvironmentId: 'env-4', sessionIds: [] }]
  ctx.workspaceRegistry.environments = {
    get(envId) {
      if (envId === 'env-4') return { id: envId, resources: [{ kind: 'dir', path: dir }, { kind: 'dir', path: extraDir }] }
      throw new Error('missing env')
    },
    mainDirectory(envId) {
      if (envId === 'env-4') return dir
      throw new Error('missing env')
    },
  }
  // Session removed from sessionIds is unassigned even if its cwd sits inside dir.
  const unassigned = await admin.snapshot()
  assert.deepEqual(unassigned.workspaces[0].paths, [dir, extraDir])
  assert.equal(unassigned.sessions[0].workspaceId, null)

  ctx.workspaceRegistry.workspaces[0].sessionIds = [sessionId]
  const assigned = await admin.snapshot()
  assert.equal(assigned.sessions[0].workspaceId, 'ws-4')

  ctx.workspaceRegistry.workspaces = [{ id: 'ws-bad', title: 'Broken', defaultEnvironmentId: 'env-missing', sessionIds: [] }]
  await assert.rejects(
    admin.remove({ ids: [], deleteWorkspace: true, deleteWorkspaceDir: true, workspaceId: 'ws-bad' }),
    /missing env/,
  )
})

test('official workspaceRegistry.deleteSession path groups subagent/side descendants, cleans spill & files after removal, and skips private detach', async (t) => {
  const f = await fixture(t, { live: ['session-123'] })
  const createdAt = f.header.createdAt
  const childHeader = { id: 'child-sub', cwd: f.ws, createdAt, origin: 'subagent', parentSession: 'session-123' }
  const sideHeader = { id: 'child-side', cwd: f.ws, createdAt, origin: 'side', parentSession: 'session-123' }
  const forkHeader = { id: 'fork-keep', cwd: f.ws, createdAt, origin: 'fork', parentSession: 'session-123' }
  const childFile = path.join(f.ws, 'child.txt')
  await fs.writeFile(childFile, 'c')
  const childEvents = toolPair('cc1', 'write', { file_path: childFile, content: 'c' }, 'Created file')
  for (const event of childEvents) event.time = event.type === 'tool/call' ? createdAt : Date.now() + 10
  const spillRoot = path.join(f.tmp, 'spill')
  const parentSpill = spillDirectory(spillRoot, 'session-123')
  const childSpill = spillDirectory(spillRoot, 'child-sub')
  await fs.mkdir(parentSpill, { recursive: true })
  await fs.mkdir(childSpill, { recursive: true })

  let deletedIds = []
  let active = new Set(['child-side'])
  const allHeaders = [f.header, childHeader, sideHeader, forkHeader]
  let records = allHeaders.map((header) => ({ header, live: header.id === 'session-123', persisted: true }))
  f.ctx.spillStore = { root: spillRoot }
  f.ctx.sessions.liveEntryFor = undefined
  f.ctx.sessions.detachEntered = undefined
  f.ctx.sessionQuery.listSessions = async () => records
  f.ctx.sessionPersistence.capabilities = () => ({ delete: true })
  f.ctx.sessionPersistence.open = async (id) => ({
    read: async () => ({ events: id === 'session-123' ? f.events : id === 'child-sub' ? childEvents : [] }),
    close: async () => {},
  })
  f.ctx.waterfall = async (_event, { sessionId }) => (active.has(sessionId) ? [{ kind: 'turn' }] : [])
  f.ctx.workspaceRegistry.deleteSession = async (id) => {
    deletedIds.push(id)
    const gone = ['session-123', 'child-sub', 'child-side']
    records = records.filter((record) => !gone.includes(record.header.id))
    f.live.delete(id)
    return gone
  }
  const admin = createAdmin({ ctx: f.ctx, config: { sessionsRoot: f.tmp } })

  // Child is active: official deleteSession must not be called and files stay intact.
  const blocked = await admin.remove({ ids: ['session-123', 'child-sub'], deleteFiles: true })
  assert.equal(blocked.deleted, 0)
  assert.deepEqual(blocked.failed, [{ id: 'session-123', reason: 'running' }])
  assert.deepEqual(deletedIds, [])
  assert.equal(await exists(f.created), true)
  assert.equal(await exists(childFile), true)

  // Selecting only a subagent whose parent still exists fails cleanly.
  const orphanCheck = await admin.remove({ ids: ['child-sub'] })
  assert.equal(orphanCheck.deleted, 0)
  assert.deepEqual(orphanCheck.failed, [{ id: 'child-sub', reason: 'subagent-has-parent' }])
  assert.deepEqual(deletedIds, [])

  // Once idle, root call deletes root + subagent + side, preserves fork, and cleans spill + created files.
  active = new Set()
  const snap = await admin.snapshot()
  assert.equal(snap.sessions.find((row) => row.id === 'session-123').deleteBlocked, null, 'live session does not need private detach when deleteSession exists')

  const ok = await admin.remove({ ids: ['session-123', 'child-sub'], deleteFiles: true })
  assert.deepEqual(deletedIds, ['session-123'])
  assert.equal(ok.deleted, 3)
  assert.deepEqual(ok.ids.sort(), ['child-side', 'child-sub', 'session-123'])
  assert.deepEqual(ok.failed, [])
  assert.equal(ok.filesDeleted, 3)
  assert.deepEqual(f.calls, [], 'official deleteSession owns live release and removal announcements')
  assert.equal(await exists(parentSpill), false)
  assert.equal(await exists(childSpill), false)
  assert.equal(await exists(f.created), false)
  assert.equal(await exists(f.createdRelative), false)
  assert.equal(await exists(childFile), false)
  assert.equal(await exists(f.updated), true)
  assert.equal(await exists(f.outside), true)
  assert.deepEqual(ok.state.sessions.map((row) => row.id), ['fork-keep'])
})

test('official deleteSession path honors persistence capabilities().delete=false and maps errors & partial failures', async (t) => {
  const f = await fixture(t)
  const childHeader = { id: 'child-1', cwd: f.ws, createdAt: f.header.createdAt, origin: 'subagent', parentSession: 'session-123' }
  const childFile = path.join(f.ws, 'child.txt')
  await fs.writeFile(childFile, 'c')
  const childEvents = toolPair('cc1', 'write', { file_path: childFile, content: 'c' }, 'Created file')
  for (const event of childEvents) event.time = event.type === 'tool/call' ? f.header.createdAt : Date.now() + 10
  let records = [
    { header: f.header, live: false, persisted: true },
    { header: childHeader, live: false, persisted: true },
  ]
  f.ctx.sessionQuery.listSessions = async () => records
  f.ctx.sessionPersistence.open = async (id) => ({
    read: async () => ({ events: id === 'session-123' ? f.events : childEvents }),
    close: async () => {},
  })
  let canDelete = false
  let mode = 'busy'
  f.ctx.workspaceRegistry.deleteSession = async () => {
    if (mode === 'busy') {
      const error = new Error('timed out')
      error.name = 'WorkspaceSessionReleaseTimeoutError'
      throw error
    }
    if (mode === 'partial') {
      records = [{ header: f.header, live: false, persisted: true }]
      const error = new Error('root survived')
      error.name = 'WorkspaceSessionDeleteFailedError'
      error.remainingSessionIds = ['session-123']
      throw error
    }
    return []
  }
  f.ctx.sessionPersistence.capabilities = () => ({ delete: canDelete })
  const admin = createAdmin({ ctx: f.ctx, config: { sessionsRoot: f.tmp } })

  // capabilities().delete === false blocks in both snapshot and remove.
  assert.equal((await admin.snapshot()).sessions[0].deleteBlocked, 'unsupported-store')
  const unsupported = await admin.remove({ ids: ['session-123'], deleteFiles: true })
  assert.deepEqual(unsupported.failed, [{ id: 'session-123', reason: 'unsupported-store' }])
  assert.equal(await exists(f.created), true)

  // Release timeout keeps every created file.
  canDelete = true
  const busy = await admin.remove({ ids: ['session-123'], deleteFiles: true })
  assert.equal(busy.deleted, 0)
  assert.equal(busy.failed[0].reason, 'delete-busy')
  assert.equal(await exists(f.created), true)
  assert.equal(await exists(childFile), true)

  // Partial failure cleans files for the gone child while preserving the surviving root's files.
  mode = 'partial'
  const partial = await admin.remove({ ids: ['session-123'], deleteFiles: true })
  assert.deepEqual(partial.ids, ['child-1'])
  assert.equal(partial.deleted, 1)
  assert.equal(partial.failed[0].id, 'session-123')
  assert.equal(partial.failed[0].reason, 'delete-failed')
  assert.equal(await exists(childFile), false)
  assert.equal(await exists(f.created), true)
})
