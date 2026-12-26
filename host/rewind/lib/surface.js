/**
 * 会话 surface 的折叠，以及"从这里回撤"的区间计算。
 *
 * 宿主日志是 append-only 的：模型真正看到的是 surface —— 日志里带 surfaceOp
 * 标记的消息事件按替换规则叠出来的序列。回撤要做的是把"这条用户消息到 surface
 * 末尾"整段替换成一条标记消息，所以先把当前 surface 算出来。
 *
 * 这里只实现折叠本身，不依赖宿主包：事件数组进，序号数组出。
 * @module yukari-dsh-plugin/rewind/surface
 */

import { isRewindMarker } from './marker.js'

import { surfaceNodes } from '../../shared/surface.js'
export { surfaceNodes, SURFACE_TYPES } from '../../shared/surface.js'

/**
 * 计算回撤到某条消息时要替换掉的 surface 区间。
 *
 * 目标消息本身也在区间里：它从对话中收起，内容回到输入框（图片按附件 id 一起带
 * 回去）。区间一直取到 surface 末尾。
 * @param events - 按 seq 连续排列的事件。
 * @param targetSeq - 目标用户消息的序号。
 * @returns `{ startSeq, endSeq, shadowed }`，目标不在 surface 上时返回 null。
 */
export function planCut(events, targetSeq) {
  const nodes = surfaceNodes(events)
  const index = nodes.indexOf(targetSeq)
  if (index === -1) return null
  const shadowed = nodes.slice(index)
  return { startSeq: targetSeq, endSeq: shadowed[shadowed.length - 1], shadowed }
}

/**
 * 一条消息事件在界面节点里的 id；界面用 `${kind.length}:${kind}${id}` 做节点 key。
 * @param event - 任意事件。
 * @returns 消息 id，或 null。
 */
export function messageIdOf(event) {
  if (event?.type === 'user/message') return typeof event.data?.id === 'string' ? event.data.id : null
  if (event?.type === 'assistant/message' || event?.type === 'tool/result') {
    return typeof event.data?.message?.id === 'string' ? event.data.message.id : null
  }
  return null
}

/**
 * 从日志里已有的标记事件推导出每一次回撤的区间。
 *
 * `ids` 是被隐藏节点里的消息 id：界面按 DOM 节点 key 的后缀匹配它们，比按序号
 * 打标记更稳（重新渲染、滚动、多容器都不会错位）。`turns` 是被整轮撤掉的轮次号，
 * 供左侧轮次快捷跳转栏同步隐藏；仅撤掉轮中 steering 消息时不会误藏整轮。
 * @param events - 按 seq 连续排列的事件。
 * @returns `[{ start, target, marker, ids, turns }]`：start 是第一个被隐藏的节点
 *   （`target` 是同值兼容别名），marker 是标记事件，ids 是可匹配的消息 id 列表，
 *   turns 是应从轮次导航中隐藏的轮次号列表。
 */
export function cutsOf(events) {
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  const turnRecords = []
  let activeTurn = null
  for (const event of events) {
    if (event?.type === 'turn/start' && Number.isSafeInteger(event.data?.turn)) {
      activeTurn = { turn: event.data.turn, startSeq: event.seq, openingUserSeq: null, contentSeqs: [] }
      turnRecords.push(activeTurn)
      continue
    }
    if (event?.type === 'turn/end') {
      activeTurn = null
      continue
    }
    if (!activeTurn) continue
    // A next-step message also has source.kind=user. Once the turn has
    // produced an answer, its first human message can only be steering.
    if (event?.type === 'assistant/message' || event?.type === 'tool/result') activeTurn.responded = true
    if (event?.type === 'user/message' && event.data?.source?.kind === 'user' && activeTurn.openingUserSeq === null && !activeTurn.responded) {
      activeTurn.openingUserSeq = event.seq
    }
    if (event?.type === 'user/message' || event?.type === 'assistant/message' || event?.type === 'tool/result') {
      activeTurn.contentSeqs.push(event.seq)
    }
  }
  const cuts = []
  for (const event of events) {
    if (!isRewindMarker(event)) continue
    const { startSeq } = event.surfaceOp
    if (!Number.isSafeInteger(startSeq)) continue
    const sourceSeqs = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : []
    const shadowed = new Set(sourceSeqs)
    const ids = sourceSeqs
      .map((seq) => messageIdOf(bySeq.get(seq)))
      .filter((id) => typeof id === 'string' && id !== '')
    const turns = turnRecords
      .filter((record) => (record.openingUserSeq !== null
        ? shadowed.has(record.openingUserSeq)
        : (record.startSeq > startSeq && record.startSeq < event.seq)
          || (record.contentSeqs.length > 0 && record.contentSeqs.every(seq => shadowed.has(seq)))))
      .map((record) => record.turn)
    cuts.push({ start: startSeq, target: startSeq, marker: event.seq, ids, turns })
  }
  return cuts
}
