import { readSessionEvents } from './events.js'

function service(ctx, key) {
  try { return ctx.get?.(key) ?? ctx[key] } catch { return undefined }
}

function fromEvents(header, events) {
  if (!Array.isArray(events)) throw new Error('无法读取预设选择记录')
  return events.findLast(event => event.type === 'agent-preset/selected')?.data.agentPreset ?? header.agentPreset ?? null
}

/** Keep list rendering synchronous. A missing or stale cache is never proof an id is unused. */
export function sessionPresets(ctx) {
  const registry = service(ctx, 'agentPresets')
  const projections = service(ctx, 'sessionProjections')
  const sessions = service(ctx, 'sessions')
  const persistence = service(ctx, 'sessionPersistence')

  function projected(item, live, strict) {
    if (live && typeof registry?.presetForSession === 'function') return registry.presetForSession(live)
    const snapshot = live
      ? projections?.getProjections?.(live, ['agentPreset'])
      : projections?.getProjectionsFromCache?.(item.header, ['agentPreset'])
    if (!snapshot || snapshot.error || snapshot.meta?.agentPreset?.error) return undefined
    if (strict && !live && (!Number.isSafeInteger(item.eventCount) || snapshot.asOfSeq !== item.eventCount - 1)) return undefined
    return snapshot.values?.agentPreset
  }

  function display(header, live) {
    try {
      const id = projected({ header }, live, false)
      if (id !== undefined) return id
    } catch { /* An unavailable projection must not break the chat list. */ }
    return header.agentPreset ?? null
  }

  async function current(item) {
    const { header } = item
    const live = sessions?.get?.(header.id) ?? item.live
    const value = projected(item, live, true)
    if (value !== undefined) return value
    if (live) return fromEvents(header, await readSessionEvents(live))
    if (item.eventCount === 0) return header.agentPreset ?? null
    if (!persistence.open) throw new Error('宿主无法读取会话事件')
    const handle = await persistence.open(header.id, 'read')
    try { return fromEvents(header, (await handle.read()).events) }
    finally { await handle.close?.() }
  }

  async function count(id) {
    const stored = await persistence?.list?.()
    if (!Array.isArray(stored)) throw new Error('无法检查会话，已取消删除预设')
    const items = new Map(stored.map(item => [item.header.id, item]))
    for (const live of sessions?.list?.() ?? []) items.set(live.id, { header: { ...live.header, id: live.id }, live })
    let total = 0
    // A known reference blocks deletion even on a legacy host without an event reader.
    const pending = []
    for (const item of items.values()) {
      if (!persistence.open && !item.live && !sessions?.get?.(item.header.id) && item.header.agentPreset === id) total++
      else pending.push(item)
    }
    if (total) return total
    for (let i = 0; i < pending.length; i += 4) {
      const batch = await Promise.all(pending.slice(i, i + 4).map(current))
      total += batch.filter(value => value === id).length
    }
    return total
  }

  return { display, count }
}
