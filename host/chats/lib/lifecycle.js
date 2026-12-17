export function canDetach(store) {
  return typeof store?.liveEntryFor === 'function' && typeof store.detachEntered === 'function'
}

/** Isolate DSH's internal lifecycle hooks. Check both operations before any file cleanup. */
export function liveRelease(store, session) {
  if (!session) return () => {}
  if (!canDetach(store)) {
    throw new Error('宿主不支持分离已加载的会话，已停止删除')
  }
  return async () => {
    await store.flush?.(session)
    await store.detachEntered(store.liveEntryFor(session))
  }
}

export async function dropProjection(cache, id, notes) {
  if (typeof cache?.requireTable !== 'function') return
  try {
    await cache.requireTable().delete(id)
  } catch (error) {
    notes.push(`投影缓存行未清理（${error.message ?? error}）`)
  }
}

/** Only a per-session log can be removed as a directory. Shared SQLite stores have no such location. */
export function fileBacked(record) {
  const location = record?.location
  return typeof location?.path === 'string' && location.path !== '' &&
    (location.kind === undefined || location.kind === 'jsonl')
}
