/**
 * Read every directory resource of a workspace's default environment in DSH 0.4.0+.
 * The first directory is the main directory.
 * @param registry - `workspaceRegistry` service, or nullish.
 * @param workspace - one record from `registry.list()`.
 * @param options - when `strict` is true, throw instead of swallowing lookup failures.
 * @returns ordered non-empty directory paths.
 */
export function workspaceDirectories(registry, workspace, { strict = false } = {}) {
  if (!workspace || typeof workspace !== 'object') return []
  const envId = workspace.defaultEnvironmentId
  if (envId === undefined || envId === null || envId === '') return []
  const environments = registry?.environments
  if (!environments) return []
  try {
    const dirs = []
    const record = typeof environments.get === 'function' ? environments.get(envId) : undefined
    if (Array.isArray(record?.resources)) {
      for (const resource of record.resources) {
        if (resource?.kind === 'dir' && typeof resource.path === 'string' && resource.path !== '') {
          if (!dirs.includes(resource.path)) dirs.push(resource.path)
        }
      }
    }
    if (dirs.length === 0 && typeof environments.mainDirectory === 'function') {
      const main = environments.mainDirectory(envId)
      if (typeof main === 'string' && main !== '') dirs.push(main)
    }
    return dirs
  } catch (error) {
    if (strict) throw error
    return []
  }
}

/** Read a workspace's primary directory in DSH 0.4.0+. */
export function workspaceDirectory(registry, workspace, options) {
  return workspaceDirectories(registry, workspace, options)[0] ?? ''
}
