import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

function replace(file, data) {
  if (data === null) return fs.rmSync(file, { force: true })
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.' + randomUUID() + '.tmp'
  try {
    fs.writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 })
    fs.renameSync(tmp, file)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

/** Publish settings only after every file can be saved. Restore earlier writes on failure. */
export function saveFiles(files) {
  const saved = []
  try {
    for (const [file, content] of files) {
      const previous = fs.existsSync(file) ? fs.readFileSync(file) : null
      replace(file, content)
      saved.push([file, previous])
    }
  } catch (error) {
    for (const [file, previous] of saved.reverse()) replace(file, previous)
    throw Object.assign(new Error(`保存设置失败：${error.message}`), { status: 500 })
  }
}

/** Defaults < row configuration < saved overrides. */
export function switchSettings(defaults) {
  const keys = Object.keys(defaults)
  function pickSwitches(raw) {
    const out = {}
    for (const key of keys) if (typeof raw?.[key] === 'boolean') out[key] = raw[key]
    return out
  }
  function normalizeSettings(raw, base) {
    return { ...defaults, ...pickSwitches(base), ...pickSwitches(raw) }
  }
  function readSettings(file, base) {
    try { return normalizeSettings(JSON.parse(fs.readFileSync(file, 'utf8')), base) }
    catch { return normalizeSettings(base) }
  }
  function writeSettings(file, patch, current, extra = []) {
    const next = normalizeSettings(patch, current)
    saveFiles(file ? [...extra, [file, JSON.stringify(next, null, 2) + '\n']] : extra)
    return next
  }
  return { pickSwitches, normalizeSettings, readSettings, writeSettings }
}
