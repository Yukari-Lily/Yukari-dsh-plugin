/** RFC 4918 §9.1. The read-only publisher implements live properties only. */
import { SaxesParser } from 'saxes'
import { fileTag } from '../../shared/revision.js'

const DAV = 'DAV:'
const MAX_QUERY = 64 * 1024
const MAX_RESPONSE = 32 * 1024 * 1024
const badQuery = () => { throw new Error('Invalid PROPFIND') }

function selectProperties(text) {
  if (!text.trim()) return { mode: 'allprop', names: [] }
  const parser = new SaxesParser({ xmlns: true })
  const names = new Map()
  let depth = 0, nameBytes = 0
  let mode, group, include = false
  parser.on('doctype', badQuery)
  parser.on('text', value => { if (value.trim()) badQuery() })
  parser.on('cdata', badQuery)
  parser.on('opentag', ({ uri, local }) => {
    depth++
    if (depth === 1) {
      if (uri !== DAV || local !== 'propfind') badQuery()
    } else if (depth === 2) {
      if (uri !== DAV) badQuery()
      if (local === 'include' && mode === 'allprop' && !include) include = true
      else if (!mode && ['allprop', 'propname', 'prop'].includes(local)) mode = local
      else badQuery()
      group = local
    } else if (depth === 3 && (group === 'prop' || group === 'include')) {
      const key = uri + '\0' + local
      if (!names.has(key)) nameBytes += Buffer.byteLength(key)
      names.set(key, { uri, local })
      // A single namespace may be repeated on every requested property.
      if (names.size > 128 || nameBytes > 8192) badQuery()
    } else badQuery()
  })
  parser.on('closetag', () => { depth-- })
  parser.write(text).close()
  if (!mode) badQuery()
  return { mode, names: [...names.values()] }
}

export async function readPropfind(req) {
  const depth = String(req.headers?.depth ?? 'infinity').trim().toLowerCase()
  if (!['0', '1', 'infinity'].includes(depth)) return { status: 400 }
  if (Number(req.headers?.['content-length']) > MAX_QUERY) return { status: 413 }
  const chunks = []
  let size = 0
  try {
    // Do not destroy the HTTP socket on early rejection.
    const source = req.iterator?.({ destroyOnReturn: false }) ?? req
    if (source[Symbol.asyncIterator]) {
      for await (const chunk of source) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += bytes.length
        if (size > MAX_QUERY) return { status: 413 }
        chunks.push(bytes)
      }
    }
    const xml = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
    return { depth: depth === 'infinity' ? Infinity : Number(depth), remaining: MAX_RESPONSE, ...selectProperties(xml) }
  } catch {
    return { status: 400 }
  }
}

const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }
const escape = value => String(value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/gu, '�')
  .replace(/[&<>"']/gu, char => entities[char])

function propstat(rows, status) {
  return rows.length ? `<D:propstat><D:prop>${rows.join('')}</D:prop><D:status>HTTP/1.1 ${status}</D:status></D:propstat>` : ''
}

export function responseXml(query, { href, name, info, type }) {
  const directory = info.isDirectory()
  const props = new Map([
    ['displayname', escape(name)],
    ['resourcetype', directory ? '<D:collection/>' : ''],
    ['getlastmodified', new Date(info.mtimeMs).toUTCString()],
  ])
  if (!directory) {
    props.set('getcontentlength', info.size)
    props.set('getcontenttype', escape(type))
    props.set('getetag', escape(fileTag(info)))
  }
  const found = [], missing = []
  const requested = new Set()
  for (const { uri, local } of query.names) {
    if (uri === DAV && props.has(local)) requested.add(local)
    else if (uri === DAV) missing.push(`<D:${local}/>`)
    else if (uri === 'http://www.w3.org/XML/1998/namespace') missing.push(`<xml:${local}/>`)
    else missing.push(uri ? `<X:${local} xmlns:X="${escape(uri)}"/>` : `<${local}/>`)
  }
  for (const [key, value] of props) {
    if (query.mode === 'prop' && !requested.has(key)) continue
    found.push(query.mode === 'propname' ? `<D:${key}/>` : `<D:${key}>${value}</D:${key}>`)
  }
  const groups = propstat(found, '200 OK') + propstat(missing, '404 Not Found')
  const row = `<D:response><D:href>${escape(href)}</D:href>${groups || propstat([''], '200 OK')}</D:response>`
  query.remaining -= Buffer.byteLength(row)
  return query.remaining < 0 ? '' : row
}
