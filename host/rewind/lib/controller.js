/**
 * 回撤的编排：查事件、校验目标、等空闲、还原文件、追加标记。
 *
 * 会话本身不拷贝、不新开：追加一条标记消息，用 surface 替换把"目标消息到末尾"
 * 整段从模型可见历史里切掉；文件由写前快照写回。日志永远只增不改。
 *
 * 顺序刻意是"先校验目标、再停回合、再还原文件、最后切对话"：
 * 目标不合法时不该打断正在跑的回合；文件没还原成功时不该出现"对话切了、文件还在"。
 * @module yukari-dsh-plugin/rewind/controller
 */

import { createHash } from 'node:crypto'
import path from 'node:path'
import { messageOf } from '../../shared/http.js'
import { assertSessionId } from './safe-path.js'
import { isRewindMarker, markerData, markerOptions } from './marker.js'
import { cutsOf, planCut } from './surface.js'

/** 等一次运行中的回合停下来最多多久。 */
const IDLE_TIMEOUT_MS = 15000

/** 轮询间隔。 */
const IDLE_POLL_MS = 200

/** 预览结果的存活时间：确认面板放太久就要求重新预览。 */
const PLAN_TTL_MS = 10 * 60 * 1000

/** 最多记住多少份预览结果。 */
const MAX_PLANS = 200

/** 带状态码的错误。 */
function failure(status, message, code, params) {
  const error = new Error(message)
  error.status = status
  if (typeof code === 'string' && code !== '') error.appCode = code
  if (params !== undefined && params !== null) error.params = params
  return error
}

/** 读一个可选服务。 */
function optionalService(ctx, name) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name]
  } catch {
    return undefined
  }
}

/**
 * 事件是不是操作者自己发的消息。
 *
 * 宿主的压缩检查点（`compact-checkpoint`）、运行时上下文注入（`runtime-context`）、
 * 目标与计划消息、智能体互发消息都是 `user/message` 且能带替换区间，单看事件类型
 * 不够。只有 `source.kind === 'user'`（含界面里的 `user-rpc`）才是人发的；标记
 * 自己的来源类型是 `rewind-marker`，正文相同的老标记也一并排除。
 * @param event - 任意事件。
 * @returns 是否可以当作回撤目标。
 */
function isHumanUserMessage(event) {
  if (event?.type !== 'user/message') return false
  const source = event.data?.source
  if (source === null || typeof source !== 'object' || source.kind !== 'user') return false
  if (event.data?.role !== undefined && event.data.role !== 'user') return false
  return !isRewindMarker(event)
}

/** 一次工具调用会写哪些文件；不写文件的工具返回空数组。 */
function writeTargets(exec) {
  const args = exec?.arguments
  if (args === null || typeof args !== 'object') return []
  if (exec.name === 'write' || exec.name === 'edit') {
    return typeof args.file_path === 'string' && args.file_path !== '' ? [args.file_path] : []
  }
  if (exec.name === 'str_replace_editor') {
    if (args.command === 'view') return []
    return typeof args.path === 'string' && args.path !== '' ? [args.path] : []
  }
  if (exec.name === 'apply_patch') return patchTargets(args.input)
  return []
}

/**
 * 从 `apply_patch` 补丁文本里取出所有会被写的路径（含 Move 的目标）。
 * @param input - `apply_patch` 的 `input` 参数。
 * @returns 去重后的原始路径，相对路径按会话工作目录解析。
 */
function patchTargets(input) {
  if (typeof input !== 'string') return []
  const found = []
  for (const line of input.split('\n')) {
    const match = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/u.exec(line.trimEnd())
    if (match !== null) found.push(match[1])
  }
  return [...new Set(found)]
}

/**
 * 建回撤编排。
 * @param args - 插件上下文与快照仓库。
 * @returns plan / apply / cuts / capture / confirm / resume。
 */
export function createRewind({ ctx, store }) {
  const sessions = optionalService(ctx, 'sessions')
  const persistence = optionalService(ctx, 'sessionPersistence')
  const agents = optionalService(ctx, 'agents')

  /** 预览结果的指纹，apply 用它判断确认之后会话有没有变。 */
  const plans = new Map()

  /** 当前加载着的会话。 */
  const liveSession = (sessionId) => (sessions !== undefined && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined)

  /** 一个会话的事件；没加载就读磁盘。 */
  async function eventsOf(sessionId) {
    assertSessionId(sessionId)
    const live = liveSession(sessionId)
    if (live !== undefined) return live.readEvents()
    if (persistence === undefined || typeof persistence.open !== 'function') throw failure(404, '找不到会话。')
    let handle
    try {
      handle = await persistence.open(sessionId, 'read')
      const read = await handle.read()
      return read.events
    } catch (error) {
      throw failure(404, `找不到会话：${messageOf(error)}`)
    } finally {
      try {
        await handle?.close()
      } catch {
        /* 读句柄关不掉不影响结果 */
      }
    }
  }

  /** 回合在跑就先停它，再等它真的停下来。 */
  async function settle(sessionId) {
    const agent = agents !== undefined && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
    if (agent === undefined) return
    if (agent.status === 'running') {
      try {
        agent.cancel({ kind: 'user' }, { keepInbox: true })
      } catch (error) {
        throw failure(409, `无法停止正在运行的回合：${messageOf(error)}`)
      }
    }
    const deadline = Date.now() + IDLE_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (agent.status !== 'running') return
      await new Promise((resolve) => setTimeout(resolve, IDLE_POLL_MS))
    }
    throw failure(409, '会话仍在运行，无法回撤。')
  }

  /** 会话的工作区：捕获与还原都以它为边界。 */
  function workspaceRootOf(session) {
    const policy = optionalService(ctx, 'sandboxPolicy')
    if (typeof policy?.resolve === 'function') {
      const resolved = policy.resolve({ session })
      if (typeof resolved?.workspaceRoot === 'string' && resolved.workspaceRoot !== '') return resolved.workspaceRoot
    }
    const cwd = session?.header?.cwd
    return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
  }

  /** 会话的工作目录：相对路径按它解析，与文件工具的解析口径一致。 */
  async function workingDirectoryOf(exec) {
    const service = optionalService(ctx, 'workingDirectory')
    if (typeof service?.ensure === 'function') {
      try {
        const cwd = await service.ensure(exec.agent, exec.signal)
        if (typeof cwd === 'string' && cwd !== '') return cwd
      } catch {
        // 取不到工作目录时退回会话头的 cwd，别让一次捕获整体失败。
      }
    }
    const cwd = exec?.agent?.session?.header?.cwd
    return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
  }

  /**
   * 写回通道：判权、原子发布、删文件都交给宿主文件系统。
   *
   * 不走裸 fs 是这次修复的核心——`ctx.fs.writeText` 会按当前会话的沙箱模式判定
   * （只读模式直接拒绝、workspace-write 要求目标在可写根内），并且是原子发布。
   */
  function hostIo(session) {
    const files = optionalService(ctx, 'fs')
    if (files === undefined || typeof files.resolve !== 'function' || typeof files.writeText !== 'function') return undefined
    const policy = optionalService(ctx, 'sandboxPolicy')
    const resolvedPolicy = typeof policy?.resolve === 'function' ? policy.resolve({ session }) : undefined
    return {
      async write(target, bytes, signal) {
        const text = bytes.toString('utf8')
        if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error('快照内容不是 UTF-8 文本，无法写回。')
        const handle = await files.resolve(target, signal === undefined ? undefined : { signal })
        // DSH 0.4.1-alpha.1+ requires FsWriteOptions with createMode; 0.4.0-rc ignores unknown keys without `kind`.
        await files.writeText(handle, text, { createMode: 0o644 }, signal, resolvedPolicy)
      },
      async remove(target, signal) {
        const handle = await files.resolve(target, signal === undefined ? undefined : { signal })
        if (typeof files.stat === 'function' && (await files.stat(handle, signal)) === undefined) return
        await files.deleteFile(handle, undefined, signal, resolvedPolicy)
      },
    }
  }

  /** 目标必须是操作者自己发的、还在 surface 上的消息。 */
  function targetOf(events, seq) {
    const event = events[seq]
    if (event === undefined) throw failure(409, '找不到这条消息。')
    if (event.type !== 'user/message') throw failure(409, '只能回撤到用户消息。', 'rewind-target-not-user')
    if (!isHumanUserMessage(event)) throw failure(409, '只能回撤到自己发送的消息，注入的上下文与回撤标记不能作为目标。', 'rewind-target-internal')
    const cut = planCut(events, seq)
    if (cut === null) throw failure(409, '这条消息已经不在当前对话里。', 'rewind-target-gone')
    if (cut.shadowed.length === 0) throw failure(409, '这条消息之后没有内容。', 'rewind-target-empty')
    return { event, cut }
  }

  // Bind the target and every human turn after it, while still letting the
  // original turn's trailing assistant output finish streaming.
  function signatureOf(sessionId, seq, events) {
    const target = events[seq]
    const laterHumans = []
    for (let i = seq + 1; i < events.length; i++) {
      if (isHumanUserMessage(events[i])) laterHumans.push([i, events[i].data?.id ?? null])
    }
    return createHash('sha256')
      .update(JSON.stringify([sessionId, seq, target.type, target.data?.id, target.data?.content, laterHumans]))
      .digest('hex')
  }

  const planKey = (sessionId, seq) => `${sessionId}\u0000${seq}`

  /** 记住一份预览结果，超量的先丢最早的。 */
  function rememberPlan(key, value) {
    plans.delete(key)
    plans.set(key, value)
    while (plans.size > MAX_PLANS) plans.delete(plans.keys().next().value)
  }

  /** 取一份还没过期的预览结果：`undefined` 表示没有，`null` 表示已过期。 */
  function peekPlan(key) {
    const stored = plans.get(key)
    if (stored === undefined) return undefined
    if (Date.now() - stored.at > PLAN_TTL_MS) {
      plans.delete(key)
      return null
    }
    return stored
  }

  /**
   * 预览：回撤会切掉多少、动哪些文件。
   * @param request - `{ sessionId, seq }`。
   */
  async function plan({ sessionId, seq }) {
    assertSessionId(sessionId)
    if (!Number.isSafeInteger(seq) || seq < 0) throw failure(400, '未指定回撤到的消息。')
    const events = await eventsOf(sessionId)
    // The in-memory marker can precede a failed durable flush. Only retry that
    // flush, never offer to reverse the files behind an already visible cut.
    if (cutsOf(events).some(cut => cut.start === seq)) {
      const journal = await store.activeJournal(sessionId, seq)
      if (journal && ['files-ready', 'committed'].includes(journal.status)) {
        return { recovery: true, marked: true, files: [], skipped: [] }
      }
    }
    const { cut } = targetOf(events, seq)
    const session = liveSession(sessionId)
    const files = await store.planRestore(sessionId, seq, { workspaceRoot: session === undefined ? undefined : workspaceRootOf(session) })
    const identity = signatureOf(sessionId, seq, events)
    const signature = createHash('sha256').update(identity).update(files.revision ?? '').digest('hex')
    rememberPlan(planKey(sessionId, seq), { signature, identity, revision: files.revision, at: Date.now() })
    return {
      startSeq: cut.startSeq,
      endSeq: cut.endSeq,
      // 面板拿它判断确认期间会话有没有变化；apply 会核对同一个值。
      planToken: signature,
      recovery: files.recovery,
      rollbackOnly: files.rollbackOnly,
      // 界面显示的是"撤下几条对话"，也就是区间里用户自己发的消息条数；
      // surface 节点数与屏幕上行数都不直观（一次对话可能带很多工具调用行）。
      human: humanMessages(events, cut.shadowed),
      hidden: cut.shadowed.length,
      tail: Math.max(0, events.length - 1 - seq),
      files: files.files,
      skipped: files.skipped,
      expired: files.expired,
      duplicates: files.duplicates,
    }
  }

  async function flush(session) {
    await sessions.flush?.(session)
    await persistence?.flush?.()
  }

  async function apply({ sessionId, seq, restoreFiles, planToken }, resuming = false) {
    assertSessionId(sessionId)
    if (!Number.isSafeInteger(seq) || seq < 0) throw failure(400, '未指定回撤到的消息。')
    const session = liveSession(sessionId)
    if (!session) throw failure(409, '会话没有在运行中的 Host 里加载。', 'rewind-not-loaded')
    const before = await session.readEvents()
    targetOf(before, seq)
    const key = planKey(sessionId, seq)
    const stored = peekPlan(key)
    const identity = signatureOf(sessionId, seq, before)
    const stale = () => failure(409, '预览已失效，请重新预览后再回撤。', 'rewind-stale')
    if (!resuming && (restoreFiles || planToken)) {
      if (!stored || stored.signature !== (planToken ?? stored.signature) || stored.identity !== identity) throw stale()
    }

    await settle(sessionId)
    const after = await session.readEvents()
    const current = targetOf(after, seq)
    if (signatureOf(sessionId, seq, after) !== identity) throw stale()
    const pending = await store.recovery(sessionId)
    if (pending && (!resuming || pending.targetSeq !== seq)) {
      throw failure(409, `请先处理第 ${pending.targetSeq} 条消息的还原记录。`, 'rewind-recovery')
    }
    let marker
    const commit = async () => {
      const latest = await session.readEvents()
      const { cut } = targetOf(latest, seq)
      if (signatureOf(sessionId, seq, latest) !== identity || cut.endSeq !== current.cut.endSeq) throw stale()
      marker = await session.append('user/message', markerData(cut), markerOptions(cut))
      await flush(session)
    }
    let files = { restored: 0, deleted: 0, skipped: [], notes: [] }
    if (restoreFiles) {
      const io = hostIo(session)
      if (!io) throw failure(409, '宿主文件系统不可用，无法还原文件。', 'rewind-no-fs')
      files = await store.restore(sessionId, seq, {
        workspaceRoot: workspaceRootOf(session), io, commit, identity,
        expected: resuming ? undefined : stored.revision, resume: resuming,
      })
      if (files.failed.length) {
        const detail = files.failed.map(item => `${item.path}：${item.reason}`).join('；')
        throw failure(409, `还原文件失败：${detail}。可继续或回滚。`, 'rewind-restore-failed', { count: files.failed.length })
      }
    } else await commit()
    plans.delete(key)
    return {
      markerSeq: marker.seq, hidden: current.cut.shadowed.length,
      cuts: cutsOf(await session.readEvents()),
      restored: files.restored, deleted: files.deleted, skipped: files.skipped, notes: files.notes,
    }
  }

  /** A crash between append and cleanup must never append the same marker twice. */
  async function finishMarked(sessionId, session, cuts, seq) {
    const journal = seq === undefined ? await store.recovery(sessionId) : await store.activeJournal(sessionId, seq)
    if (!journal || !['files-ready', 'committed'].includes(journal.status) || !cuts.some(cut => cut.start === journal.targetSeq)) return false
    if (session) await flush(session)
    await store.finish(sessionId, journal.targetSeq)
    return true
  }

  async function resume({ sessionId, seq, mode }) {
    assertSessionId(sessionId)
    if (!Number.isSafeInteger(seq) || seq < 0) throw failure(400, '未指定回撤到的消息。')
    const session = liveSession(sessionId)
    if (!session) throw failure(409, '会话没有在运行中的 Host 里加载。', 'rewind-not-loaded')
    const existing = cutsOf(await session.readEvents())
    if (existing.some(cut => cut.start === seq)) {
      if (mode !== 'continue' || !await finishMarked(sessionId, session, existing, seq)) {
        throw failure(409, '聊天回撤标记已生效，不能单独回滚文件。')
      }
      return { cuts: existing }
    }
    if (mode === 'continue') return apply({ sessionId, seq, restoreFiles: true }, true)
    if (mode !== 'rollback') throw failure(400, '未指定恢复操作。')
    const io = hostIo(session)
    if (!io) throw failure(409, '宿主文件系统不可用，无法处理文件还原。')
    await settle(sessionId)
    const result = await store.rollback(sessionId, seq, { io, workspaceRoot: workspaceRootOf(session) })
    if (result.failed.length) throw failure(409, result.failed.map(item => `${item.path}：${item.reason}`).join('；'))
    plans.delete(planKey(sessionId, seq))
    return { rolledBack: result.reverted }
  }

  async function cuts(sessionId) {
    assertSessionId(sessionId)
    const result = cutsOf(await eventsOf(sessionId))
    if (!pending.has(sessionId) && result.length) await finishMarked(sessionId, liveSession(sessionId), result)
    return result
  }

  /**
   * 工具执行前抓写前快照。挂在 `tools/execute` 上：此时审批与守卫都已经通过。
   * @param exec - 待执行的工具调用。
   * @returns 每个目标的捕获回执，供调用方判断跳过原因。
   */
  async function capture(exec) {
    const session = exec?.agent?.session
    const sessionId = session?.id
    const anchorSeq = session?.seq
    if (typeof sessionId !== 'string' || !Number.isSafeInteger(anchorSeq)) return []
    const targets = writeTargets(exec)
    if (targets.length === 0) return []
    const workspaceRoot = workspaceRootOf(session)
    const cwd = await workingDirectoryOf(exec)
    const receipts = []
    const seen = new Set()
    for (const entry of targets) {
      if (!path.isAbsolute(entry) && typeof cwd !== 'string') {
        receipts.push({ target: entry, skipped: 'no-cwd' })
        continue
      }
      const target = path.isAbsolute(entry) ? path.resolve(entry) : path.resolve(cwd, entry)
      if (seen.has(target)) continue
      seen.add(target)
      receipts.push({ target, anchorSeq, ...(await store.capture({ sessionId, anchorSeq, workspaceRoot, target })) })
    }
    return receipts
  }

  /**
   * 工具执行完之后确认：失败且文件仍不存在的"原本没有"快照要撤掉。
   * @param exec - 已执行完的工具调用。
   * @param receipts - `capture` 的回执。
   * @param result - 工具结果，`isError` 表示失败。
   */
  async function confirm(exec, receipts, result) {
    const session = exec?.agent?.session
    const sessionId = session?.id
    // Other tools may have appended events while this one was running.
    const fresh = (Array.isArray(receipts) ? receipts : []).filter((receipt) => receipt.stored === true && (!receipt.reused || receipt.renewed))
    const anchorSeq = fresh.find((item) => Number.isSafeInteger(item.anchorSeq))?.anchorSeq
    if (typeof sessionId !== 'string' || !Number.isSafeInteger(anchorSeq)) return { dropped: 0 }
    const targets = fresh.map((receipt) => receipt.target)
    const dropIfMissing = fresh.filter((receipt) => !receipt.reused && receipt.existed === false).map((receipt) => receipt.target)
    const expectedText = exec.name === 'write' ? exec.arguments?.content
      : exec.name === 'str_replace_editor' && exec.arguments?.command === 'create' ? exec.arguments.file_text : undefined
    return store.confirm({ sessionId, anchorSeq, targets, dropIfMissing, failed: result?.isError !== false, expectedText })
  }

  // A restore and its log marker form one operation, even across multiple viewers.
  const pending = new Set()
  const exclusive = operation => async request => {
    const id = request.sessionId
    if (pending.has(id)) throw failure(409, '该会话正在处理回撤，请稍后再试。', 'rewind-busy')
    pending.add(id)
    try {
      return await operation(request)
    } finally {
      pending.delete(id)
    }
  }

  return { plan, apply: exclusive(apply), resume: exclusive(resume), cuts, capture, confirm }
}

/**
 * 区间里用户自己发的消息条数（排除注入给模型的上下文消息与助手消息）。
 * @param events - 按 seq 连续排列的事件。
 * @param shadowed - 被替换的 surface 节点序号。
 * @returns 用户消息条数。
 */
function humanMessages(events, shadowed) {
  let count = 0
  for (const seq of shadowed) {
    if (isHumanUserMessage(events[seq])) count += 1
  }
  return count
}
