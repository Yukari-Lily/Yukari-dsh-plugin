/** DSH 0.3 reads the immutable event range asynchronously. Keep 0.2 sessions usable. */
export function readSessionEvents(session) {
  return typeof session.readEvents === 'function' ? session.readEvents() : session.snapshotEvents()
}
