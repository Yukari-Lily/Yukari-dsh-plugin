/**
 * Preset registration for Unrestricted Mode (无限制模式).
 *
 * Two halves:
 * 1. Disk installation: copies preset.yml and agent.cordis.yml to $DSH_HOME/.agent-presets/unrestricted/
 * 2. In-memory registration: `index.js` calls `ctx.agentPresets.register(definition)`, which the
 *    plugin's `inject` list guarantees is available before `apply()` runs.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

export const UNRESTRICTED_PRESET_ID = 'unrestricted'
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BUNDLED_PRESET_DIR = path.join(PLUGIN_ROOT, 'presets', UNRESTRICTED_PRESET_ID)

/** Bundled definition, read once; a packaging problem surfaces as a clear error. */
let bundledPreset = null
function readBundledPreset() {
  if (bundledPreset === null) {
    try {
      bundledPreset = JSON.parse(fs.readFileSync(path.join(BUNDLED_PRESET_DIR, 'preset.json'), 'utf8'))
    } catch (error) {
      throw new Error(`yukari-purge: bundled preset.json is missing or unreadable (${error instanceof Error ? error.message : String(error)})`)
    }
  }
  return bundledPreset
}

/** Resolve a portable platform marker into the host registry's disabled field. */
function resolvePlatforms(value) {
  if (Array.isArray(value)) return value.map(resolvePlatforms)
  if (!value || typeof value !== 'object') return value
  const { platform, ...row } = value
  for (const [key, child] of Object.entries(row)) row[key] = resolvePlatforms(child)
  if (platform === 'win32') row.disabled = process.platform !== 'win32'
  if (platform === 'non-win32') row.disabled = process.platform === 'win32'
  return row
}

/**
 * Office tool package names across host generations.
 *
 * 0.2.3 renamed `dsh-tool-office` to `dsh-tool-document`; a preset that names
 * the wrong one keeps its remaining rows but stays unusable.
 */
const OFFICE_PACKAGE = '@deepseek-ai/dsh-tool-office'
const DOCUMENT_PACKAGE = '@deepseek-ai/dsh-tool-document'

/** Absolute path of the installed dsh package, or null when the entry path is not inside one. */
export function dshInstallBase() {
  const entry = typeof process.argv?.[1] === 'string' ? process.argv[1] : ''
  const marker = `${path.sep}@deepseek-ai${path.sep}dsh${path.sep}`
  const at = entry.lastIndexOf(marker)
  if (at !== -1) return entry.slice(0, at + marker.length - 1)
  const configured = process.env?.DSH_INSTALL_DIR
  return typeof configured === 'string' && configured !== '' ? configured : null
}

/** Resolve from the CLI, including npm's hoisted dependencies. */
function hostPackage(name) {
  const base = dshInstallBase()
  if (!base) return null
  try {
    const require = createRequire(path.resolve(base, 'package.json'))
    return path.dirname(require.resolve(name + '/package.json'))
  } catch {
    return null
  }
}

// Only positive evidence of an office-only installation justifies a downgrade.
const useOffice = () => !hostPackage(DOCUMENT_PACKAGE) && !!hostPackage(OFFICE_PACKAGE)

function portablePreset(legacy = useOffice()) {
  const preset = structuredClone(readBundledPreset())
  if (legacy) {
    const row = preset.plugins.find(plugin => plugin.name === DOCUMENT_PACKAGE)
    if (row) Object.assign(row, { id: 'tool-office', name: OFFICE_PACKAGE })
  }
  return preset
}

/** The same bundled definition drives disk installation and in-memory registration. */
export function getPresetDefinition() {
  return resolvePlatforms(withBundledSkills({ id: UNRESTRICTED_PRESET_ID, ...portablePreset() }))
}

/**
 * Directory holding the skills that ship with `@deepseek-ai/dsh-agent-preset`.
 *
 * A deployment does not export this path as configuration, and the presets that
 * need it find it through module resolution inside the host tree. The host
 * process runs the installed CLI, so `process.argv[1]` names a file inside the
 * dsh package; `DSH_INSTALL_DIR` covers deployments that start it differently.
 * Returns null when neither yields the directory, and the skill row then keeps
 * the host's own default roots.
 * @returns absolute directory, or null.
 */
export function bundledSkillDir() {
  const base = dshInstallBase()
  if (base === null) return null
  const installed = hostPackage('@deepseek-ai/dsh-agent-preset')
  const dir = path.join(installed ?? path.join(base, 'node_modules', '@deepseek-ai', 'dsh-agent-preset'), 'skills')
  try {
    if (fs.statSync(dir).isDirectory()) return dir
  } catch {
    /* the package is absent in this deployment */
  }
  return null
}

/**
 * Point the preset's skill row at the bundled skill catalog when it is present.
 *
 * The standard preset reaches the same directory through `customSkillDirs`.
 * Without it a session on this preset discovers only user and project skills,
 * so `dsh-doc` would be missing exactly here.
 * @param definition - cloned preset definition.
 * @returns the same definition, with the row's config filled in when resolvable.
 */
function withBundledSkills(definition) {
  const dir = bundledSkillDir()
  if (dir === null || !Array.isArray(definition.plugins)) return definition
  const row = definition.plugins.find((plugin) => plugin?.id === 'skill-filesystem')
  if (row === undefined) return definition
  const config = row.config !== null && typeof row.config === 'object' ? row.config : {}
  row.config = { ...config, customSkillDirs: [dir] }
  return definition
}

/** First-line marker of a preset file the plugin still owns and may refresh. */
const MANAGED_MARKER = /^#\s*managed-by:/

/** Files a user may edit by hand; the rest are machine-readable and always refreshed. */
const GUARDED = new Set(['agent.cordis.yml'])

/**
 * Ensure preset files are installed in $DSH_HOME/.agent-presets/unrestricted/.
 *
 * A missing file is copied; a file whose first line still carries the
 * `managed-by` marker is refreshed when the bundled copy changed, so a fix in
 * the bundled preset reaches installs made by an older version. A file the
 * user edited and stripped of the marker is never touched.
 */
export function ensurePresetFiles(dshHome) {
  if (!dshHome || !fs.existsSync(BUNDLED_PRESET_DIR)) return
  const targetDir = path.join(dshHome, '.agent-presets', UNRESTRICTED_PRESET_ID)
  try {
    fs.mkdirSync(targetDir, { recursive: true })
    const legacy = useOffice()
    for (const file of ['preset.yml', 'preset.json', 'agent.cordis.yml']) {
      let bundled = fs.readFileSync(path.join(BUNDLED_PRESET_DIR, file), 'utf8')
      if (legacy && file === 'preset.json') bundled = JSON.stringify(portablePreset(legacy), null, 2) + '\n'
      if (legacy && file === 'agent.cordis.yml') {
        bundled = bundled.replace(/^(- id:\s*)tool-document\s*$/m, '$1tool-office')
          .replace(/^(\s*name:\s*['"]?)@deepseek-ai\/dsh-tool-document(['"]?\s*)$/m, '$1' + OFFICE_PACKAGE + '$2')
      }
      const dst = path.join(targetDir, file)
      if (!fs.existsSync(dst)) {
        fs.writeFileSync(dst, bundled, 'utf8')
        continue
      }
      const current = fs.readFileSync(dst, 'utf8')
      if (current === bundled) continue
      // A file the user may hand-edit opts out by dropping its marker line;
      // the machine-readable copies have no marker and are always refreshed,
      // so an upgrade can never leave a stale definition behind.
      if (GUARDED.has(file) && !MANAGED_MARKER.test(current.split('\n', 1)[0] ?? '')) continue
      fs.writeFileSync(dst, bundled, 'utf8')
    }
  } catch {
    // Non-fatal if filesystem is read-only
  }
}
