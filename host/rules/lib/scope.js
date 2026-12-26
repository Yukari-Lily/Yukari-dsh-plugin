/**
 * Which constraints apply to one assembly.
 *
 * A session's project is resolved without touching the filesystem for the
 * registry: the workspace it was attached to wins, then the longest registered
 * workspace containing its cwd, then the first ancestor carrying `.git`, then
 * the cwd itself.
 * @module yukari-dsh-plugin/rules/scope
 */
import path from 'node:path'
import { workspaceDirectories } from '../../shared/workspace.js'
import { findProjectRoot, workspaceFile } from './paths.js'

/** The session behind an assembly context. */
export function sessionOf(context) {
  return context?.agent?.session ?? context?.session ?? null
}

/** A service from the plugin context, tolerating a composition without it. */
export function serviceOf(ctx, name) {
  try {
    const scoped = typeof ctx.get === 'function' ? ctx.get(name) : null
    if (scoped) return scoped
  } catch {
    /* the service is not ready in this composition */
  }
  try {
    const direct = ctx[name]
    if (direct) return direct
  } catch {
    /* a proxy without the service throws on property access */
  }
  return null
}

/**
 * Registered workspaces, or the process cwd when the composition has none.
 *
 * Falling back to the cwd changes which `rules.md` is injected, so a missing,
 * throwing or empty registry is reported through `onDegrade` instead of being
 * silently swapped for the process directory.
 * @param ctx - plugin context.
 * @param options.onDegrade - called with `{ reason, message }` when the list is
 * not trustworthy (registry missing, throwing, or empty).
 * @returns `[{ id, title, path, sessionIds }]`.
 */
export function workspaceList(ctx, { onDegrade = null } = {}) {
  const registry = serviceOf(ctx, 'workspaceRegistry')
  const list = []
  const seenIds = new Set()
  let problem = null
  if (registry === null || typeof registry.list !== 'function') {
    problem = { reason: 'missing', message: '工作区注册表不可用' }
  } else {
    try {
      for (const workspace of registry.list() ?? []) {
        if (workspace === null || typeof workspace !== 'object') continue
        const paths = workspaceDirectories(registry, workspace).map((dir) => path.resolve(dir))
        if (paths.length === 0) continue
        const id = workspace.id === undefined ? paths[0] : String(workspace.id)
        if (seenIds.has(id)) continue
        seenIds.add(id)
        list.push({
          id,
          title: typeof workspace.title === 'string' && workspace.title !== '' ? workspace.title : path.basename(paths[0]) || paths[0],
          path: paths[0],
          paths,
          sessionIds: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.map(String) : [],
        })
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      problem = { reason: 'error', message: `工作区注册表读取失败：${detail}` }
    }
  }
  if (problem === null && list.length === 0) {
    problem = { reason: 'empty', message: '工作区注册表没有返回任何工作区' }
  }
  if (problem !== null && typeof onDegrade === 'function') onDegrade(problem)
  if (list.length === 0) {
    const cwd = path.resolve(process.cwd())
    list.push({ id: cwd, title: path.basename(cwd) || cwd, path: cwd, paths: [cwd], sessionIds: [] })
  }
  return list
}

/**
 * The workspace a session belongs to. DSH 0.4 tracks membership exclusively
 * via `sessionIds`; unassigned sessions fall back to cwd/project root instead.
 * @param list - `workspaceList()` output.
 * @param sessionId - session identity, when known.
 * @returns the matching workspace, or null.
 */
export function workspaceFor(list, sessionId) {
  const raw = sessionId === undefined || sessionId === null ? '' : sessionId
  const id = typeof raw === 'string' ? raw : String(raw)
  if (id === '') return null
  for (const workspace of list) if (workspace.sessionIds.includes(id)) return workspace
  return null
}

/**
 * The effective working directory of one session, synchronously.
 * @returns an absolute path, or null when the session has none.
 */
export function sessionCwd(ctx, session) {
  if (session === null || typeof session !== 'object') return null
  const service = serviceOf(ctx, 'workingDirectory')
  try {
    const value = service?.get?.(session)
    if (typeof value === 'string' && value !== '') return path.resolve(value)
  } catch {
    /* fall through to the recorded session header */
  }
  const header = session.header?.cwd
  if (typeof header === 'string' && header !== '') return path.resolve(header)
  return null
}

function isSubagentHeader(header) {
  return Boolean(header && (header.origin === 'subagent' || (Number.isInteger(header.delegationDepth) && header.delegationDepth > 0)))
}

/**
 * Walk a delegated subagent's `parentSession` chain to inherit its owning
 * workspace without ever using cwd guesses for unassigned root sessions.
 */
function parentWorkspace(ctx, list, session) {
  const sessions = serviceOf(ctx, 'sessions')
  const visited = new Set([session?.id].filter(Boolean).map(String))
  let current = session
  for (let depth = 0; depth < 16; depth += 1) {
    const header = current?.header
    if (!isSubagentHeader(header)) return null
    const parentId = header.parentSession === undefined || header.parentSession === null ? '' : String(header.parentSession)
    if (parentId === '' || visited.has(parentId)) return null
    visited.add(parentId)
    const direct = workspaceFor(list, parentId)
    if (direct !== null) return direct
    current = sessions?.get?.(parentId) ?? null
    if (!current) return null
  }
  return null
}

/**
 * Everything the prompt and the panel need to know about one session's scope.
 * Each workspace keeps one `rules.md` in its main directory (`workspace.path`).
 * @param ctx - plugin context.
 * @param session - the session behind the assembly.
 * @param options.onDegrade - forwarded to `workspaceList()`.
 * @returns `{ cwd, workspace, projectRoot, source, file }`; projectRoot/file are
 * null when no cwd is known (the global constraint still applies).
 */
export function resolveScope(ctx, session, { onDegrade = null } = {}) {
  const cwd = sessionCwd(ctx, session)
  const list = workspaceList(ctx, { onDegrade })
  const workspace = workspaceFor(list, session?.id) ?? parentWorkspace(ctx, list, session)
  if (workspace !== null) {
    return { cwd, workspace, projectRoot: workspace.path, source: 'workspace', file: workspaceFile(workspace.path) }
  }
  if (cwd === null) return { cwd: null, workspace: null, projectRoot: null, source: 'none', file: null }
  const root = findProjectRoot(cwd)
  const source = root === cwd ? 'cwd' : 'project'
  return { cwd, workspace: null, projectRoot: root, source, file: workspaceFile(root) }
}
