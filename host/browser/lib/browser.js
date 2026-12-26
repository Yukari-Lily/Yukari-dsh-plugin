/**
 * One lazily started Chromium instance shared by every browser tool.
 *
 * The manager owns the process, the DevTools connection, the active page
 * session, and a serial queue so overlapping tool calls cannot interleave
 * half-finished interactions.
 * @module @local/browser-control/browser
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { BrowserView, castSurface, cursorAt, edgePress, frameScale, modifiers, pointer, scrollbarStyle, styleScrollbars } from './view.js'
import { appError } from '../../shared/http.js'
import { saveFiles } from '../../shared/settings.js'
import { arch as osArch, hostname as osHostname, release as osRelease, tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CdpClient, CdpError, launchChromium, sleep } from './cdp.js'
import { displayMode, PageSessions } from './desktop.js'
import { clickDwell, pointerPath, wheelSteps } from './human.js'
import { blockedNavigationReason } from './url-guard.js'
import {
  boundsExpression,
  focusExpression,
  resolveExpression,
  scrollExpression,
  snapshotExpression,
  valueExpression,
} from './page-scripts.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_DIR = path.resolve(HERE, '..')
const RUNTIME_DIR = path.join(PACKAGE_DIR, 'runtime')

/** File storing session cookies (no expiry) inside a persistent profile directory. */
const SESSION_COOKIES_FILE = 'dsh-session-cookies.json'
/** Discard saved session-only cookies older than 14 days so stale snapshots cannot resurrect logged-out sessions. */
const SESSION_COOKIES_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000

function flagValue(config, name) {
  const prefix = '--' + name + '='
  if (!Array.isArray(config.arguments)) return undefined
  return config.arguments.findLast(arg => typeof arg === 'string' && arg.startsWith(prefix))?.slice(prefix.length)
}

function explicitScale(config) {
  const value = Number(flagValue(config, 'force-device-scale-factor'))
  return Number.isFinite(value) && value >= 0.5 && value <= 5 ? value : undefined
}

/** Normalize a CDP cookie into a valid session-only CookieParam for Storage.setCookies. */
function sessionCookieParam(cookie) {
  if (!cookie || typeof cookie.name !== 'string' || typeof cookie.value !== 'string') return null
  const hostPrefix = cookie.name.startsWith('__Host-')
  const hasUrl = typeof cookie.url === 'string' && /^https?:\/\//i.test(cookie.url)
  const hasDomain = typeof cookie.domain === 'string' && cookie.domain.length > 0
  if (!hasUrl && !hasDomain) return null
  const pathValue = typeof cookie.path === 'string' && cookie.path ? cookie.path : '/'
  const param = { name: cookie.name, value: cookie.value }
  if (hostPrefix || (hasUrl && !hasDomain)) {
    param.url = hasUrl ? cookie.url : `https://${cookie.domain.replace(/^\./, '')}/`
  } else {
    param.domain = cookie.domain
    param.path = pathValue
  }
  if (cookie.httpOnly === true) param.httpOnly = true
  if (cookie.secure === true || hostPrefix) param.secure = true
  if (typeof cookie.sameSite === 'string' && ['Strict', 'Lax', 'None'].includes(cookie.sameSite)) param.sameSite = cookie.sameSite
  if (typeof cookie.priority === 'string' && ['Low', 'Medium', 'High'].includes(cookie.priority)) param.priority = cookie.priority
  if (typeof cookie.sourceScheme === 'string' && ['Unset', 'NonSecure', 'Secure'].includes(cookie.sourceScheme)) param.sourceScheme = cookie.sourceScheme
  if (cookie.partitionKey !== undefined && cookie.partitionKey !== null) param.partitionKey = cookie.partitionKey
  return param
}

/** Default start and new-tab URL for interactive browser sessions. */
const DEFAULT_START_URL = 'https://www.google.com/'

/** Actions that belong to the viewer's input path, not the agent's tool queue. */
const INPUT_TYPES = new Set(['hover', 'move', 'down', 'up', 'click', 'wheel', 'key', 'text', 'copy', 'cut', 'selectAll', 'undo', 'redo', 'cursor'])

/** Platform tokens a desktop Chrome writes into its user agent. */
const UA_PLATFORM = {
  win32: 'Windows NT 10.0; Win64; x64',
  darwin: 'Macintosh; Intel Mac OS X 10_15_7',
  linux: `X11; Linux ${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}`,
}

/**
 * A desktop Chrome user agent for a real Chrome build.
 *
 * Headless Chrome advertises `HeadlessChrome`, and sites such as Xianyu
 * (goofish.com) and Google Search flag or block that token. Replacing the
 * product token keeps the rest of the identity truthful.
 */
export function desktopUserAgent(product, platform = process.platform) {
  const match = /Chrome\/(\d+)[.\d]*/.exec(String(product ?? ''))
  const major = match?.[1] ?? '120'
  return `Mozilla/5.0 (${UA_PLATFORM[platform] ?? UA_PLATFORM.linux}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
}

/** Deterministic Chromium GREASE brand list matching the given major/full version. */
function chromeBrands(major, fullVersion, primaryBrand = 'Google Chrome') {
  const seed = Number.parseInt(major, 10) || 120
  const chars = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_']
  const greaseVersions = ['8', '99', '24']
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]
  const greaseBrand = `Not${chars[seed % chars.length]}A${chars[(seed + 1) % chars.length]}Brand`
  const greaseVersion = greaseVersions[seed % greaseVersions.length]
  const order = orders[seed % orders.length]
  const short = []
  const full = []
  short[order[0]] = { brand: greaseBrand, version: greaseVersion }
  short[order[1]] = { brand: 'Chromium', version: major }
  short[order[2]] = { brand: primaryBrand, version: major }
  full[order[0]] = { brand: greaseBrand, version: `${greaseVersion}.0.0.0` }
  full[order[1]] = { brand: 'Chromium', version: fullVersion }
  full[order[2]] = { brand: primaryBrand, version: fullVersion }
  return { brands: short, fullVersionList: full }
}

/** Platform fields consistent between `navigator.platform` and Client Hints. */
function uaPlatformInfo(ua, hostPlatform = process.platform, hostArch = osArch()) {
  if (/Windows NT/i.test(ua)) {
    const build = hostPlatform === 'win32' ? Number.parseInt(osRelease().split('.')[2] ?? '0', 10) : 0
    return {
      navigatorPlatform: 'Win32',
      platform: 'Windows',
      platformVersion: build >= 26100 ? '19.0.0' : '15.0.0',
      architecture: 'x86',
      bitness: '64',
    }
  }
  if (/Macintosh|Mac OS X/i.test(ua)) {
    return {
      navigatorPlatform: 'MacIntel',
      platform: 'macOS',
      platformVersion: '14.5.0',
      architecture: hostPlatform === 'darwin' && hostArch === 'x64' ? 'x86' : 'arm',
      bitness: '64',
    }
  }
  // Linux 的 UA 字符串会明确写出 x86_64 / aarch64；宿主架构只用于没有 UA
  // 可参考时生成默认 UA。以 UA 为准，避免 x86 的 UA 配上 arm 的 platform。
  const arm = /aarch64|arm64/i.test(ua)
  return {
    navigatorPlatform: arm ? 'Linux aarch64' : 'Linux x86_64',
    platform: 'Linux',
    // Real Chrome on Linux intentionally leaves platformVersion empty in UA-CH.
    platformVersion: '',
    architecture: arm ? 'arm' : 'x86',
    bitness: '64',
  }
}

/**
 * Convert an HTTP Accept-Language header into the plain comma-separated tag
 * list CDP expects. Passing `;q=0.9` literally leaks `;q=0.9` into
 * `navigator.languages` in Chromium.
 */
export function normalizeAcceptLanguage(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 256) return undefined
  if (!/^[a-zA-Z0-9,;=.\- *]+$/.test(trimmed)) return undefined
  const tags = []
  for (const part of trimmed.split(',')) {
    const tag = part.split(';')[0]?.trim().replace(/_/g, '-')
    if (!tag || tag === '*' || !/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(tag)) continue
    if (!tags.some(existing => existing.toLowerCase() === tag.toLowerCase())) tags.push(tag)
  }
  return tags.length > 0 ? tags.join(',') : undefined
}

/** Extract the primary BCP-47 tag from an Accept-Language value or POSIX locale. */
function primaryLanguageTag(value) {
  const first = String(value ?? '').split(',')[0]?.split(';')[0]?.trim()
  if (!first || first === '*') return undefined
  const normalized = first.replace(/\..*$/, '').replace(/_/g, '-')
  return /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(normalized) ? normalized : undefined
}

/**
 * Build a coherent `Emulation.setUserAgentOverride` payload.
 *
 * Passing only `{ userAgent }` to CDP clears `navigator.userAgentData` to empty
 * brands and platform strings, which anti-bot checks treat as tampering.
 * Returning `null` leaves real headed/virtual Chrome completely native.
 */
export function buildUserAgentOverride(versionInfo = {}, configuredUa = '', options = {}) {
  const custom = typeof configuredUa === 'string' ? configuredUa.trim() : ''
  const acceptLanguage = normalizeAcceptLanguage(options.acceptLanguage) || 'ja-JP,ja,en'
  const hostPlatform = options.platform ?? process.platform
  const productMatch = /(?:Chrome|Edg)\/(\d+(?:\.\d+){0,3})/.exec(String(versionInfo?.product ?? ''))
  const nativeUa = typeof versionInfo?.userAgent === 'string' ? versionInfo.userAgent : ''
  const isHeadless = options.headless === true || /Headless(?:Chrome|Edg)\//i.test(nativeUa)

  const compose = (ua) => {
    const uaMatch = /(?:Chrome|Edg)\/(\d+(?:\.\d+){0,3})/.exec(ua)
    if (!uaMatch) return { userAgent: ua }
    const major = uaMatch[1].split('.')[0]
    const edgeMatch = /Edg\/(\d+(?:\.\d+){0,3})/.exec(ua)
    const primaryBrand = edgeMatch ? 'Microsoft Edge' : 'Google Chrome'
    const fullVersion = productMatch && productMatch[1].split('.')[0] === major
      ? productMatch[1]
      : (edgeMatch && !edgeMatch[1].endsWith('.0.0.0')
        ? edgeMatch[1]
        : (uaMatch[1].includes('.') && !uaMatch[1].endsWith('.0.0.0') ? uaMatch[1] : `${major}.0.0.0`))
    const { brands, fullVersionList } = chromeBrands(major, fullVersion, primaryBrand)
    const os = uaPlatformInfo(ua, hostPlatform)
    return {
      userAgent: ua,
      acceptLanguage,
      platform: os.navigatorPlatform,
      userAgentMetadata: {
        brands,
        fullVersionList,
        fullVersion,
        platform: os.platform,
        platformVersion: os.platformVersion,
        architecture: os.architecture,
        bitness: os.bitness,
        model: '',
        mobile: false,
        wow64: false,
      },
    }
  }

  if (custom) return compose(custom)
  if (!isHeadless && options.forceAcceptLanguage !== true) return null
  const ua = nativeUa
    ? nativeUa.replace(/\bHeadless(Chrome|Edg)\//gi, '$1/')
    : desktopUserAgent(versionInfo?.product, hostPlatform)
  return compose(ua)
}

/** Budget for reconnecting to a browser that is already running. */
const ADOPT_TIMEOUT_MS = 5000

/** Keep fractional DPR. Zoom is the ratio of layout width to displayed width. */
export function viewerScale({ dpr, zoom } = {}, ceiling = 3) {
  const ratio = Number.isFinite(dpr) && dpr > 0 ? dpr : 1
  const fit = Number.isFinite(zoom) && zoom > 0 ? zoom : 1
  return Math.min(ceiling, Math.max(1, Math.round(ratio / fit * 1000) / 1000))
}

/**
 * Read the DevTools endpoint Chrome published inside a profile.
 * @param userDataDir - profile directory.
 * @returns `{ endpoint }` or null when nothing usable is there.
 */
function readActivePort(userDataDir) {
  try {
    const [port, pathname] = readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8').split('\n')
    const number = Number(port)
    const wsPath = String(pathname ?? '').trim()
    if (!Number.isInteger(number) || number <= 0) return null
    if (!wsPath.startsWith('/devtools/browser/')) return null
    return { endpoint: `ws://127.0.0.1:${number}${wsPath}` }
  } catch {
    return null
  }
}

/**
 * PID encoded in Chrome's profile lock (`<host>-<pid>`), or null.
 * @param userDataDir - profile directory.
 */
function singletonPid(userDataDir) {
  for (const name of ['SingletonLock', 'SingletonSocket']) {
    try {
      const target = readlinkSync(path.join(userDataDir, name))
      const pid = Number(target.slice(target.lastIndexOf('-') + 1))
      if (Number.isInteger(pid) && pid > 0) return pid
    } catch { /* try the next one */ }
  }
  return null
}

/** Whether a pid is still alive. */
function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** Virtual key codes for the special keys a tool may press. */
const KEYS = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
}

/** Turn a requested key name into a dispatchable key description. */
function keySpec(name) {
  const lowered = String(name ?? '').trim().toLowerCase()
  if (name === ' ') return KEYS.space
  if (Object.hasOwn(KEYS, lowered)) return KEYS[lowered]
  if (lowered.length === 1) {
    const upper = lowered.toUpperCase()
    const key = String(name).trim()
    const code = /[0-9]/.test(key) ? 'Digit' + key : 'Key' + upper
    return { key, code, vk: upper.charCodeAt(0), text: key }
  }
  return { key: String(name), code: String(name), vk: 0 }
}

/** Resolve the browser executable and the environment it needs. */
export function resolveRuntime(config) {
  const libraryPaths = []
  const env = {}
  const runtimeLibs = [
    path.join(RUNTIME_DIR, 'sysroot/usr/lib/aarch64-linux-gnu'),
    path.join(RUNTIME_DIR, 'sysroot/lib/aarch64-linux-gnu'),
  ].filter((dir) => existsSync(dir))
  libraryPaths.push(...runtimeLibs)
  const fontconfig = path.join(RUNTIME_DIR, 'sysroot/etc/fonts')
  if (existsSync(path.join(fontconfig, 'fonts.conf'))) {
    env.FONTCONFIG_PATH = fontconfig
    env.FONTCONFIG_FILE = path.join(fontconfig, 'fonts.conf')
  }
  const configuredLibs = config.libraryPath
  if (typeof configuredLibs === 'string' && configuredLibs.length > 0) {
    libraryPaths.push(...configuredLibs.split(':').filter(Boolean))
  } else if (Array.isArray(configuredLibs)) {
    libraryPaths.push(...configuredLibs.filter((entry) => typeof entry === 'string' && entry.length > 0))
  }
  if (libraryPaths.length > 0) {
    const previous = process.env.LD_LIBRARY_PATH
    env.LD_LIBRARY_PATH = [...libraryPaths, ...(previous ? [previous] : [])].join(':')
  }

  const candidates = []
  if (config.runtimeReady === true && typeof config.executablePath === 'string' && config.executablePath.length > 0) {
    return { executablePath: config.executablePath, env }
  }
  // 显式配置的路径不存在时直接报错：悄悄换成 PATH 里的另一个 Chrome 会把
  // "我指定的浏览器没装"伪装成"一切正常"，排查时完全看不出来。
  const configured = typeof config.executablePath === 'string' ? config.executablePath.trim() : ''
  if (configured !== '' && !existsSync(configured)) {
    throw new CdpError(`配置的浏览器路径不存在：${configured}`)
  }
  if (typeof config.executablePath === 'string' && config.executablePath.length > 0) candidates.push(config.executablePath)
  for (const name of ['DSH_BROWSER_EXECUTABLE', 'CHROME_PATH', 'CHROMIUM_PATH']) {
    const value = process.env[name]
    if (value) candidates.push(value)
  }
  if (process.platform === 'win32') {
    const bases = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean)
    for (const base of bases) candidates.push(path.join(base, 'Google/Chrome/Application/chrome.exe'))
    // Fall back to Edge (Chromium-based) when Chrome is absent so Windows users
    // do not need to download a separate Chrome for Testing build.
    for (const base of bases) candidates.push(path.join(base, 'Microsoft/Edge/Application/msedge.exe'))
  }
  candidates.push(
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    path.join(RUNTIME_DIR, 'chrome-linux/chrome'),
    path.join(RUNTIME_DIR, 'chrome-headless-shell/chrome-headless-shell'),
    path.join(RUNTIME_DIR, 'chrome-headless-shell-linux64/chrome-headless-shell'),
  )
  const executablePath = candidates.find((candidate) => candidate && existsSync(candidate))
  if (!executablePath) {
    throw new CdpError(
      'no Chromium executable found. Set the plugin config `executablePath`, export DSH_BROWSER_EXECUTABLE, or install Chrome/Chromium at a standard path; the package ships no browser runtime of its own',
    )
  }
  return { executablePath, env }
}

/**
 * Decide whether the Chromium sandbox can stay on.
 *
 * `sandbox: true` always keeps it on, `false` always passes `--no-sandbox`.
 * The default tries the sandbox even in a non-root container. Only a specific
 * sandbox startup failure permits the existing container compatibility path.
 * @param config - normalized plugin config.
 * @param detection - environment seams, for tests.
 * @returns `{ enabled, reason, flag }`.
 */
export function sandboxDecision(config = {}, detection = {}) {
  const uid = detection.uid ?? process.getuid?.()
  const container = detection.container ?? existsSync('/.dockerenv')
  if (config.sandbox === true) return { enabled: true, reason: 'configured', flag: '' }
  if (config.sandbox === false || (Array.isArray(config.arguments) && config.arguments.some(arg => /^--no-sandbox(?:=|$)/.test(arg)))) {
    return { enabled: false, reason: 'configured', flag: '--no-sandbox' }
  }
  if (uid === 0) return { enabled: false, reason: 'root', flag: '--no-sandbox' }
  if (container) return { enabled: true, reason: 'container', flag: '' }
  return { enabled: true, reason: 'auto', flag: '' }
}

export async function launchWithSandbox(launch, options, policy) {
  const start = sandbox => launch({
    ...options, args: sandbox.enabled ? options.args : [sandbox.flag, ...options.args],
  })
  try {
    return { browser: await start(policy), sandbox: policy }
  } catch (error) {
    if (policy.reason !== 'container' || error?.code !== 'sandbox-unavailable') throw error
    const sandbox = { enabled: false, reason: 'container', flag: '--no-sandbox' }
    return { browser: await start(sandbox), sandbox }
  }
}

/** Timestamped screenshot filename. */
function screenshotName(now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `browser-${stamp}-${Math.random().toString(36).slice(2, 7)}.png`
}

/** Read the PNG header so a screenshot reports its real dimensions. */
function pngSize(buffer) {
  if (buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47) return undefined
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

/**
 * CSS-pixel size of the area to rasterize.
 *
 * Chrome rasterizes a clip in one surface, so the device extent has to stay
 * inside the texture limit: at 4x a long page would otherwise fail outright.
 */
function rasterSize(size, scale) {
  return {
    width: Math.min(Math.ceil(size.width), Math.floor(4000 / scale)),
    height: Math.min(Math.ceil(size.height), Math.floor(8000 / scale)),
    scale: 1,
  }
}

/** Clamp the pixel ratio of one capture; 4 is the most Chrome rasterizes cheaply. */
function screenshotScale(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 1) return 1
  return Math.min(4, Math.round(number))
}

/** Human-readable target description for diagnostics. */
function describeTarget(target) {
  if (!target) return 'no target'
  if (target.ref) return `ref ${target.ref}`
  if (target.selector) return `selector ${target.selector}`
  if (target.text) return `text "${target.text}"`
  return 'no target'
}

function userAgentText(value) {
  if (typeof value !== 'string' || !/^[\x20-\x7e]{0,512}$/.test(value)) {
    throw appError('User-Agent 只接受单行可打印的 ASCII 字符，最多 512 个。', 'browser-user-agent')
  }
  return value.trim()
}

function savedUserAgent(file) {
  if (!file || !existsSync(file)) return ''
  try { return userAgentText(JSON.parse(readFileSync(file, 'utf8')).userAgent) }
  catch { return '' }
}

export class BrowserManager {
  #config
  #userAgent
  #client
  #process
  #pages = new Map()
  #active
  #view = new BrowserView()
  #stateListeners = new Set()
  #queue = Promise.resolve()
  #inputTail = Promise.resolve()
  #inputPending = new Set()
  #hoverSeq = 0
  #viewerActivity = 0
  #viewRead
  #viewTargets
  #scrollbarCSS
  #starting
  #runtime
  #launchBrowser
  #connectClient
  #profileDir
  #ownsProfile = false
  #screenshotDir
  #ownsScreenshotDir = false
  #exitCleanup
  #closed = false
  #disposing
  #sessions
  #versionInfo
  #clientAcceptLanguage
  #launchLang
  #mode
  #launchScale
  #sandbox
  #manual
  #leave
  #tabUrls = new Map()
  #tabOrder = []
  #closingTargets = new Map()
  #resumeActive
  #nativeScale
  #lastViewSize
  #recentClosed = []

  /**
   * @param config - the plugin row config, already normalized by the caller.
   * @param runtime - shared automatic Chromium installer.
   * @param dependencies - launch/connect seams, used by the tests.
   */
  constructor(config, runtime, dependencies = {}) {
    this.#config = config
    this.#userAgent = savedUserAgent(config.userAgentFile)
    this.#runtime = runtime
    this.#launchBrowser = dependencies.launch ?? launchChromium
    this.#connectClient = dependencies.connect ?? CdpClient.connect
  }

  /**
   * Run an operation exclusively, so two tool calls never interleave.
   *
   * A supplied signal cancels the call: the plugin closes the DevTools socket,
   * every pending protocol command rejects at once, and the queue moves on. The
   * browser process keeps its profile, so the next call reconnects to it.
   * @param operation - the work to run.
   * @param signal - optional cancellation from the tool executor.
   * @returns the operation's result.
   */
  run(operation, signal) {
    if (this.#closed) return Promise.reject(new CdpError('浏览器组件已关闭'))
    let executing = false
    const guarded = async () => {
      if (signal?.aborted === true) throw new CdpError('操作已取消')
      executing = true
      try { return await operation() } finally { executing = false }
    }
    const result = this.#queue.then(guarded, guarded)
    this.#queue = result.then(
      () => undefined,
      () => undefined,
    )
    if (typeof signal?.addEventListener !== 'function') return result
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        signal.removeEventListener('abort', onAbort)
        try {
          if (executing) this.#client?.close()
        } catch {
          /* the socket is already gone */
        }
        reject(new CdpError('操作已取消'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      result.then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (error) => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        },
      )
    })
  }

  // Single CDP input commands are posted in order on one socket. Chrome can
  // take a full frame to acknowledge a wheel event. Do not hold the next one
  // for that acknowledgement. Resizes and multi-step edits still run alone.
  #queueInput(operation, { stream = false, signal, release = false } = {}) {
    const deadline = Date.now() + 5000
    const dispatch = () => {
      // A posted press still needs its matching release after disconnect.
      if (!release) {
        signal?.throwIfAborted()
        if (Date.now() >= deadline) throw new CdpError('输入已过期，请重试')
      }
      return operation()
    }
    if (stream) {
      const run = this.#inputTail.then(dispatch)
      this.#inputPending.add(run)
      const done = () => this.#inputPending.delete(run)
      run.then(done, done)
      return run
    }
    const ready = this.#inputPending.size ? Promise.allSettled([this.#inputTail, ...this.#inputPending]) : this.#inputTail
    const run = ready.then(dispatch)
    this.#inputTail = run.then(() => undefined, () => undefined)
    return run
  }

  /** Report the actual mode after launch and the planned mode before it. */
  get displayMode() {
    if (this.#mode) return this.#mode
    const executable = this.#runtime?.state?.()?.executablePath ?? this.#config.executablePath
    return displayMode(this.#config, executable, process.platform, { ...process.env, ...this.#config.env })
  }

  get sandbox() {
    return this.#process ? this.#sandbox : sandboxDecision(this.#config)
  }

  get persistentProfile() {
    return Boolean(this.#config.userDataDir)
  }

  get userAgent() { return this.#userAgent }

  #pinnedLanguage() {
    return normalizeAcceptLanguage(flagValue(this.#config, 'accept-lang')) ?? normalizeAcceptLanguage(this.#config.acceptLanguage)
  }

  #effectiveAcceptLanguage() {
    return this.#pinnedLanguage()
      ?? this.#clientAcceptLanguage
      ?? primaryLanguageTag(this.#config.lang)
      ?? primaryLanguageTag(process.env.LANG)
      ?? 'ja-JP,ja,en'
  }

  /** Follow the connecting DSH user's browser Accept-Language unless explicitly pinned. */
  noteClientLanguage(header) {
    if (this.#pinnedLanguage()) return
    const next = normalizeAcceptLanguage(header)
    if (!next || next === this.#clientAcceptLanguage) return
    this.#clientAcceptLanguage = next
    const sessions = this.#sessions
    if (!this.running || !sessions || !this.#versionInfo) return
    const override = this.#currentUserAgentOverride()
    if (override) sessions.setUserAgentOverride(override).catch(() => {})
  }

  #currentUserAgentOverride() {
    const configured = this.#userAgent || this.#config.userAgent?.trim() || ''
    const acceptLanguage = this.#effectiveAcceptLanguage()
    const clientPrimary = primaryLanguageTag(acceptLanguage)?.toLowerCase()
    const launchPrimary = this.#launchLang?.toLowerCase()
    const langDiffers = Boolean(clientPrimary && launchPrimary && clientPrimary !== launchPrimary)
    return buildUserAgentOverride(this.#versionInfo, configured, {
      headless: this.#mode === 'headless',
      acceptLanguage,
      forceAcceptLanguage: !this.#config.userAgent?.trim() && !this.#userAgent &&
        Boolean(this.#clientAcceptLanguage) && langDiffers,
    })
  }

  /** A panel preference overrides the row. Clearing it restores the row or Chrome's default. */
  setUserAgent(value) {
    return this.run(async () => {
      const next = userAgentText(value)
      const previous = this.#userAgent
      const { userAgent: fallback = '', userAgentFile } = this.#config
      const sessions = this.#sessions
      const build = (ua) => {
        const effective = ua || fallback
        const acceptLanguage = this.#effectiveAcceptLanguage()
        const clientPrimary = primaryLanguageTag(acceptLanguage)?.toLowerCase()
        const launchPrimary = this.#launchLang?.toLowerCase()
        const langDiffers = Boolean(clientPrimary && launchPrimary && clientPrimary !== launchPrimary)
        return buildUserAgentOverride(this.#versionInfo, effective, {
          headless: this.#mode === 'headless',
          acceptLanguage,
          forceAcceptLanguage: !effective && Boolean(this.#clientAcceptLanguage) && langDiffers,
        })
      }
      try {
        await sessions?.setUserAgentOverride(build(next))
        if (userAgentFile) saveFiles([[userAgentFile, next ? JSON.stringify({ userAgent: next }) + '\n' : null]])
        this.#userAgent = next
      } catch (error) {
        await sessions?.setUserAgentOverride(build(previous)).catch(() => {})
        throw error
      }
    })
  }

  /** Whether a browser process is currently running. */
  get running() {
    return this.#process !== undefined && this.#client?.open === true
  }

  /** Whether this manager still owns or tracks a browser process handle (even if its CDP socket dropped). */
  get hasProcess() {
    return this.#process !== undefined
  }

  /** Subscribe to lifecycle changes (start, stop, handoff, resume) so live viewers wake immediately. */
  onStateChange(listener) {
    this.#stateListeners.add(listener)
    return () => this.#stateListeners.delete(listener)
  }

  #notifyState() {
    for (const listener of [...this.#stateListeners]) {
      try { listener() } catch { /* listener errors must not break browser state transitions */ }
    }
  }

  /**
   * Profile directory for this manager.
   *
   * Without a configured path the directory is created by `mkdtemp`: the name
   * is unpredictable and the mode is 0700, so cookies and login state are not
   * world-readable, and dispose can delete exactly what it created.
   * @returns the absolute profile path.
   */
  #profile() {
    if (this.#profileDir !== undefined) return this.#profileDir
    const configured = this.#config.userDataDir
    if (typeof configured === 'string' && configured.length > 0) {
      this.#profileDir = configured
      return configured
    }
    const directory = mkdtempSync(path.join(tmpdir(), 'dsh-browser-profile-'))
    chmodSync(directory, 0o700)
    this.#profileDir = directory
    this.#ownsProfile = true
    this.#registerExitCleanup()
    return directory
  }

  /** Directory for screenshots, created private when the config names none. */
  #screenshots() {
    if (this.#screenshotDir !== undefined) return this.#screenshotDir
    const configured = this.#config.screenshotDir
    if (typeof configured === 'string' && configured.length > 0) {
      this.#screenshotDir = configured
      return configured
    }
    const directory = mkdtempSync(path.join(tmpdir(), 'dsh-browser-shots-'))
    chmodSync(directory, 0o700)
    this.#screenshotDir = directory
    this.#ownsScreenshotDir = true
    this.#registerExitCleanup()
    return directory
  }

  /** Stop a live child and remove temporary directories if the host exits without disposing. */
  #registerExitCleanup() {
    if (this.#exitCleanup !== undefined) return
    const cleanup = () => {
      this.#terminateSpawnedProcess()
      this.#removeTemporaryDirectories()
    }
    process.once('exit', cleanup)
    this.#exitCleanup = () => process.off('exit', cleanup)
  }

  #terminateSpawnedProcess() {
    const handle = this.#process
    const child = handle?.process
    if (!handle || handle.adopted || !child?.pid || child.exitCode !== null || child.signalCode !== null) return
    try {
      if (this.#mode === 'virtual') process.kill(-child.pid, 'SIGTERM')
      else child.kill('SIGTERM')
    } catch { /* the process already exited */ }
  }

  #removeTemporary(directory) {
    if (directory === undefined) return
    // Windows may keep a file open briefly after the browser exits. Do not let
    // an exit handler or cleanup error mask a more useful launch diagnostic.
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }) }
    catch (error) { process.emitWarning(`Could not remove temporary Chromium files: ${error.message}`) }
  }

  #removeTemporaryDirectories() {
    if (this.#ownsProfile) this.#removeTemporary(this.#profileDir)
    if (this.#ownsScreenshotDir) this.#removeTemporary(this.#screenshotDir)
  }

  /** Forget the temporary profile so a failed launch leaves nothing behind. */
  #discardProfile() {
    if (!this.#ownsProfile) return
    this.#removeTemporary(this.#profileDir)
    this.#profileDir = undefined
    this.#ownsProfile = false
    if (!this.#process && !this.#ownsScreenshotDir) {
      this.#exitCleanup?.()
      this.#exitCleanup = undefined
    }
  }

  #clearTemporaryDirectories() {
    this.#removeTemporaryDirectories()
    this.#profileDir = undefined
    this.#ownsProfile = false
    this.#screenshotDir = undefined
    this.#ownsScreenshotDir = false
    this.#exitCleanup?.()
    this.#exitCleanup = undefined
  }

  /** Start the browser on first use and return the shared connection. */
  async #connect() {
    if (this.#closed) throw new CdpError('浏览器组件已关闭')
    if (this.#starting) return this.#starting
    if (this.running) return this.#client
    this.#starting = this.#launch()
    try {
      return await this.#starting
    } finally {
      this.#starting = undefined
    }
  }

  /** Launch once, discarding a temporary profile when anything fails. */
  async #launch() {
    try {
      return await this.#start()
    } catch (error) {
      this.#discardProfile()
      throw error
    }
  }

  async #start() {
    const config = this.#config
    const userDataDir = this.#profile()
    // Page sessions belong to the socket that created them; a relaunch must
    // never hand an old sessionId to the new connection.
    this.#pages.clear()
    this.#viewTargets = undefined
    this.#activate(undefined)
    // If the control socket closed (e.g. a cancelled tool call) while the
    // browser process stayed alive, reconnect to it before launching another.
    if (this.#process !== undefined) {
      const targetEndpoint = this.#process.endpoint
      if (targetEndpoint) {
        try {
          const client = await this.#connectClient(targetEndpoint, ADOPT_TIMEOUT_MS)
          this.#client = client
          await this.#track(client)
          this.#notifyState()
          return client
        } catch {
          // Process exited or became unreachable; clear stale state and relaunch.
        }
      }
      this.#process = undefined
      this.#mode = undefined
      this.#launchScale = undefined
      this.#tabUrls.clear()
      this.#tabOrder = []
      this.#closingTargets.clear()
      this.#nativeScale = this.#lastViewSize = this.#resumeActive = undefined
    }
    // A browser started earlier can outlive its DevTools socket. Reconnecting to
    // it keeps the profile and its tabs; spawning a second one on the same
    // profile would abort on Chrome's ProcessSingleton lock instead.
    const adopted = await this.#adopt(userDataDir)
    if (adopted !== null) {
      // A live profile already owns the current session, including any logout.
      if (this.persistentProfile) this.#discardCookieSnapshot(userDataDir)
      this.#mode = this.displayMode
      this.#sandbox = { reason: 'adopted' }
      this.#process = adopted.process
      this.#client = adopted.client
      await this.#track(adopted.client)
      this.#notifyState()
      return adopted.client
    }
    await this.#reapStale(userDataDir)
    let runtime
    try {
      runtime = resolveRuntime(config)
    } catch (error) {
      if (!this.#runtime) throw error
      const executablePath = await this.#runtime.ensureReady()
      runtime = resolveRuntime({ ...config, executablePath, runtimeReady: true })
    }
    const { executablePath, env } = runtime
    // Libraries and fonts unpacked into DSH_HOME take precedence over the
    // bundled sysroot, and never replace a value the host already set.
    let runtimeEnv = {}
    try {
      runtimeEnv = (await this.#runtime?.environment?.()) ?? {}
    } catch { /* fall back to the host's own libraries */ }
    if (typeof runtimeEnv.LD_LIBRARY_PATH === 'string') {
      env.LD_LIBRARY_PATH = [runtimeEnv.LD_LIBRARY_PATH, env.LD_LIBRARY_PATH].filter(Boolean).join(':')
    }
    if (typeof runtimeEnv.FONTCONFIG_FILE === 'string' && env.FONTCONFIG_FILE === undefined) {
      env.FONTCONFIG_FILE = runtimeEnv.FONTCONFIG_FILE
    }
    if (config.env && typeof config.env === 'object') {
      for (const [key, value] of Object.entries(config.env)) {
        if (typeof value === 'string') env[key] = value
      }
    }
    try { mkdirSync(userDataDir, { recursive: true, mode: 0o700 }) } catch { /* the browser reports a real failure */ }
    // Chrome's crash handler needs a writable HOME of its own; inheriting the
    // operator's home is both fragile and unnecessary.
    if (typeof config.homeDir === 'string' && config.homeDir.length > 0) {
      try {
        mkdirSync(config.homeDir, { recursive: true })
        env.HOME = config.homeDir
        env.XDG_CONFIG_HOME = path.join(config.homeDir, '.config')
        env.XDG_CACHE_HOME = path.join(config.homeDir, '.cache')
      } catch { /* keep the inherited HOME */ }
    }
    if (process.getuid?.() === 0 && config.sandbox === true) {
      throw new CdpError('Chromium sandbox cannot start as root; run as an unprivileged user or set browser sandbox false to accept the risk')
    }
    const extra = Array.isArray(config.arguments)
      ? config.arguments.filter(arg => typeof arg === 'string' && !/^--no-sandbox(?:=|$)/.test(arg)) : []
    const mode = displayMode(config, executablePath, process.platform, { ...process.env, ...env })
    const headed = mode !== 'headless'
    const startMinimized = headed && process.platform === 'win32'
    const hasScaleFlag = extra.some(arg => /^--force-device-scale-factor(?:=|$)/.test(arg))
    // Match native scale to viewScale in headless/virtual Chrome: setting CDP
    // deviceScaleFactor above the host scale shrinks cross-origin iframe
    // viewports in Chromium (frameSize * nativeScale / dsf) and drops clicks.
    const launchScale = mode !== 'headed' && !hasScaleFlag
      ? Math.min(3, Math.max(1, Math.round(config.viewScale ?? 2)))
      : undefined
    // 界面语言、navigator.languages 与 HTTP Accept-Language 必须同源。`--lang`
    // 只改界面语言，Chromium 不会据此改 navigator.languages，所以要显式传
    // `--accept-lang`；取同一份语言列表的主标签，避免两处各说各话。
    const acceptLanguage = this.#effectiveAcceptLanguage()
    const lang = primaryLanguageTag(acceptLanguage)
      ?? primaryLanguageTag(config.lang)
      ?? primaryLanguageTag(process.env.LANG)
      ?? 'ja-JP'
    this.#launchLang = lang
    const args = [
      !headed && !extra.some(arg => /^--headless(?:=|$)/.test(arg)) && '--headless=new',
      launchScale !== undefined && `--force-device-scale-factor=${launchScale}`,
      !headed && '--disable-gpu',
      // Chrome 140+ 默认禁用软件 WebGL，虚拟显示下的 Mesa llvmpipe 也在 GPU
      // 黑名单里。行为检测读到空 WebGL 比软件渲染更显眼，所以无头与虚拟显示
      // 自动放行；虚拟显示仍用软件合成，避免滚动被 CPU OpenGL 拖慢。
      (mode === 'headless' || mode === 'virtual') &&
        !extra.some(arg => /^--enable-unsafe-swiftshader(?:=|$)/.test(arg)) && '--enable-unsafe-swiftshader',
      mode === 'virtual' &&
        !extra.some(arg => /^--ignore-gpu-blocklist(?:=|$)/.test(arg)) && '--ignore-gpu-blocklist',
      startMinimized && '--no-startup-window',
      // Reading a static GPU surface on Windows can stall for over a second.
      // On virtual Linux displays avoid CPU OpenGL compositing stalls.
      headed && (process.platform === 'win32' || mode === 'virtual') &&
        config.gpuCompositing !== true && '--disable-gpu-compositing',
      process.platform === 'win32' && '--enable-features=FluentOverlayScrollbar,OverlayScrollbar',
      process.platform === 'linux' && !extra.some(arg => /^--password-store(?:=|$)/.test(arg)) && '--password-store=basic',
      !extra.some(arg => /^--accept-lang(?:=|$)/.test(arg)) && `--accept-lang=${acceptLanguage}`,
      !extra.some(arg => /^--lang(?:=|$)/.test(arg)) && `--lang=${lang}`,
      '--disable-dev-shm-usage',
      '--mute-audio',
      '--no-first-run',
      '--no-default-browser-check',
      // Keep navigator.webdriver false so sites do not immediately reject or
      // repeatedly challenge normal browsing sessions.
      '--disable-blink-features=AutomationControlled',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--remote-debugging-port=0',
      `--window-size=${config.viewportWidth},${config.viewportHeight}`,
      `--user-data-dir=${userDataDir}`,
      ...extra,
      '--force-webrtc-ip-handling-policy',
      '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      'about:blank',
    ].filter(Boolean)
    const { browser: launched, sandbox } = await launchWithSandbox(this.#launchBrowser, {
      executablePath, args, env, headed, virtual: mode === 'virtual', virtualScale: explicitScale(config) ?? launchScale ?? 1, timeoutMs: config.startTimeoutMs,
      readEndpoint: () => readActivePort(userDataDir)?.endpoint,
    }, sandboxDecision(config))
    let client
    try {
      client = await this.#connectClient(launched.endpoint, config.startTimeoutMs)
    } catch (error) {
      // The process started but no usable connection exists: stop it now,
      // otherwise the orphan keeps holding the profile and its memory.
      await launched.stop().catch(() => undefined)
      throw error
    }
    this.#process = launched
    this.#sandbox = sandbox
    this.#client = client
    this.#mode = mode
    this.#launchScale = launchScale
    this.#nativeScale = undefined
    this.#registerExitCleanup()
    if (this.persistentProfile) await this.#restoreSessionCookies(client, userDataDir)
    await this.#track(client)
    if (startMinimized) {
      // Create a real window without briefly redirecting the user's keyboard
      // to Chrome. Older builds can still supply their own initial page.
      try {
        const { targetInfos } = await client.send('Target.getTargets')
        if (!targetInfos.some(info => info.type === 'page')) {
          await client.send('Target.createTarget', {
            url: 'about:blank', newWindow: true, windowState: 'minimized', background: true, focus: false,
            width: config.viewportWidth, height: config.viewportHeight,
          })
        }
      } catch (error) {
        await this.#stop()
        throw error
      }
    }
    this.#notifyState()
    return client
  }

  /** Follow the target bookkeeping events of one connection. */
  async #track(client) {
    this.#versionInfo = await client.send('Browser.getVersion', {}, undefined, 5000).catch(() => ({}))
    this.#sessions = new PageSessions(client, {
      userAgentOverride: this.#currentUserAgentOverride(),
      blockWebRtcApi: this.#config.blockWebRtcApi === true,
    })
    client.onEvent((method, params, sessionId) => {
      if (this.#client !== client) return
      this.#sessions.event(method, params)
      if (method.startsWith('Target.') || method === 'Page.frameNavigated' || method === 'Page.navigatedWithinDocument') {
        this.#viewTargets = undefined
      }
      if (method === 'Page.frameNavigated' && !params.frame.parentId) {
        for (const page of this.#pages.values()) {
          if (page.sessionId !== sessionId) continue
          page.frameId = params.frame.id
          page.scrollbarCSS = page.scrollbarTask = undefined
          page.scrollbarRetryAt = 0
          if (typeof params.frame.url === 'string' && params.frame.url) {
            this.#tabUrls.set(page.targetId, params.frame.url)
          }
        }
      }
      if (method === 'Page.screencastFrame') {
        for (const page of this.#pages.values()) {
          if (page.sessionId === sessionId && page.waking) {
            page.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {})
            break
          }
        }
      }
      // The desktop window owns its dialogs during handoff. In the sidebar,
      // only a current viewer may consent to losing unsaved changes.
      if (method === 'Page.javascriptDialogOpening' && !this.#manual) {
        const page = this.#pages.get(this.#active)
        if (params.type === 'beforeunload' && page && page.sessionId === sessionId && !this.#closed &&
            this.#view.accepts(page, this.#view.version)) {
          this.#finishLeave()
          const timer = setTimeout(() => this.#finishLeave(false).catch(() => {}), 10000)
          timer.unref()
          this.#leave = { id: randomUUID(), page, timer }
        } else {
          client.send('Page.handleJavaScriptDialog', { accept: false }, sessionId, 3000).catch(() => {})
        }
        this.#view.touch()
      }
      if (method === 'Page.javascriptDialogClosed' && this.#leave?.page.sessionId === sessionId) this.#finishLeave()
      this.#view.event(method, params, sessionId)
      const page = this.#pages.get(this.#active)
      if (page && page.sessionId === sessionId && ((method === 'Page.frameNavigated' && !params.frame.parentId) ||
          method === 'Page.navigatedWithinDocument')) this.#readHistory(page)
      if (method === 'Target.targetCreated' && params.targetInfo?.type === 'page') {
        const { targetId, openerId, url } = params.targetInfo
        if (typeof url === 'string' && url) this.#tabUrls.set(targetId, url)
        if (!this.#tabOrder.includes(targetId)) {
          const openerIndex = openerId ? this.#tabOrder.indexOf(openerId) : -1
          if (openerIndex >= 0) this.#tabOrder.splice(openerIndex + 1, 0, targetId)
          else this.#tabOrder.push(targetId)
        }
        this.#view.touch()
        // Popups and target=_blank links restore a hidden/minimized Chrome window on Windows.
        if (this.#mode === 'headed' && !this.#manual) this.#park(targetId)
        if (page && openerId === page.targetId && !this.#manual) {
          if (page.gesture) page.gesture.popup ??= targetId
          else if (this.#view.accepts(page, this.#view.version) && !(Date.now() < page.backgroundUntil)) {
            this.run(() => this.#followPopup(page, targetId)).catch(() => { /* the popup may already have closed */ })
          }
        }
      }
      if (method === 'Target.targetInfoChanged') {
        if (params.targetInfo?.type === 'page' && typeof params.targetInfo.url === 'string' && params.targetInfo.url) {
          this.#tabUrls.set(params.targetInfo.targetId, params.targetInfo.url)
        }
        this.#view.touch()
      }
      if (method === 'Target.detachedFromTarget') {
        client.failSession?.(params.sessionId, '目标已分离')
        for (const [id, page] of this.#pages) {
          if (page.sessionId !== params.sessionId) continue
          this.#pages.delete(id)
          if (id === this.#active) this.#activate(undefined)
        }
      }
      if (method === 'Target.targetDestroyed' && params.targetId) {
        const destroyed = this.#pages.get(params.targetId)
        if (destroyed) client.failSession?.(destroyed.sessionId, '标签页已关闭')
        const lastUrl = this.#tabUrls.get(params.targetId)
        this.#tabUrls.delete(params.targetId)
        this.#closingTargets.delete(params.targetId)
        const orderIndex = this.#tabOrder.indexOf(params.targetId)
        const neighbor = orderIndex >= 0 ? (this.#tabOrder[orderIndex + 1] ?? this.#tabOrder[orderIndex - 1]) : undefined
        this.#tabOrder = this.#tabOrder.filter(id => id !== params.targetId)
        if (this.#manual && typeof lastUrl === 'string') {
          const now = Date.now()
          this.#recentClosed = this.#recentClosed.filter(entry => now - entry.at < 5000)
          this.#recentClosed.push({ url: lastUrl, at: now })
        }
        this.#pages.delete(params.targetId)
        if (this.#active === params.targetId) {
          if (neighbor && this.#pages.has(neighbor)) {
            this.#activate(neighbor)
          } else {
            this.#activate(undefined)
            if (neighbor && !this.#manual && !this.#closed) {
              this.run(async () => {
                if (this.#client !== client || this.#active !== undefined || !this.#tabOrder.includes(neighbor)) return
                await this.#attach(neighbor).catch(() => {})
                if (this.#pages.has(neighbor)) {
                  this.#activate(neighbor)
                  this.#notifyState()
                }
              }).catch(() => {})
            }
          }
        }
        if (this.#mode !== 'headless' && !this.#pages.size) {
          this.run(() => this.#closeEmptyWindow(client)).catch(() => { /* Chrome may have exited */ })
        }
      }
    })
    // Page-created tabs otherwise look like ignored clicks until a full poll.
    client.send('Target.setDiscoverTargets', { discover: true, filter: [{ type: 'page' }] }).catch(() => {})
    // 连接断开后 manager 必须忘掉旧 client、进程和 page session，否则下一次
    // 调用会把失效的 sessionId 交给一个已经关闭的 socket，工具永久失败。
    client.onClose(() => this.#drop(client))
    try {
      await this.#sessions.start()
    } catch (error) {
      await this.#stop()
      throw error
    }
  }

  // Windows can keep a no-startup-window process alive with zero windows.
  // When the user closes the standalone window during handoff, reopen its tabs
  // in a hidden window and automatically return control to the sidebar.
  async #closeEmptyWindow(client) {
    if (this.#client !== client || this.#pages.size) return
    const { targetInfos } = await client.send('Target.getTargets')
    if (this.#client !== client || this.#pages.size || targetInfos.some(info => info.type === 'page')) return
    if (this.#manual && !this.#closed) {
      const latestAt = this.#recentClosed.at(-1)?.at ?? 0
      const urls = this.#recentClosed
        .filter(entry => latestAt - entry.at < 2000)
        .map(entry => entry.url)
        .filter(url => url && blockedNavigationReason(url, this.#config) === null)
      this.#recentClosed = []
      const restore = urls.length > 0 ? urls : [this.#startUrl() ?? 'about:blank']
      this.#manual = undefined
      this.#viewTargets = undefined
      this.#view.reset()
      try {
        const first = await client.send('Target.createTarget', {
          url: restore[0], newWindow: true, windowState: 'minimized', background: true, focus: false,
          width: this.#config.viewportWidth, height: this.#config.viewportHeight,
        })
        await this.#park(first.targetId, true)
        for (const url of restore.slice(1)) {
          await client.send('Target.createTarget', { url, background: true, focus: false }).catch(() => {})
        }
        await this.#attach(first.targetId)
        this.#activate(first.targetId)
      } finally {
        this.#notifyState()
      }
      return
    }
    this.#recentClosed = []
    this.#manual = undefined
    this.#view.reset()
    if (!this.#process?.adopted) await client.send('Browser.close')
  }

  /** Forget one dead connection without losing a still-alive browser process handle. */
  #drop(client) {
    if (this.#client !== client) return
    this.#finishLeave()
    this.#client = undefined
    this.#sessions = this.#versionInfo = this.#manual = undefined
    const pid = this.#process?.process?.pid
    const alive = this.#process !== undefined && (!pid || isAlive(pid))
    if (alive) {
      if (this.#active !== undefined) this.#resumeActive = this.#active
    } else {
      this.#process = undefined
      this.#mode = undefined
      this.#launchScale = undefined
      this.#tabUrls.clear()
      this.#tabOrder = []
      this.#closingTargets.clear()
      this.#nativeScale = this.#lastViewSize = this.#resumeActive = undefined
    }
    this.#recentClosed = []
    this.#pages.clear()
    this.#activate(undefined)
    this.#notifyState()
  }

  /**
   * Reconnect to the browser that still owns this profile.
   * @param userDataDir - profile directory of this manager.
   * @returns the adopted handle and connection, or null when nothing answers.
   */
  async #adopt(userDataDir) {
    const published = readActivePort(userDataDir)
    if (published === null) return null
    let client
    try {
      client = await CdpClient.connect(published.endpoint, ADOPT_TIMEOUT_MS)
    } catch {
      return null
    }
    const pid = singletonPid(userDataDir)
    return {
      client,
      process: {
        endpoint: published.endpoint,
        adopted: true,
        stop: () => this.#killOwned(pid, userDataDir),
      },
    }
  }

  /**
   * Clear a browser that still holds the profile but no longer answers.
   * Inside a container, a recreated container gets a new hostname, leaving a
   * dead SingletonLock behind on the persistent volume that blocks startup.
   * @param userDataDir - profile directory about to be reused.
   */
  async #reapStale(userDataDir) {
    const pid = singletonPid(userDataDir)
    await this.#killOwned(pid, userDataDir)
    if (!existsSync('/.dockerenv')) return
    let target = ''
    try { target = readlinkSync(path.join(userDataDir, 'SingletonLock')) } catch { return }
    const sep = target.lastIndexOf('-')
    if (sep <= 0) return
    const lockHost = target.slice(0, sep)
    const lockPid = Number(target.slice(sep + 1))
    if (lockHost !== osHostname() || (Number.isInteger(lockPid) && lockPid > 0 && !isAlive(lockPid))) {
      for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
        try { rmSync(path.join(userDataDir, name), { force: true }) } catch { /* ignore */ }
      }
    }
  }

  /**
   * Stop the process recorded for this profile, and only if the profile flag
   * proves it is ours: a recycled pid must never be killed by mistake.
   * @param pid - candidate process.
   * @param userDataDir - profile directory it has to be running with.
   * @returns whether a process was stopped.
   */
  async #killOwned(pid, userDataDir) {
    if (pid === null || pid === process.pid) return false
    let cmdline = ''
    try {
      cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    } catch {
      return false
    }
    if (!cmdline.split('\0').includes(`--user-data-dir=${userDataDir}`)) return false
    try { process.kill(pid, 'SIGTERM') } catch { return false }
    for (let i = 0; i < 30 && isAlive(pid); i++) await sleep(100)
    if (isAlive(pid)) {
      try { process.kill(pid, 'SIGKILL') } catch { /* it exited on its own */ }
    }
    return true
  }

  /** Attach to a page target and configure its viewport. */
  async #attach(targetId) {
    const client = await this.#connect()
    const sessionId = await this.#sessions.attach(targetId)
    if (client !== this.#client) throw new CdpError('浏览器连接已断开')
    if (this.#pages.has(targetId)) return this.#pages.get(targetId)
    const page = {
      targetId,
      sessionId,
      scale: 1,
      nativeScale: 1,
      surfaceScale: 1,
      send: (method, params = {}, timeoutMs) => {
        // CDP mouse positions target the compositor. DOM hit tests, layout and
        // wheel deltas remain in CSS pixels, including for agent-initiated clicks.
        if (method === 'Input.dispatchMouseEvent' && page.surfaceScale !== 1) {
          const scale = page.surfaceScale
          params = { ...params, x: params.x * scale, y: params.y * scale }
        }
        if (timeoutMs === undefined && method.startsWith('Input.')) timeoutMs = 3000
        return client.send(method, params, sessionId, timeoutMs)
      },
    }
    this.#pages.set(targetId, page)
    const headed = this.displayMode !== 'headless'
    if (!this.#manual) {
      if (this.#nativeScale !== undefined) page.nativeScale = this.#nativeScale
      else if (this.#launchScale !== undefined && !headed) page.nativeScale = this.#nativeScale = this.#launchScale
      else await this.#measureWindow(page)
    }
    // A private server display stays visible to Chrome. Only a physical
    // desktop needs parking to avoid interrupting its user.
    if (this.displayMode === 'headed' && !this.#manual) await this.#park(targetId)
    if (!this.#manual) {
      const targetSize = this.#lastViewSize?.size ?? this.#config
      const targetScale = this.#lastViewSize
        ? this.#lastViewSize.scale
        : (this.#mode !== 'headed' ? page.nativeScale : 1)
      await this.#deviceScale(page, targetScale, targetSize).catch(() => undefined)
      if (this.#lastViewSize) {
        page.viewport = this.#lastViewSize.desktop ? undefined : this.#lastViewSize.size
        page.scale = targetScale
      } else if (this.#mode !== 'headed' && Number.isFinite(targetScale) && targetScale > 0) {
        page.scale = targetScale
      }
    }
    this.#readHistory(page)
    return page
  }

  async #measureWindow(page) {
    // Read the host's real display density only while viewport emulation is off.
    const ratio = await this.evaluateIn(page, 'window.devicePixelRatio', 3000).catch(() => undefined)
    page.nativeScale = Number.isFinite(ratio) && ratio >= 0.5 && ratio <= 5 ? ratio : explicitScale(this.#config) ?? this.#launchScale ?? 1
    this.#nativeScale = page.nativeScale
  }

  /** Refresh navigation affordances on document/history changes, not per frame. */
  #readHistory(page) {
    page.send('Page.getNavigationHistory').then(({ currentIndex, entries }) => {
      if (!entries) return
      page.canBack = currentIndex > 0
      page.canForward = currentIndex < entries.length - 1
      if (page.targetId === this.#active) this.#view.touch()
    }).catch(() => {})
  }

  /**
   * The layout, screenshot pixel ratio and compositor surface are independent.
   * Chrome normally casts the unscaled layout even with a HiDPI emulation.
   * Give the surface real pixels while preserving the page's logical size.
   * A temporary tool screenshot changes only the raster ratio.
   */
  async #deviceScale(page, factor, resize) {
    if (page.still) await page.still
    const size = resize ?? page.viewport ?? this.#config
    const width = size.viewportWidth
    const height = size.viewportHeight
    const metrics = {
      width, height, deviceScaleFactor: factor, mobile: false,
      // Headless Chrome defaults screen.* to 800x600 even when the viewport is
      // 1280x900; report a realistic desktop screen size there.
      ...(this.#mode === 'headless'
        ? { screenWidth: Math.max(width, 1920), screenHeight: Math.max(height, 1080) }
        : {}),
    }
    // Visible size and dispatched pointer positions are in host DIPs. The
    // compositor already multiplies them by the native monitor's density.
    const scale = resize ? factor / page.nativeScale : page.surfaceScale
    if (scale === 1 || page.legacySurface) {
      await page.send('Emulation.setDeviceMetricsOverride', metrics, 8000)
      if (resize) page.surface = castSurface(width, height, factor, page.nativeScale)
      page.surfaceScale = 1
      return
    }
    await page.send('Emulation.setDeviceMetricsOverride', { ...metrics, scale, dontSetVisibleSize: true }, 8000)
    if (!resize) return
    try {
      await page.send('Emulation.setVisibleSize', {
        width: Math.round(width * scale), height: Math.round(height * scale),
      }, 8000)
      page.surfaceScale = scale
    } catch {
      // Older runtimes may lack a separate visible surface. Keep pointer
      // coordinates correct and let BrowserView use native-resolution stills.
      await page.send('Emulation.setDeviceMetricsOverride', metrics, 8000)
      page.legacySurface = true
      page.surfaceScale = 1
    }
    page.surface = castSurface(width, height, factor, page.nativeScale)
  }

  /** The page tool calls act on, created on demand. */
  async #currentPage() {
    // Reconnect first: an active page left over from a dead socket must not be
    // returned before the manager notices that the connection is gone.
    const client = await this.#connect()
    if (this.#active !== undefined && this.#pages.has(this.#active)) return this.#pages.get(this.#active)
    const { targetInfos } = await client.send('Target.getTargets')
    const pages = this.#orderPages(targetInfos)
    if (this.#resumeActive !== undefined) {
      const resumeId = this.#resumeActive
      this.#resumeActive = undefined
      const match = pages.find((info) => info.targetId === resumeId)
      if (match) {
        const page = await this.#attach(match.targetId)
        this.#activate(match.targetId)
        return page
      }
    }
    for (const info of pages) {
      if (this.#pages.has(info.targetId)) {
        this.#activate(info.targetId)
        return this.#pages.get(info.targetId)
      }
    }
    const existing = pages[0]
    if (!existing) return this.#newTab()
    const page = await this.#attach(existing.targetId)
    this.#activate(existing.targetId)
    return page
  }

  /** Navigate the active page (or a new tab) and wait for the load to settle. */
  async open(url, options = {}) {
    const value = String(url ?? '').trim()
    if (value.length === 0) throw new CdpError('url is required')
    let parsed
    try {
      parsed = new URL(value)
    } catch {
      parsed = new URL(value.includes('://') ? value : `https://${value}`)
    }
    const refused = blockedNavigationReason(parsed, { allowLocalUrls: this.#config.allowLocalUrls === true })
    if (refused !== null) throw new CdpError(refused)
    const page = options.page ?? (options.newTab === true ? await this.#newTab() : await this.#currentPage())
    if (options.page && this.#activePage() !== page) throw appError('Tab changed', 'browser-stale', null, 409)
    return this.#navigate(page, parsed.href, options.interactive)
  }

  async #newTab(url = 'about:blank') {
    const client = await this.#connect()
    const options = { url }
    if (this.displayMode === 'headed') {
      options.focus = false
      options.background = true
    }
    const { targetId } = await client.send('Target.createTarget', options)
    const page = await this.#attach(targetId)
    this.#activate(targetId)
    return page
  }

  /** Resolved start/new-tab URL for interactive viewer actions; undefined keeps about:blank. */
  #startUrl() {
    const raw = this.#config.startUrl === undefined ? DEFAULT_START_URL : String(this.#config.startUrl ?? '').trim()
    if (!raw || raw === 'about:blank') return undefined
    let parsed
    try {
      parsed = new URL(raw)
    } catch {
      try {
        parsed = new URL(raw.includes('://') ? raw : `https://${raw}`)
      } catch {
        return undefined
      }
    }
    if (blockedNavigationReason(parsed, { allowLocalUrls: this.#config.allowLocalUrls === true }) !== null) return undefined
    return parsed.href
  }

  /** Navigate a freshly opened blank tab to the start page without blocking startup on network latency. */
  async #openStartPage(page) {
    const url = this.#startUrl()
    if (!url) return
    const client = this.#client
    if (!client) return
    const { targetInfo } = await client.send('Target.getTargetInfo', { targetId: page.targetId }).catch(() => ({}))
    if (this.#client !== client || this.#closed) return
    if (targetInfo?.url && targetInfo.url !== 'about:blank') return
    page.send('Page.navigate', { url }).then((result) => {
      if (result?.errorText || this.#pages.get(page.targetId) !== page) return
      return this.#checkLanding(page)
    }).catch(() => {})
  }

  async #navigate(page, url, interactive = false) {
    const cancelled = page.cancelledLeave
    const navigation = interactive ? page.send('Page.navigate', { url }, 15000) : page.send('Page.navigate', { url })
    const loaded = !interactive && (await this.#connect()).once(
      'Page.loadEventFired',
      (_params, sessionId) => sessionId === page.sessionId,
      this.#config.navigationTimeoutMs,
    ).catch(() => undefined)
    const result = await navigation
    if (interactive && cancelled !== page.cancelledLeave && result.errorText === 'net::ERR_ABORTED') return
    if (result.errorText) throw new CdpError(`navigation failed: ${result.errorText}`)
    if (!interactive) {
      await loaded
      await this.#settle(page)
    }
    await this.#checkLanding(page, interactive)
    if (!interactive) return this.summary(page, 600)
  }

  async #checkLanding(page, interactive = false) {
    // A redirect can land on loopback or a private address that the requested
    // URL never showed; the landing address needs the same policy check.
    let landed
    try {
      landed = await this.evaluateIn(page, 'location.href', interactive ? 5000 : undefined)
    } catch (error) {
      if (!interactive) throw error
      // When the renderer thread is busy loading scripts, fall back to the
      // browser-process target URL so interactive navigation cannot stall 60s.
      const info = await this.#client?.send('Target.getTargetInfo', { targetId: page.targetId }, undefined, 3000).catch(() => undefined)
      landed = info?.targetInfo?.url
    }
    if (typeof landed !== 'string') throw new CdpError('无法确认导航后的地址')
    const refused = blockedNavigationReason(landed, { allowLocalUrls: this.#config.allowLocalUrls === true })
    if (refused !== null) {
      await page.send('Page.navigate', { url: 'about:blank' }, 5000).catch(() => undefined)
      throw new CdpError(`重定向后的地址被拒绝：${refused}`)
    }
  }

  /** Wait until the document is complete and a short settle window passed. */
  async #settle(page) {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const state = await page.send('Runtime.evaluate', {
        expression: 'document.readyState',
        returnByValue: true,
      }).then((value) => value.result?.value).catch(() => 'complete')
      if (state === 'complete') break
      await sleep(100)
    }
    if (this.#config.settleMs > 0) await sleep(this.#config.settleMs)
  }

  /** Compact page identity plus a text excerpt. */
  async summary(page, maxText = 800) {
    const value = await this.evaluateIn(page, snapshotExpression({ maxText, maxElements: 0 }))
    return {
      url: value.url,
      title: value.title,
      text: value.text,
      scroll: value.scroll,
      elements: value.elementCount,
    }
  }

  /** Evaluate an expression string in a page session. */
  async evaluateIn(page, expression, timeoutMs) {
    const result = await page.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    }, timeoutMs)
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text
      throw new CdpError(`page script failed: ${String(detail).split('\n')[0]}`)
    }
    return result.result?.value
  }

  /** Evaluate an arbitrary expression in the active page. */
  async evaluate(expression) {
    const page = await this.#currentPage()
    return this.evaluateIn(page, String(expression ?? ''))
  }

  /** Report the page as address, readable text, and interactive elements. */
  async snapshot(options = {}) {
    const page = await this.#currentPage()
    return this.evaluateIn(page, snapshotExpression(options))
  }

  async #followPopup(opener, targetId) {
    if (this.#pages.get(this.#active) !== opener) return opener
    const popup = this.#pages.get(targetId) ?? await this.#attach(targetId)
    if (this.#pages.get(this.#active) !== opener) return opener
    this.#activate(targetId)
    this.#notifyState()
    this.#checkLanding(popup).catch(() => {})
    return popup
  }

  /** Follow the first popup from an explicit tool gesture before returning its result.
   * Script-only popups must not steal focus from an unattended task. */
  async #gesture(page, follow, dispatch) {
    const gesture = {}
    if (follow) page.gesture = gesture
    try {
      await dispatch()
      await sleep(this.#config.settleMs)
    } finally {
      if (follow) page.gesture = undefined
    }
    const result = gesture.popup ? await this.#followPopup(page, gesture.popup) : page
    await this.#settle(result)
    return result
  }

  /** Click an element by ref, CSS selector, or visible text. */
  async click(target, options = {}) {
    const activity = this.#viewerActivity
    const page = await this.#currentPage()
    const { result: handle } = await page.send('Runtime.evaluate', {
      expression: resolveExpression(target), returnByValue: false, userGesture: true,
    }, 3000)
    const objectId = handle?.objectId
    if (!objectId) throw new CdpError(`no element matched ${describeTarget(target)}`)
    const read = async functionDeclaration => {
      const { result } = await page.send('Runtime.callFunctionOn', { objectId, functionDeclaration, returnByValue: true }, 2000)
      return result?.value
    }
    const stillCurrent = () => {
      if (activity !== this.#viewerActivity || this.#pages.get(this.#active) !== page) {
        throw new CdpError('页面或用户操作已变化，点击已取消，请重新查看页面')
      }
    }
    const button = options.button === 'right' ? 'right' : 'left'
    try {
      if (handle.subtype === 'error') throw new CdpError('无法定位点击目标')
      const resolved = await read('function () { return this.info }')
      if (!Number.isFinite(resolved?.x) || !Number.isFinite(resolved?.y)) throw new CdpError('无法定位点击目标')
      const result = await this.#pressTarget(page, button, resolved, stillCurrent, read)
      return { clicked: resolved.name || resolved.text || resolved.tag, target: describeTarget(target), page: await this.summary(result, 600) }
    } finally {
      page.send('Runtime.releaseObject', { objectId }, 1500).catch(() => {})
    }
  }

  async #pressTarget(page, button, resolved, stillCurrent, read) {
    const point = { x: resolved.x, y: resolved.y }
    const size = page.viewport ?? this.#config
    // 没有历史位置时从视口里一个常见区域出发，而不是直接把指针瞬移到元素上。
    const start = page.pointer ?? {
      x: size.viewportWidth * (0.35 + Math.random() * 0.3),
      y: size.viewportHeight * (0.25 + Math.random() * 0.35),
    }
    for (const step of pointerPath(start, point, { width: size.viewportWidth, height: size.viewportHeight })) {
      if (step.delay > 0) await sleep(step.delay)
      stillCurrent()
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: step.x, y: step.y })
      page.pointer = { x: step.x, y: step.y }
    }
    const dwell = clickDwell()
    await sleep(dwell.beforePress)
    // Reserve only the final check and press/release pair. A viewer can
    // interrupt the approach, but cannot start a drag between these events.
    return this.#gesture(page, button === 'left', () => this.#queueInput(async () => {
      stillCurrent()
      if (await read('function () { return this.check() }') !== true) {
        throw new CdpError('点击目标已变化、被遮挡或不可用，请重新查看页面')
      }
      stillCurrent()
      const event = { ...point, button, clickCount: 1 }
      try {
        await page.send('Input.dispatchMouseEvent', { ...event, type: 'mousePressed', buttons: button === 'left' ? 1 : 2 })
        page.pointer = point
        await sleep(dwell.hold)
      } finally {
        await page.send('Input.dispatchMouseEvent', { ...event, type: 'mouseReleased', buttons: 0 })
      }
    }))
  }

  /** Focus a field, clear it, and insert text through the protocol. */
  async type(target, text, options = {}) {
    const page = await this.#currentPage()
    const focused = await this.evaluateIn(page, focusExpression(target))
    if (!focused.found) throw new CdpError(`no element matched ${describeTarget(target)}`)
    if (focused.readOnly) throw new CdpError(`element ${focused.name || focused.tag} is read-only or disabled`)
    await page.send('Input.insertText', { text: String(text ?? '') })
    const submitted = options.submit === true
    const result = submitted ? await this.#press(page, 'Enter') : page
    if (!submitted) await sleep(this.#config.settleMs)
    const value = await this.evaluateIn(page, valueExpression(target))
    return { typed: String(text ?? ''), field: focused.name || focused.tag, value: value.value, submitted, page: await this.summary(result, 400) }
  }

  /** Dispatch one key press to the focused element. */
  async press(name) {
    const result = await this.#press(await this.#currentPage(), name)
    return { pressed: String(name), page: await this.summary(result, 400) }
  }

  async #press(page, name, modifiers = 0) {
    const spec = keySpec(name)
    const base = { modifiers, key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.vk, nativeVirtualKeyCode: spec.vk }
    return this.#gesture(page, spec.key === 'Enter', async () => {
      await page.send('Input.dispatchKeyEvent', spec.text !== undefined ? { ...base, type: 'keyDown', text: spec.text } : { ...base, type: 'rawKeyDown' })
      await page.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' })
    })
  }

  /** Scroll the page with a wheel event at the viewport center. */
  async scroll(deltaY) {
    const page = await this.#currentPage()
    const delta = Number(deltaY)
    if (!Number.isFinite(delta) || delta === 0) throw new CdpError('deltaY must be a non-zero number')
    const size = page.viewport ?? this.#config
    const x = Math.round(size.viewportWidth / 2)
    const y = Math.round(size.viewportHeight / 2)
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    page.pointer = { x, y }
    for (const step of wheelSteps(0, delta)) {
      if (step.delay > 0) await sleep(step.delay)
      await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: step.deltaX, deltaY: step.deltaY })
    }
    await sleep(this.#config.settleMs)
    return this.evaluateIn(page, scrollExpression())
  }

  /** Capture the viewport, one element, or the whole page into a PNG file. */
  async screenshot(options = {}) {
    const page = await this.#currentPage()
    await this.#settle(page)
    // Small print and QR codes only become readable when the page is rasterized
    // at more device pixels per CSS pixel; clip.scale does the same for one
    // region, but the device metrics also cover a full-page capture.
    const scale = screenshotScale(options.scale)
    const cropped = options.target !== undefined
    let clip
    if (cropped) {
      const bounds = await this.evaluateIn(page, boundsExpression(options.target))
      if (!bounds || bounds.found !== true) throw new CdpError('未找到可截图的目标')
      if (!(bounds.width >= 1 && bounds.height >= 1)) throw new CdpError('目标尺寸为 0，无法截图')
      clip = { x: Math.floor(bounds.x), y: Math.floor(bounds.y), ...rasterSize(bounds, scale) }
    } else if (options.fullPage === true) {
      const metrics = await page.send('Page.getLayoutMetrics')
      const size = metrics.cssContentSize ?? metrics.contentSize ?? { width: this.#config.viewportWidth, height: this.#config.viewportHeight }
      clip = { x: 0, y: 0, ...rasterSize(size, scale) }
    }
    const rescale = scale !== (page.scale ?? 1)
    // Minimized desktop Chrome on Windows suspends compositor frames when no
    // screencast is running; wake it briefly so captureScreenshot completes fast.
    const wake = this.#mode === 'headed' && !this.#manual && !this.#view.watching(page)
    let shot
    try {
      page.capturing = true
      if (page.still) await page.still
      if (rescale) await this.#deviceScale(page, scale)
      if (wake) {
        page.waking = true
        await page.send('Page.startScreencast', { format: 'png', maxWidth: 4096, maxHeight: 4096 }).catch(() => {})
      }
      shot = await page.send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: options.fullPage === true || cropped,
        ...(clip ? { clip } : {}),
      })
    } finally {
      if (page.waking) {
        page.waking = false
        await page.send('Page.stopScreencast').catch(() => {})
      }
      if (rescale) await this.#deviceScale(page, page.scale ?? 1).catch(() => undefined)
      page.capturing = false
    }
    const buffer = Buffer.from(shot.data, 'base64')
    const directory = this.#screenshots()
    try { mkdirSync(directory, { recursive: true, mode: 0o700 }) } catch { /* fall through to the write error */ }
    const requested = typeof options.path === 'string' && options.path.length > 0
      ? (this.#config.allowAnyScreenshotPath === true ? path.resolve(options.path) : path.resolve(directory, options.path))
      : path.join(directory, screenshotName())
    const relative = path.relative(directory, requested)
    if (this.#config.allowAnyScreenshotPath !== true && (relative === '' || relative.startsWith('..') || path.isAbsolute(relative))) {
      throw new CdpError(`screenshot path must name a PNG file inside ${directory}; set browser allowAnyScreenshotPath true to override`)
    }
    try { mkdirSync(path.dirname(requested), { recursive: true }) } catch { /* the write reports it */ }
    if (this.#config.allowAnyScreenshotPath !== true) {
      const canonicalDirectory = realpathSync(directory)
      const canonicalParent = realpathSync(path.dirname(requested))
      const escaped = path.relative(canonicalDirectory, canonicalParent)
      if (escaped.startsWith('..') || path.isAbsolute(escaped)) throw new CdpError('screenshot path escapes screenshotDir through a symbolic link')
    }
    writeFileSync(requested, buffer, { flag: 'w' })
    const size = pngSize(buffer)
    return {
      path: requested,
      bytes: buffer.length,
      width: size?.width,
      height: size?.height,
      fullPage: options.fullPage === true,
      scale,
      url: (await this.summary(page, 200)).url,
    }
  }

  // Keep background desktop windows minimized without SW_HIDE: on Windows
  // Chrome 159, SW_HIDE causes Target.createTarget to pop the window back onto
  // the desktop and hangs Page.captureScreenshot indefinitely.
  async #park(targetId, force = false) {
    const client = this.#client
    if (!client || !client.open || this.#client !== client || (!force && this.#manual)) return
    try {
      const { windowId, bounds } = await client.send('Browser.getWindowForTarget', { targetId })
      if (!client.open || this.#client !== client || (!force && this.#manual)) return
      if (bounds?.windowState === 'minimized') return
      // Chromium refuses to minimize directly from fullscreen on Windows.
      if (bounds?.windowState === 'fullscreen') {
        await client.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } })
        if (!client.open || this.#client !== client || (!force && this.#manual)) return
      }
      await client.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } })
    } catch { /* some window managers do not support minimizing */ }
  }

  async #handoff(page) {
    if (this.displayMode !== 'headed') throw new CdpError('当前环境没有可用的浏览器窗口')
    const client = this.#client
    const { targetInfos } = await client.send('Target.getTargets').catch(() => ({ targetInfos: [] }))
    for (const info of targetInfos) {
      if (info.type === 'page' && typeof info.url === 'string' && info.url) this.#tabUrls.set(info.targetId, info.url)
    }
    this.#recentClosed = []
    const { windowId, bounds } = await client.send('Browser.getWindowForTarget', { targetId: page.targetId })
    const manual = { version: randomUUID(), targetId: page.targetId }
    this.#manual = manual
    this.#view.reset()
    this.#notifyState()
    try {
      await Promise.all([...this.#pages.values()].map(async tab => {
        if (tab.still) await tab.still
        await tab.send('Emulation.setFocusEmulationEnabled', { enabled: false })
        await tab.send('Emulation.clearDeviceMetricsOverride')
        tab.surfaceScale = 1
        if (tab.scrollbarCSS || tab.scrollbarTask) await styleScrollbars(tab, ' ')
      }))
      if (bounds?.windowState === 'minimized') {
        await client.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } })
      }
      await client.send('Target.activateTarget', { targetId: page.targetId })
      // Emulation.clearDeviceMetricsOverride alone does not release an earlier
      // Emulation.setVisibleSize lock when the window stays in the same state;
      // a 1px bounds nudge forces Chrome to refit the page to the real window.
      const current = (await client.send('Browser.getWindowBounds', { windowId }).catch(() => null))?.bounds
      if (current?.windowState === 'normal' && current.width > 0 && current.height > 0) {
        await client.send('Browser.setWindowBounds', { windowId, bounds: { width: current.width + 1, height: current.height } }).catch(() => {})
        await client.send('Browser.setWindowBounds', { windowId, bounds: { width: current.width, height: current.height } }).catch(() => {})
      } else if (current?.windowState === 'maximized' || current?.windowState === 'fullscreen') {
        const innerWidth = await this.evaluateIn(page, 'window.innerWidth').catch(() => 0)
        if (innerWidth > 0 && current.width - innerWidth > 120) {
          const prev = current.windowState
          await client.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }).catch(() => {})
          await client.send('Browser.setWindowBounds', { windowId, bounds: { windowState: prev } }).catch(() => {})
        }
      }
    } catch (error) {
      if (this.#manual === manual) await this.#resume(manual.version)
      throw error
    }
  }

  async #resume(version) {
    const manual = this.#manual
    if (!manual || manual.version !== version) throw appError('Window changed', 'browser-stale', null, 409)
    try {
      const client = this.#client
      const { targetInfos } = await client.send('Target.getTargets')
      const tabs = targetInfos.filter(target => target.type === 'page')
      const target = tabs.find(tab => tab.targetId === manual.targetId) ?? tabs[0]
      if (!target) return
      await Promise.all([...this.#pages.values()].map(async tab => {
        try {
          await this.#measureWindow(tab)
          await this.#deviceScale(tab, tab.scale, tab.viewport ?? this.#config)
        } catch {
          // The desktop user may have closed a tab during handoff.
          this.#pages.delete(tab.targetId)
        }
      }))
      // Hide without calling Target.activateTarget, which un-hides and flashes
      // the Chrome window back to the foreground on Windows.
      await this.#park(target.targetId, true)
      if (manual === this.#manual) this.#manual = undefined
      this.#activate(undefined)
      this.#activate(target.targetId)
      const activePage = this.#pages.get(target.targetId)
      if (this.#mode === 'headed' && activePage) {
        await activePage.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {})
      }
    } finally {
      if (manual === this.#manual) this.#manual = undefined
      this.#viewTargets = undefined
      this.#view.reset()
      this.#notifyState()
    }
  }

  /** Read metadata once for concurrent viewers. Never block input on a capture. */
  async view(after, signal, onState) {
    if (!this.running || signal?.aborted) return null
    if (this.#manual) return { manual: true, version: this.#manual.version }
    this.#viewRead ??= this.#inspect().finally(() => { this.#viewRead = undefined })
    const state = await this.#viewRead
    if (this.#manual) return { changed: true }
    if (!state || state.changed || state.refused || signal?.aborted) return state
    onState?.(state)
    const update = await this.#view.next(state.version, after, signal)
    return update.changed ? update : { ...state, ...update }
  }

  async #inspect() {
    const client = this.#client
    const previous = this.#active
    // Target discovery invalidates this snapshot on navigation and tab changes.
    // Bound its lifetime as a fallback for browsers that omit discovery events.
    let list = this.#viewTargets
    if (!list?.pages || list.expires <= Date.now()) {
      list = this.#viewTargets = { expires: Date.now() + 1000 }
      const { targetInfos } = await client.send('Target.getTargets')
      list.pages = this.#orderPages(targetInfos)
    }
    if (this.#manual || list !== this.#viewTargets || client !== this.#client || previous !== this.#active) return { changed: true }
    const pages = list.pages
    if (!pages.length) return null
    const active = pages.find(info => info.targetId === previous) ?? pages[0]
    const page = this.#pages.get(active.targetId) ?? await this.#attach(active.targetId)
    if (this.#manual || list !== this.#viewTargets || client !== this.#client || previous !== this.#active) return { changed: true }
    this.#activate(page.targetId)
    const tabs = pages.map(({ targetId, title, url }) => ({ id: targetId, title, url }))
    const refused = blockedNavigationReason(active.url, this.#config)
    if (refused) {
      this.#view.refuse()
      return { tabs, active: page.targetId, version: this.#view.version, refused }
    }
    if (this.#scrollbarCSS && page.scrollbarCSS !== this.#scrollbarCSS && !(page.scrollbarRetryAt > Date.now())) {
      void styleScrollbars(page, this.#scrollbarCSS)
    }
    const size = page.viewport ?? this.#config
    const version = await this.#view.watch(page)
    if (!version || page.targetId !== this.#active) return { changed: true }
    // Older viewers use "headed" as the availability of desktop takeover.
    return { tabs, active: page.targetId, version, displayMode: this.displayMode,
      headed: this.displayMode === 'headed', blockWebRtcApi: this.#config.blockWebRtcApi === true,
      resized: !!page.viewport,
      width: size.viewportWidth, height: size.viewportHeight, scale: page.scale,
      leaveId: this.#leave?.page === page ? this.#leave.id : undefined,
      canBack: page.canBack, canForward: page.canForward }
  }

  /** Keep page targets in stable tab-strip order instead of CDP's volatile iteration order. */
  #orderPages(targetInfos) {
    const now = Date.now()
    for (const [id, until] of this.#closingTargets) {
      if (until <= now) this.#closingTargets.delete(id)
    }
    const pages = targetInfos.filter((info) => info.type === 'page' && !this.#closingTargets.has(info.targetId))
    const alive = new Set(pages.map((info) => info.targetId))
    this.#tabOrder = this.#tabOrder.filter((id) => alive.has(id))
    for (const info of pages) {
      if (!this.#tabOrder.includes(info.targetId)) this.#tabOrder.push(info.targetId)
    }
    const rank = new Map(this.#tabOrder.map((id, i) => [id, i]))
    return pages.sort((a, b) => rank.get(a.targetId) - rank.get(b.targetId))
  }

  #activate(id) {
    if (this.#active !== id) {
      if (this.#leave) this.#finishLeave(false).catch(() => {})
      // Hidden/minimized windows otherwise stop painting and queue input for seconds.
      // Only the sidebar's selected tab should continue receiving focus emulation.
      if (this.#mode === 'headed' && !this.#manual) {
        this.#pages.get(this.#active)?.send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {})
        this.#pages.get(id)?.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {})
      }
      this.#view.reset()
    }
    this.#active = id
  }

  async #finishLeave(accept) {
    const pending = this.#leave
    if (!pending) return
    this.#leave = undefined
    clearTimeout(pending.timer)
    this.#view.touch()
    if (accept === undefined) return
    if (!accept) pending.page.cancelledLeave = pending.id
    await pending.page.send('Page.handleJavaScriptDialog', { accept }, 3000)
  }

  /**
   * Run one viewer command.
   *
   * Navigation, tab switches and viewport changes mutate the page the agent is
   * using, so they take the tool queue. Input does not: it runs in its own lane
   * so a click is never delayed by a running tool call.
   * @param action - command from the tab.
   * @returns the command's result.
   */
  async control(action, signal) {
    if (action.type !== 'cursor') this.#viewerActivity++
    // The navigation may already be waiting in the tool queue for this answer.
    if (action.type === 'leave') {
      if (!this.#leave || this.#leave.id !== action.id || this.#leave.page !== this.#activePage()) {
        throw appError('Dialog closed', 'browser-stale', null, 409)
      }
      return this.#finishLeave(action.accept === true)
    }
    if (INPUT_TYPES.has(action.type)) return this.#input(action, signal)
    const deadline = Date.now() + (action.type === 'start' ? 40000 : 20000)
    return this.run(() => {
      // Dropping an abandoned sidebar command must never close the agent's
      // shared CDP connection. Check at dispatch, outside run's abort hook.
      signal?.throwIfAborted()
      if (Date.now() >= deadline) throw new CdpError('浏览器操作已过期，请重试')
      if (action.type === 'resume') return this.#resume(action.version)
      return this.#command(action)
    })
  }

  /** The page a toolbar navigation command acts on (independent of frame version). */
  #activePage() {
    const page = this.#pages.get(this.#active)
    if (this.#manual || !this.running || !page) {
      throw appError('Page changed. Check the current tab and try again.', 'browser-stale', null, 409)
    }
    return page
  }

  /** The page a viewer command may act on, or a stale-view failure. */
  #viewedPage(version) {
    const page = this.#activePage()
    if (version !== this.#view.version) {
      throw appError('Page changed. Check the current tab and try again.', 'browser-stale', null, 409)
    }
    return page
  }

  /** Dispatch one input action in the input lane. */
  async #input(action, signal) {
    // Do not run the hover cursor JS hit-test inside the input lane: otherwise
    // moving the mouse stalls clicks, typing, drags and resizes behind evaluate.
    if (action.type === 'hover') {
      const seq = ++this.#hoverSeq
      const dispatched = await this.#queueInput(async () => {
        const page = this.#viewedPage(action.version)
        if (!this.#view.accepts(page, action.version)) throw appError('No active view', 'browser-stale', null, 409)
        const view = page.viewport ?? this.#config
        if (page.legacySurface) this.#view.touch()
        await pointer(page, action, view)
        return { page, view }
      }, { stream: true, signal })
      if (seq !== this.#hoverSeq || this.#manual || this.#pages.get(this.#active) !== dispatched.page) {
        return { cursor: null }
      }
      const cursor = await cursorAt(dispatched.page, action, dispatched.view).catch(() => null)
      return { cursor }
    }
    if (['down', 'up', 'click', 'wheel', 'move'].includes(action.type)) this.#hoverSeq++
    return this.#queueInput(async () => {
      const typed = ['key', 'text', 'selectAll', 'copy', 'cut', 'undo', 'redo'].includes(action.type)
      const version = typed ? this.#view.current(action.version) : action.version
      const page = this.#viewedPage(version)
      if (!this.#view.accepts(page, version)) throw appError('No active view', 'browser-stale', null, 409)
      const view = page.viewport ?? this.#config
      if (page.legacySurface) this.#view.touch()
      if (action.type === 'wheel' || action.type === 'move') this.#view.motion()
      else if (['down', 'click', 'key', 'text'].includes(action.type)) this.#view.motion(false)
      if (['down', 'up', 'click'].includes(action.type)) {
        page.backgroundUntil = action.control || action.meta || action.button === 'middle' ? Date.now() + 750 : 0
      }
      switch (action.type) {
        case 'move':
        case 'down':
        case 'up':
        case 'click':
        case 'wheel':
          return this.#view.pointer(page, action, view)
        case 'cursor':
          return cursorAt(page, action, view)
        case 'copy':
        case 'cut': {
          // Only copy/cut an explicit text selection. Never bridge the host clipboard.
          const isCut = action.type === 'cut'
          const selected = await this.evaluateIn(page, `(() => {
            const el = document.activeElement
            if (el?.type === 'password') return ''
            if (${isCut} && !(el?.isContentEditable || ((el?.tagName === 'INPUT' || el?.tagName === 'TEXTAREA') && !el.readOnly && !el.disabled))) return ''
            const text = typeof el?.selectionStart === 'number'
              ? el.value.slice(el.selectionStart, el.selectionEnd)
              : String(window.getSelection() ?? '')
            return text.slice(0, 65536)
          })()`, 3000)
          this.#viewedPage(version)
          const text = typeof selected === 'string' ? selected.slice(0, 65536) : ''
          if (isCut && text) {
            const spec = keySpec('x')
            const key = { key: spec.key, code: spec.code, modifiers: 2, windowsVirtualKeyCode: spec.vk }
            await page.send('Input.dispatchKeyEvent', { ...key, type: 'rawKeyDown', commands: ['cut'] })
            await page.send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' })
          }
          return text
        }
        case 'text':
          if (typeof action.text !== 'string' || action.text.length > 16384) throw new Error('Invalid text')
          return page.send('Input.insertText', { text: action.text })
        case 'key':
          return this.#keyEvent(page, action)
        case 'selectAll':
        case 'undo':
        case 'redo': {
          const spec = keySpec(action.type === 'selectAll' ? 'a' : 'z')
          const key = { key: spec.key, code: spec.code, modifiers: action.type === 'redo' ? 10 : 2, windowsVirtualKeyCode: spec.vk }
          await page.send('Input.dispatchKeyEvent', { ...key, type: 'rawKeyDown', commands: [action.type] })
          return page.send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' })
        }
        default: throw new Error('Unknown browser action')
      }
    }, {
      stream: !edgePress(action) && ['move', 'down', 'up', 'wheel', 'key'].includes(action.type),
      signal, release: action.type === 'up' || (action.type === 'key' && action.phase === 'up'),
    })
  }

  /**
   * Dispatch one key the panel forwarded.
   *
   * A printable key carries its text, so the page inserts it exactly once; a
   * shortcut carries only modifiers, so Ctrl+C never types a "c".
   * @param page - attached page.
   * @param action - `{ key, text?, alt?, control?, meta?, shift?, phase? }`.
   */
  async #keyEvent(page, action) {
    if (typeof action.key !== 'string' || action.key.length === 0 || action.key.length > 32) throw new Error('Invalid key')
    const spec = keySpec(action.key)
    const mask = modifiers(action)
    const code = typeof action.code === 'string' && /^[a-zA-Z0-9]{1,32}$/.test(action.code) ? action.code : spec.code
    const vk = Number.isInteger(action.vk) && action.vk > 0 && action.vk <= 255 ? action.vk : spec.vk
    const base = { modifiers: mask, key: spec.key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }
    if (action.phase === 'up') return page.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' })
    // Shift is part of text entry. Alt, Ctrl and Meta are shortcuts.
    const typed = typeof action.text === 'string' && action.text.length > 0 && action.text.length <= 32
    const text = (mask & 7) === 0 ? (typed ? action.text : spec.text) : undefined
    return page.send('Input.dispatchKeyEvent', text !== undefined ? { ...base, type: 'keyDown', text } : { ...base, type: 'rawKeyDown' })
  }

  /** Navigation, tab and viewport commands; they take the tool queue. */
  async #command(action) {
    if (action.type === 'start' && !action.url) {
      const page = await this.#currentPage()
      await this.#openStartPage(page)
      return
    }
    // Tab strip actions with an explicit id (or new) do not depend on canvas
    // coordinates or the displayed frame version. Never drop them as stale.
    if (action.type === 'new' && this.running) {
      await this.#newTab(this.#startUrl() ?? 'about:blank')
      this.#notifyState()
      return
    }
    if ((action.type === 'select' || action.type === 'close') && action.id) {
      if (action.type === 'select' && action.id === this.#active && this.#pages.has(action.id)) return
      await this.tabs(action.type, undefined, action.id, { interactive: true })
      this.#view.touch()
      this.#notifyState()
      return
    }
    // The frame can refresh while a command waits. Its target cannot change.
    const pageNav = action.type === 'open' || action.type === 'back' || action.type === 'forward' || action.type === 'reload'
    const version = this.#view.current(action.version)
    const page = action.type === 'start' && !this.#active
      ? null
      : (pageNav && action.expectedTargetId ? this.#activePage() : this.#viewedPage(version))
    if (pageNav && action.expectedTargetId !== undefined && action.expectedTargetId !== page.targetId) {
      throw appError('Tab changed', 'browser-stale', null, 409)
    }
    if (action.type === 'open' || action.type === 'start') {
      if (typeof action.url !== 'string' || action.url.length > 8192) throw new Error('Invalid URL')
      const url = action.url.trim()
      await this.open(/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(url) ? 'http://' + url : url, { interactive: true, page })
      return
    }
    if (action.type === 'select' || action.type === 'close') {
      if (action.type === 'select') throw new Error('Missing tab id')
      await this.tabs('close', undefined, page.targetId, { interactive: true })
      this.#view.touch()
      this.#notifyState()
      return
    }
    const { targetInfo } = await this.#client.send('Target.getTargetInfo', { targetId: page.targetId }, undefined, 5000)
    if (pageNav) {
      if (this.#activePage() !== page) throw appError('Page changed. Check the current tab and try again.', 'browser-stale', null, 409)
    } else {
      this.#viewedPage(version)
    }
    const refused = blockedNavigationReason(targetInfo.url, this.#config)
    if (refused) throw new CdpError(refused)
    switch (action.type) {
      case 'back':
      case 'forward': {
        const { entries, currentIndex } = await page.send('Page.getNavigationHistory', {}, 5000)
        if (this.#activePage() !== page) throw appError('Tab changed', 'browser-stale', null, 409)
        const entry = entries[currentIndex + (action.type === 'back' ? -1 : 1)]
        if (!entry) return
        const reason = blockedNavigationReason(entry.url, this.#config)
        if (reason) throw new CdpError(reason)
        return page.send('Page.navigateToHistoryEntry', { entryId: entry.id }, 15000)
      }
      case 'window': return this.#queueInput(() => this.#handoff(this.#viewedPage(version)))
      case 'reload': return page.send('Page.reload', {}, 15000)
      case 'resize': {
        const { width, height, dpr, zoom } = action
        if (!action.desktop && !(Number.isInteger(width) && width >= 200 && width <= 2560 &&
          Number.isInteger(height) && height >= 120 && height <= 2400)) throw new Error('Invalid viewport size')
        const size = action.desktop ? this.#config : { viewportWidth: width, viewportHeight: height }
        const pixels = frameScale(size.viewportWidth, size.viewportHeight)
        const requested = viewerScale({ dpr, zoom }, Math.min(this.#config.viewScale ?? 3, pixels))
        // Keep CDP deviceScaleFactor equal to the host's native scale on server/headless
        // displays: any mismatch (higher OR lower) rescales cross-origin iframe viewports
        // to (frame * nativeScale / dsf), shifting or clipping embedded controls and clicks.
        const scale = this.#mode !== 'headed' && Number.isFinite(page.nativeScale) && page.nativeScale >= 0.5
          ? page.nativeScale
          : requested
        this.#scrollbarCSS = scrollbarStyle(action.dark === true, zoom)
        if (page.scale === scale && !!page.viewport === !action.desktop &&
          (action.desktop || (page.viewport.viewportWidth === width && page.viewport.viewportHeight === height))) {
          // Do not stall the shared command queue on CSS/DOM inspector calls.
          void styleScrollbars(page, this.#scrollbarCSS)
          return
        }
        return this.#queueInput(async () => {
          this.#viewedPage(version)
          page.resizing = true
          try {
            await this.#deviceScale(page, scale, size)
            page.viewport = action.desktop ? undefined : size
            page.scale = scale
            this.#lastViewSize = { size, scale, desktop: !!action.desktop }
            this.#view.invalidate()
          } finally { page.resizing = false }
          void styleScrollbars(page, this.#scrollbarCSS)
        })
      }
      default: throw new Error('Unknown browser action')
    }
  }

  /** List, open, select, or close page tabs. */
  async tabs(action = 'list', index, targetId, options = {}) {
    const client = await this.#connect()
    const { targetInfos } = await client.send('Target.getTargets')
    const pages = this.#orderPages(targetInfos)
    if (action === 'list') {
      return {
        tabs: pages.map((info, position) => ({ index: position, title: info.title, url: info.url, active: info.targetId === this.#active })),
      }
    }
    if (action === 'new') {
      const page = await this.#newTab()
      return { opened: true, ...(await this.tabs('list')), page: await this.summary(page, 200) }
    }
    const position = targetId === undefined ? Number(index) : pages.findIndex(info => info.targetId === targetId)
    if (!Number.isInteger(position) || position < 0 || position >= pages.length) {
      throw new CdpError(`tab index ${index} is out of range (0-${Math.max(pages.length - 1, 0)})`)
    }
    const target = pages[position]
    if (action === 'select') {
      if (!this.#pages.has(target.targetId)) await this.#attach(target.targetId)
      // On Windows sidebar mode, Target.activateTarget un-hides and flashes the
      // window. In manual standalone mode, activate the tab visibly as requested.
      if (this.displayMode !== 'headed' || this.#manual) {
        await client.send('Target.activateTarget', { targetId: target.targetId })
      } else {
        await this.#park(target.targetId)
      }
      this.#activate(target.targetId)
      if (options.interactive) return { selected: position }
      return { selected: position, page: await this.summary(this.#pages.get(target.targetId), 400) }
    }
    if (action === 'close') {
      const wasActive = this.#active === target.targetId
      const nextTargetId = wasActive ? (pages[position + 1]?.targetId ?? pages[position - 1]?.targetId) : undefined
      await client.send('Target.closeTarget', { targetId: target.targetId })
      this.#closingTargets.set(target.targetId, Date.now() + 5000)
      this.#tabOrder = this.#tabOrder.filter(id => id !== target.targetId)
      this.#tabUrls.delete(target.targetId)
      this.#viewTargets = undefined
      this.#pages.delete(target.targetId)
      if (wasActive) {
        if (nextTargetId) {
          if (!this.#pages.has(nextTargetId)) await this.#attach(nextTargetId).catch(() => {})
          if (this.displayMode !== 'headed' || this.#manual) {
            await client.send('Target.activateTarget', { targetId: nextTargetId }).catch(() => {})
          }
          this.#activate(this.#pages.has(nextTargetId) ? nextTargetId : undefined)
        } else {
          this.#activate(undefined)
        }
      }
      if (options.interactive) return { closed: position }
      const { targetInfos: remaining } = await client.send('Target.getTargets')
      const rest = this.#orderPages(remaining.filter((info) => info.targetId !== target.targetId))
      return {
        closed: position,
        tabs: rest.map((info, i) => ({ index: i, title: info.title, url: info.url, active: info.targetId === this.#active })),
      }
    }
    throw new CdpError(`unknown tabs action ${action}`)
  }

  /**
   * Close all tabs and discard temporary data. A configured profile stays
   * on disk. Only `dispose` is final and prevents subsequent launches.
   */
  close() {
    if (this.#closed) return Promise.resolve()
    return this.run(() => this.#stop())
  }

  /** Stop the browser process, drain queued calls, and remove private state. */
  async dispose() {
    if (this.#disposing) return this.#disposing
    this.#closed = true
    this.#disposing = this.#finish()
    return this.#disposing
  }

  async #finish() {
    if (this.#leave) await this.#finishLeave(false).catch(() => {})
    // Calls accepted before dispose still drain; calls after it are rejected
    // by run(). Without this wait a late call can relaunch Chromium after the
    // component was unmounted.
    await this.#queue
    await this.#stop()
  }

  /** Drop every handle tied to the current process, inside the call queue. */
  async #stop() {
    let client = this.#client
    const process = this.#process
    const wantsGraceful = Boolean(process && (process.adopted || this.#mode === 'virtual' || this.persistentProfile))
    this.#client = undefined
    this.#process = undefined
    this.#sessions = this.#versionInfo = this.#manual = this.#mode = this.#launchScale = undefined
    this.#tabUrls.clear()
    this.#tabOrder = []
    this.#closingTargets.clear()
    this.#nativeScale = this.#lastViewSize = this.#resumeActive = undefined
    this.#recentClosed = []
    this.#pages.clear()
    this.#activate(undefined)
    // If a cancelled tool closed the socket while Chrome is still alive, briefly
    // reconnect so Browser.close can flush cookies/profile before stopping.
    if (wantsGraceful && !client?.open && process?.endpoint) {
      try {
        client = await this.#connectClient(process.endpoint, 1000)
      } catch {
        client = undefined
      }
    }
    const graceful = Boolean(client?.open && wantsGraceful)
    // Give Chrome a chance to flush saved site data (and ensure adopted
    // browsers on Windows without /proc also exit cleanly) and let xvfb-run
    // dispose its own display. A failed CDP command must not block shutdown.
    if (graceful) {
      if (this.persistentProfile && this.#profileDir) {
        await this.#saveSessionCookies(client, this.#profileDir)
      }
      let timer
      try {
        await Promise.race([client.send('Browser.close'), new Promise(resolve => { timer = setTimeout(resolve, 1000) })])
      } catch { /* normal if the process closes its socket before replying */ }
      finally { clearTimeout(timer) }
    }
    try { client?.close() } catch { /* already gone */ }
    try { await process?.stop(graceful) } catch { /* already gone */ }
    this.#clearTemporaryDirectories()
  }

  #discardCookieSnapshot(userDataDir) {
    try {
      rmSync(path.join(userDataDir, SESSION_COOKIES_FILE), { force: true })
      return true
    } catch {
      console.warn('[yukari-browser] could not invalidate saved session cookies')
      return false
    }
  }

  /** Persist session-only cookies (no expiry) so logins survive upgrades and restarts. */
  async #saveSessionCookies(client, userDataDir) {
    this.#discardCookieSnapshot(userDataDir)
    let timer
    try {
      let timedOut = false
      const result = await Promise.race([
        client.send('Storage.getCookies'),
        new Promise(resolve => { timer = setTimeout(() => { timedOut = true; resolve(undefined) }, 1000) }),
      ])
      if (!Array.isArray(result?.cookies)) {
        console.warn(`[yukari-browser] failed to save session cookies: ${timedOut ? 'Storage.getCookies timed out' : 'unexpected response'}`)
        return
      }
      const cookies = result.cookies
        .filter(cookie => cookie && (cookie.session === true || !Number.isFinite(cookie.expires) || cookie.expires <= 0))
        .map(sessionCookieParam)
        .filter(Boolean)
      const target = path.join(userDataDir, SESSION_COOKIES_FILE)
      if (!cookies.length) return
      mkdirSync(userDataDir, { recursive: true, mode: 0o700 })
      const temp = `${target}.${process.pid}.${randomUUID()}.tmp`
      try {
        writeFileSync(temp, JSON.stringify({ version: 1, savedAt: Date.now(), cookies }), { mode: 0o600 })
        renameSync(temp, target)
      } finally {
        try { rmSync(temp, { force: true }) } catch { /* already renamed or absent */ }
      }
    } catch (error) {
      // Do not resurrect a previous session after a transient failure.
      console.warn(`[yukari-browser] failed to save session cookies: ${error?.message ?? error}`)
    }
    finally { clearTimeout(timer) }
  }

  /** Restore previously saved session-only cookies before pages load. */
  async #restoreSessionCookies(client, userDataDir) {
    const target = path.join(userDataDir, SESSION_COOKIES_FILE)
    let raw
    try { raw = readFileSync(target, 'utf8') } catch { return }
    // Consume the handoff before replay, even when the next browser crashes
    // or a logout is followed by a failed Storage.getCookies on shutdown.
    if (!this.#discardCookieSnapshot(userDataDir)) return
    let parsed
    try { parsed = JSON.parse(raw) } catch { return }
    const savedAt = parsed?.savedAt
    const now = Date.now()
    if (parsed?.version !== 1 || !Number.isFinite(savedAt) || now - savedAt > SESSION_COOKIES_MAX_AGE_MS || savedAt > now + 60_000) return
    if (!Array.isArray(parsed?.cookies) || !parsed.cookies.length) return
    const cookies = parsed.cookies.map(sessionCookieParam).filter(Boolean)
    if (!cookies.length) return
    // Split rejected batches under one total deadline. A single invalid
    // cookie must not turn startup into N sequential two-second waits.
    const queue = [cookies]
    const until = Date.now() + 5000
    let restored = 0
    for (let index = 0; index < queue.length && index < 32; index++) {
      const remaining = until - Date.now()
      if (remaining <= 0 || !client.open) break
      const batch = queue[index]
      try {
        await client.send('Storage.setCookies', { cookies: batch }, undefined, remaining)
        restored += batch.length
      } catch {
        if (batch.length <= 1) continue
        const mid = batch.length >> 1
        queue.push(batch.slice(0, mid), batch.slice(mid))
      }
    }
    if (restored < cookies.length) console.warn('[yukari-browser] some session cookies could not be restored')
  }
}
