/**
 * Run on Linux with YUKARI_TEST_CHROME=/path/to/chrome. No network fixtures,
 * account data or machine-specific paths are included in the report.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { BrowserManager } from '../host/browser/lib/browser.js'
import { launchChromium } from '../host/browser/lib/cdp.js'

const executablePath = process.env.YUKARI_TEST_CHROME
if (!executablePath || process.platform !== 'linux') throw new Error('Set YUKARI_TEST_CHROME on Linux')
const ticks = Number(execFileSync('getconf', ['CLK_TCK']))
const read = file => { try { return readFileSync(file, 'utf8') } catch { return '' } }
const round = n => Math.round(n * 10) / 10

// Include the wrapper, X server and Chrome's child processes. Linux can
// restrict smaps_rollup for sandboxed renderers. Never report a partial PSS.
function sample(pid) {
  let cpu = 0, pss = 0, rss = 0, display = 0, complete = true
  const pending = new Set([pid])
  for (const id of pending) {
    const base = '/proc/' + id
    const raw = read(base + '/stat')
    if (!raw) continue
    const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ')
    cpu += Number(fields[11]) + Number(fields[12])
    const kb = Number(read(base + '/status').match(/^VmRSS:\s+(\d+)/m)?.[1] || 0)
    const shared = read(base + '/smaps_rollup').match(/^Pss:\s+(\d+)/m)
    if (!shared && kb) complete = false
    pss += Number(shared?.[1] || 0)
    rss += kb
    if (read(base + '/comm').trim() === 'Xvfb') display += Number(shared?.[1] || 0)
    let tids
    try { tids = readdirSync(base + '/task') } catch { continue }
    for (const tid of tids) {
      for (const child of read(base + '/task/' + tid + '/children').match(/\d+/g) ?? []) pending.add(Number(child))
    }
  }
  return { time: performance.now(), cpu, pssMiB: complete ? round(pss / 1024) : null,
    sumRssMiB: round(rss / 1024), displayPssMiB: round(display / 1024) }
}

const cpuPercent = (a, b) => round((b.cpu - a.cpu) / ticks * 100000 / (b.time - a.time))
const html = '<!doctype html><meta charset="UTF-8"><style>body{margin:0;font:18px system-ui}' +
  'div{margin:12px;padding:22px;border-radius:14px;color:white}</style>' +
  Array.from({ length: 320 }, (_, i) =>
    '<div style="background:linear-gradient(115deg,hsl(' + i + ' 55% 30%),#518bc8)">' +
    (i + 1) + ' — Browser / local preview</div>').join('')

async function measure(displayMode) {
  let pid
  const browser = new BrowserManager({ displayMode, executablePath, startTimeoutMs: 30000,
    allowLocalUrls: true, viewportWidth: 1280, viewportHeight: 900, settleMs: 0, navigationTimeoutMs: 5000,
  }, undefined, { launch: async options => {
    const handle = await launchChromium(options)
    pid = handle.process.pid
    return handle
  } })
  const started = performance.now()
  const signal = AbortSignal.timeout(45000)
  try {
    await browser.open('data:text/html,' + encodeURIComponent(html))
    const next = async (after, accept = () => true) => {
      while (!signal.aborted) {
        const v = await browser.view(after, signal)
        if (v?.frame && accept(v)) return v
      }
      throw new Error('Timed out waiting for a rendered frame')
    }
    const first = await next()
    const firstMs = Math.round(performance.now() - started)
    await browser.control({ type: 'resize', version: first.version, width: 600, height: 760, dpr: 1.5, zoom: 1 })
    let v = await next(first.frame.id, s => s.width === 600)
    await delay(600)
    await browser.evaluate('window.movePage=true; requestAnimationFrame(function draw(t){if(movePage){scrollTo(0,Math.floor(t*1.1)%15000);requestAnimationFrame(draw)}}); true')
    await delay(500)
    const before = sample(pid)
    let frames = 0, bytes = 0
    while (performance.now() - before.time < 3000) {
      v = await next(v.frame.id)
      frames++
      bytes += Buffer.byteLength(v.frame.data, 'base64')
    }
    const after = sample(pid)
    await browser.evaluate('movePage=false')
    // No viewer for over five seconds: the capture lease expires.
    await delay(5600)
    const idleStart = sample(pid)
    await delay(2000)
    const idle = sample(pid)
    return { displayMode, firstMs, framesPerSecond: round(1000 * frames / (after.time - before.time)),
      frameKiB: round(bytes / frames / 1024), scrollingCpu: cpuPercent(before, after),
      scrollingPssMiB: after.pssMiB, scrollingSumRssMiB: after.sumRssMiB,
      idleCpu: cpuPercent(idleStart, idle), idlePssMiB: idle.pssMiB, idleSumRssMiB: idle.sumRssMiB,
      displayPssMiB: idle.displayPssMiB }
  } finally { await browser.dispose() }
}

for (const mode of ['headless', 'virtual', 'virtual', 'headless']) {
  console.log('browser sample', JSON.stringify(await measure(mode)))
}
