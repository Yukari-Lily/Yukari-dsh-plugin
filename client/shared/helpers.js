/* --------------------------------------------------------------- helpers */

function fill(template, values) {
  return String(template ?? '').replace(/\{(\w+)\}/g, (whole, key) =>
    values !== undefined && key in values ? String(values[key]) : whole,
  )
}

function counted(t, singular, plural, count) {
  return count === 1 ? t(singular) : fill(t(plural), { n: count })
}

function formatTime(value) {
  const when = new Date(typeof value === 'number' ? value : String(value ?? ''))
  if (Number.isNaN(when.getTime())) return '—'
  const pad = (part) => String(part).padStart(2, '0')
  return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}`
}

function relativeTime(value, t) {
  const when = new Date(typeof value === 'number' ? value : String(value ?? ''))
  if (Number.isNaN(when.getTime())) return '—'
  const seconds = Math.round((Date.now() - when.getTime()) / 1000)
  if (seconds < 60) return t('relativeJustNow')
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}${t('relativeMinutes')}`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}${t('relativeHours')}`
  const days = Math.floor(hours / 24)
  return `${days}${t('relativeDays')}`
}

function formatBytes(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let unitIndex = 0
  let current = value
  while (current >= 1024 && unitIndex < units.length - 1) {
    current /= 1024
    unitIndex += 1
  }
  return `${current.toFixed(unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`
}

/**
 * One JSON request. A route that is not registered (its component row is
 * turned off) answers 404 or the SPA page instead of JSON: that becomes an
 * error with `off: true`, so tabs can show a hint instead of "HTTP 404".
 */
async function request(url, init) {
  const response = await fetch(url, { ...init, cache: 'no-store' })
  const type = response.headers.get('content-type') ?? ''
  let payload = null
  if (type.includes('json')) {
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
  }
  if (payload === null) {
    const error = new Error(`HTTP ${response.status}`)
    error.status = response.status
    error.off = response.status === 404 || (response.ok && !type.includes('json'))
    throw error
  }
  if (!response.ok || payload.ok === false) {
    const error = new Error(payload.error ? String(payload.error) : `HTTP ${response.status}`)
    Object.assign(error, payload)
    error.status = response.status
    error.off = false
    throw error
  }
  return payload
}

const getJson = (url, signal) => request(url, { headers: { accept: 'application/json' }, signal })

const postJson = (url, body, signal) =>
  request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal,
  })

const messageOf = (error) => (error instanceof Error ? error.message : String(error))

function useAbortOnUnmount() {
  const controllerRef = React.useRef(null)
  if (controllerRef.current === null) controllerRef.current = new AbortController()
  const aliveRef = React.useRef(true)
  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      controllerRef.current.abort()
    }
  }, [])
  return { signal: controllerRef.current.signal, alive: aliveRef }
}

/**
 * 定时跑一个异步任务：上一次结束才排下一次，页面不可见时跳过，卸载即停。
 *
 * 面板里有四处轮询各自实现，重复叠加定时器、更新与重启同时拉起两套请求
 * 都发生过；统一成一个 hook 之后，间隔为 0 就表示停用，调用点不再需要
 * 条件式调用 hook。
 * @param task - 要执行的任务；每次取最新闭包。
 * @param delayMs - 间隔毫秒；<=0 表示不轮询。
 * @param deps - 依赖变化时重新开始。
 * @param options - `maxTicks`，跑满次数后停止。
 */
function usePolling(task, delayMs, deps = [], options = {}) {
  const taskRef = React.useRef(task)
  taskRef.current = task
  const maxTicks = options.maxTicks ?? Infinity
  React.useEffect(() => {
    if (!(delayMs > 0)) return undefined
    let alive = true
    let timer = null
    let ticks = 0
    const schedule = () => { timer = setTimeout(tick, delayMs) }
    const tick = async () => {
      if (!alive) return
      if (typeof document !== 'undefined' && document.hidden) {
        schedule()
        return
      }
      ticks += 1
      try {
        await taskRef.current()
      } catch {
        // 任务自己负责把失败画到界面上；轮询本身不因为一次失败就停。
      }
      if (!alive || ticks >= maxTicks) return
      schedule()
    }
    schedule()
    return () => {
      alive = false
      if (timer !== null) clearTimeout(timer)
    }
  }, deps)
}

function Loading({ text }) {
  // Fast navigation should never paint a one-frame spinner.
  const [visible, setVisible] = React.useState(false)
  React.useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 180)
    return () => clearTimeout(timer)
  }, [])
  if (!visible) return null
  return h('div', { className: 'yk-foot', role: 'status' }, h(Spinner), text)
}
