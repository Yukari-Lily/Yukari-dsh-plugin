/**
 * Restarting the Host from inside the Host.
 *
 * Three ways out, in order of how much they cost:
 *
 * - `command` — run a shell command that restarts whatever supervises us
 *   (`docker restart dsh` through the socket, a systemd unit, …). Only useful
 *   when the container has that access.
 * - `execve` — replace the process image with a fresh `node <argv>`. Same PID,
 *   same container, same env: for a Docker install this is a real restart
 *   without waiting for the container lifecycle, and it is the default.
 * - `exit` — die and let `restart: unless-stopped` bring the container back.
 *
 * All of them fire after the HTTP response has been written, so the panel sees
 * its acknowledgement before the socket disappears.
 * @module @local/dsh-control/lib/restart
 */
import { spawn } from 'node:child_process'
import { appendFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { reserveRestart } from '../../shared/busy.js'
import { appError } from '../../shared/http.js'

/** The modes the config accepts. */
export const MODES = ['auto', 'execve', 'exit', 'command']

/** Whether this Node can replace its own image. */
export const canExecve = typeof process.execve === 'function'

/**
 * The argv a fresh copy of this process needs: the interpreter, the V8 flags
 * the launcher passed (`--expose-internals` for live reload), then the script
 * and its own arguments.
 * @returns {string[]} argv for `process.execve`.
 */
export function execveArgv() {
  return [process.execPath, ...process.execArgv, ...process.argv.slice(1)]
}

/**
 * Pick the strategy for one restart.
 * @param {{ mode?: string, command?: string }} config - plugin config.
 * @returns {{ strategy: string, reason: string, command?: string }} Only display fields are enumerable.
 */
export function planRestart(config = {}) {
  const mode = MODES.includes(String(config.mode ?? 'auto')) ? String(config.mode ?? 'auto') : 'auto'
  const command = String(config.command ?? '').trim()
  if (mode === 'command' && !command) throw missingCommand()
  if (mode === 'exit') return { strategy: 'exit', reason: 'exit and let the supervisor restart' }
  if (command && (mode !== 'execve' || !canExecve)) {
    return Object.defineProperty({ strategy: 'command', reason: 'restartCommand' }, 'command', { value: command })
  }
  if (canExecve) return { strategy: 'execve', reason: 're-exec in place' }
  return { strategy: 'exit', reason: 'no execve on this Node; exit and let the supervisor restart' }
}

function missingCommand() {
  return appError('请先填写自定义重启命令', 'restart-command-required', undefined, 400)
}

/**
 * Append one line to the restart journal, so a boot that never comes back is
 * still explainable from the volume.
 * @param {string} file - journal path.
 * @param {object} record - what is about to happen.
 */
async function journal(file, record) {
  try {
    await mkdir(path.dirname(file), { recursive: true })
    await appendFile(file, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`, 'utf8')
  } catch {
    // The journal is a courtesy; never let it block a restart.
  }
}

/**
 * Perform the planned restart after `delayMs`.
 * @param {{ strategy: string, command?: string }} plan - from {@link planRestart}.
 * @param {{ delayMs?: number, journalFile?: string, reason?: string, spawn?: typeof spawn }} options - timing and bookkeeping.
 * @returns {{ scheduled: true, strategy: string, delayMs: number }} acknowledgement.
 */
export function scheduleRestart(plan, options = {}) {
  const delayMs = Number.isFinite(options.delayMs) ? Math.max(0, Number(options.delayMs)) : 800
  if (plan.strategy === 'command' && !plan.command?.trim()) throw missingCommand()
  const release = reserveRestart()
  const record = (status) => {
    if (options.journalFile) {
      void journal(options.journalFile, { strategy: plan.strategy, reason: options.reason ?? '', pid: process.pid, status })
    }
  }
  const fire = () => {
    if (plan.strategy === 'command') {
      const failed = () => { release(); record('failed') }
      try {
        const child = (options.spawn ?? spawn)('sh', ['-c', plan.command], { detached: true, stdio: 'ignore', windowsHide: true })
        child.once('error', failed)
        child.once('exit', (code) => code === 0 ? release() : failed())
        child.unref()
      } catch {
        failed()
      }
      return
    }
    if (plan.strategy === 'execve') {
      try {
        process.execve(process.execPath, execveArgv(), { ...process.env })
        return
      } catch {
        // Fall back to the configured supervisor.
      }
    }
    process.exit(0)
  }
  record('scheduled')
  setTimeout(fire, delayMs)
  return { scheduled: true, strategy: plan.strategy, delayMs }
}
