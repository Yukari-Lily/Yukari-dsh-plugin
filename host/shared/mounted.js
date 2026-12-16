/**
 * Which Yukari components are mounted right now.
 *
 * Every component row (`yukari-dsh-plugin/<name>`) records itself on the app
 * root while it is active and clears the record when the row is disabled, so
 * the panel can hide a component the user turned off instead of failing with
 * HTTP 404. A later apply (hot reload) replaces the record; a dispose only
 * removes the record it wrote itself.
 * @module yukari-dsh-plugin/shared/mounted
 */

/** Component keys, in panel order. */
export const COMPONENTS = ['chats', 'sites', 'files', 'rules', 'skills', 'presets', 'proxy', 'github', 'purge', 'browser', 'runtime', 'rewind']

/** Root-level record key: a global symbol, so the proxy never has to admit a new property name. */
const KEY = Symbol.for('yukari.mounted')

/**
 * Root-context key.
 *
 * Cordis 4 moved the root from the `ctx.root` property to this global symbol;
 * reading the property on a newer host throws. The symbol is safe on both:
 * an older context simply has no such key.
 */
const APP_ROOT = Symbol.for('cordis.root')

/** The shared record object on the app root. */
function record(ctx) {
  const root = ctx[APP_ROOT] ?? ctx.root ?? ctx
  let value = root[KEY]
  if (value === undefined || value === null || typeof value !== 'object') {
    value = {}
    root[KEY] = value
  }
  return value
}

/**
 * Record one component as mounted for the lifetime of its context.
 * @param ctx - the component row's plugin context.
 * @param name - component key.
 * @param info - optional JSON-safe details or a function returning their current values.
 */
export function markMounted(ctx, name, info = {}) {
  const mounted = record(ctx)
  const at = new Date().toISOString()
  const entry = () => ({ at, ...(typeof info === 'function' ? info() : info) })
  ctx.effect(() => {
    mounted[name] = entry
    return () => {
      if (mounted[name] === entry) delete mounted[name]
    }
  }, `yukari-${name}: mounted`)
}

/**
 * Snapshot of the mounted components.
 * @param ctx - any plugin context of this app.
 * @returns component key → details, or null when the row is off.
 */
export function mountedComponents(ctx) {
  const mounted = record(ctx)
  return Object.fromEntries(COMPONENTS.map((name) => {
    const entry = mounted[name]
    return [name, typeof entry === 'function' ? entry() : entry ?? null]
  }))
}
