/**
 * Host half of the workspace file browser.
 *
 * Listing, single-file download and a ZIP of any chosen folders. Every path is
 * resolved inside one of the registered workspace roots: a request may not name
 * an absolute path, climb out with `..`, or reach a symbolic link that points
 * outside the root.
 * @module yukari-dsh-plugin/files
 */
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { markMounted } from '../shared/mounted.js'
import { fileTag } from '../shared/revision.js'
import { workspaceDirectories } from '../shared/workspace.js'
import { planZip, writeZip, MAX_ARCHIVE_FILES } from '../shared/zip-writer.js'
import { appError, attachmentHeader, guardRoute, readJsonBody, sendJson, streamToResponse } from '../shared/http.js'

/** JSON API prefix served to the panel. */
export const API_PATH = '/files/api'

/** Services this component needs. */
export const inject = ['tools', 'webServer', 'connection']

/** Entries one directory listing returns. */
const MAX_ENTRIES = 5000

/** How long a resolved root list stays fresh. */
const ROOTS_TTL_MS = 30_000

/** 面板内预览最多读这么多字节；更大的文件只显示开头并标注截断。 */
const MAX_PREVIEW_BYTES = 512 * 1024

/** 不带 zip64 的 ZIP 单包上限是 UInt32 字节；MB 配置再大也只会溢出。 */
const MAX_ARCHIVE_MB = 4096

/**
 * 图片扩展名 → MIME，图片直接交给浏览器解码，不用面板搬运字节。
 *
 * SVG 不在其中：同源内联的 SVG 是一份能执行脚本的文档，直接导航到下载地址
 * 就能用面板的 cookie 调 `/files/api`，所以它只按二进制返回、预览按文本读。
 */
const INLINE_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
}

/**
 * 一个文件的预览内容：图片只报类型，文本带上开头若干字节。
 *
 * 文本还是二进制不靠扩展名猜：UTF-8 文本里不会出现 NUL 字节，读到的
 * 前 512KB 里只要有一个就按二进制处理，避免把 PDF、Office 文档塞进代码块。
 * @param root - 工作区根目录。
 * @param relative - 相对路径。
 * @returns `{ kind: 'text' | 'image' | 'binary', size, text?, truncated?, mime? }`。
 */
async function previewOf(root, relative) {
  const file = await resolveInside(root, relative)
  const info = await stat(file)
  if (!info.isFile()) throw new Error('只能预览普通文件')
  const extension = path.extname(file).slice(1).toLowerCase()
  const image = INLINE_MIME[extension]
  if (image !== undefined) return { kind: 'image', size: info.size, mime: image }
  const handle = await open(file, 'r')
  try {
    const length = Math.min(info.size, MAX_PREVIEW_BYTES)
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, 0)
    const chunk = buffer.subarray(0, bytesRead)
    if (chunk.includes(0)) return { kind: 'binary', size: info.size }
    return {
      kind: 'text',
      size: info.size,
      text: chunk.toString('utf8'),
      truncated: info.size > bytesRead,
    }
  } finally {
    await handle.close()
  }
}

/**
 * Reject a relative path that could leave its root.
 * @param relative - user-supplied relative path.
 * @returns the normalized relative path, `''` for the root itself.
 */
export function safeRelative(relative) {
  const text = String(relative ?? '').replace(/\\/g, '/').trim()
  if (text === '' || text === '.') return ''
  if (text.startsWith('/') || /^[a-zA-Z]:/.test(text)) throw new Error('路径必须相对于工作区根目录')
  const segments = text.split('/').filter((segment) => segment !== '' && segment !== '.')
  if (segments.some((segment) => segment === '..')) throw new Error('路径不能超出工作区根目录')
  return segments.join('/')
}

/**
 * Resolve one path inside a root, refusing anything that escapes it through
 * `..` or a symbolic link.
 * @param root - absolute workspace root.
 * @param relative - relative path.
 * @param fs - filesystem seams, for tests.
 * @returns the absolute, real path.
 */
export async function resolveInside(root, relative, fs = { realpath, lstat, stat }) {
  const clean = safeRelative(relative)
  const absolute = path.join(root, clean)
  let real
  try {
    real = await fs.realpath(absolute)
  } catch {
    throw new Error(`路径不存在：${clean === '' ? '.' : clean}`)
  }
  const realRoot = await fs.realpath(root)
  const inside = real === realRoot || real.startsWith(`${realRoot}${path.sep}`)
  if (!inside) throw new Error(`符号链接指向工作区外：${clean}`)
  return real
}

/**
 * 单次归档允许的字节数。
 *
 * 配置再大也只按 UInt32 钳住：ZIP 的非 zip64 字段存不下 4 GiB 以上，放行只会
 * 写出溢出的大小字段。
 * @param config - component config, `maxMb` is the requested ceiling in MB.
 * @returns the byte ceiling.
 */
export function archiveLimitBytes(config = {}) {
  const requested = Number(config?.maxMb)
  const megabytes = Number.isFinite(requested) && requested > 0 ? Math.min(requested, MAX_ARCHIVE_MB) : MAX_ARCHIVE_MB
  return megabytes * 1048576
}

/** Serve from one open file, so pathname replacement cannot switch versions. */
async function download(req, res, file, inline) {
  const before = await lstat(file)
  if (!before.isFile()) throw new Error('只能下载普通文件')
  const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0))
  try {
    const info = await handle.stat()
    if (!info.isFile() || before.dev !== info.dev || before.ino !== info.ino) {
      throw appError('下载期间文件已改变。', 'files-changed', undefined, 409)
    }
    // Small responses can be tagged by the exact bytes being sent. For
    // large streams avoid a second full read or a false strong validator.
    let bytes = null
    if (info.size <= 2 * 1024 * 1024) {
      bytes = Buffer.alloc(info.size)
      for (let pos = 0; pos < bytes.length;) {
        const { bytesRead } = await handle.read(bytes, pos, bytes.length - pos, pos)
        if (!bytesRead) throw appError('下载期间文件已改变。', 'files-changed', undefined, 409)
        pos += bytesRead
      }
    }
    const tag = fileTag(info, bytes)
    const validator = req.headers?.['if-range']
    // Last-Modified cannot distinguish two writes in the same second.
    const range = validator === undefined || (bytes && typeof validator === 'string' && validator.trim() === tag)
      ? parseRange(req.headers?.range, info.size) : null
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('accept-ranges', 'bytes')
    res.setHeader('etag', tag)
    res.setHeader('last-modified', info.mtime.toUTCString())
    if (range === 'invalid') {
      res.statusCode = 416
      res.setHeader('content-range', `bytes */${info.size}`)
      res.end()
      return
    }
    const extension = path.extname(file).slice(1).toLowerCase()
    const type = !inline || extension === 'svg'
      ? 'application/octet-stream'
      : INLINE_MIME[extension] ?? 'text/plain; charset=utf-8'
    res.statusCode = range ? 206 : 200
    res.setHeader('content-type', type)
    res.setHeader('content-length', String(range ? range.end - range.start + 1 : info.size))
    if (range) res.setHeader('content-range', `bytes ${range.start}-${range.end}/${info.size}`)
    if (inline) res.setHeader('content-security-policy', 'sandbox')
    else res.setHeader('content-disposition', attachmentHeader(path.basename(file)))
    if (bytes) res.end(range ? bytes.subarray(range.start, range.end + 1) : bytes)
    else await streamToResponse(handle.createReadStream(range ?? { end: info.size - 1 }), res)
  } finally {
    await handle.close()
  }
}

/**
 * 解析单段 `Range`。
 *
 * 多段范围要 multipart 响应，这里只服务单个文件下载，按规范可以忽略并回整包；
 * 语法合法但越界才回 416，让客户端知道文件没有那么大。
 * @param header - the `range` request header.
 * @param size - file size in bytes.
 * @returns `null`（整包）、`'invalid'`（416）或 `{ start, end }`。
 */
function parseRange(header, size) {
  if (typeof header !== 'string') return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (match === null) return null
  const [, rawStart, rawEnd] = match
  if (rawStart === '' && rawEnd === '') return null
  if (rawStart === '') {
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    if (size === 0) return 'invalid'
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(rawStart)
  const end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1)
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null
  if (start >= size || start > end) return 'invalid'
  return { start, end }
}

/** Directory listing of one workspace folder. */
async function listDirectory(root, relative, fs) {
  const directory = await resolveInside(root, relative, fs)
  const info = await fs.stat(directory)
  if (!info.isDirectory()) throw new Error(`不是目录：${relative}`)
  const entries = []
  let truncated = false
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    // 一次读目录可能几万条；截断本身可以，但要如实告诉调用方，不能悄悄少给。
    if (entries.length >= MAX_ENTRIES) {
      truncated = true
      break
    }
    const child = path.join(directory, entry.name)
    let childInfo = null
    try {
      childInfo = await fs.lstat(child)
    } catch {
      continue
    }
    const type = childInfo.isSymbolicLink() ? 'symlink' : childInfo.isDirectory() ? 'dir' : childInfo.isFile() ? 'file' : 'other'
    entries.push({
      name: entry.name,
      path: relative === '' ? entry.name : `${relative}/${entry.name}`,
      type,
      size: type === 'file' ? childInfo.size : null,
      mtime: childInfo.mtimeMs,
    })
  }
  entries.sort((left, right) => {
    const byType = (left.type === 'dir' ? 0 : 1) - (right.type === 'dir' ? 0 : 1)
    return byType !== 0 ? byType : left.name.localeCompare(right.name)
  })
  return { entries, truncated }
}

/**
 * Expand the requested paths into the files one archive carries.
 * Symbolic links are skipped: the archive must not smuggle in a file from
 * outside the workspace.
 */
async function collectFiles(root, requested, fs) {
  const files = []
  const skipped = []
  const visit = async (relative) => {
    if (files.length >= MAX_ARCHIVE_FILES) throw new Error(`所选文件超过 ${MAX_ARCHIVE_FILES} 个，请先缩小选择范围`)
    const absolute = path.join(root, relative)
    const info = await fs.lstat(absolute)
    if (info.isSymbolicLink()) {
      skipped.push(relative)
      return
    }
    if (info.isDirectory()) {
      const children = await readdir(absolute, { withFileTypes: true })
      if (children.length === 0) files.push({ name: `${relative}/`, path: absolute, directory: true, info })
      for (const child of children) await visit(relative === '' ? child.name : `${relative}/${child.name}`)
      return
    }
    if (info.isFile()) files.push({ name: relative, path: absolute, info })
  }
  for (const item of requested) {
    const clean = safeRelative(item)
    if (clean === '') throw new Error('请选择具体文件或文件夹，不能是工作区根目录')
    await resolveInside(root, clean, fs)
    await visit(clean)
  }
  return { files, skipped }
}

// A browser download is a GET. Keep only the original small selection and a
// fingerprint, never file bodies or a reusable list of resolved disk paths.
function archiveRevision(files) {
  const hash = createHash('sha256')
  for (const { name, info } of files) hash.update(JSON.stringify([name, info.dev, info.ino, info.size, info.mtimeMs]))
  return hash.digest('hex')
}

function archiveRequests() {
  const pending = new Map()
  return {
    add(selection) {
      if (pending.size >= 16) pending.delete(pending.keys().next().value)
      const id = randomUUID()
      pending.set(id, { selection, expires: Date.now() + 60_000 })
      return id
    },
    take(id) {
      const request = pending.get(id)
      pending.delete(id)
      if (!request || Date.now() >= request.expires) throw appError('下载已失效，请重新选择并下载。', 'files-archive-expired', null, 410)
      return request.selection
    },
  }
}

/** Register the host half. */
export function apply(ctx, config = {}) {
  markMounted(ctx, 'files')
  const fs = { realpath, lstat, stat }
  const downloads = archiveRequests()

  /** Roots change rarely; rebuilding them costs a realpath per workspace. */
  let cachedRoots = null

  /**
   * Every root this component may serve, with a short cache.
   * @returns `[{ id, title, path }]`.
   */
  async function roots() {
    if (cachedRoots !== null && Date.now() - cachedRoots.at < ROOTS_TTL_MS) return cachedRoots.value
    // `ctx.get` only: a bare property throws in a composition that does not
    // provide the service, and this row does not inject it.
    const registry = ctx.get?.('workspaceRegistry')
    const list = []
    try {
      for (const workspace of registry?.list?.() ?? []) {
        const dirs = workspaceDirectories(registry, workspace)
        dirs.forEach((directory, index) => {
          const baseTitle = workspace.title || path.basename(directory)
          const title = index === 0 ? baseTitle : `${baseTitle} · ${path.basename(directory) || directory}`
          list.push({ id: directory, title, path: directory })
        })
      }
    } catch { /* a composition without workspaces still browses the cwd */ }
    if (list.length === 0 || config.includeCwd === true) {
      list.push({ id: process.cwd(), title: path.basename(process.cwd()) || process.cwd(), path: process.cwd() })
    }
    const seen = new Set()
    const value = []
    for (const root of list) {
      let real
      try {
        real = await realpath(root.path)
      } catch {
        continue
      }
      if (seen.has(real)) continue
      seen.add(real)
      value.push({ id: real, title: root.title, path: real })
    }
    cachedRoots = { at: Date.now(), value }
    return value
  }

  /** Resolve the `root` query value against the allowed roots. */
  async function rootOf(value) {
    const allowed = await roots()
    const found = allowed.find((root) => root.id === value)
    if (found === undefined) throw new Error('未知工作区')
    return found
  }

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: API_PATH,
        handler: guardRoute(ctx, async (req, res) => {
          const url = new URL(String(req.url), 'http://localhost')
          const action = url.pathname.slice(API_PATH.length).replace(/^\/+|\/+$/g, '')
          
          if (action === 'roots' && req.method === 'GET') {
            sendJson(res, 200, { ok: true, roots: await roots() })
            return
          }
          if (action === 'list' && req.method === 'GET') {
            const root = await rootOf(url.searchParams.get('root') ?? '')
            const relative = safeRelative(url.searchParams.get('path') ?? '')
            // `entries` 保持原样供面板直接使用；`truncated` 说明这次列表被上限截断。
            const listing = await listDirectory(root.id, relative, fs)
            // `limit` 一并给出：面板要把「只显示了前 N 项」说成具体数字。
            sendJson(res, 200, { ok: true, path: relative, entries: listing.entries, truncated: listing.truncated, limit: MAX_ENTRIES })
            return
          }
          if (action === 'preview' && req.method === 'GET') {
            const root = await rootOf(url.searchParams.get('root') ?? '')
            const relative = safeRelative(url.searchParams.get('path') ?? '')
            sendJson(res, 200, { ok: true, ...(await previewOf(root.id, relative)) })
            return
          }
          if (action === 'download' && req.method === 'GET') {
            const root = await rootOf(url.searchParams.get('root') ?? '')
            const relative = safeRelative(url.searchParams.get('path') ?? '')
            const file = await resolveInside(root.id, relative, fs)
            await download(req, res, file, url.searchParams.get('inline') === '1')
            return
          }
          const prepare = action === 'archive/prepare' && req.method === 'POST'
          if (prepare || (action === 'archive' && (req.method === 'POST' || req.method === 'GET'))) {
            const native = req.method === 'GET'
            const body = native ? downloads.take(url.searchParams.get('ticket')) : await readJsonBody(req)
            const root = await rootOf(typeof body.root === 'string' ? body.root : '')
            const requested = Array.isArray(body.paths) ? body.paths.filter((item) => typeof item === 'string') : []
            if (requested.length === 0) throw appError('请至少选择一个文件或文件夹', 'files-selection-empty')
            const { files, skipped } = await collectFiles(root.id, requested, fs)
            if (files.length === 0) throw appError('没有可打包的内容：所选项目均为符号链接', 'files-archive-empty')
            const name = `${path.basename(root.path) || 'workspace'}-${new Date().toISOString().slice(0, 10)}.zip`
            const limits = { maxTotalBytes: archiveLimitBytes(config) }
            if (prepare) {
              await planZip(files, limits)
              const ticket = downloads.add({ root: root.id, paths: requested, revision: archiveRevision(files) })
              return sendJson(res, 200, { ok: true, ticket, name })
            }
            // Re-resolve the selection under the owner guard, including any changed links.
            if (native && archiveRevision(files) !== body.revision) {
              throw appError('所选内容已变化，请重新下载。', 'files-archive-changed', null, 409)
            }
            res.statusCode = 200
            res.setHeader('cache-control', 'no-store')
            res.setHeader('content-type', 'application/zip')
            res.setHeader('content-disposition', attachmentHeader(name))
            try {
              await writeZip(res, files, limits)
            } catch (error) {
              // 预检失败时一个字节都没写：撤掉附件头，让错误信封干净地回给面板。
              if (!res.headersSent) {
                res.removeHeader('content-type')
                res.removeHeader('content-disposition')
              }
              throw error
            }
            res.end()
            if (skipped.length > 0) ctx.logger?.warn?.(`yukari-files: skipped ${skipped.length} symbolic links`)
            return
          }
          sendJson(res, 404, { ok: false, error: `未知的文件操作「${action}」` })

        }),
      }),
    `yukari-files: ${API_PATH}/*`,
  )
}
