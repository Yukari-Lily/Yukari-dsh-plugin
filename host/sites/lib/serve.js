/**
 * Static and read-only WebDAV responses for the publish root.
 *
 * 宿主自己把 `<路径>/<slug>/` 答出来：默认本地部署（127.0.0.1、Windows 客户端）
 * 没有别的静态服务器，少了这一段，发布出来的链接就是 404。这里只读发布根，状态
 * 目录、隐藏文件与打包垃圾都不能通过它离开磁盘。站点同时接受 WebDAV 的只读方法，
 * 让客户端按目录浏览同一批文件；写方法与锁仍然拒绝。
 * @module @local/publish-sites/lib/serve
 */
import { createReadStream } from 'node:fs'
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { streamToResponse } from '../../shared/http.js'

/** 站点目录名规则，与 store 发布时用的那份一致。 */
import { SLUG, excluded } from './policy.js'

/** 发布根支持的方法。写方法不在这里，仍由调用方按 405 拒绝。 */
const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PROPFIND'])
const ALLOW_HEADER = 'OPTIONS, GET, HEAD, PROPFIND'

/** 发布目录里的相册索引；存在时额外提供一个只含图片的平铺视图。 */
const FLAT_GALLERY_DIR = 'all-images'
const IMAGE_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp', '.heic', '.heif', '.jxl', '.jxr', '.tif', '.tiff',
])

/** 只按后缀给出常见的 Web 类型，其余按二进制流。 */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
}

const XML_ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }

/** 空响应；状态码自己说明问题。 */
function send(res, status, headers = {}) {
  res.statusCode = status
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value)
  res.end()
}

/** OPTIONS 的公共响应头。 */
function sendOptions(res) {
  send(res, 200, {
    allow: ALLOW_HEADER,
    dav: '1',
    'ms-author-via': 'DAV',
    'content-length': '0',
  })
}

/** PROPFIND 207 响应。 */
function sendMultiStatus(res, entries) {
  const body = `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${entries.join('')}</D:multistatus>`
  res.statusCode = 207
  res.setHeader('content-type', 'application/xml; charset=utf-8')
  res.setHeader('content-length', String(Buffer.byteLength(body)))
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

/** 发送一个已经校验过的静态文件。 */
async function sendFile(req, res, file, info) {
  res.statusCode = 200
  res.setHeader('content-type', contentType(file))
  res.setHeader('content-length', String(info.size))
  res.setHeader('cache-control', 'no-cache')
  res.setHeader('x-content-type-options', 'nosniff')
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  await streamToResponse(createReadStream(file), res)
}

/** Escape text that is placed in XML element bodies. */
function xmlEscape(value) {
  return String(value).replace(/[&<>"']/g, (character) => XML_ENTITIES[character])
}

/** 常用类型；未知后缀按二进制流。 */
function contentType(file) {
  return MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream'
}

/** 一个路径段里不该出现的字符：分隔符、NUL、Windows 盘符与数据流语法。 */
function badSegment(segment) {
  return segment === '' || segment === '.' || segment === '..'
    || segment.includes('/') || segment.includes('\\')
    || segment.includes('\0') || segment.includes(':')
}

/**
 * Parse one request path relative to the publish root.
 * @param url - parsed request URL.
 * @param prefix - mounted path, without a trailing slash.
 * @returns `{ status }` for a rejected path, otherwise `{ parts, trailing }`.
 */
function parseRequestPath(url, prefix) {
  if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return { status: 404 }
  const rest = url.pathname.slice(prefix.length)
  if (rest === '' || rest === '/') return { status: 404 }

  const segments = rest.split('/').slice(1)
  const trailing = segments.length > 0 && segments[segments.length - 1] === ''
  if (trailing) segments.pop()
  if (segments.length === 0) return { status: 404 }

  const parts = []
  for (const raw of segments) {
    let segment
    try {
      segment = decodeURIComponent(raw)
    } catch {
      return { status: 400 }
    }
    // 点开头的一律不对外：默认状态目录 `.publish-state` 就在这条规则里被挡住。
    if (badSegment(segment)) return { status: 404 }
    parts.push(segment)
  }
  if (!SLUG.test(parts[0])) return { status: 404 }
  if (excluded(parts.join('/'))) return { status: 404 }
  return { parts, trailing }
}

/** Append one validated image path from a site-relative album entry. */
function appendImageSource(sources, siteRoot, item) {
  if (typeof item !== 'string' || item === '') return
  const relative = item.replace(/\\/g, '/')
  if (relative.startsWith('/') || relative.includes('\0') || excluded(relative)) return
  const extension = path.posix.extname(relative).toLowerCase()
  if (!IMAGE_EXTENSIONS.has(extension)) return
  const target = path.resolve(siteRoot, ...relative.split('/'))
  const back = path.relative(siteRoot, target)
  if (back === '' || back.startsWith('..') || path.isAbsolute(back)) return
  sources.push({ target, extension })
}

/** Extract the JSON array assigned to window.ALBUM without evaluating script. */
function parseWindowAlbum(source) {
  const match = /window\.ALBUM\s*=\s*/u.exec(source)
  if (match === null) return null
  let start = match.index + match[0].length
  while (start < source.length && /\s/u.test(source[start])) start += 1
  if (source[start] !== '[') return null

  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < source.length; index += 1) {
    const character = source[index]
    if (inString) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') {
      inString = true
      continue
    }
    if (character === '[') depth += 1
    else if (character === ']') {
      depth -= 1
      if (depth === 0) {
        try {
          return JSON.parse(source.slice(start, index + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

/**
 * Load one site's image list from albums.json or window.ALBUM data.js.
 * Results are cached per manifest signature so fetching each flat image does
 * not re-parse every site's index.
 */
async function loadSiteGallery(realRoot, slug, cache) {
  const linked = await realpath(path.join(realRoot, slug)).catch(() => null)
  if (linked === null || (linked !== realRoot && !linked.startsWith(`${realRoot}${path.sep}`))) return null
  const siteRoot = linked

  let manifestFile = null
  for (const name of ['albums.json', 'data.js']) {
    const candidate = await realpath(path.join(siteRoot, name)).catch(() => null)
    if (candidate !== null && (candidate === realRoot || candidate.startsWith(`${realRoot}${path.sep}`))) {
      manifestFile = candidate
      break
    }
  }
  if (manifestFile === null) return null
  const manifestInfo = await stat(manifestFile).catch(() => null)
  if (manifestInfo === null || !manifestInfo.isFile()) return null

  const cacheKey = `${realRoot}\0${slug}`
  const signature = `${manifestFile}\0${manifestInfo.size}\0${manifestInfo.mtimeMs}`
  const cached = cache.get(cacheKey)
  if (cached !== undefined && cached.signature === signature) return cached.gallery

  let source
  try {
    source = await readFile(manifestFile, 'utf8')
  } catch {
    return null
  }

  const sources = []
  if (path.basename(manifestFile) === 'albums.json') {
    let albums
    try {
      albums = JSON.parse(source)
    } catch {
      return null
    }
    if (!Array.isArray(albums)) return null
    for (const album of albums) {
      if (album === null || typeof album !== 'object' || !Array.isArray(album.images)) continue
      for (const item of album.images) appendImageSource(sources, siteRoot, item)
    }
  } else {
    const items = parseWindowAlbum(source)
    if (!Array.isArray(items)) return null
    for (const item of items) {
      if (item === null || typeof item !== 'object' || item.kind !== 'p') continue
      const id = typeof item.id === 'string' && item.id !== '' ? item.id : null
      if (id === null) continue
      const relative = typeof item.img === 'string' && item.img !== '' ? item.img : `orig/${id}.jpg`
      appendImageSource(sources, siteRoot, relative)
    }
  }
  if (sources.length === 0) {
    cache.set(cacheKey, { signature, gallery: null })
    return null
  }
  const gallery = { manifestFile, manifestInfo, entries: sources }
  cache.set(cacheKey, { signature, gallery })
  return gallery
}

/**
 * Build the flat image list from every published site with a usable album index.
 * The requested site comes first, then the other gallery sites by slug. Images
 * are numbered sequentially so the client sees one folder gallery.
 * @param store - SiteStore; only `root` is used.
 * @param slug - published site slug.
 * @param cache - per-handler manifest cache.
 * @returns null when the requested site has no usable album index.
 */
async function loadFlatGallery(store, slug, cache) {
  const realRoot = await realpath(store.root).catch(() => null)
  if (realRoot === null) return null
  const requested = await loadSiteGallery(realRoot, slug, cache)
  if (requested === null) return null

  const directories = await readdir(realRoot, { withFileTypes: true }).catch(() => [])
  const siblings = directories
    .filter((entry) => entry.isDirectory() && entry.name !== slug && SLUG.test(entry.name))
    .map((entry) => entry.name)
    .sort()

  const sources = []
  const seen = new Set()
  for (const gallery of [requested, ...await Promise.all(siblings.map((name) => loadSiteGallery(realRoot, name, cache)))]) {
    if (gallery === null) continue
    for (const source of gallery.entries) {
      if (seen.has(source.target)) continue
      seen.add(source.target)
      sources.push(source)
    }
  }

  const width = Math.max(4, String(sources.length).length)
  const entries = sources.map((source, index) => ({
    name: `${String(index + 1).padStart(width, '0')}${source.extension}`,
    target: source.target,
  }))
  return { realRoot, albumFile: requested.manifestFile, albumInfo: requested.manifestInfo, entries }
}

/** Validate one generated gallery entry belongs to the publish root. */
async function statFlatEntry(entry, realRoot) {
  const target = await realpath(entry.target).catch(() => null)
  if (target === null) return null
  if (target !== realRoot && !target.startsWith(`${realRoot}${path.sep}`)) return null
  const info = await stat(target).catch(() => null)
  if (info === null || !info.isFile()) return null
  return { target, info }
}

/**
 * Match `/p/<slug>/all-images/` and its numbered files.
 * @returns null when the request is not on the virtual view; `{ status }` for a
 *          missing virtual file; otherwise the gallery and optional image entry.
 */
async function resolveFlatGallery(store, parts, cache) {
  if (parts.length < 2 || parts[1] !== FLAT_GALLERY_DIR) return null
  const gallery = await loadFlatGallery(store, parts[0], cache)
  if (gallery === null) return null
  if (parts.length > 3) return { status: 404 }
  if (parts.length === 3) {
    const entry = gallery.entries.find((item) => item.name === parts[2])
    if (entry === undefined) return { status: 404 }
    return { gallery, entry }
  }
  return { gallery, entry: null }
}

/**
 * Resolve one published target and prove it stays inside the publish root.
 * @param store - SiteStore; only `root` is used.
 * @param parts - decoded path segments below the publish root.
 * @returns `{ status }` for a rejected target, otherwise target and metadata.
 */
async function resolveTarget(store, parts) {
  const target = path.resolve(store.root, ...parts)
  const back = path.relative(store.root, target)
  if (back === '' || back.startsWith('..') || path.isAbsolute(back)) return { status: 404 }

  const realRoot = await realpath(store.root).catch(() => null)
  if (realRoot === null) return { status: 404 }

  const info = await stat(target).catch(() => null)
  if (info === null || (!info.isFile() && !info.isDirectory())) return { status: 404 }

  const realTarget = await realpath(target).catch(() => null)
  if (realTarget === null) return { status: 404 }
  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) return { status: 403 }

  return { target, info, realRoot }
}

/** The href of one target; collections keep the trailing slash WebDAV clients expect. */
function hrefOf(prefix, parts, info) {
  const encoded = parts.map((part) => encodeURIComponent(part)).join('/')
  return `${prefix}/${encoded}${info.isDirectory() ? '/' : ''}`
}

/** Read the Depth header. Missing means infinity, as RFC 4918 requires for PROPFIND. */
function parseDepth(value) {
  if (value === undefined) return Infinity
  const text = String(value).trim().toLowerCase()
  if (text === '0') return 0
  if (text === '1') return 1
  if (text === 'infinity') return Infinity
  return null
}

/** One `<D:response>` entry with the properties this read-only server exposes. */
function responseXml({ href, name, info, target }) {
  const directory = info.isDirectory()
  const props = [
    `<D:displayname>${xmlEscape(name)}</D:displayname>`,
    `<D:resourcetype>${directory ? '<D:collection/>' : ''}</D:resourcetype>`,
    `<D:getlastmodified>${xmlEscape(new Date(info.mtimeMs).toUTCString())}</D:getlastmodified>`,
  ]
  if (!directory) {
    const tag = `"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`
    props.push(
      `<D:getcontentlength>${info.size}</D:getcontentlength>`,
      `<D:getcontenttype>${xmlEscape(contentType(target))}</D:getcontenttype>`,
      `<D:getetag>${xmlEscape(tag)}</D:getetag>`,
    )
  }
  return `<D:response><D:href>${xmlEscape(href)}</D:href><D:propstat><D:prop>${props.join('')}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
}

/**
 * Collect the target and, when asked, its children.
 * Symlinks and names the static handler would refuse never enter the listing.
 * @param target - absolute filesystem path.
 * @param parts - decoded path segments below the publish root.
 * @param info - stat result for target.
 * @param href - encoded href of target.
 * @param depth - 0, 1 or Infinity.
 * @param out - accumulates `<D:response>` fragments.
 */
async function collect(target, parts, info, href, depth, out) {
  out.push(responseXml({ href, name: parts[parts.length - 1], info, target }))
  if (!info.isDirectory() || depth === 0) return

  const entries = await readdir(target, { withFileTypes: true }).catch(() => [])
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const entry of entries) {
    const childParts = [...parts, entry.name]
    if (badSegment(entry.name) || excluded(childParts.join('/'))) continue
    if (entry.isSymbolicLink()) continue

    const childTarget = path.join(target, entry.name)
    const childInfo = await lstat(childTarget).catch(() => null)
    if (childInfo === null || childInfo.isSymbolicLink()) continue
    if (!childInfo.isFile() && !childInfo.isDirectory()) continue

    const childHref = `${href}${encodeURIComponent(entry.name)}${childInfo.isDirectory() ? '/' : ''}`
    if (childInfo.isDirectory() && depth === Infinity) {
      await collect(childTarget, childParts, childInfo, childHref, depth, out)
    } else {
      out.push(responseXml({ href: childHref, name: entry.name, info: childInfo, target: childTarget }))
    }
  }
}

/**
 * 把一次挂在 `prefix` 下的请求映射为发布根里的文件。
 * @param store - SiteStore；只用它的 `root`，第一次请求时完成 `init()`。
 * @param prefix - 挂载路径，由注册这条路由的人给出（面板可以改）。
 * @returns `(req, res) => Promise<void>`。
 */
export function siteHandler(store, prefix) {
  const flatCache = new Map()
  return async (req, res) => {
    await store.init()
    const method = req.method
    if (!ALLOWED_METHODS.has(method)) {
      send(res, 405, { allow: ALLOW_HEADER })
      return
    }

    const url = new URL(String(req.url ?? '/'), 'http://localhost')
    const parsed = parseRequestPath(url, prefix)
    if (parsed.status !== undefined) {
      send(res, parsed.status)
      return
    }

    const flat = await resolveFlatGallery(store, parsed.parts, flatCache)
    if (flat !== null) {
      if (flat.status !== undefined) {
        send(res, flat.status)
        return
      }
      const collectionParts = parsed.parts.slice(0, 2)
      const collectionInfo = {
        isDirectory: () => true,
        isFile: () => false,
        mtimeMs: flat.gallery.albumInfo.mtimeMs,
        size: 0,
      }
      const collectionHref = hrefOf(prefix, collectionParts, collectionInfo)

      if (method === 'OPTIONS') {
        if (flat.entry !== null && await statFlatEntry(flat.entry, flat.gallery.realRoot) === null) {
          send(res, 404)
          return
        }
        sendOptions(res)
        return
      }

      if (method === 'PROPFIND') {
        const depth = parseDepth(req.headers?.depth)
        if (depth === null) {
          send(res, 400)
          return
        }
        req.resume?.()
        const entries = []
        if (flat.entry === null) {
          entries.push(responseXml({
            href: collectionHref,
            name: FLAT_GALLERY_DIR,
            info: collectionInfo,
            target: flat.gallery.albumFile,
          }))
          if (depth !== 0) {
            const files = await Promise.all(flat.gallery.entries.map(async (entry) => ({
              entry,
              file: await statFlatEntry(entry, flat.gallery.realRoot),
            })))
            for (const { entry, file } of files) {
              if (file === null) continue
              entries.push(responseXml({
                href: `${collectionHref}${encodeURIComponent(entry.name)}`,
                name: entry.name,
                info: file.info,
                target: file.target,
              }))
            }
          }
        } else {
          const file = await statFlatEntry(flat.entry, flat.gallery.realRoot)
          if (file === null) {
            send(res, 404)
            return
          }
          entries.push(responseXml({
            href: `${collectionHref}${encodeURIComponent(flat.entry.name)}`,
            name: flat.entry.name,
            info: file.info,
            target: file.target,
          }))
        }
        sendMultiStatus(res, entries)
        return
      }

      if (flat.entry === null) {
        if (!parsed.trailing) {
          send(res, 301, { location: `${url.pathname}/` })
          return
        }
        send(res, 404)
        return
      }
      const file = await statFlatEntry(flat.entry, flat.gallery.realRoot)
      if (file === null) {
        send(res, 404)
        return
      }
      await sendFile(req, res, file.target, file.info)
      return
    }

    const resolved = await resolveTarget(store, parsed.parts)
    if (resolved.status !== undefined) {
      send(res, resolved.status)
      return
    }

    if (method === 'OPTIONS') {
      sendOptions(res)
      return
    }

    if (method === 'PROPFIND') {
      const depth = parseDepth(req.headers?.depth)
      if (depth === null) {
        send(res, 400)
        return
      }
      // PROPFIND bodies carry the requested property list. Returning the fixed
      // read-only property set is valid for every client, so discard the body.
      req.resume?.()
      const entries = []
      await collect(resolved.target, parsed.parts, resolved.info, hrefOf(prefix, parsed.parts, resolved.info), depth, entries)
      sendMultiStatus(res, entries)
      return
    }

    let file = resolved.target
    let info = resolved.info
    if (info.isDirectory()) {
      // 不带尾斜杠时先把浏览器带回目录 URL，否则页面里的相对资源会挂到挂载路径下。
      if (!parsed.trailing) {
        send(res, 301, { location: `${url.pathname}/` })
        return
      }
      file = path.join(resolved.target, 'index.html')
      info = await stat(file).catch(() => null)
      if (info === null || !info.isFile()) {
        send(res, 404)
        return
      }
      const realFile = await realpath(file).catch(() => null)
      if (realFile === null) {
        send(res, 404)
        return
      }
      // 手工放进去的符号链接不能把读取带出发布根。
      if (realFile !== resolved.realRoot && !realFile.startsWith(`${resolved.realRoot}${path.sep}`)) {
        send(res, 403)
        return
      }
    } else if (!info.isFile()) {
      send(res, 404)
      return
    }

    await sendFile(req, res, file, info)
  }
}
