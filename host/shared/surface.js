/** 能进入 surface 的消息事件类型。 */
export const SURFACE_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])

/** 事件是否按追加方式进入 surface。 */
const appended = (event) => event.surfaceOp === 'append'

/** 事件是否带着一段替换区间。 */
const replaced = (event) => event.surfaceOp !== null && typeof event.surfaceOp === 'object'

/**
 * 算出一条日志当前的 surface 序号序列。
 * @param events - 按 seq 连续排列的事件。
 * @returns surface 上每个节点的事件序号，按对话顺序。
 */
export function surfaceNodes(events) {
  const nodes = []
  for (const event of events) {
    if (!SURFACE_TYPES.has(event?.type)) continue
    if (appended(event)) {
      nodes.push(event.seq)
      continue
    }
    if (!replaced(event)) continue
    const { startSeq, endSeq } = event.surfaceOp
    const start = nodes.indexOf(startSeq)
    const end = nodes.indexOf(endSeq)
    // 折叠只处理当前日志：区间两端必须都还在 surface 上。
    if (start === -1 || end === -1 || start > end) continue
    nodes.splice(start, end - start + 1, event.seq)
  }
  return nodes
}
