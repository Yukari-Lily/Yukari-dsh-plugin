/**
 * Version arithmetic for the release channels.
 *
 * The container's entrypoint picks its upgrade target the same way: filter the
 * published version list by channel, then take the largest semver. Dist-tags are
 * deliberately ignored — "latest" has lagged behind the rc line, so tagging a
 * single tag as the truth loses versions.
 * @module @local/dsh-control/lib/versions
 */

import semver from 'semver'

/** Channels the panel offers, most conservative first. */
export const CHANNELS = ['stable', 'rc', 'beta', 'alpha']

/**
 * Whether text is a plain version that `npm install pkg@<text>` should accept.
 *
 * Ranges, tags, paths and dist-tag names are not versions: the panel and the
 * agent tool send one exact target, and letting anything else through turns the
 * install into "whatever npm resolves", which is how a plugin update installs a
 * different package than the one it names.
 * @param value - text from a form field or tool argument.
 */
export function isVersionText(value) {
  const text = String(value ?? '').trim()
  return /^\d/.test(text) && semver.valid(text) !== null
}

export function compare(a, b) {
  const left = semver.valid(a)
  const right = semver.valid(b)
  return left && right ? semver.compare(left, right) : Number(!!left) - Number(!!right)
}

/**
 * Whether a version belongs to a channel.
 *
 * Releases belong to every channel; prereleases carry the tag that names the
 * line they came from (`rc`, `beta`, `alpha`).
 * @param {string} version - candidate version.
 * @param {string} channel - channel name.
 */
export function matchChannel(version, channel) {
  if (!isVersionText(version)) return false
  const prerelease = semver.prerelease(version)
  if (!prerelease) return true
  const tag = String(prerelease[0]).toLowerCase()
  switch (String(channel).toLowerCase()) {
    case 'stable':
      return false
    case 'rc':
      return tag === 'rc'
    case 'beta':
      return tag === 'rc' || tag === 'beta'
    case 'alpha':
    case 'all':
      return true
    default:
      return tag === 'rc'
  }
}

/** Interpret engine ranges exactly as npm does. Unknown schemes stay advisory. */
export function satisfiesRange(version, range) {
  const text = String(range ?? '').trim()
  return !text || semver.validRange(text) === null || semver.satisfies(version, text)
}

/**
 * Versions of one channel, newest first. Deprecated releases are still listed;
 * the caller decides whether to skip them.
 * @param {string[]} versions - every published version.
 * @param {string} channel - channel name.
 * @returns {string[]} candidates.
 */
export function candidatesOf(versions, channel) {
  if (!Array.isArray(versions)) return []
  return versions.filter((version) => matchChannel(version, channel)).sort((left, right) => compare(right, left))
}

/**
 * Largest version of one channel.
 * @param {string[]} versions - every published version.
 * @param {string} channel - channel name.
 * @returns {string | undefined} the newest candidate, or undefined when the channel is empty.
 */
export function pickLatest(versions, channel) {
  return candidatesOf(versions, channel)[0]
}

/**
 * Normalize whatever a user or a form field supplied.
 * @param {unknown} channel - channel text.
 */
export function normalizeChannel(channel) {
  const value = String(channel ?? '').trim().toLowerCase()
  return CHANNELS.includes(value) ? value : undefined
}
