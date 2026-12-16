/** Both the staging copy and the public route apply this policy. */
export const SLUG = /^[a-z0-9][a-z0-9._-]{0,40}$/

export function excluded(relative) {
  return relative.split(/[\\/]/).some(segment =>
    segment.startsWith('.') || /^node_modules$/i.test(segment) || /\.(pem|key|p12|pfx)$/i.test(segment))
}
