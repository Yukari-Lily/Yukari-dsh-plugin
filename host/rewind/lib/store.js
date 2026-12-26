/**
 * 文件回退用的写前快照与还原事务。
 *
 * 工具执行时把目标文件的原样存一份（`tools/execute` 里、审批与守卫之后调用），
 * 回撤时按"目标序号之后最早那份写前快照"写回：写过的恢复原内容，原本不存在的删掉。
 *
 * 还原是多文件、可能中途失败的写操作，所以这里落一份 journal 和写前救援副本：
 * 任何一步失败都不删快照，调用方可以继续或回滚。真正的写入交给宿主文件系统
 * （`ctx.fs`，原子发布且带沙箱判定），本模块不直接写工作区文件。
 *
 * 只有工具写过的文件在快照范围内；命令行改动看不到，界面上如实说明。
 * @module yukari-dsh-plugin/rewind/store
 */

import { createHash, randomUUID } from 'node:crypto'
import nodeFs from 'node:fs/promises'
import path from 'node:path'
import { assertSessionId, isInside } from './safe-path.js'

/** 单份快照的原始字节上限；超出的文件不参与回退。 */
export const MAX_SNAPSHOT_BYTES = 1024 * 1024

/** 快照保留天数。 */
export const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/** 每个会话参与回退的最大文件数。 */
export const MAX_ENTRIES = 5000

/** 清理间隔：同一次运行里每个会话十分钟最多扫一次目录。 */
const PRUNE_INTERVAL_MS = 10 * 60 * 1000

/** 快照文件名：八位锚点序号 + 路径摘要。journal、跳过记录与救援副本都不匹配它。 */
const isEntry = name => /^\d{8,}-[0-9a-f]{16}\.json$/.test(name)
const isJournal = name => /^restore-\d{8,}\.journal\.json$/.test(name)
const anchorOf = name => Number(name.slice(0, name.indexOf('-')))
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const conflict = (message, appCode) => Object.assign(new Error(message), { status: 409, appCode })
const stale = () => conflict('文件或快照已变化，请重新预览。', 'rewind-stale')

/** 救援副本目录与跳过记录的名字。 */
const RESCUE_DIR = 'rescue'
const SKIP_FILE = 'skipped.jsonl'

/** 路径的稳定短名。 */
const digest = (target) => createHash('sha1').update(target).digest('hex').slice(0, 16)

/** 备份文件名。 */
const entryName = (anchorSeq, target) => `${String(anchorSeq).padStart(8, '0')}-${digest(target)}.json`

/** 还原事务 journal 的文件名。 */
const journalName = (targetSeq) => `restore-${String(targetSeq).padStart(8, '0')}.journal.json`

/** 写一个文件并原子替换目标：先写同目录下的临时名，再 rename。 */
async function writeAtomic(fs, file, text, mode) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temp, text, { mode })
    await fs.rename(temp, file)
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {})
  }
}

/**
 * 目标路径的规范形态：存在就 realpath，缺失就对最近的现存祖先 realpath 再拼回尾部。
 * 这样符号链接与 `..` 都在比较前被展开，捕获与还原看到的是同一条路径。
 */
async function canonicalPath(fs, target) {
  const absolute = path.resolve(target)
  try {
    return await fs.realpath(absolute)
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
  }
  const missing = []
  let ancestor = absolute
  while (true) {
    const parent = path.dirname(ancestor)
    if (parent === ancestor) return absolute
    missing.unshift(path.basename(ancestor))
    ancestor = parent
    try {
      return path.join(await fs.realpath(ancestor), ...missing)
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
    }
  }
}

/** 字节内容是不是可无损往返的 UTF-8 文本（宿主写回接口只接受文本）。 */
function textOf(bytes) {
  const text = bytes.toString('utf8')
  return Buffer.from(text, 'utf8').equals(bytes) ? text : null
}

/**
 * 建一个快照仓库。
 * @param args - 根目录、文件系统接缝与时钟（测试用）。
 * @returns 捕获、确认、列出、还原、继续、回滚、清理。
 */
export function createSnapshotStore({ root, fs = nodeFs, now = () => Date.now() } = {}) {
  const lastPrune = new Map()
  // A sweep must never replace a skip log being appended to, or prune a
  // rescue source while a new journal is being prepared for this session.
  const operations = new Map()
  const serialize = operation => async (key, ...args) => {
    const id = typeof key === 'string' ? key : key.sessionId
    const previous = operations.get(id) ?? Promise.resolve()
    const task = previous.catch(() => {}).then(() => operation(key, ...args))
    operations.set(id, task)
    try { return await task }
    finally { if (operations.get(id) === task) operations.delete(id) }
  }

  const sessionDir = (sessionId) => path.join(root, assertSessionId(sessionId))

  const journalPath = (sessionId, targetSeq) => path.join(sessionDir(sessionId), journalName(targetSeq))

  /** 读一个快照文件，坏文件直接跳过。 */
  async function readEntry(file) {
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8'))
      if (typeof parsed?.path !== 'string' || !path.isAbsolute(parsed.path) || typeof parsed.existed !== 'boolean') return null
      return {
        path: path.resolve(parsed.path),
        root: typeof parsed.root === 'string' && path.isAbsolute(parsed.root) ? path.resolve(parsed.root) : null,
        anchorSeq: Number(parsed.anchorSeq),
        existed: parsed.existed === true,
        data: typeof parsed.data === 'string' ? parsed.data : null,
        // Earlier versions also wrote a hash when a tool failed. Without
        // explicit success that hash cannot establish ownership of a change.
        outcome: parsed.outcome,
        postHash: parsed.outcome === 'ok' && (parsed.postHash === null || typeof parsed.postHash === 'string')
          ? parsed.postHash : undefined,
      }
    } catch {
      return null
    }
  }

  /**
   * 捕获与还原共用的包含校验：目标必须是工作区内的普通文件，realpath 之后仍在
   * 工作区内。捕获时用它决定"能不能记"，还原时用同一份判断决定"能不能写"。
   * @param target - 绝对路径。
   * @param workspaceRoot - 捕获或还原时的会话工作区。
   * @returns `{ ok, real, exists }` 或 `{ ok:false, reason }`。
   */
  async function inspect(target, workspaceRoot) {
    if (typeof workspaceRoot !== 'string' || !path.isAbsolute(workspaceRoot)) return { ok: false, reason: 'no-workspace' }
    const absolute = path.resolve(target)
    // The link check comes first: a symlink that points outside is rejected for
    // being a symlink, and the preview then says "符号链接" instead of the
    // misleading "出了工作区" — the operator has to know which one to fix.
    let info
    try {
      info = await fs.lstat(absolute)
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return { ok: false, reason: 'unreadable' }
    }
    if (info?.isSymbolicLink()) return { ok: false, reason: 'symlink' }
    let real
    let realRoot
    try {
      real = await canonicalPath(fs, absolute)
      realRoot = await canonicalPath(fs, workspaceRoot)
    } catch {
      return { ok: false, reason: 'unreadable' }
    }
    if (!isInside(realRoot, real)) return { ok: false, reason: 'outside-workspace' }
    if (info !== undefined && !info.isFile()) return { ok: false, reason: 'not-a-file' }
    return { ok: true, real, exists: info !== undefined }
  }

  /** 记下一条"这个文件没能进快照"的原因，回撤预览要如实说明。 */
  async function recordSkip(sessionId, anchorSeq, target, reason) {
    try {
      const dir = sessionDir(sessionId)
      await fs.mkdir(dir, { recursive: true })
      const line = { anchorSeq, path: path.resolve(target), reason, time: now() }
      await fs.appendFile(path.join(dir, SKIP_FILE), `${JSON.stringify(line)}\n`, { mode: 0o600 })
    } catch {
      // 记录失败不能让工具调用失败；捕获回执仍把原因交给调用方。
    }
    return { skipped: reason }
  }

  /**
   * 把一份写前内容存下来。
   * @param args - 会话、锚点序号（执行时的日志长度）、工作区、目标路径。
   * @returns `{ stored: true, existed }` 或 `{ skipped: <原因> }`。
   */
  async function capture({ sessionId, anchorSeq, workspaceRoot, target }) {
    const id = assertSessionId(sessionId)
    if (!Number.isSafeInteger(anchorSeq) || anchorSeq < 0) return { skipped: 'no-anchor' }
    if (typeof target !== 'string' || !path.isAbsolute(target)) return { skipped: 'relative-path' }
    target = path.resolve(target)
    const snapshot = path.join(sessionDir(id), entryName(anchorSeq, target))
    try {
      await fs.lstat(snapshot)
      const original = await readEntry(snapshot)
      if (original?.path !== target || original.anchorSeq !== anchorSeq) throw conflict('已有快照不完整，不能覆盖。')
      // A second tool can share the same event sequence. Extend only a
      // completed, uninterrupted chain and retain its first before-image.
      if (original.outcome === 'pending') {
        // Two calls overlap. Neither completion can attribute the bytes on
        // disk to just its own write, regardless of which one finishes first.
        await writeAtomic(fs, snapshot, JSON.stringify({ ...original, outcome: 'unverified' }), 0o600)
      } else if (original.postHash !== undefined) {
        const current = await currentFile(target, workspaceRoot)
        if (current.ok && original.root === path.resolve(workspaceRoot) && current.hash === original.postHash) {
          await writeAtomic(fs, snapshot, JSON.stringify({ ...original, outcome: 'pending', postHash: undefined }), 0o600)
          return { stored: true, existed: original.existed, reused: true, renewed: true }
        }
        await writeAtomic(fs, snapshot, JSON.stringify({ ...original, outcome: 'unverified', postHash: undefined }), 0o600)
      }
      return { stored: true, existed: original.existed, reused: true }
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    const checked = await inspect(target, workspaceRoot)
    if (!checked.ok) return recordSkip(id, anchorSeq, target, checked.reason)
    let bytes = null
    if (checked.exists) {
      try {
        const info = await fs.stat(target)
        if (info.size > MAX_SNAPSHOT_BYTES) return recordSkip(id, anchorSeq, target, 'too-large')
        bytes = await fs.readFile(target)
        if (bytes.length > MAX_SNAPSHOT_BYTES) return recordSkip(id, anchorSeq, target, 'too-large')
      } catch (error) {
        if (error?.code !== 'ENOENT') return recordSkip(id, anchorSeq, target, 'unreadable')
      }
    }
    const dir = sessionDir(id)
    await fs.mkdir(dir, { recursive: true })
    const entry = {
      path: path.resolve(target),
      root: path.resolve(workspaceRoot),
      anchorSeq,
      outcome: 'pending',
      existed: bytes !== null,
      data: bytes === null ? null : bytes.toString('base64'),
    }
    await writeAtomic(fs, snapshot, JSON.stringify(entry), 0o600)
    await prune(id).catch(() => {})
    return { stored: true, existed: bytes !== null }
  }

  /**
   * 工具执行完之后确认这次捕获是否成立。
   *
   * 记成"原本不存在"的快照，回撤时会删掉目标路径；如果这次调用其实失败了、文件
   * 根本没被创建（例如沙箱在工具体内拒绝），留着它只会在将来误删同名文件。
   * 其余失败的目标保留写前快照供核对，不把工具失败时碰巧看到的内容记为工具产物。
   */
  async function confirm({ sessionId, anchorSeq, targets, dropIfMissing, failed, expectedText }) {
    const id = assertSessionId(sessionId)
    if (!Array.isArray(targets) || targets.length === 0) return { dropped: 0 }
    const dir = sessionDir(id)
    const droppable = new Set(Array.isArray(dropIfMissing) ? dropIfMissing : (failed === true ? targets : []))
    let dropped = 0
    for (const target of targets) {
      if (typeof target !== 'string' || !path.isAbsolute(target)) continue
      const file = path.join(dir, entryName(anchorSeq, target))
      const entry = await readEntry(file)
      if (!entry || entry.path !== target || entry.anchorSeq !== anchorSeq || entry.outcome !== 'pending') continue
      if (failed === true && !entry.existed && droppable.has(target)) {
        let exists = true
        try {
          await fs.lstat(target)
        } catch (error) {
          if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') exists = false
        }
        if (!exists) {
          await fs.rm(file, { force: true })
          dropped += 1
          continue
        }
      }
      if (failed !== false) {
        await writeAtomic(fs, file, JSON.stringify({ ...entry, outcome: 'failed' }), 0o600)
        continue
      }
      const current = await currentFile(entry.path, entry.root)
      // With a whole-file write we also know the exact intended bytes. An
      // unrelated change between the tool and this hook must not be adopted.
      const verified = current.ok && (typeof expectedText !== 'string' || current.bytes?.equals(Buffer.from(expectedText)))
      await writeAtomic(fs, file, JSON.stringify({
        ...entry, outcome: verified ? 'ok' : 'unverified', postHash: verified ? current.hash : undefined,
      }), 0o600)
    }
    return { dropped }
  }

  /** Filenames are the anchor/path index. Filter by range before opening snapshot payloads. */
  async function namesOf(id) {
    try { return await fs.readdir(sessionDir(id)) }
    catch (error) { if (error.code === 'ENOENT') return []; throw error }
  }

  async function entries(id) {
    const found = []
    for (const name of (await namesOf(id)).filter(isEntry).sort()) {
      const file = path.join(sessionDir(id), name)
      const entry = await readEntry(file)
      if (entry) found.push({ ...entry, file })
    }
    return found
  }

  async function skipRecords(id) {
    try {
      const text = await fs.readFile(path.join(sessionDir(id), SKIP_FILE), 'utf8')
      return text.split('\n').filter(Boolean).map(line => JSON.parse(line))
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
  }

  async function writeSkips(id, records) {
    const text = records.map(record => JSON.stringify(record)).join('\n')
    await writeAtomic(fs, path.join(sessionDir(id), SKIP_FILE), text ? text + '\n' : '', 0o600)
  }

  // Only version files that the host can restore losslessly, including on rollback.
  async function currentFile(target, root) {
    const checked = await inspect(target, root)
    if (!checked.ok) return checked
    if (!checked.exists) return { ...checked, hash: null, bytes: null }
    try {
      if ((await fs.stat(target)).size > MAX_SNAPSHOT_BYTES) return { reason: 'too-large' }
      const bytes = await fs.readFile(target)
      if (bytes.length > MAX_SNAPSHOT_BYTES) return { reason: 'too-large' }
      if (textOf(bytes) === null) return { reason: 'not-text' }
      return { ...checked, hash: hash(bytes), bytes }
    } catch { return { reason: 'unreadable' } }
  }

  async function prepare(id, seq, workspaceRoot) {
    const names = (await namesOf(id)).filter(name => isEntry(name) && anchorOf(name) > seq)
      .sort((a, b) => anchorOf(a) - anchorOf(b) || a.localeCompare(b))
    const skips = (await skipRecords(id)).filter(record => record.anchorSeq > seq)
    const first = new Map()
    const chain = new Map()
    const duplicates = new Set()
    const expired = new Set()
    for (const record of skips) {
      if (record.reason === 'expired' && record.key) {
        expired.add(record.key)
        continue
      }
      const key = digest(record.path)
      if (!first.has(key) || record.anchorSeq < first.get(key).anchorSeq) first.set(key, record)
    }
    for (const name of names) {
      const key = name.slice(-21, -5)
      const anchorSeq = anchorOf(name)
      const list = chain.get(key) ?? []
      list.push({ name, anchorSeq })
      chain.set(key, list)
      // Any missed capture breaks the chain, including a gap after an
      // earlier successful write. Keep its reason in the preview.
      if (!first.has(key)) first.set(key, { name, anchorSeq })
      else duplicates.add(key)
    }
    if (first.size > MAX_ENTRIES) throw conflict(`涉及超过 ${MAX_ENTRIES} 个文件，请选择更近的消息。已取消本次回撤。`)
    const items = [], skipped = [], repeated = []
    for (const [key, record] of first) {
      if (!record.name) {
        skipped.push({ path: record.path, reason: expired.delete(key) ? 'expired' : record.reason })
        continue
      }
      const entry = await readEntry(path.join(sessionDir(id), record.name))
      if (!entry || entry.anchorSeq !== record.anchorSeq) throw conflict('快照无法读取，已停止回撤。')
      const target = entry.path
      if (expired.delete(key)) {
        skipped.push({ path: target, reason: 'expired' })
        continue
      }
      if (duplicates.has(key)) repeated.push(target)
      const root = workspaceRoot ?? entry.root
      const current = await currentFile(target, root)
      if (!current.ok) {
        skipped.push({ path: target, reason: current.reason })
        continue
      }
      // Verify no manual/out-of-band edit happened between consecutive tool
      // writes or after the last tool write. Missing postHash (e.g. >1 MiB
      // tool output or missing confirmation) defaults to skip instead of risking
      // overwriting or deleting unverified manual edits.
      let skipReason = null
      const keyChain = chain.get(key) ?? []
      let prev = entry
      for (const nextRecord of keyChain) {
        if (nextRecord.name === record.name) continue
        const nextEntry = await readEntry(path.join(sessionDir(id), nextRecord.name))
        if (!nextEntry || nextEntry.anchorSeq !== nextRecord.anchorSeq || nextEntry.path !== target ||
            nextEntry.root !== entry.root || (nextEntry.existed && nextEntry.data === null)) {
          skipReason = 'unverified-after-tool'
          break
        }
        const nextPreHash = nextEntry.existed && nextEntry.data !== null ? hash(Buffer.from(nextEntry.data, 'base64')) : null
        if (prev.postHash === undefined) {
          skipReason = prev.outcome === 'failed' ? 'failed-tool' : 'unverified-after-tool'
          break
        }
        if (prev.postHash !== nextPreHash) {
          skipReason = 'modified-after-tool'
          break
        }
        prev = nextEntry
      }
      if (!skipReason) {
        if (prev.postHash === undefined) skipReason = prev.outcome === 'failed' ? 'failed-tool' : 'unverified-after-tool'
        else if (current.hash !== prev.postHash) skipReason = 'modified-after-tool'
      }
      if (skipReason) {
        skipped.push({ path: target, reason: skipReason })
        continue
      }
      const bytes = entry.existed && entry.data !== null ? Buffer.from(entry.data, 'base64') : null
      if (entry.existed && (!bytes || textOf(bytes) === null)) {
        skipped.push({ path: target, reason: 'not-text' })
        continue
      }
      items.push({
        path: target, root, real: current.real, action: entry.existed ? 'write' : 'delete',
        source: record.name, before: current.hash, after: bytes ? hash(bytes) : null,
      })
    }
    items.sort((a, b) => a.path.localeCompare(b.path))
    skipped.sort((a, b) => a.path.localeCompare(b.path))
    const revision = hash(JSON.stringify([workspaceRoot, names, items, skipped, skips]))
    return { items, names, skips, skipped, expired: expired.size, duplicates: repeated, revision }
  }

  async function planRestore(sessionId, targetSeq, { workspaceRoot } = {}) {
    const id = assertSessionId(sessionId)
    const journal = await activeJournal(id, targetSeq)
    const plan = journal ?? await prepare(id, targetSeq, workspaceRoot)
    return {
      files: plan.items.map(({ path, action }) => ({ path, action })),
      expired: plan.expired ?? 0,
      skipped: plan.skipped ?? [], duplicates: plan.duplicates ?? [], revision: plan.revision,
      recovery: journal !== null, rollbackOnly: journal?.version === 1,
    }
  }

  async function readJournal(id, seq) {
    try {
      const data = JSON.parse(await fs.readFile(journalPath(id, seq), 'utf8'))
      if (![1, 2].includes(data?.version) || data.sessionId !== id || data.targetSeq !== seq || !Array.isArray(data.items)) {
        throw conflict('还原记录不完整，已停止操作。')
      }
      return data
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
  }

  async function activeJournal(id, seq) {
    const data = await readJournal(id, seq)
    return !data || data.status === 'rolled-back' ? null : data
  }

  const writeJournal = (id, journal) =>
    writeAtomic(fs, journalPath(id, journal.targetSeq), JSON.stringify(journal), 0o600)

  /** 救援副本按回撤点分组，互不覆盖。 */
  const rescueDir = (sessionId, targetSeq) => path.join(sessionDir(sessionId), RESCUE_DIR, String(targetSeq).padStart(8, '0'))

  /** 救援副本在快照目录里的相对路径：保留工作区内的目录结构。 */
  function rescueName(target, workspaceRoot) {
    const relative = path.relative(workspaceRoot, target)
    return relative === '' || path.isAbsolute(relative) || relative.startsWith('..') ? digest(target) : relative
  }

  async function stage(id, seq, item, current) {
    if (current.bytes === null) return null
    const relative = rescueName(item.path, item.root)
    const file = path.join(rescueDir(id, seq), relative)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await writeAtomic(fs, file, current.bytes, 0o600)
    return relative
  }

  // Save all rescue copies before the first workspace mutation. The durable
  // intent plus before/after hashes let a restarted process identify completed
  // writes without serializing the whole plan after each individual file.
  async function stageChanges(id, journal) {
    const pending = journal.items.filter(item => item.status === 'pending')
    if (!pending.length) return
    for (const item of pending) {
      const current = await currentFile(item.path, item.root)
      if (!current.ok || current.real !== item.real || current.hash !== item.before) throw stale()
      item.rescue = await stage(id, journal.targetSeq, item, current)
      item.status = 'writing'
    }
    await writeJournal(id, journal)
  }

  async function restoreItem(id, item, io, signal) {
    const current = await currentFile(item.path, item.root)
    if (!current.ok || current.real !== item.real) throw stale()
    if (current.hash === item.after) return
    if (item.status === 'done' || current.hash !== item.before) throw stale()
    if (!isEntry(item.source)) throw stale()
    const entry = await readEntry(path.join(sessionDir(id), item.source))
    if (!entry || entry.path !== item.path || entry.existed !== (item.action === 'write')) throw stale()
    const bytes = entry.existed ? Buffer.from(entry.data, 'base64') : null
    if ((bytes === null ? null : hash(bytes)) !== item.after) throw stale()
    if (bytes === null) await io.remove(item.path, signal)
    else await io.write(item.path, bytes, signal)
  }

  /** Clean only the confirmed records. A later turn may already have its own snapshots. */
  async function finish(id, seq) {
    const journal = await activeJournal(id, seq)
    if (!journal || !['files-ready', 'committed'].includes(journal.status)) return
    journal.status = 'committed'
    await writeJournal(id, journal)
    const dir = sessionDir(id)
    for (const name of journal.names) {
      if (isEntry(name)) await fs.rm(path.join(dir, name), { force: true })
    }
    if (journal.skips.length) {
      const used = new Set(journal.skips.map(record => JSON.stringify(record)))
      const keep = (await skipRecords(id)).filter(record => !used.has(JSON.stringify(record)))
      await writeSkips(id, keep)
    }
    await fs.rm(rescueDir(id, seq), { recursive: true, force: true })
    await fs.rm(journalPath(id, seq), { force: true })
  }

  /** The caller commits the chat marker before we can discard a single rescue copy. */
  async function restore(sessionId, targetSeq, { workspaceRoot, io, signal, expected, resume, commit, identity } = {}) {
    const id = assertSessionId(sessionId)
    if (typeof io?.write !== 'function' || typeof io?.remove !== 'function') throw conflict('宿主文件系统不可用，无法还原文件。')
    let journal = await activeJournal(id, targetSeq)
    if (resume && !journal) throw conflict('没有等待继续的还原记录。')
    if (journal && (journal.version !== 2 || journal.identity !== identity || expected !== undefined)) {
      throw conflict('存在未完成的还原，请先继续或回滚。', 'rewind-recovery')
    }
    if (!journal) {
      const plan = await prepare(id, targetSeq, workspaceRoot)
      if (expected !== undefined && expected !== plan.revision) throw stale()
      if (!plan.names.length && !plan.skips.length) {
        await commit?.()
        return { restored: 0, deleted: 0, skipped: [], failed: [], notes: [], journal: null }
      }
      journal = { ...plan, version: 2, sessionId: id, targetSeq, identity, startedAt: now(), status: 'running' }
      for (const item of journal.items) item.status = 'pending'
    } else {
      if (journal.status === 'committed') throw conflict('回撤已完成，请刷新会话。')
      if (journal.items.some(item => workspaceRoot && item.root !== workspaceRoot)) throw stale()
      // Never expand a retry to include files created after the failed transaction.
      const names = new Set(journal.names)
      if ((await namesOf(id)).some(name => isEntry(name) && anchorOf(name) > targetSeq && !names.has(name))) throw stale()
      const skips = (await skipRecords(id)).filter(record => record.anchorSeq > targetSeq)
      if (JSON.stringify(skips) !== JSON.stringify(journal.skips)) throw stale()
    }
    await writeJournal(id, journal)
    await stageChanges(id, journal)
    const failed = []
    for (const item of journal.items) {
      try {
        await restoreItem(id, item, io, signal)
        item.status = 'done'
        delete item.reason
      } catch (error) {
        item.reason = error instanceof Error ? error.message : String(error)
        failed.push({ path: item.path, reason: item.reason })
      }
    }
    const done = journal.items.filter(item => item.status === 'done')
    const restored = done.filter(item => item.action === 'write').length
    const result = {
      restored, deleted: done.length - restored, skipped: journal.skipped, failed,
      notes: failed.map(item => `还原失败 ${item.path}：${item.reason}`), journal: journalPath(id, targetSeq),
    }
    journal.status = failed.length ? 'failed' : 'files-ready'
    await writeJournal(id, journal)
    if (failed.length) return result
    await commit?.()
    await finish(id, targetSeq)
    return { ...result, journal: null }
  }

  async function rollback(sessionId, targetSeq, { workspaceRoot, io, signal } = {}) {
    const id = assertSessionId(sessionId)
    const journal = await activeJournal(id, targetSeq)
    if (!journal || journal.status === 'committed') throw conflict('没有可回滚的还原记录。')
    const failed = []
    let reverted = 0
    for (const item of journal.items) {
      if (!['done', 'writing', 'failed'].includes(item.status)) continue
      try {
        const root = workspaceRoot ?? item.root
        const current = await currentFile(item.path, root)
        if (!current.ok || item.root !== root || (item.real && item.real !== current.real)) throw stale()
        if (journal.version === 2 && current.hash === item.before) {
          item.status = 'rolled-back'
          continue
        }
        if (journal.version === 2 && current.hash !== item.after) throw stale()
        if (typeof item.rescue === 'string') {
          if (item.rescue !== rescueName(item.path, root)) throw stale()
          const bytes = await fs.readFile(path.join(rescueDir(id, targetSeq), item.rescue))
          if (journal.version === 2 && hash(bytes) !== item.before) throw stale()
          await io.write(item.path, bytes, signal)
          reverted++
        } else if (item.action === 'write' && (journal.version === 2 || item.status === 'done')) {
          await io.remove(item.path, signal)
          reverted++
        }
        item.status = 'rolled-back'
        delete item.reason
      } catch (error) {
        item.reason = error instanceof Error ? error.message : String(error)
        failed.push({ path: item.path, reason: item.reason })
      }
    }
    journal.status = failed.length ? 'rollback-failed' : 'rolled-back'
    await writeJournal(id, journal)
    return { reverted, failed }
  }

  // A pending transaction owns its sources and rescue copies until the user resolves it.
  async function recovery(id) {
    for (const name of (await namesOf(id)).filter(isJournal)) {
      const seq = Number(name.slice(8, -13))
      const journal = await activeJournal(id, seq)
      if (journal) return journal
    }
    return null
  }

  async function forget(id) {
    const dir = sessionDir(id)
    lastPrune.delete(id)
    if (await recovery(id)) return false
    await fs.rm(dir, { recursive: true, force: true })
    return true
  }

  async function prune(id) {
    const stamp = now()
    if (lastPrune.has(id) && stamp - lastPrune.get(id) < PRUNE_INTERVAL_MS) return
    lastPrune.set(id, stamp)
    if (lastPrune.size > 1024) lastPrune.delete(lastPrune.keys().next().value)
    const dir = sessionDir(id)
    if (await recovery(id)) return
    // Keep one digest and sequence per expired path. Losing this boundary
    // would let a more recent intermediate version masquerade as the original.
    const expired = new Map()
    const discard = []
    const keep = []
    const remember = (key, seq) => expired.set(key, Math.max(expired.get(key) ?? 0, seq))
    let compact = false
    for (const record of await skipRecords(id)) {
      if (record.reason === 'expired' && record.key) remember(record.key, record.anchorSeq)
      else if (stamp - record.time > MAX_AGE_MS) {
        remember(digest(record.path), record.anchorSeq)
        compact = true
      } else keep.push(record)
    }
    for (const name of await namesOf(id)) {
      if (!isEntry(name) && !isJournal(name)) continue
      const file = path.join(dir, name)
      const info = await fs.lstat(file).catch(() => null)
      if (!info?.isFile() || stamp - info.mtimeMs <= MAX_AGE_MS) continue
      if (isJournal(name)) {
        const seq = Number(name.slice(8, -13))
        await fs.rm(rescueDir(id, seq), { recursive: true, force: true })
        await fs.rm(file, { force: true })
      } else {
        remember(name.slice(-21, -5), anchorOf(name))
        discard.push(file)
      }
    }
    if (compact || discard.length) {
      for (const [key, anchorSeq] of expired) keep.push({ key, anchorSeq, reason: 'expired' })
      // Record the boundary first. Interruption may leave extra bytes, never a false original.
      await writeSkips(id, keep)
      for (const file of discard) await fs.rm(file, { force: true })
    }
  }

  const pruneIdle = serialize(prune)
  let cursor = 0
  async function sweep(limit = 20) {
    const dirs = await fs.readdir(root, { withFileTypes: true }).catch(() => [])
    const ids = dirs.filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
    if (cursor >= ids.length) cursor = 0
    for (const id of ids.slice(cursor, cursor + limit)) await pruneIdle(id).catch(() => {})
    cursor += limit
  }

  /**
   * 各会话的快照规模，给 markMounted 和面板看。
   * @returns `{ sessions, entries, bytes }`。
   */
  async function stats() {
    let sessions = 0
    let files = 0
    let bytes = 0
    let names = []
    try {
      names = await fs.readdir(root)
    } catch {
      return { sessions, entries: files, bytes }
    }
    for (const name of names) {
      const dir = path.join(root, name)
      let inner = []
      try {
        const info = await fs.stat(dir)
        if (!info.isDirectory()) continue
        inner = await fs.readdir(dir)
      } catch {
        continue
      }
      sessions += 1
      for (const file of inner) {
        if (!isEntry(file)) continue
        files += 1
        try {
          bytes += (await fs.stat(path.join(dir, file))).size
        } catch {
          /* 统计不到就算了 */
        }
      }
    }
    return { sessions, entries: files, bytes }
  }

  return {
    entries, stats, activeJournal, recovery, sweep,
    capture: serialize(capture), confirm: serialize(confirm), planRestore: serialize(planRestore),
    restore: serialize(restore), rollback: serialize(rollback), finish: serialize(finish), forget: serialize(forget),
  }
}
