/**
 * Clean-up that goes beyond the chat log itself: files a chat created, and a
 * whole workspace directory.
 *
 * Both are destructive, so every candidate passes several independent gates
 * before anything is unlinked:
 *
 * - generated files come only from `tool/call` events whose tool reported
 *   creating a new file (`write` answering "Created file", or
 *   `str_replace_editor` with `command: create`, which refuses to overwrite);
 *   shell commands are not tracked;
 * - the file must still be a regular file inside the chat's working directory
 *   (or a registered workspace), outside DSH_HOME, created within the tool
 *   call, with the exact bytes it wrote and no subsequent changes;
 * - a workspace directory is only removed when it is a registered workspace
 *   or the working directory of a chat being deleted, and never when it is or
 *   contains a system directory, the home directory, or DSH_HOME.
 * @module @local/chat-manager/cleanup
 */
import nodeFs from 'node:fs/promises'
import { constants } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { isInside } from './paths.js'

/** Directories that are never removed, nor anything containing them. */
const SYSTEM_DIRS = [
  '/bin', '/boot', '/data', '/dev', '/etc', '/home', '/lib', '/lib64', '/media', '/mnt', '/opt',
  '/proc', '/root', '/run', '/sbin', '/srv', '/sys', '/tmp', '/usr', '/var',
]

/** DSH_HOME of this process. */
function dshHome() {
  const value = process.env.DSH_HOME
  return path.resolve(typeof value === 'string' && value !== '' ? value : path.join(os.homedir(), '.dsh'))
}

/**
 * Why a directory must not be removed recursively, or null when it may be.
 * @param directory - candidate directory.
 * @param extraProtected - more directories to keep (e.g. the session root).
 */
export function unsafeDirectoryReason(directory, extraProtected = []) {
  if (typeof directory !== 'string' || directory.trim() === '') return 'empty path'
  const resolved = path.resolve(directory)
  if (resolved === path.parse(resolved).root) return 'filesystem root'
  const keep = [...SYSTEM_DIRS, os.homedir(), dshHome(), ...extraProtected]
    .filter((entry) => typeof entry === 'string' && entry !== '')
    .map((entry) => path.resolve(entry))
  for (const entry of keep) {
    if (resolved === entry) return `protected directory ${entry}`
    if (isInside(resolved, entry)) return `contains protected directory ${entry}`
  }
  if (isInside(dshHome(), resolved)) return 'inside DSH_HOME'
  return null
}

/* ------------------------------------------------------------ event reading */

/** Read every event of one stored chat through the persistence backend. */
async function eventsFromPersistence(persistence, id) {
  if (persistence === undefined || typeof persistence.open !== 'function') return null
  let handle = null
  try {
    handle = await persistence.open(id, 'read')
    const result = await handle.read()
    return Array.isArray(result?.events) ? result.events : null
  } catch {
    return null
  } finally {
    try {
      await handle?.close?.()
    } catch {
      // closing a read handle cannot lose data
    }
  }
}

/** Fallback: decode the newest log file in an artifact directory directly. */
async function eventsFromDirectory(directory, fs) {
  let names = []
  try {
    names = await fs.readdir(directory)
  } catch {
    return []
  }
  const generation = (name) => Number(/session(?:\.v(\d+))?\.jsonl/.exec(name)?.[1] ?? 0)
  const logs = names.filter((name) => /^session(\.v\d+)?\.jsonl(\.zstd)?$/.test(name)).sort((a, b) => generation(b) - generation(a))
  for (const name of logs) {
    try {
      let bytes = await fs.readFile(path.join(directory, name))
      if (name.endsWith('.zstd')) {
        if (typeof zlib.zstdDecompressSync !== 'function') continue
        bytes = zlib.zstdDecompressSync(bytes)
      }
      const events = []
      for (const line of bytes.toString('utf8').split('\n')) {
        if (line.trim() === '') continue
        try {
          events.push(JSON.parse(line))
        } catch {
          // a torn final line
        }
      }
      return events
    } catch {
      // try an older generation
    }
  }
  return []
}

/** Plain text of one tool result message, whatever its content shape. */
function resultText(message) {
  if (message === null || typeof message !== 'object') return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '')).join('\n')
  }
  return ''
}

/** The tool call id a result message answers. */
function resultCallId(message) {
  if (message === null || typeof message !== 'object') return null
  for (const key of ['toolCallId', 'callId', 'tool_call_id', 'toolUseId', 'id']) {
    if (typeof message[key] === 'string' && message[key] !== '') return message[key]
  }
  return null
}

/**
 * Paths of files one chat created through file tools, in the order created.
 * @param events - the chat's logical event stream.
 * @param cwd - the chat's starting working directory.
 * @returns absolute paths.
 */
function creationReceipts(events, cwd) {
  const calls = new Map()
  const results = new Map()
  let directory = cwd
  for (const event of events ?? []) {
    const type = event?.type
    const data = event?.data
    if (data === null || typeof data !== 'object') continue
    if (type === 'working-directory/change') {
      const next = [data.cwd, data.path, data.to, data.directory].find((value) => typeof value === 'string' && value !== '')
      directory = next
      continue
    }
    if (type === 'tool/call' && typeof data.callId === 'string') {
      let args = data.arguments
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args)
        } catch {
          args = null
        }
      }
      calls.set(data.callId, { name: String(data.name ?? ''), args, cwd: directory, start: event.time })
      continue
    }
    if (type === 'tool/result') {
      const id = resultCallId(data.message)
      if (id !== null) results.set(id, {
        end: event.time, text: resultText(data.message).trim(),
        isError: data.message?.isError === true || data.isError === true || data.error != null,
      })
    }
  }

  const created = new Map()
  for (const [id, call] of calls) {
    const args = call.args
    if (args === null || typeof args !== 'object') continue
    const result = results.get(id)
    if (result === undefined || result.isError) continue
    let target = null
    if (call.name === 'str_replace_editor' && args.command === 'create') target = args.path
    else if ((call.name === 'write' || call.name === 'Write') &&
      (result.text === 'Created file' || /<content>\s*Created file\s*<\/content>$/u.test(result.text))) target = args.file_path
    if (typeof target !== 'string' || target.trim() === '') continue
    if (!path.isAbsolute(target) && (typeof call.cwd !== 'string' || !path.isAbsolute(call.cwd))) continue
    const absolute = path.isAbsolute(target) ? path.resolve(target) : path.resolve(call.cwd, target)
    const text = call.name === 'str_replace_editor' ? args.file_text : args.content
    created.set(absolute, { text, start: call.start, end: result.end })
  }
  return created
}

export function createdFilesFromEvents(events, cwd) {
  return [...creationReceipts(events, cwd).keys()]
}

// File timestamps have finer precision than the millisecond event clock.
// A matching path, or even matching bytes after a later recreation, is
// insufficient. Ambiguous/old receipts and changed metadata are kept.
async function matchesCreation(fs, file, info, { text, start, end }) {
  if (typeof text !== 'string' || !Number.isFinite(start) || !Number.isFinite(end) || start <= 0 || end < start) return false
  if (![info.birthtimeMs, info.mtimeMs, info.ctimeMs].every(time => time > 0 && Math.floor(time) >= start && Math.floor(time) <= end)) return false
  if (info.size > 8 * 1024 * 1024 || info.size !== Buffer.byteLength(text) || info.nlink !== 1) return false
  const same = other => other.isFile() && ['dev', 'ino', 'size', 'birthtimeMs', 'mtimeMs', 'ctimeMs', 'nlink'].every(key => other[key] === info[key])
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0))
  try {
    if (!same(await handle.stat())) return false
    const bytes = Buffer.alloc(info.size)
    for (let pos = 0; pos < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, pos, bytes.length - pos, pos)
      if (!bytesRead) return false
      pos += bytesRead
    }
    if (!bytes.equals(Buffer.from(text))) return false
  } finally {
    await handle.close()
  }
  return same(await fs.lstat(file))
}

/**
 * Capture read-only file creation receipts before a session's stored log is removed.
 * @param args - persistence backend, chat header, artifact directory, allowed roots, fs seam.
 * @returns a cleanup plan that {@link deleteCapturedFiles} can verify and unlink afterwards.
 */
export async function captureCreatedFiles({ persistence, header, directory, roots = [], fs = nodeFs }) {
  const events = (await eventsFromPersistence(persistence, String(header.id))) ?? (directory === null ? [] : await eventsFromDirectory(directory, fs))
  const candidates = creationReceipts(events, header.cwd)
  const allowed = [header.cwd, ...roots].filter((entry) => typeof entry === 'string' && entry !== '').map((entry) => path.resolve(entry))
  const createdAt = Number(header.createdAt) || 0
  const home = dshHome()
  return { candidates, allowed, createdAt, home }
}

/**
 * Verify and unlink files from a plan returned by {@link captureCreatedFiles}.
 * @param plan - in-memory receipt plan.
 * @param fs - fs seam.
 * @returns how many files went, and notes for the ones that stayed.
 */
export async function deleteCapturedFiles(plan, fs = nodeFs) {
  const { candidates, allowed, createdAt, home } = plan
  const notes = []
  let removed = 0
  const emptied = new Set()

  for (const [file, receipt] of candidates) {
    const base = allowed.find((root) => isInside(root, file))
    if (base === undefined || isInside(home, file)) {
      notes.push(`跳过工作区外的文件：${file}`)
      continue
    }
    let info
    try {
      info = await fs.lstat(file)
    } catch {
      continue // already gone
    }
    if (!info.isFile() || info.isSymbolicLink()) {
      notes.push(`保留已变为链接或非普通文件的路径：${file}`)
      continue
    }
    // An ancestor may have become a junction after the tool created the file.
    const realBase = await fs.realpath(base).catch(() => null)
    const realParent = await fs.realpath(path.dirname(file)).catch(() => null)
    const actual = realParent && path.join(realParent, path.basename(file))
    if (!isInside(realBase, actual) || isInside(home, actual)) {
      notes.push(`跳过路径已变化的文件：${file}`)
      continue
    }
    // A file born before the chat existed was not created by it (rewritten at most).
    const born = Number(info.birthtimeMs) || 0
    if (born > 0 && createdAt > 0 && born < createdAt - 5000) {
      notes.push(`保留会话前已存在的文件：${file}`)
      continue
    }
    if (!await matchesCreation(fs, file, info, receipt).catch(() => false)) {
      notes.push(`保留已变化或无法核对创建版本的文件：${file}`)
      continue
    }
    try {
      await fs.unlink(file)
      removed += 1
      emptied.add(JSON.stringify([path.dirname(file), base]))
    } catch (error) {
      notes.push(`删除文件失败 ${file}：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // Drop directories the deletes left empty, never the base directory itself.
  for (const pair of emptied) {
    let [current, base] = JSON.parse(pair)
    while (isInside(base, current)) {
      try {
        await fs.rmdir(current)
      } catch {
        break // not empty, or already gone
      }
      current = path.dirname(current)
    }
  }
  return { removed, notes }
}

/**
 * Remove the files one chat created.
 * @param args - persistence backend, chat header, artifact directory, allowed roots, fs seam.
 * @returns how many files went, and notes for the ones that stayed.
 */
export async function removeCreatedFiles(args) {
  return deleteCapturedFiles(await captureCreatedFiles(args), args.fs)
}

/**
 * Remove a workspace directory, the directory itself included. A mount point
 * (e.g. the `/workspace` volume) cannot be removed from inside the container:
 * its contents are deleted and the empty mount point stays.
 * @param directory - the directory.
 * @param extraProtected - more directories to keep.
 * @param fs - fs seam.
 * @returns whether the directory is gone, and a note describing what happened.
 */
export async function removeWorkspaceDirectory(directory, extraProtected = [], fs = nodeFs) {
  const reason = unsafeDirectoryReason(directory, extraProtected)
  if (reason !== null) return { removed: false, note: `删除工作区目录失败 ${directory}（${reason}）` }
  const resolved = path.resolve(directory)
  try {
    await fs.rm(resolved, { recursive: true, force: true, maxRetries: 2 })
    // The success flag already says this; an empty note keeps the response from
    // repeating it in prose the caller would then have to recognise.
    return { removed: true, note: '' }
  } catch (error) {
    if (error?.code === 'EBUSY' || error?.code === 'EPERM' || error?.code === 'EACCES') {
      // The children went first; only the directory entry itself was refused.
      const left = await fs.readdir(resolved).catch(() => null)
      if (Array.isArray(left) && left.length === 0) {
        return { removed: true, note: `已清空 ${resolved}（它是挂载点，目录本身无法在容器内删除）` }
      }
    }
    return { removed: false, note: `删除工作区目录失败 ${resolved}：${error instanceof Error ? error.message : String(error)}` }
  }
}
