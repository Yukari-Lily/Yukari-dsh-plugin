/* ----------------------------------------------------------------- shell */

const TABS = ['overview', 'chats', 'sites', 'files', 'rules', 'skills', 'presets', 'proxy', 'github', 'browser', 'purge', 'runtime']
const TAB_STORAGE_KEY = 'yukari-dsh-plugin:tab'
const TAB_LABEL = { overview: 'tabOverview', chats: 'tabChats', sites: 'tabSites', files: 'tabFiles', rules: 'tabRules', skills: 'tabSkills', presets: 'tabPresets', proxy: 'tabProxy', github: 'tabGithub', browser: 'compBrowser', purge: 'tabPurge', runtime: 'tabRuntime' }
const TAB_ICON = { overview: OverviewIcon, chats: ChatIcon, sites: SitesIcon, files: FolderIcon, rules: RulesIcon, skills: SkillIcon, presets: PresetsIcon, proxy: RouteIcon, github: GithubIcon, browser: GlobeIcon, purge: PurgeIcon, runtime: PowerIcon }

function readStoredTab() {
  try {
    const stored = window.localStorage.getItem(TAB_STORAGE_KEY)
    return stored !== null && TABS.includes(stored) ? stored : 'overview'
  } catch {
    return 'overview'
  }
}

/** 重启意图的落盘键；值里带当前 Host 的启动标识。 */
const RESTART_KEY = 'yukari-dsh-plugin:restarting'

/** 一份重启意图两分钟内有效：超时说明这次重启根本没发生。 */
const RESTART_TTL_MS = 120000

/**
 * 读回未完成的重启意图。
 *
 * 更新插件会换掉 `client.js`，客户端模块随即重载、面板整体重建；只把
 * "正在重启"放在内存里的结果就是重建之后回到主界面，还要再点一次重启。
 * @returns `{ at, bootId }`，没有或已过期时为 null。
 */
function readRestart() {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(RESTART_KEY) ?? 'null')
    if (parsed === null || typeof parsed !== 'object') return null
    const at = Number(parsed.at)
    if (!Number.isFinite(at) || Date.now() - at > RESTART_TTL_MS) return null
    return { at, bootId: typeof parsed.bootId === 'string' && parsed.bootId !== '' ? parsed.bootId : null }
  } catch {
    return null
  }
}

/** 记下"正在重启"，返回同一条记录。 */
function markRestart(bootId) {
  const value = { at: Date.now(), bootId: typeof bootId === 'string' && bootId !== '' ? bootId : null }
  try {
    window.localStorage.setItem(RESTART_KEY, JSON.stringify(value))
  } catch {
    /* 存不下只是少一次跨重载的恢复 */
  }
  return value
}

function clearRestart() {
  try {
    window.localStorage.removeItem(RESTART_KEY)
  } catch {
    /* 同上 */
  }
}

/**
 * 更新提示里的目标版本。
 *
 * 远端版本号取不到时只剩 commit 可信；此时显示当前版本会让人以为目标就是旧版，
 * 而那正是更新反复回滚时界面上看到的东西。
 */
function updateTargetLabel(info) {
  const commit = typeof info?.latestCommit === 'string' && info.latestCommit !== '' ? ` (${info.latestCommit})` : ''
  return info?.latestKnown === false ? commit.trim() : `v${info?.latest ?? ''}${commit}`
}

/** Header update control: check first, then offer the update, then the restart. */
function UpdateControl({ t, components, onRestart, onFailure }) {
  const [phase, setPhase] = React.useState('idle')
  const [info, setInfo] = React.useState(null)
  const [message, setMessage] = React.useState('')

  React.useEffect(() => {
    if (phase !== 'latest') return undefined
    const timer = setTimeout(() => setPhase('idle'), 4000)
    return () => clearTimeout(timer)
  }, [phase])

  const fail = (text) => {
    setMessage(text)
    setPhase('error')
    // 顶栏胶囊会省略号截断，完整原因交给面板另起一行显示。
    onFailure?.(text)
  }

  const check = async () => {
    setPhase('checking')
    onFailure?.(null)
    try {
      const payload = await getJson(API.update)
      setInfo(payload.update)
      // 非 GitHub 来源的副本没有远端版本可比，`available` 恒为 false，只能按来源提示重装。
      setPhase(payload.update.pendingRestart ? 'pending' : payload.update.updatable === false ? 'manual' : payload.update.available ? 'available' : 'latest')
    } catch (error) {
      fail(fill(t('upFailed'), { error: messageOf(error) }))
    }
  }

  const update = async () => {
    setPhase('updating')
    onFailure?.(null)
    try {
      // 同一次请求允许 Host 在必须重启时直接安排；HMR 已应用的新版不再重启。
      // 若确需重启，Host 会在写回响应之后执行，客户端重载不会丢掉这一步。
      const payload = await postJson(API.update, { restart: true })
      setInfo({ ...payload.update, installed: payload.installed ?? payload.update?.installed })
      if (payload.restarted === true) {
        onRestart()
        return
      }
      setPhase(payload.updated ? (payload.update?.pendingRestart ? 'pending' : 'done') : 'latest')
    } catch (error) {
      fail(fill(t('upUpdateFailed'), { error: messageOf(error) }))
    }
  }

  const restart = async () => {
    try {
      await requestRestart(components)
      onRestart()
    } catch (error) {
      fail(fill(t('upUpdateFailed'), { error: messageOf(error) }))
    }
  }

  // 手动更新的提示按来源分开：npm 副本去「插件」页选版本，安装包副本只能重装新版本。
  const manualText = info?.sourceKind === 'registry' ? 'upManualNpm' : info?.sourceKind === 'tarball' ? 'upManualPackage' : 'upManual'

  const status =
    phase === 'checking' ? { kind: 'busy', text: t('upChecking') }
      : phase === 'updating' ? { kind: 'busy', text: t('upUpdating') }
        : phase === 'latest' ? { kind: 'ok', text: t('upLatest') }
          : phase === 'available' ? { kind: 'warn', text: fill(t('upAvailable'), { version: updateTargetLabel(info) }), action: h('button', { type: 'button', className: 'yk-btn yk-btn-solid yk-btn-sm', onClick: update }, t('upNow')) }
            : phase === 'manual' ? { kind: 'warn', text: t(manualText) }
              : phase === 'done' ? { kind: 'ok', text: fill(t('upDone'), { version: `v${info?.installed ?? info?.latest ?? ''}` }) }
              : phase === 'pending' ? {
                kind: 'warn',
                text: fill(t(info?.restartSupported === false ? 'upPendingManual' : 'upPending'), { version: `v${info?.installed ?? info?.latest ?? ''}` }),
                action: info?.restartSupported === false
                  ? null
                  : h('button', { type: 'button', className: 'yk-btn yk-btn-solid yk-btn-sm', onClick: restart }, h(PowerIcon, { width: 13, height: 13 }), t('upRestart')),
              }
                : phase === 'error' ? { kind: 'error', text: message }
                  : null

  // One pill that changes in place: idle → checking → result (→ updating → restart).
  const idleLike = status === null
  const clickable = idleLike || phase === 'latest' || phase === 'error'
  return h(
    'div',
    { className: 'yk-update', role: 'status', 'aria-live': 'polite' },
    h(
      clickable ? 'button' : 'div',
      {
        ...(clickable ? { type: 'button', onClick: check, title: t('upCheck') } : {}),
        className: `yk-updatePill${status === null ? '' : ` yk-updateStatus-${status.kind}`}${clickable ? ' yk-updatePill-click' : ''}`,
      },
      idleLike
        ? h(React.Fragment, null, h(RefreshIcon, { width: 13, height: 13 }), h('span', null, t('upCheck')))
        : h(
            React.Fragment,
            null,
            status.kind === 'busy' ? h(Spinner, { size: 13 }) : status.kind === 'ok' ? h(CheckIcon, { width: 13, height: 13 }) : null,
            h('span', { className: 'yk-updateText', title: status.text }, status.text),
          ),
      !clickable && status?.action ? status.action : null,
      phase === 'manual'
        ? h('button', { type: 'button', className: 'yk-updateDismiss', 'aria-label': t('close'), onClick: () => setPhase('idle') }, h(ClearIcon, { width: 11, height: 11 }))
        : null,
    ),
  )
}

function YukariPanel({ t, ui }) {
  const [tab, setTab] = React.useState(readStoredTab)
  // undefined means the host has not answered yet. null enables the legacy fallback.
  const [overview, setOverview] = React.useState(undefined)
  // 重启意图落盘：更新会重载客户端模块，面板整体重建一次，内存里的状态留不住。
  const [restarting, setRestarting] = React.useState(readRestart)
  // 落盘的意图还没跟当前进程核对过。核对之前不显示等待界面：安装新版本会先
  // 重载客户端模块，整页刷新也可能发生在重启完成之后，那两处留下的意图都属于
  // 一个已经不存在的进程，再显示一次「正在重启」并刷新一次就是白等。
  const [restartSettled, setRestartSettled] = React.useState(() => restarting === null)
  // 顶栏胶囊只能显示一行；失败原因常常很长，另起一行完整显示。
  const [updateError, setUpdateError] = React.useState(null)
  const tabsRef = React.useRef(null)
  // 访问过的标签页保持挂载：切走再回来时草稿、滚动位置与已加载列表都还在。
  // 没访问过的页面不提前挂载，避免一次打开面板就打 11 个请求。
  const [visited, setVisited] = React.useState(() => [readStoredTab()])

  const loadOverview = React.useCallback(async () => {
    try {
      const payload = await getJson(API.overview)
      setOverview(payload.overview ?? null)
      return payload.overview
    } catch {
      setOverview(null)
      return null
    }
  }, [])

  React.useEffect(() => {
    let stopped = false
    loadOverview().then((live) => {
      if (stopped) return
      setRestartSettled(true)
      const intent = readRestart()
      if (intent === null || intent.bootId === null) return
      const boot = live?.bootId
      // 取不到答案说明 Host 正躺着重启，等待界面照旧；取到同一个启动标识说明
      // 写下意图的进程还在，也必须继续等。不一样的才表示重启早就完成了。
      if (typeof boot !== 'string' || boot === '' || boot === intent.bootId) return
      clearRestart()
      setRestarting(null)
    })
    return () => {
      stopped = true
    }
  }, [loadOverview])

  const components = overview?.components ?? null
  const tabs = TABS.filter((key) => key === 'overview' || components === null || Boolean(components[key]))
  const current = tabs.includes(tab) ? tab : 'overview'

  /* The tab strip is wider than the panel: the wheel and a left-button drag
     scroll it sideways, and the fade masks only show on the side that still
     has tabs hidden. */
  React.useEffect(() => {
    const bar = tabsRef.current
    if (!bar) return undefined

    const maxScroll = () => bar.scrollWidth - bar.clientWidth
    const syncFade = () => {
      const max = maxScroll()
      bar.dataset.scrollable = max > 1 ? 'true' : 'false'
      bar.style.setProperty('--yk-navFadeL', bar.scrollLeft > 1 ? '22px' : '0px')
      bar.style.setProperty('--yk-navFadeR', bar.scrollLeft < max - 1 ? '22px' : '0px')
    }

    const onWheel = (event) => {
      if (event.ctrlKey) return
      /* Horizontal deltas already scroll natively; only convert the vertical wheel. */
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
      const max = maxScroll()
      if (max <= 1) return
      const step = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaMode === 2 ? event.deltaY * bar.clientWidth : event.deltaY
      const next = Math.min(max, Math.max(0, bar.scrollLeft + step))
      /* At either end let the page keep its own scrolling. */
      if (next === bar.scrollLeft) return
      bar.scrollLeft = next
      event.preventDefault()
      syncFade()
    }

    /* Drag-to-pan with the left button; a real drag swallows the click so the
       tab under the cursor is not selected by accident. */
    let drag = null
    let swallowClick = false

    const onPointerDown = (event) => {
      if (event.pointerType !== 'mouse' || event.button !== 0) return
      if (maxScroll() <= 1) return
      drag = { id: event.pointerId, x: event.clientX, left: bar.scrollLeft, moved: false }
    }

    const onPointerMove = (event) => {
      if (!drag || event.pointerId !== drag.id) return
      const dx = event.clientX - drag.x
      if (!drag.moved) {
        if (Math.abs(dx) < 4) return
        drag.moved = true
        bar.dataset.dragging = 'true'
        bar.setPointerCapture?.(event.pointerId)
      }
      event.preventDefault()
      bar.scrollLeft = drag.left - dx
      syncFade()
    }

    const onClickCapture = (event) => {
      if (!swallowClick) return
      swallowClick = false
      event.preventDefault()
      event.stopPropagation()
    }

    const endDrag = (event) => {
      if (!drag) return
      const moved = drag.moved
      drag = null
      delete bar.dataset.dragging
      if (bar.hasPointerCapture?.(event.pointerId)) bar.releasePointerCapture?.(event.pointerId)
      if (moved) swallowClick = true
    }

    bar.addEventListener('wheel', onWheel, { passive: false })
    bar.addEventListener('pointerdown', onPointerDown)
    bar.addEventListener('pointermove', onPointerMove)
    bar.addEventListener('pointerup', endDrag)
    bar.addEventListener('pointercancel', endDrag)
    bar.addEventListener('click', onClickCapture, true)
    bar.addEventListener('scroll', syncFade, { passive: true })
    window.addEventListener('resize', syncFade)
    /* The panel lives in a resizable sidebar, so the viewport resizes are not
       enough: watch the strip itself for width changes. */
    const watcher = typeof ResizeObserver === 'function' ? new ResizeObserver(syncFade) : null
    watcher?.observe(bar)
    syncFade()
    return () => {
      watcher?.disconnect()
      bar.removeEventListener('wheel', onWheel)
      bar.removeEventListener('pointerdown', onPointerDown)
      bar.removeEventListener('pointermove', onPointerMove)
      bar.removeEventListener('pointerup', endDrag)
      bar.removeEventListener('pointercancel', endDrag)
      bar.removeEventListener('click', onClickCapture, true)
      bar.removeEventListener('scroll', syncFade)
      window.removeEventListener('resize', syncFade)
    }
  }, [tabs.length])

  const select = React.useCallback((next) => {
    setVisited((current) => (current.includes(next) ? current : [...current, next]))
    setTab(next)
    try {
      window.localStorage.setItem(TAB_STORAGE_KEY, next)
    } catch {
      /* memory only */
    }
  }, [])

  const onTabKeyDown = (event) => {
    const index = tabs.indexOf(current)
    const next =
      event.key === 'ArrowRight' ? (index + 1) % tabs.length
        : event.key === 'ArrowLeft' ? (index - 1 + tabs.length) % tabs.length
          : event.key === 'Home' ? 0
            : event.key === 'End' ? tabs.length - 1
              : null
    if (next === null) return
    event.preventDefault()
    select(tabs[next])
    tabsRef.current?.querySelectorAll('[role="tab"]')?.[next]?.focus()
  }

  /** 登记"正在重启"并进入等待；`bootId` 传当前这份，用来识别新进程。 */
  const onRestart = () => {
    const next = markRestart(overview?.bootId ?? null)
    setRestarting(next)
  }

  /** 一个标签页的内容；由外层 map 负责挂载与隐藏。 */
  const renderTab = (key) =>
    key === 'overview'
      ? h(OverviewTab, { t, components, onGo: select, ready: overview !== undefined })
      : key === 'chats'
        ? h(ChatsTab, { t, ui, active: current === 'chats' })
        : key === 'sites'
          ? h(SitesTab, { t })
          : key === 'files'
            ? h(FilesTab, { t, active: current === 'files' })
            : key === 'rules'
              ? h(RulesTab, { t })
              : key === 'skills'
                ? h(SkillsTab, { t })
                : key === 'presets'
                ? h(PresetsTab, { t })
                : key === 'proxy'
                  ? h(ProxyTab, { t })
                  : key === 'github'
                    ? h(GithubTab, { t })
                    : key === 'browser'
                      ? h(BrowserTab, { t, active: current === 'browser' })
                      : key === 'purge'
                        ? h(PurgeTab, { t })
                        : h(RuntimeTab, { t, onRestart })

  /* Keep the active tab inside the visible strip (click, keyboard or restore). */
  React.useEffect(() => {
    const bar = tabsRef.current
    const tabEl = bar?.querySelector(`[data-tab="${current}"]`)
    if (!bar || !tabEl) return
    const outer = bar.getBoundingClientRect()
    const inner = tabEl.getBoundingClientRect()
    if (inner.left < outer.left) bar.scrollLeft -= outer.left - inner.left + 10
    else if (inner.right > outer.right) bar.scrollLeft += inner.right - outer.right + 10
  }, [current, tabs.length])

  return h(
    'div',
    { className: 'yk-page', 'data-yukari-panel': PANEL_ID },
    h('style', { key: 'styles' }, styles),
    h(
      'header',
      { className: 'yk-head' },
      h(
        'div',
        { className: 'yk-headBrand' },
        h('div', { className: 'yk-headLogo' }, h(PanelIcon, { size: 40, active: true })),
        h('h1', { className: 'yk-title' }, t('title')),
        overview ? h(Chip, { kind: 'accent' }, `v${overview.version}`) : null,
      ),
      h(UpdateControl, { t, components, onRestart, onFailure: setUpdateError }),
    ),
    updateError === null
      ? null
      : h(
          'div',
          { className: 'yk-headNote' },
          h(Banner, {
            kind: 'error',
            text: updateError,
            action: h(
              'button',
              {
                type: 'button',
                className: 'yk-btn yk-btn-ghost yk-iconBtn yk-btn-sm',
                title: t('close'),
                'aria-label': t('close'),
                onClick: () => setUpdateError(null),
              },
              h(ClearIcon, { width: 12, height: 12 }),
            ),
          }),
        ),
    h(
      'div',
      { className: 'yk-navBar', role: 'tablist', 'aria-label': t('title'), ref: tabsRef, onKeyDown: onTabKeyDown },
      tabs.map((key) =>
        h(
          'button',
          {
            key,
            type: 'button',
            role: 'tab',
            className: 'yk-navTab',
            id: `yukari-tab-${key}`,
            'data-tab': key,
            'aria-selected': key === current ? 'true' : 'false',
            // 只有访问过的标签页才真的挂载了对应面板。
            'aria-controls': visited.includes(key) ? `yukari-panel-${key}` : undefined,
            tabIndex: key === current ? 0 : -1,
            onClick: () => select(key),
          },
          h(TAB_ICON[key], { width: 14, height: 14 }),
          t(TAB_LABEL[key]),
        ),
      ),
    ),
    restarting
      ? h(
          'div',
          { className: 'yk-tabPanel' },
          restartSettled
            ? h(RestartWatch, { t, bootId: restarting.bootId, onDone: clearRestart })
            : h(Loading, { text: t('loading') }),
        )
      : tabs
        .filter((key) => visited.includes(key))
        .map((key) =>
          h(
            'div',
            {
              key,
              className: 'yk-tabPanel',
              hidden: key !== current,
              role: 'tabpanel',
              id: `yukari-panel-${key}`,
              'aria-labelledby': `yukari-tab-${key}`,
            },
            h(TabBoundary, { t, name: key }, renderTab(key)),
          ),
        )
  )
}

/**
 * 把每个标签页的渲染错误关在它自己的面板里。
 *
 * 一个标签页读到坏数据（例如列表少了一个字段）时，原来整块面板一起白屏；
 * 现在只坏这一页，其它页和导航还能用，重试按钮重置边界后重新挂载。
 */
class TabBoundary extends React.Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
    this.reset = this.reset.bind(this)
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidCatch(error) {
    console.error('[yukari] tab failed:', this.props.name, error)
  }

  reset() {
    this.setState({ error: null })
  }

  render() {
    if (this.state.error !== null) {
      return h('div', { className: 'yk-body' }, h(Failure, {
        t: this.props.t,
        name: this.props.name,
        error: failureOf(this.state.error),
        onRetry: this.reset,
      }))
    }
    return this.props.children
  }
}

/** Sidebar rail and header logo. */
function PanelIcon({ size, active }) {
  const edge = size ?? 20
  const [failed, setFailed] = React.useState(false)
  if (failed) {
    return h(
      'span',
      { className: 'yk-logoFallback', style: { width: `${edge}px`, height: `${edge}px`, fontSize: `${Math.round(edge * 0.5)}px` }, 'aria-hidden': true },
      'Y',
    )
  }
  return h('img', {
    src: API.icon,
    alt: '',
    width: edge,
    height: edge,
    className: 'yk-logoImg',
    'aria-hidden': true,
    draggable: false,
    onError: () => setFailed(true),
    // 尺寸随 size 变，只有这两项留在行内。
    style: { width: `${edge}px`, height: `${edge}px`, opacity: active === false ? 0.8 : 1 },
  })
}
