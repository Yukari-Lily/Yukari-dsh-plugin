import { createHash } from 'node:crypto'

/** Fingerprint the exact editor input, including its identity and storage scope. */
export function revisionOf(...fields) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

/** Only an immutable response body qualifies for a strong file validator. */
export function fileTag(info, bytes = null) {
  const digest = bytes ? createHash('sha256').update(bytes).digest('hex')
    : revisionOf(info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs)
  return `${bytes ? '' : 'W/'}"${info.size.toString(16)}-${digest}"`
}
