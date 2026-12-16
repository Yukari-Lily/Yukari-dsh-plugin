/** Only the listener owned by this installation may be detached. */
const proxyNames = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']

export function pointsToListener(value, port) {
  if (!Number.isInteger(port) || !value) return false
  try {
    const url = new URL(value)
    return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && url.port === String(port)
  } catch {
    return false
  }
}

export function directChildEnv() {
  const env = { ...process.env }
  for (const name of Object.keys(env)) {
    if (proxyNames.includes(name.toUpperCase()) || name.toUpperCase() === 'NODE_USE_ENV_PROXY') delete env[name]
  }
  return env
}

export function releaseLocalEgress(port = 17890, saved = {}) {
  for (const name of proxyNames) {
    if (!pointsToListener(process.env[name], port)) continue
    saved[name] = process.env[name]
    delete process.env[name]
  }
  const cleared = Object.keys(saved)
  if (cleared.length && process.env.NODE_USE_ENV_PROXY !== undefined && !proxyNames.some((key) => process.env[key])) {
    saved.NODE_USE_ENV_PROXY = process.env.NODE_USE_ENV_PROXY
    delete process.env.NODE_USE_ENV_PROXY
  }
  return cleared
}
