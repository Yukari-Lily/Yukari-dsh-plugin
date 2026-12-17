import { readSessionEvents } from './events.js'

function service(ctx, key) {
  try { return ctx.get?.(key) ?? ctx[key] } catch { return undefined }
}

function fromEvents(header, events) {
  if (!Array.isArray(events)) throw new Error('无法读取预设选择记录')
  const selected = events.findLast(event => event.type === 'agent-preset/selected')
  if (!selected) return header.agentPreset ?? null
  const value = selected.data?.agentPreset
  if (typeof value !== 'string' || !value) throw new Error('预设选择记录不完整')
  return value
}

/** A cold selection is definitive once its preset was locked by the first turn. */
function fromCache(item, snapshot) {
  const { values, meta, asOfSeq } = snapshot ?? {}
  const value = values?.agentPreset
  const row = meta?.agentPreset
  if (snapshot?.error || row?.error || row?.registered === false || (value !== null && typeof value !== 'string')) return
  const seq = row?.seq ?? asOfSeq
  if (!Number.isSafeInteger(seq) || seq < -1) return
  if (Number.isSafeInteger(item.eventCount) && seq === item.eventCount - 1) return value
  // The JSONL backend omits eventCount. The lock is monotonic, but its cache
  // row may be newer than the preset row even within the same snapshot.
  const lock = meta?.agentPresetSelectable
  if (value && values.agentPresetSelectable === false && !lock?.error && lock?.registered !== false
    && Number.isSafeInteger(lock?.seq) && lock.seq >= 0 && lock.seq <= seq) return value
}

export function sessionPresets(ctx, memory = new Map()) {
  const registry = service(ctx, 'agentPresets')
  const projections = service(ctx, 'sessionProjections')
  const sessions = service(ctx, 'sessions')
  const persistence = service(ctx, 'sessionPersistence')

  async function current(item) {
    const { header, revision } = item
    const live = sessions?.get?.(header.id) ?? item.live
    if (live) {
      const id = registry?.presetForSession?.(live)
      if (id !== undefined) return id
      const snapshot = projections?.getProjections?.(live, ['agentPreset'])
      if (snapshot?.values?.agentPreset !== undefined && !snapshot.error && !snapshot.meta?.agentPreset?.error) {
        return snapshot.values.agentPreset
      }
      return fromEvents(header, await readSessionEvents(live))
    }

    if (item.eventCount === 0) return header.agentPreset ?? null
    const known = memory.get(header.id)
    if (known && known.revision === revision) return known.value
    try {
      const snapshot = projections?.getProjectionsFromCache?.(header, ['agentPreset', 'agentPresetSelectable'])
      const value = fromCache(item, snapshot)
      if (value !== undefined) return value
    } catch { /* A missing projection can still be reconstructed from the log. */ }
    if (!persistence?.open) throw new Error('宿主无法读取会话事件')
    const handle = await persistence.open(header.id, 'read')
    try {
      const value = fromEvents(header, (await handle.read()).events)
      if (revision) memory.set(header.id, { revision, value })
      return value
    } finally { await handle.close?.() }
  }

  async function display(item) {
    try { return await current(item) }
    catch {
      // A cold read failure must neither break listing nor display a stale initial selection.
      return persistence?.open ? null : item.header.agentPreset ?? null
    }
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
