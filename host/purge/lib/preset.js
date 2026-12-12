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

/**
 * Whether this host ships the renamed document tool package.
 *
 * Unknown installs answer true: the bundled preset already names the newer
 * package, so an unreadable tree must not rewrite it to the retired name.
 */
function hasDocumentTools() {
  const base = dshInstallBase()
  if (base === null) return true
  try {
    createRequire(path.join(base, 'package.json')).resolve(`${DOCUMENT_PACKAGE}/package.json`)
    return true
  } catch {
    return false
  }
}

/** Point the office row at the tool package this host actually ships. */
function resolvePresetPackages(definition) {
  if (!Array.isArray(definition?.plugins)) return definition
  const document = hasDocumentTools()
  definition.plugins = definition.plugins.map((row) => {
    if (document && row?.name === OFFICE_PACKAGE) return { ...row, id: 'tool-document', name: DOCUMENT_PACKAGE }
    if (!document && row?.name === DOCUMENT_PACKAGE) return { ...row, id: 'tool-office', name: OFFICE_PACKAGE }
    return row
  })
  return definition
}

/** The same bundled definition drives disk installation and in-memory registration. */
export function getPresetDefinition() {
  return resolvePlatforms(
    withBundledSkills(resolvePresetPackages({
      id: UNRESTRICTED_PRESET_ID,
      ...structuredClone(readBundledPreset()),
    })),
  )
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
  const dir = path.join(base, 'node_modules', '@deepseek-ai', 'dsh-agent-preset', 'skills')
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
/** The bundled row text, and the older host's spelling of the same row. */
const DOCUMENT_ROW = {
  json: '"id": "tool-document", "name": "@deepseek-ai/dsh-tool-document"',
  yaml: "- id: tool-document\n  name: '@deepseek-ai/dsh-tool-document'",
}
const OFFICE_ROW = {
  json: '"id": "tool-office", "name": "@deepseek-ai/dsh-tool-office"',
  yaml: "- id: tool-office\n  name: '@deepseek-ai/dsh-tool-office'",
}

/**
 * Bundled text of one preset file, with the tool row this host can load.
 *
 * The panel shows the definition from these files, so an install on a host
 * that predates the rename must not advertise a package it cannot resolve.
 * @param file - bundled file name.
 * @returns file text, or null when the bundled copy is absent.
 */
function readPresetFile(file) {
  const src = path.join(BUNDLED_PRESET_DIR, file)
  if (!fs.existsSync(src)) return null
  const text = fs.readFileSync(src, 'utf8')
  if (hasDocumentTools()) return text
  if (file === 'preset.json') return text.replace(DOCUMENT_ROW.json, OFFICE_ROW.json)
  if (file === 'agent.cordis.yml') return text.replace(DOCUMENT_ROW.yaml, OFFICE_ROW.yaml)
  return text
}

export function ensurePresetFiles(dshHome) {
  if (!dshHome || !fs.existsSync(BUNDLED_PRESET_DIR)) return
  const targetDir = path.join(dshHome, '.agent-presets', UNRESTRICTED_PRESET_ID)
  try {
    fs.mkdirSync(targetDir, { recursive: true })
    const files = ['preset.yml', 'preset.json', 'agent.cordis.yml']
    for (const file of files) {
      const bundled = readPresetFile(file)
      if (bundled === null) continue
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
