/**
 * The skill library on disk: discovery, reading, writing and the enabled flag.
 *
 * A skill is one entry directly inside the user root `$DSH_HOME/skills` — a
 * directory bundle `<key>/SKILL.md` or a flat file `<key>.md` — exactly the two
 * shapes `dsh-skill-filesystem` discovers. Nothing else is touched: nested
 * trees, other extensions and the `.system` child the host skips stay invisible
 * here as well.
 *
 * Disabling is a move, not an edit: a disabled bundle lives in
 * `$DSH_HOME/skills-disabled`, a directory the provider never scans, so the
 * skill leaves both the model catalog and the `/` menu while its files stay
 * byte-for-byte intact. Enabling moves it back. Moving out of a watched root is
 * also what tells the host to refresh, so neither direction needs a restart.
 * @module yukari-dsh-plugin/skills/lib/library
 */
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, cp, lstat, mkdir, open, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { appError, messageOf } from '../../shared/http.js'
import { resolveDshHome } from '../../shared/home.js'
import { readSkillText } from './frontmatter.js'

/** The two shapes one skill can take. */
export const FORMS = ['bundle', 'file']

/** A skill body larger than this is truncated in the editor and refused on save. */
export const MAX_TEXT_BYTES = 256 * 1024

/** Discovery reads only the frontmatter, so a bounded head is enough. */
const HEAD_BYTES = 64 * 1024

/** The user root and the disabled store, both under the harness home. */
export function libraries() {
  const home = resolveDshHome()
  return { root: path.join(home, 'skills'), disabledRoot: path.join(home, 'skills-disabled') }
}

/**
 * Refuse anything that is not one plain path segment.
 *
 * Keys come straight from HTTP and end up in a path join: a separator, `..` or
 * a leading dot would reach outside the library.
 * @param key - entry name supplied by the panel.
 * @returns the key.
 */
export function assertKey(key) {
  const value = typeof key === 'string' ? key : ''
  if (value === '' || value === '.' || value === '..' || value.startsWith('.') || /[/\\\0]/u.test(value)) {
    throw appError('技能标识不合法。', 'skill-key-invalid')
  }
  return value
}

/** Refuse an unknown form. */
export function assertForm(form) {
  if (!FORMS.includes(form)) throw appError('技能形态不合法。', 'skill-form-invalid')
  return form
}

/**
 * Absolute path of one skill entry.
 * @param base - the library directory it lives in.
 * @param key - entry name.
 * @param form - `bundle` or `file`.
 */
function itemPath(base, key, form) {
  return form === 'bundle' ? path.join(base, key) : path.join(base, `${key}.md`)
}

/** The instruction file of one entry. */
function skillFile(base, key, form) {
  return form === 'bundle' ? path.join(base, key, 'SKILL.md') : path.join(base, `${key}.md`)
}

/** `lstat` that answers null instead of throwing for a missing path. */
async function statOrNull(target) {
  try {
    return await lstat(target)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    throw error
  }
}

const staleSkill = () => appError('技能已变化，请刷新后重试。', 'skill-stale', undefined, 409)
const stamp = info => `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`

/** Hash all editable bytes, even when discovery only needs the frontmatter. */
async function readHead(file, limit) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0))
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw staleSkill()
    const editable = info.size <= MAX_TEXT_BYTES
    const length = editable ? info.size : limit
    const buffer = Buffer.alloc(length)
    for (let pos = 0; pos < length;) {
      const { bytesRead } = await handle.read(buffer, pos, length - pos, pos)
      if (!bytesRead) throw staleSkill()
      pos += bytesRead
    }
    const revision = createHash('sha256').update(stamp(info))
      .update(editable ? buffer : buffer.subarray(0, HEAD_BYTES)).digest('hex')
    return { text: buffer.toString('utf8', 0, limit), size: info.size, mtime: info.mtimeMs, stamp: stamp(info), revision }
  } finally {
    await handle.close()
  }
}

/** One walk supplies both the size and the version of all attachments. */
async function bundleDigest(directory, digest, prefix = '', ignore) {
  const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
  let size = 0
  for (const entry of entries) {
    const child = path.join(directory, entry.name)
    if (entry.isSymbolicLink() || child === ignore) continue
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      digest.update(`D:${rel}\0`)
      size += await bundleDigest(child, digest, rel, ignore)
    } else if (entry.isFile()) {
      const info = await lstat(child)
      if (!info.isFile()) throw staleSkill()
      digest.update(`F:${rel}:${stamp(info)}\0`)
      size += info.size
    }
  }
  return size
}

async function versionOf(base, key, form, head, ignore) {
  let size = head.size
  let revision = head.revision
  if (form === 'bundle') {
    const digest = createHash('sha256')
    size = await bundleDigest(itemPath(base, key, form), digest, '', ignore)
    revision = createHash('sha256').update(revision).update(digest.digest('hex')).digest('hex')
  }
  const current = await statOrNull(skillFile(base, key, form))
  if (!current?.isFile() || head.stamp !== stamp(current)) throw staleSkill()
  return { size, revision }
}

/** Every skill entry one library directory holds. */
export async function listEntries(base) {
  let entries
  try {
    entries = await readdir(base, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return []
    throw error
  }
  const found = []
  for (const entry of entries) {
    // `.system` is the host's own child and never a skill; a symlink could point
    // anywhere, and every action here moves or deletes what it names.
    if (entry.name === '.system' || entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      // 没有 SKILL.md 的目录不是技能包，宿主也不会加载它。
      if ((await statOrNull(path.join(base, entry.name, 'SKILL.md')))?.isFile()) found.push({ key: entry.name, form: 'bundle' })
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      found.push({ key: entry.name.slice(0, -3), form: 'file' })
    }
  }
  return found
}

/**
 * Describe one entry as the panel sees it.
 * @param base - library directory holding it.
 * @param state - `enabled` or `disabled`.
 * @param key - entry name.
 * @param form - `bundle` or `file`.
 */
async function describeEntry(base, state, key, form, snapshot) {
  const file = skillFile(base, key, form)
  const item = { key, form, state, name: key, description: '', whenToUse: '', modelInvocable: true, userInvocable: true, path: file, size: 0, mtime: null, problem: null, detail: null }
  let head
  try {
    head = snapshot ?? await readHead(file, HEAD_BYTES)
    Object.assign(item, await versionOf(base, key, form, head))
  } catch (error) {
    if (snapshot) throw error
    return { ...item, problem: 'unreadable', detail: `读不到这个技能：${messageOf(error)}` }
  }
  const parsed = readSkillText(head.text)
  return {
    ...item,
    name: parsed.problem === null ? parsed.name : key,
    description: parsed.description,
    whenToUse: parsed.whenToUse,
    modelInvocable: parsed.modelInvocable,
    userInvocable: parsed.userInvocable,
    mtime: head.mtime,
    problem: parsed.problem,
    detail: parsed.detail,
  }
}

/**
 * Every skill the library holds, enabled first and each group sorted by name.
 * @returns items as {@link describeEntry} builds them.
 */
export async function scan() {
  const { root, disabledRoot } = libraries()
  const items = []
  for (const [base, state] of [
    [root, 'enabled'],
    [disabledRoot, 'disabled'],
  ]) {
    for (const entry of await listEntries(base)) items.push(await describeEntry(base, state, entry.key, entry.form))
  }
  const rank = (item) => (item.state === 'enabled' ? 0 : 1)
  items.sort((left, right) => rank(left) - rank(right) || left.key.localeCompare(right.key))
  return items
}

/** Resolve old clients only when the key is unambiguous. Never switch libraries on a stale selection. */
async function locate(key, form, selected = {}, ignore) {
  assertKey(key)
  assertForm(form)
  const { root, disabledRoot } = libraries()
  let result
  for (const [base, state] of [[root, 'enabled'], [disabledRoot, 'disabled']]) {
    if (selected.state !== undefined && selected.state !== state) continue
    const info = await statOrNull(itemPath(base, key, form))
    if (!(form === 'file' ? info?.isFile() : info?.isDirectory())) continue
    if (form === 'bundle' && !(await statOrNull(skillFile(base, key, form)))?.isFile()) continue
    if (result) throw appError('有多个同名技能，请刷新列表再选择。', 'skill-exists', undefined, 409)
    result = { base, state }
  }
  if (!result) throw appError('找不到这个技能。', 'skill-not-found', undefined, 404)
  if (selected.revision !== undefined) {
    const head = await readHead(skillFile(result.base, key, form), HEAD_BYTES)
    const { revision } = await versionOf(result.base, key, form, head, ignore)
    if (revision !== selected.revision) throw staleSkill()
  }
  return result
}

/**
 * Read one skill file for the editor.
 * @param key - entry name.
 * @param form - `bundle` or `file`.
 */
export async function readSkill(key, form, selected = {}) {
  const found = await locate(key, form, { state: selected.state })
  const head = await readHead(skillFile(found.base, key, form), MAX_TEXT_BYTES)
  const item = await describeEntry(found.base, found.state, key, form, head)
  if (selected.revision !== undefined && item.revision !== selected.revision) throw staleSkill()
  return { item, text: head.text, truncated: head.size > MAX_TEXT_BYTES }
}

/** Write a file atomically: the visible path is either old or new, never half. */
async function writeAtomic(file, text, beforeCommit) {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, text, { encoding: 'utf8', flag: 'wx', mode: 0o644 })
    await beforeCommit?.(temporary)
    await rename(temporary, file)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

/**
 * Validate skill text and report the reasons it would not load.
 * @param text - candidate file body.
 * @returns the parsed fields.
 */
export function validate(text) {
  if (Buffer.byteLength(String(text ?? ''), 'utf8') > MAX_TEXT_BYTES) {
    throw appError(`技能正文超过 ${Math.round(MAX_TEXT_BYTES / 1024)} KB，请精简后再保存。`, 'skill-text-too-large')
  }
  const parsed = readSkillText(text)
  if (parsed.problem !== null) throw appError(parsed.detail, 'skill-invalid', { problem: parsed.problem })
  return parsed
}

/**
 * Save edited text over an existing skill.
 * @param key - entry name.
 * @param form - `bundle` or `file`.
 * @param text - new file body.
 */
export async function saveSkill(key, form, text, selected) {
  const found = await locate(key, form, selected)
  const parsed = validate(text)
  const original = await lstat(skillFile(found.base, key, form))
  if (original.size > MAX_TEXT_BYTES) throw appError('原文超过编辑上限，仅可预览。', 'skill-readonly', undefined, 409)
  await writeAtomic(skillFile(found.base, key, form), text, temp => locate(key, form, { ...selected, state: found.state }, temp))
  const { item, text: written } = await readSkill(key, form, { state: found.state })
  if (written !== text) throw staleSkill()
  return { item, notes: parsed.name !== key ? ['name-differs'] : [] }
}

/** Refuse a move whose destination is already taken, in either shape. */
async function assertFree(base, key) {
  for (const other of FORMS) {
    if (await statOrNull(itemPath(base, key, other)) !== null) {
      throw appError(`「${key}」在目标目录里已经存在，请先处理同名条目。`, 'skill-exists')
    }
  }
}

/** Move one entry across libraries, falling back to a copy when rename cannot cross devices. */
async function moveEntry(from, to, key, form) {
  try {
    await rename(itemPath(from, key, form), itemPath(to, key, form))
    return
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error
  }
  const target = itemPath(to, key, form)
  if (form === 'bundle') {
    try {
      await cp(itemPath(from, key, form), target, { recursive: true, errorOnExist: true, force: false })
    } catch (error) {
      await rm(target, { recursive: true, force: true }).catch(() => {})
      throw error
    }
    await rm(itemPath(from, key, form), { recursive: true, force: true })
    return
  }
  try {
    await copyFile(itemPath(from, key, form), target, constants.COPYFILE_EXCL)
  } catch (error) {
    await rm(target, { force: true }).catch(() => {})
    throw error
  }
  await unlink(itemPath(from, key, form))
}

/**
 * Turn one skill on or off by moving it between the two libraries.
 * @param key - entry name.
 * @param form - `bundle` or `file`.
 * @param enabled - target state.
 */
export async function setEnabled(key, form, enabled, selected) {
  const { root, disabledRoot } = libraries()
  const found = await locate(key, form, selected)
  const wanted = enabled === true ? 'enabled' : 'disabled'
  if (found.state === wanted) return describeEntry(found.base, found.state, key, form)
  const destination = wanted === 'enabled' ? root : disabledRoot
  await mkdir(destination, { recursive: true })
  await assertFree(destination, key)
  await locate(key, form, { ...selected, state: found.state })
  await moveEntry(found.base, destination, key, form)
  return describeEntry(destination, wanted, key, form)
}

/**
 * Delete one skill, whichever library holds it.
 * @param key - entry name.
 * @param form - `bundle` or `file`.
 */
export async function removeSkill(key, form, selected) {
  const found = await locate(key, form, selected)
  const target = itemPath(found.base, key, form)
  if (form === 'bundle') await rm(target, { recursive: true, force: false })
  else await unlink(target)
  return { key, form, state: found.state }
}

/**
 * The files one download archive carries.
 *
 * Symlinks are skipped rather than followed: an archive must not smuggle in a
 * file from outside the skill directory.
 * @param key - entry name.
 * @param form - `bundle` or `file`.
 */
export async function archiveEntries(key, form, selected) {
  const found = await locate(key, form, selected)
  const item = await describeEntry(found.base, found.state, key, form)
  const prefix = item.name === '' ? key : item.name
  if (form === 'file') return { entries: [{ name: `${prefix}.md`, path: skillFile(found.base, key, form) }], item }
  const entries = []
  const visit = async (directory, relative) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name)
      const name = relative === '' ? entry.name : `${relative}/${entry.name}`
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        entries.push({ name: `${prefix}/${name}/`, path: absolute, directory: true })
        await visit(absolute, name)
      } else if (entry.isFile()) {
        entries.push({ name: `${prefix}/${name}`, path: absolute })
      }
    }
  }
  await visit(itemPath(found.base, key, form), '')
  return { entries, item }
}

async function installRoot(key) {
  const { root, disabledRoot } = libraries()
  await assertFree(root, key)
  await assertFree(disabledRoot, key)
  await mkdir(root, { recursive: true })
  return root
}

/**
 * Install a flat skill file.
 * @param text - file body.
 */
export async function installFlat(text) {
  const parsed = validate(text)
  const root = await installRoot(parsed.name)
  await writeAtomic(path.join(root, `${parsed.name}.md`), text)
  const item = await describeEntry(root, 'enabled', parsed.name, 'file')
  return { item, notes: [] }
}

/**
 * Install an extracted bundle directory under a fresh name.
 * @param source - directory holding `SKILL.md`.
 * @param parsed - validated frontmatter.
 */
export async function installBundle(source, parsed) {
  const root = await installRoot(parsed.name)
  const target = itemPath(root, parsed.name, 'bundle')
  try {
    await cp(source, target, { recursive: true, errorOnExist: true, force: false })
  } catch (error) {
    await rm(target, { recursive: true, force: true }).catch(() => {})
    throw error
  }
  const item = await describeEntry(root, 'enabled', parsed.name, 'bundle')
  return { item, notes: [] }
}

/**
 * Whether a path exists, for the uploader's collision checks.
 * @param target - absolute path.
 */
export async function exists(target) {
  return (await statOrNull(target)) !== null
}
