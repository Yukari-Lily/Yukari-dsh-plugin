/** 回撤区间在 flow item 上的标记：`sessionId:seq`。 */
const REWIND_ATTR = 'data-yk-rewind'

/** 一条会话里已经生效的回撤区间缓存。 */
const rewindCuts = new Map()
/** 正在取回撤区间的会话。 */
const rewindLoading = new Map()
/** 取失败的会话与剩余重试次数。 */
const rewindRetries = new Map()
const rewindScopes = new Map()
const cutListeners = new Map()
const emptyCuts = []
/** 回撤区间的缓存上限：只记最近打开过的会话，避免长会话列表把 Map 撑爆。 */
const REWIND_CACHE_SESSIONS = 50

/** 记一个会话的回撤区间，超上限先淘汰最早的。 */
function rememberCut(sessionId, cuts) {
  rewindLoading.delete(sessionId)
  rewindRetries.delete(sessionId)
  rewindCuts.delete(sessionId)
  rewindCuts.set(sessionId, cuts)
  for (const notify of cutListeners.get(sessionId) ?? []) notify()
  for (const watcher of rewindScopes.values()) {
    if (watcher.sessionId === sessionId) cuts.length ? watcher.schedule() : watcher.stop()
  }
  while (rewindCuts.size > REWIND_CACHE_SESSIONS) rewindCuts.delete(rewindCuts.keys().next().value)
}

/**
 * 一行在区间计算里需要的信息。
 * @param row - flow item。
 * @returns 节点 key、行上的区间序号（没有或不合法为 null）、所在轮次。
 */
function rowFactsOf(row) {
  const tag = row.getAttribute(REWIND_ATTR)
  const seq = tag === null ? NaN : Number(tag.slice(tag.lastIndexOf(':') + 1))
  return {
    key: row.getAttribute('data-chat-node-key') ?? '',
    tag: Number.isSafeInteger(seq) ? seq : null,
    turn: row.getAttribute('data-chat-turn'),
  }
}

/**
 * 一条回撤区间要隐藏哪几行。
 *
 * 终点只认区间自己的内容：命中消息 id 的行，或打上区间序号的行。不能用"下一条
 * 打了标记的行"去推——回撤之后追加的行（`/compact` 的命令卡片、压缩检查点、
 * 注入行）既没有按钮也没有标记，按那种推法会被算进区间，界面上就是提示刚出现
 * 又消失。两者都命中不到时返回 null，宁可少藏也不误藏。
 * @param rows - `rowFactsOf` 的结果，按界面顺序。
 * @param cut - 宿主给的区间 `{ start|target, marker, ids }`。
 * @returns `[firstIndex, lastIndex]`，没有可隐藏的行时返回 null。
 */
function rewindHiddenRange(rows, cut) {
  const start = Number.isSafeInteger(cut?.start) ? cut.start : cut?.target
  const marker = Number.isSafeInteger(cut?.marker) ? cut.marker : null
  const ids = Array.isArray(cut?.ids) ? cut.ids : []
  const hits = []
  if (ids.length > 0) {
    const keys = new Set(ids)
    const lengths = [...new Set(ids.map(id => id.length))]
    rows.forEach((row, index) => {
      if (row.key && lengths.some(length => keys.has(row.key.slice(-length)))) hits.push(index)
    })
  }
  if (hits.length > 0) {
    // 助手与工具行也有消息 id，收到最后一个命中就够了；再往后只跟进同一轮里的
    // 容器行（轮尾动作行这类），碰到打了标记的行立刻停。
    let end = hits[hits.length - 1]
    const turn = rows[end].turn
    while (turn !== null && end + 1 < rows.length
      && rows[end + 1].tag === null && rows[end + 1].turn === turn) end += 1
    return [hits[0], end]
  }
  if (!Number.isSafeInteger(start) || marker === null) return null
  let first = -1
  let last = -1
  rows.forEach((row, index) => {
    if (row.tag === null || row.tag < start || row.tag > marker) return
    if (first === -1) first = index
    last = index
  })
  return first === -1 ? null : [first, last]
}

// Localized labels used by DSH's TurnNavigator `<nav>` rail.
const TURN_RAIL_LABELS = new Set([
  '轮次导航', 'Turn navigation', 'ターン移動', 'Navegación por turnos',
  'Navigation entre les tours', 'Rundennavigation', 'Навигация по ходам', 'Navegação entre turnos',
])

// One observer per visible transcript, only while it actually has cuts.
function watchTranscript(scope, sessionId) {
  let watcher = rewindScopes.get(scope)
  if (!watcher) {
    const hidden = new Map()
    let observer, frame
    const reveal = row => {
      if (row.style.display === 'none') row.style.display = hidden.get(row)
      hidden.delete(row)
    }
    const stop = () => {
      observer?.disconnect()
      observer = undefined
      if (frame !== undefined) cancelAnimationFrame(frame)
      frame = undefined
      for (const row of hidden.keys()) reveal(row)
    }
    const update = () => {
      frame = undefined
      if (scope.getAttribute('data-conversation-session') !== sessionId) return stop()
      const cuts = rewindCuts.get(sessionId) ?? []
      const list = [...scope.querySelectorAll('[data-chat-flow-key]')]
      const facts = list.map(rowFactsOf)
      const wanted = new Set()
      const hiddenTurns = new Set()
      for (const cut of cuts) {
        const range = rewindHiddenRange(facts, cut)
        if (range) for (let i = range[0]; i <= range[1]; i++) wanted.add(list[i])
        if (Array.isArray(cut?.turns)) {
          for (const turn of cut.turns) if (Number.isSafeInteger(turn)) hiddenTurns.add(turn)
        }
      }
      if (hiddenTurns.size > 0) {
        for (const nav of scope.querySelectorAll('nav')) {
          if (!TURN_RAIL_LABELS.has(nav.getAttribute('aria-label'))) continue
          for (const mark of nav.querySelectorAll('button[data-index]')) {
            const match = /\d+/.exec(mark.getAttribute('aria-label') ?? '')
            if (match && hiddenTurns.has(Number(match[0]))) wanted.add(mark)
          }
        }
      }
      for (const row of hidden.keys()) if (!wanted.has(row)) reveal(row)
      for (const row of wanted) {
        if (row.style.display === 'none') continue
        if (!hidden.has(row)) hidden.set(row, row.style.display)
        row.style.display = 'none'
      }
      observer?.takeRecords()
    }
    const schedule = () => {
      if (!rewindCuts.get(sessionId)?.length) return
      if (!observer) {
        observer = new MutationObserver(records => {
          if (records.some(r => r.type === 'childList'
            ? [...r.addedNodes, ...r.removedNodes].some(node => node.nodeType === 1 &&
              (node.hasAttribute('data-chat-flow-key') || node.hasAttribute('data-index')
                || node.tagName === 'NAV' || node.querySelector('[data-chat-flow-key], nav, button[data-index]')))
            : r.attributeName !== 'style' || hidden.has(r.target))) schedule()
        })
        observer.observe(scope, { childList: true, subtree: true, attributes: true,
          attributeFilter: ['style', 'aria-label', 'data-chat-node-key', 'data-chat-flow-key', 'data-chat-turn'] })
      }
      if (frame === undefined) frame = requestAnimationFrame(update)
    }
    watcher = { count: 0, sessionId, schedule, stop }
    rewindScopes.set(scope, watcher)
  }
  watcher.count++
  watcher.schedule()
  loadRewindCuts(sessionId)
  return () => {
    if (--watcher.count === 0) {
      watcher.stop()
      rewindScopes.delete(scope)
    }
  }
}

/**
 * 把撤下的那条消息放回输入框：只在输入框为空时回填，不覆盖已有草稿。
 * 文本走宿主的 setDraft，图片按附件 id 走 addAttachments——都是官方输入面动作，
 * 所以格式与附件元数据都保留。
 * @param sessionId - 会话 id。
 * @param content - 消息文本、图片附件 id 与输入面动作。
 */
function refill(sessionId, { text, images, inputActions }) {
  if (inputActions === undefined || inputActions === null) {
    console.warn('[yukari-rewind] 输入面动作不可用，撤下的消息没有回填到输入框')
    return
  }
  const scope = document.querySelector(`[data-conversation-session="${sessionId}"]`)
  const composer = scope?.querySelector('[data-composer-input]')
  if (composer !== null && composer !== undefined && composer.textContent.trim() !== '') return
  try {
    if (typeof text === 'string' && text !== '' && typeof inputActions.setDraft === 'function') inputActions.setDraft(text)
    if (Array.isArray(images) && images.length > 0 && typeof inputActions.addAttachments === 'function') inputActions.addAttachments(images)
  } catch {
    /* 输入面锁定（正在发送）时保持原样，不阻断回撤 */
  }
}

/** 还原所有被隐藏的行。 */
function releaseRewindHiding() {
  for (const watcher of rewindScopes.values()) watcher.stop()
  rewindScopes.clear()
}

/** 取一个会话的回撤区间；取不到时按"没有区间"处理，并留重试次数。 */
function loadRewindCuts(sessionId) {
  if (rewindCuts.has(sessionId) || rewindLoading.has(sessionId)) return
  const left = rewindRetries.get(sessionId) ?? 3
  if (left <= 0) return
  rewindRetries.set(sessionId, left - 1)
  while (rewindRetries.size > REWIND_CACHE_SESSIONS) rewindRetries.delete(rewindRetries.keys().next().value)
  const request = Symbol()
  rewindLoading.set(sessionId, request)
  getJson(`${API.rewind}/cuts?sessionId=${encodeURIComponent(sessionId)}`)
    .then((payload) => {
      if (rewindLoading.get(sessionId) !== request) return
      rememberCut(sessionId, Array.isArray(payload.cuts) ? payload.cuts : [])
    })
    .catch((error) => {
      // 组件关掉或接口不可用：不隐藏任何行，也别把行藏错。
      if (error?.status !== 404) console.warn('[yukari-rewind] 取回撤区间失败', error)
    })
    .finally(() => { if (rewindLoading.get(sessionId) === request) rewindLoading.delete(sessionId) })
}

// DSH 压缩时可以保留最近几轮。只认已落地的检查点实际替换的序号，
// 不用检查点的位置推断范围。每个会话共用一个订阅，流式输出不重扫历史。
const compactions = new WeakMap()
const noCompactions = { has: () => false, subscribe: () => () => {} }

function compactionsOf(source) {
  if (typeof source?.getSnapshot !== 'function' || typeof source.subscribe !== 'function') return noCompactions
  const cached = compactions.get(source)
  if (cached) return cached
  const covered = new Set()
  const listeners = new Set()
  let revision = -1
  let unsubscribe
  const refresh = () => {
    const snapshot = source.getSnapshot()
    if (revision === snapshot.revision) return false
    const change = snapshot.change
    const reset = revision < 0 || snapshot.revision !== revision + 1 || !change || change.kind === 'replace'
    revision = snapshot.revision
    if (reset) covered.clear()
    const before = covered.size
    const entries = reset ? snapshot.entries : change.entries
    for (const { event } of entries ?? []) {
      if (event.type !== 'user/message' || event.surfaceOp?.op !== 'replace'
        || event.data?.source?.kind !== 'compact-checkpoint') continue
      for (const seq of event.sourceEventSeqs ?? []) covered.add(seq)
    }
    return reset || covered.size !== before
  }
  const index = {
    has(seq) {
      if (!unsubscribe) refresh()
      return covered.has(seq)
    },
    subscribe(listener) {
      listeners.add(listener)
      if (!unsubscribe) {
        unsubscribe = source.subscribe(() => {
          if (refresh()) for (const notify of listeners) notify()
        })
        refresh()
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) {
          unsubscribe()
          unsubscribe = undefined
          covered.clear()
          revision = -1
        }
      }
    },
  }
  compactions.set(source, index)
  return index
}

/**
 * 回撤按钮：挂在用户消息的操作行里，点开就地确认，确认后调用 Host。
 * @param props - 文案与消息序号。
 */
function RewindButton({ t, seq, text, images, inputActions }) {
  const [phase, setPhase] = React.useState('idle')
  const [plan, setPlan] = React.useState(null)
  const [failure, setFailure] = React.useState('')
  const [placement, setPlacement] = React.useState(null)
  const requestId = React.useRef(0)
  const rootRef = React.useRef(null)
  const buttonRef = React.useRef(null)
  const panelRef = React.useRef(null)
  const mountedRef = React.useRef(true)
  React.useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const sessionOf = () => rootRef.current?.closest('[data-conversation-session]')?.getAttribute('data-conversation-session') ?? ''

  /** 面板贴着按钮放：下方放不下就翻到上方，左右夹在视口内。 */
  const place = () => {
    const rect = buttonRef.current?.getBoundingClientRect()
    if (rect === undefined) return
    const width = Math.min(268, window.innerWidth - 16)
    const left = Math.min(Math.max(8, rect.right - width), window.innerWidth - width - 8)
    const below = window.innerHeight - rect.bottom - 10
    const above = rect.top - 10
    if (below < 180 && above > below) {
      setPlacement({ left, width, bottom: window.innerHeight - rect.top + 6, maxHeight: Math.max(120, above) })
      return
    }
    setPlacement({ left, width, top: rect.bottom + 6, maxHeight: Math.max(120, below) })
  }

  // 行内打上会话与序号，隐藏逻辑靠它对齐区间。
  React.useEffect(() => {
    const element = rootRef.current
    if (element === null) return undefined
    const scope = element.closest('[data-conversation-session]')
    const sessionId = sessionOf()
    if (!scope || !sessionId) return
    const row = element.closest('[data-chat-flow-key]')
    const tag = `${sessionId}:${seq}`
    row?.setAttribute(REWIND_ATTR, tag)
    const release = watchTranscript(scope, sessionId)
    return () => {
      if (row?.getAttribute(REWIND_ATTR) === tag) row.removeAttribute(REWIND_ATTR)
      release()
    }
  }, [seq])

  // 面板打开时跟随滚动与缩放重新定位，避免露出一半。
  React.useEffect(() => {
    if (phase === 'idle') return undefined
    place()
    const update = () => place()
    const pointerDown = (event) => {
      if (rootRef.current?.contains(event.target) || panelRef.current?.contains(event.target)) return
      if (phase !== 'busy') close()
    }
    const keyDown = (event) => {
      if (event.key === 'Escape' && phase !== 'busy') {
        close()
        buttonRef.current?.focus()
      }
    }
    window.addEventListener('scroll', update, true)
    window.addEventListener('resize', update)
    document.addEventListener('pointerdown', pointerDown)
    document.addEventListener('keydown', keyDown)
    return () => {
      window.removeEventListener('scroll', update, true)
      window.removeEventListener('resize', update)
      document.removeEventListener('pointerdown', pointerDown)
      document.removeEventListener('keydown', keyDown)
    }
  }, [phase])

  /** 失败信息带上状态码：界面上一眼能看出是哪个环节被拒。 */
  const describe = (error) => `${messageOf(error)}${Number.isInteger(error?.status) ? `（HTTP ${error.status}）` : ''}`

  const open = async (notice = '') => {
    const id = ++requestId.current
    setPlan(null)
    setFailure(typeof notice === 'string' ? notice : '')
    place()
    setPhase('confirm')
    try {
      const payload = await postJson(`${API.rewind}/plan`, { sessionId: sessionOf(), seq })
      if (mountedRef.current && requestId.current === id) setPlan(payload)
    } catch (error) {
      if (mountedRef.current && requestId.current === id) setFailure(describe(error))
    }
  }

  const close = () => {
    requestId.current++
    setPhase('idle')
    setPlan(null)
    setFailure('')
  }

  const run = async (mode) => {
    if (!plan || phase === 'busy') return
    setPhase('busy')
    setFailure('')
    const sessionId = sessionOf()
    try {
      const payload = plan.recovery
        ? await postJson(`${API.rewind}/restore`, { sessionId, seq, mode })
        : await postJson(`${API.rewind}/apply`, { sessionId, seq, restoreFiles: true, planToken: plan.planToken })
      if (Array.isArray(payload.cuts)) {
        rememberCut(sessionId, payload.cuts)
        refill(sessionId, { text, images, inputActions })
      }
      close()
    } catch (error) {
      if (mountedRef.current) await open(describe(error))
    }
  }

  // 「撤下几条」按用户自己发的消息数算：一次对话带多少工具行不该算进去。
  const count = plan?.human || plan?.hidden
  const hint = plan?.marked ? t('rwFlushing') : plan?.rollbackOnly ? t('rwLegacy') : plan?.recovery ? t('rwPending') : plan === null
      ? t('rwBusy')
      : plan.files.length === 0
        ? fill(t('rwHintNoFiles'), { n: count })
        : fill(t('rwHint'), { n: count, m: plan.files.length })

  return h(
    'span',
    { className: 'yk-rewind', ref: rootRef },
    h(
      Tooltip,
      { label: t('rwButton'), side: 'bottom', portal: true },
      h(
        'button',
        {
          ref: buttonRef,
          type: 'button',
          className: 'yk-rewindBtn',
          'aria-label': t('rwButton'),
          'aria-expanded': phase !== 'idle' ? 'true' : 'false',
          onClick: phase === 'idle' ? open : close,
        },
        h(RewindIcon),
      ),
    ),
    phase === 'idle' || placement === null
      ? null
      : ReactDOM.createPortal(
          h(
            'div',
            {
              ref: panelRef,
              className: 'yk-rewindPanel',
              role: 'alertdialog',
              // macOS Desktop 只对 data-window-drag 行内的控件免拖拽；挂在 body 上的
              // 浮层没有布局盒，必须自己声明可视区域，否则点按钮会拖动窗口。
              'data-window-drag-exclude': '',
              'aria-label': t('rwTitle'),
              style: {
                left: `${placement.left}px`,
                width: `${placement.width}px`,
                ...(placement.top === undefined ? { bottom: `${placement.bottom}px` } : { top: `${placement.top}px` }),
                maxHeight: `${placement.maxHeight}px`,
              },
            },
          h('div', { className: 'yk-rewindTitle' }, t('rwTitle')),
          failure && h('div', { className: 'yk-rewindHint yk-rewindError', role: 'alert' }, failure),
          (plan || !failure) && h('div', { className: 'yk-rewindHint' }, hint),
          plan?.expired > 0 && h('div', { className: 'yk-rewindHint' }, fill(t('rwExpired'), { n: plan.expired })),
          (plan?.files.length || plan?.skipped?.length) ? h('details', { className: 'yk-rewindFiles' },
            h('summary', null, fill(t('rwChanges'), { n: plan.files.length, m: plan.skipped?.length ?? 0 })),
            ...plan.files.map(item => h('div', { key: item.path }, t(item.action === 'delete' ? 'rwDelete' : 'rwWrite'), ' · ', item.path)),
            ...(plan.skipped ?? []).map(item => h('div', { key: item.path }, t('rwSkip'), ' · ', item.path, ' (',
              Object.hasOwn(zh, 'rwSkip_' + item.reason) ? t('rwSkip_' + item.reason) : item.reason, ')')),
          ) : null,
          h(
            'div',
            { className: 'yk-rewindActions' },
            h('button', { type: 'button', className: 'yk-rewindCancel', onClick: close, disabled: phase === 'busy' }, t('cancel')),
            plan?.recovery && !plan.marked && h('button', { type: 'button', className: 'yk-rewindCancel', onClick: () => run('rollback'), disabled: phase === 'busy' }, t('rwRollback')),
            !plan?.rollbackOnly && h('button', { type: 'button', className: 'yk-rewindGo', onClick: () => run('continue'), disabled: phase === 'busy' || plan === null }, t(plan?.recovery ? 'rwContinue' : 'rwApply')),
          ),
        ),
        document.body,
      ),
  )
}

// DSH 0.3 merges loaded and paged turns before handing them to a virtual
// navigator. Filter at this boundary so its offsets, previews and keyboard
// navigation all use the same list. Never edit the host's session history.
function withRewindTurns(official) {
  return function ChatWithRewind(props) {
    const id = props.sessionId
    const subscribe = React.useCallback(notify => {
      if (!id) return () => {}
      const listeners = cutListeners.get(id) ?? new Set()
      cutListeners.set(id, listeners)
      listeners.add(notify)
      loadRewindCuts(id)
      return () => {
        listeners.delete(notify)
        if (!listeners.size) cutListeners.delete(id)
      }
    }, [id])
    const cuts = React.useSyncExternalStore(subscribe, () => rewindCuts.get(id) ?? emptyCuts)
    const view = official(props)
    const children = view?.props?.children
    const rail = Array.isArray(children) && children.find(child => React.isValidElement(child)
      && Array.isArray(child.props.items) && typeof child.props.onNavigate === 'function'
      && 'activeTurn' in child.props && 'busyTurn' in child.props)
    const items = rail?.props?.items
    const visible = React.useMemo(() => {
      if (!items || !cuts.length) return items
      const removed = new Set(cuts.flatMap(cut => cut.turns ?? []))
      return removed.size ? items.filter(item => !removed.has(item.turn)) : items
    }, [items, cuts])
    if (items === visible || !React.isValidElement(view)) return view
    return React.cloneElement(view, null, ...children.map(child =>
      child === rail ? React.cloneElement(child, { items: visible }) : child))
  }
}

/** 取一个槽项组件的渲染函数（剥掉 memo / forwardRef）。 */
function rendererOf(component) {
  if (typeof component === 'function') return component
  const inner = component?.type
  return typeof inner === 'function' ? inner : undefined
}

/**
 * 接管 `conversation.chat.node` 里 user / steering 两行的渲染身份，把回撤按钮
 * 通过官方操作行的 `extraActions` 塞进去。宿主换形状时原样返回官方元件，
 * 最坏是按钮不出现，而不是把行渲染坏。
 * @param ctx - 客户端根上下文。
 * @param t - 文案。
 */
function installRewindAction(ctx, t) {
  const slots = ctx.slots
  if (slots === undefined || typeof slots.entries !== 'function') return () => {}
  const sessions = ctx.get?.('sessions')
  const keys = new Set(['user', 'steering'])
  const taken = new Map()

  const withAction = (official) =>
    function RowWithRewind(props) {
      const row = official(props)
      const data = props?.node?.data
      const index = compactionsOf(props?.sessionId && sessions?.binding?.(props.sessionId)?.eventSource)
      const compacted = React.useSyncExternalStore(index.subscribe, () => index.has(data?.seq))
      if (compacted || typeof data?.seq !== 'number' || !React.isValidElement(row)) return row
      const blocks = Array.isArray(data.content) ? data.content : []
      const buildActions = row.props?.actions
      if (typeof buildActions !== 'function') return row
      const wrapped = (value) => {
        const actionsRow = buildActions(value)
        if (!React.isValidElement(actionsRow)) return actionsRow
        try {
          const text = blocks.map((block) => (block?.type === 'text' && typeof block.text === 'string' ? block.text : '')).join('')
          const images = blocks
            .filter((block) => block?.type === 'image' && typeof block.attachment?.attachmentId === 'string')
            .map((block) => block.attachment.attachmentId)
          const button = h(RewindButton, { key: 'yk-rewind', t, seq: data.seq, text, images, inputActions: props.inputActions })
          const existing = actionsRow.props?.extraActions
          return React.cloneElement(actionsRow, { extraActions: h(React.Fragment, null, existing, button) })
        } catch {
          return actionsRow
        }
      }
      return React.cloneElement(row, { actions: wrapped })
    }

  const takeOver = (entry, wrap) => {
    if (taken.has(entry)) return false
    const official = rendererOf(entry.component)
    if (official === undefined) return false
    const replacement = wrap(official)
    taken.set(entry, { original: entry.component, replacement })
    entry.component = replacement
    return true
  }

  const sync = () => {
    for (const entry of slots.entries('conversation.chat.node')) {
      const key = entry?.options?.key
      if (key === undefined || !keys.has(key)) continue
      takeOver(entry, withAction)
    }
    for (const entry of slots.entries('conversation.view') ?? []) {
      if (entry?.options?.id === 'chat') takeOver(entry, withRewindTurns)
    }
  }
  sync()
  const unsubscribe = typeof slots.subscribe === 'function' ? slots.subscribe('conversation.chat.node', sync) : undefined
  const offView = slots.subscribe?.('conversation.view', sync)
  return () => {
    if (typeof unsubscribe === 'function') unsubscribe()
    if (typeof offView === 'function') offView()
    for (const [entry, record] of taken) {
      if (entry.component === record.replacement) entry.component = record.original
    }
    taken.clear()
    releaseRewindHiding()
    rewindLoading.clear()
    rewindCuts.clear()
    cutListeners.clear()
    rewindRetries.clear()
  }
}

/** 回撤组件单独开关，探测不读会话。 */
async function probeRewind() {
  try {
    await getJson(`${API.rewind}/state`)
    return true
  } catch (error) {
    return !error?.off && error?.status !== 404
  }
}

/** 安装回撤：注入样式、宿主半可用时接管行、跟随 DOM 变化重算隐藏。 */
function mountRewind(ctx, t) {
  const style = document.createElement('style')
  style.setAttribute('data-yk-rewind', '')
  style.textContent = REWIND_STYLES
  document.head.appendChild(style)

  const teardown = installRewindAction(ctx, t)
  let stopped = false

  const stop = () => {
    if (stopped) return
    stopped = true
    teardown()
    style.remove()
  }
  probeRewind().then(available => { if (!available) stop() })
  return stop
}
