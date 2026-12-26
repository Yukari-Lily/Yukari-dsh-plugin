const CAST_ICONS = {
  back: 'M20 12H4m7-7-7 7 7 7', forward: 'M4 12h16m-7-7 7 7-7 7',
  reload: 'M20 10a8 8 0 1 0-.8 6M20 4v6h-6',
  plus: 'M5 12h14M12 5v14', minus: 'M5 12h14', close: 'M6 6l12 12M6 18 18 6',
  desktop: 'M4 4h16a1 1 0 0 1 1 1v11H3V5a1 1 0 0 1 1-1ZM12 16v4M8 20h8',
  window: 'M12 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7M14 3h7v7m0-7L10 14',
  resume: 'M10 6H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7m0-8L11 13m0-6v6h6',
  fit: 'M4 10V4h6m4 0h6v6m0 4v6h-6m-4 0H4v-6',
  link: 'm10 14 4-4m-5 1-3 3a4 4 0 0 0 6 6l3-3m0-4 3-3a4 4 0 1 0-6-6L9 7',
}
const castIcon = name => glyph(name === 'more'
  ? [5, 12, 19].map(cx => h('circle', { key: cx, cx, cy: 12, r: 1.45, fill: 'currentColor' }))
  : stroke(CAST_ICONS[name]), { width: 16, height: 16 })
const CAST_ZOOM = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200]

/** Measure the usable page area, including changes of monitor and fractional zoom. */
function useCastSize(stage, view, desktop, zoom, send) {
  const last = React.useRef('')
  const lastActive = React.useRef('')
  const { active, version, refused } = view ?? {}
  React.useEffect(() => {
    if (!active || refused || !stage.current || typeof ResizeObserver === 'undefined') {
      last.current = lastActive.current = ''
      return
    }
    const node = stage.current
    let timer, dpi
    const measure = () => {
      clearTimeout(timer)
      const rect = node.getBoundingClientRect()
      if (!rect.width || !rect.height) return
      const dpr = Math.max(1, Math.min(3, Math.round((window.devicePixelRatio || 1) * 1000) / 1000))
      const width = Math.min(2560, Math.max(200, Math.round(rect.width * 100 / zoom)))
      const height = Math.min(2400, Math.max(120, Math.round(rect.height * 100 / zoom)))
      const fit = desktop ? Math.max(1, 1280 / rect.width, 900 / rect.height) : 100 / zoom
      const dark = document.body.hasAttribute('data-ds-dark-theme')
      const key = [active, desktop, width, height, dpr, zoom, dark].join('/')
      if (last.current === key) return
      const immediate = !last.current || lastActive.current !== active
      timer = setTimeout(async () => {
        last.current = key
        lastActive.current = active
        const reply = await send('resize', { width, height, dpr, zoom: fit, desktop, dark })
        if (!reply && last.current === key) last.current = ''
      }, immediate ? 0 : 75)
    }
    const track = () => {
      dpi?.removeEventListener('change', track)
      dpi = window.matchMedia?.('(resolution: ' + window.devicePixelRatio + 'dppx)')
      dpi?.addEventListener('change', track)
      measure()
    }
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    const theme = new MutationObserver(measure)
    theme.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    track()
    return () => {
      clearTimeout(timer)
      observer.disconnect()
      theme.disconnect()
      dpi?.removeEventListener('change', track)
    }
  }, [active, version, refused, desktop, zoom])
}

// Only the human address bar can turn text into a search. Explicit URLs
// still go through the host's navigation policy, including local schemes.
function castAddress(value) {
  if (/^(?:[a-z][a-z\d+.-]*:\/\/|(?:https?|about|file|data|blob|javascript|vbscript|mailto|tel):|[a-z]:[\\/])/i.test(value)) return value
  if (value.startsWith('//')) return 'https:' + value
  if (!value || /[\s\\]/.test(value) || value.startsWith('/')) return null
  // Choose the scheme before parsing so localhost:443 keeps its port.
  const local = /^(?:localhost\.?|127\.0\.0\.1|\[::1\])(?=[:/?#]|$)/i.test(value)
  try {
    const url = new URL((local ? 'http://' : 'https://') + value)
    if (url.username || url.password) return null
    const host = url.hostname.replace(/\.$/, '')
    if (local || host.startsWith('[')) return url.href
    if (/^[\d.]+$/.test(host)) {
      // URL also accepts strings like "123" and "1.5" as IPv4.
      if (!/^(?:\d{1,3}\.){3}\d{1,3}(?=[:/?#]|$)/.test(value)) return null
    } else if (!/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+(?:[a-z]{2,63}|xn--[a-z\d-]+)$/.test(host)) return null
    return url.href
  } catch { return null }
}

function browserModeLabel(t, state) {
  if (state.displayMode === 'virtual') return t('bVirtual')
  return t(state.displayMode === 'headed' || state.headed ? 'bHeaded' : 'bHeadless')
}

function AgentBrowser({ t, useTabInfo }) {
  const visible = useTabInfo?.().tab.visible !== false
  const [view, setView] = React.useState()
  const [offline, setOffline] = React.useState('')
  const [error, setError] = React.useState('')
  const [draft, setDraft] = React.useState(null)
  const [desktop, setDesktop] = React.useState(false)
  const [zoom, setZoom] = React.useState(100)
  const [menu, setMenu] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [loading, setLoading] = React.useState(0)
  const [refresh, restart] = React.useReducer(n => n + 1, 0)
  const channel = React.useRef(null)
  const pendingAddress = React.useRef(null)
  const stage = React.useRef(null)
  const screen = React.useRef(null)
  const input = React.useRef(null)
  const address = React.useRef(null)
  const more = React.useRef(null)
  const tabStrip = React.useRef(null)
  const closing = React.useRef(new Set())
  const active = view?.tabs?.find(tab => tab.id === view.active)
  const manual = view?.manual === true
  const hasView = !!active && !view?.refused && !manual
  const version = view?.refused || manual || view?.leaveId || view?.painted === false ? undefined : view?.version
  const tabId = active?.id
  const url = active?.url === 'about:blank' ? '' : active?.url || ''

  React.useEffect(() => {
    if (!visible) { setView(undefined); return }
    const stop = () => { pendingAddress.current = null; channel.current?.close(); channel.current = null }
    const resume = () => {
      stop()
      setBusy(false)
      setLoading(0)
      if (document.visibilityState === 'hidden') return
      channel.current = openCast(screen, state => {
        setView(state)
        setOffline('')
      }, e => {
        if (pendingAddress.current) {
          pendingAddress.current = null
          setBusy(false)
        }
        setOffline(e.off ? t('bDisabled') : messageOf(e))
      })
    }
    document.addEventListener('visibilitychange', resume)
    resume()
    return () => { stop(); document.removeEventListener('visibilitychange', resume) }
  }, [visible, refresh])

  const copy = async text => {
    try { await navigator.clipboard.writeText(text) } catch { setError(t('copyFailed')) }
  }
  const send = async (type, args = {}) => {
    const connection = channel.current
    if (!connection) return
    if (type === 'text' && args.text?.length > 16384) {
      setError(t('bTextTooLong'))
      return
    }
    if (type === 'text') setError('')
    if (type === 'close' && args.id) {
      if (closing.current.has(args.id)) return
      closing.current.add(args.id)
    }
    const blocking = ['start', 'window', 'resume'].includes(type)
    const navigating = ['open', 'back', 'forward', 'reload'].includes(type)
    const tabAction = ['select', 'new', 'close'].includes(type)
    if (blocking) { setBusy(true); setMenu(false) }
    else if (navigating) { setLoading(n => n + 1); setMenu(false) }
    else if (tabAction) setMenu(false)
    try {
      if (type === 'wheel') {
        for (const key of ['deltaX', 'deltaY']) args[key] = Math.max(-10000, Math.min(10000, args[key]))
      }
      const reply = await connection.send({ type, version: view?.version, ...args,
        ...(navigating && { expectedTargetId: tabId }),
      })
      if (channel.current !== connection) return
      if ((type === 'copy' || type === 'cut') && reply.selection) await copy(reply.selection)
      if (blocking || navigating || tabAction) { setDraft(null); setError('') }
      return reply
    } catch (e) {
      const ignoreStale = ['hover', 'move', 'down', 'up', 'click', 'wheel', 'key', 'text', 'copy', 'cut', 'selectAll', 'undo', 'redo', 'cursor', 'resize', 'leave'].includes(type)
      if (channel.current !== connection || type === 'hover' || (e.status === 409 && ignoreStale) || e.name === 'AbortError') return
      setError(messageOf(e))
    } finally {
      if (type === 'close' && args.id) closing.current.delete(args.id)
      if (blocking && connection === channel.current) setBusy(false)
      if (navigating && connection === channel.current) setLoading(n => Math.max(0, n - 1))
    }
  }
  const zoomBy = delta => {
    setDesktop(false)
    setZoom(value => delta === 0 ? 100 : CAST_ZOOM[CAST_ZOOM.indexOf(value) + delta] ?? value)
  }
  useCastSize(stage, view, desktop, zoom, send)
  const { canvasProps, inputProps } = useCastInput({ stage, screen, input, address, send, version, zoomBy })

  React.useEffect(() => {
    // The first document can take longer than typing a short address.
    // Submit once against the actual tab, never against an unknown version.
    if (view === undefined || !pendingAddress.current) return
    const url = pendingAddress.current
    pendingAddress.current = null
    if (manual) { setBusy(false); return }
    // Only `start` owns `busy`; clear it before handing off to `open`.
    if (active) { setBusy(false); void send('open', { url }) }
    else void send('start', { url })
  }, [view])
  React.useEffect(() => {
    setDraft(null)
    stage.current?.parentElement.querySelector('[aria-current=true]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    if (active?.url === 'about:blank') address.current?.focus()
  }, [tabId])
  React.useEffect(() => {
    const el = tabStrip.current
    if (!el) return
    const wheel = e => {
      if (el.scrollWidth <= el.clientWidth || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return
      e.preventDefault()
      el.scrollLeft += e.deltaY
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [view?.tabs?.length])
  React.useEffect(() => {
    if (!menu) return
    const dismiss = e => { if (!more.current?.contains(e.target)) setMenu(false) }
    document.addEventListener('pointerdown', dismiss, true)
    return () => document.removeEventListener('pointerdown', dismiss, true)
  }, [menu])
  const button = (label, icon, onClick, disabled = false, extra = {}) =>
    h('button', { type: 'button', title: t(label), 'aria-label': t(label), onClick, disabled, ...extra }, castIcon(icon))
  const menuItem = (label, icon, onClick) => h('button', { type: 'button', onClick: () => { setMenu(false); onClick() } }, castIcon(icon), t(label))
  const searching = !!draft?.trim() && !castAddress(draft.trim())
  const submit = e => {
    e.preventDefault()
    const value = address.current.value.trim()
    if (!value || busy) return
    address.current.blur()
    const target = castAddress(value) ?? 'https://www.google.com/search?' + new URLSearchParams({ q: value })
    if (view === undefined) {
      if (!offline) { pendingAddress.current = target; setBusy(true) }
      return
    }
    send(active ? 'open' : 'start', { url: target })
  }

  return h('section', { className: 'yk-cast', 'aria-label': t('bAgent'), onKeyDown: e => {
    if (e.key === 'Escape' && view?.leaveId) {
      e.stopPropagation()
      send('leave', { id: view.leaveId, accept: false })
    } else if (e.key === 'Escape' && menu) {
      e.stopPropagation()
      setMenu(false)
      more.current?.querySelector('button')?.focus()
    }
  } },
    h('style', null, CAST_STYLES),
    view?.tabs?.length > 1 && h('div', { ref: tabStrip, className: 'yk-castTabs', role: 'group', 'aria-label': t('bTabs') },
      view.tabs.map(tab => h('div', { className: 'yk-castTab', key: tab.id,
        onMouseDown: e => { if (e.button === 1) e.preventDefault() },
        onAuxClick: e => { if (e.button === 1) { e.preventDefault(); send('close', { id: tab.id }) } },
      },
        h('button', { type: 'button',
          title: tab.title && tab.url && tab.url !== 'about:blank' ? tab.title + '\n' + tab.url : tab.title || tab.url,
          'aria-current': tab.id === tabId,
          onClick: () => { if (tab.id !== tabId) send('select', { id: tab.id }) },
        }, tab.url === 'about:blank' ? t('bNew') : tab.title || tab.url),
        button('bCloseTab', 'close', () => send('close', { id: tab.id }))))),
    !manual && h('form', { className: 'yk-castBar', onSubmit: submit, 'aria-busy': busy || loading > 0 },
      button('bBack', 'back', () => send('back'), busy || !active || view.canBack === false),
      button('bForward', 'forward', () => send('forward'), busy || !active || view.canForward === false),
      button('bReload', 'reload', () => send('reload'), busy || !active),
      h('div', { className: 'yk-castUrl' },
        h(searching ? SearchIcon : GlobeIcon, { width: 15, height: 15 }),
        h('input', { ref: address, name: 'address', type: 'text', inputMode: 'search', enterKeyHint: searching ? 'search' : 'go',
          autoComplete: 'off', autoCapitalize: 'off', spellCheck: false,
          placeholder: t('bAddress'), 'aria-label': t('bAddress'), title: url, value: draft ?? url, onChange: e => setDraft(e.target.value),
          onFocus: e => e.target.select(), onKeyDown: e => {
            e.stopPropagation()
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'Escape') { setDraft(null); e.target.blur(); input.current?.focus({ preventScroll: true }) }
          } }),
        h('button', { type: 'submit', disabled: busy, title: t(searching ? 'bSearch' : 'bGo'), 'aria-label': t(searching ? 'bSearch' : 'bGo') }, castIcon('forward'))),
      button('bNew', 'plus', () => send(active ? 'new' : 'start'), busy || view === undefined, { className: 'yk-castNew' }),
      view?.headed && h('button', { type: 'button', className: 'yk-castWindow', title: t('bWindow'), 'aria-label': t('bWindow'),
        disabled: busy, onClick: () => send('window') }, castIcon('window'), h('span', null, t('bWindowShort'))),
      h('div', { ref: more, className: 'yk-castMore' },
        button('bMore', 'more', () => setMenu(!menu), view === undefined, { 'aria-expanded': menu }),
        menu && h('div', { className: 'yk-castPopup' },
          h('div', { className: 'yk-castCompact' }, menuItem('bNew', 'plus', () => send(active ? 'new' : 'start'))),
          view?.headed && h('div', { className: 'yk-castWindowItem' }, menuItem('bWindowShort', 'window', () => send('window'))),
          h('div', { className: 'yk-castZoom' }, h('span', null, t('bZoom')),
            button('bSmaller', 'minus', () => zoomBy(-1), zoom === CAST_ZOOM[0]),
            h('button', { type: 'button', title: t('bReset'), onClick: () => zoomBy(0) }, zoom + '%'),
            button('bLarger', 'plus', () => zoomBy(1), zoom === CAST_ZOOM.at(-1))),
          menuItem(desktop ? 'bFit' : 'bActual', desktop ? 'fit' : 'desktop', () => { setZoom(100); setDesktop(!desktop) }),
          url && menuItem('bCopyLink', 'link', () => copy(url)),
          active && menuItem('bCloseTab', 'close', () => send('close', { id: active.id })),
          active && h('div', { className: 'yk-castInfo' },
            h('span', null, browserModeLabel(t, view)), h('span', null, t(view.blockWebRtcApi === false ? 'bRtcUdpOnly' : 'bRtcOff')))))),

    h('div', { className: 'yk-castStage', ref: stage },
      (error || offline || view?.refused) && h('div', { role: 'alert' }, h('span', null, offline || error || view.refused),
        offline ? button('bReload', 'reload', restart) : error && button('bDismiss', 'close', () => setError(''))),
      h('canvas', { ref: screen, hidden: !hasView, 'aria-label': active?.title || t('bAgent'),
        ...canvasProps }),
      hasView && h('textarea', { key: tabId, ref: input, 'aria-label': t('bInput'), autoComplete: 'off',
        autoCapitalize: 'off', spellCheck: false, ...inputProps }),
      (view === null || manual) && h('div', { className: 'yk-castEmpty' },
        h('div', { className: 'yk-castMark' }, manual ? castIcon('window') : h(GlobeIcon, { width: 28, height: 28 })),
        h('strong', null, t(manual ? 'bManual' : 'bAgent')),
        manual && h('p', null, t('bManualHint')),
        h('button', { type: 'button', disabled: busy, onClick: () => send(manual ? 'resume' : 'start') },
          castIcon(manual ? 'resume' : 'forward'), t(busy ? 'loading' : manual ? 'bResume' : 'bStart'))),
      !offline && view === undefined && h('div', { className: 'yk-castWaiting', role: 'status' }, h(Spinner, { size: 17 }), t('loading'))),
    view?.leaveId && !offline && h('div', { className: 'yk-castLeave', role: 'alertdialog', 'aria-label': t('bLeaveHint') },
      h('div', null,
        h('p', null, t('bLeaveHint')),
        h('button', { type: 'button', autoFocus: true, onClick: () => send('leave', { id: view.leaveId, accept: false }) }, t('bStay')),
        h('button', { type: 'button', onClick: () => send('leave', { id: view.leaveId, accept: true }) }, t('bLeave')))),
  )
}

function registerAgentBrowser(ctx, t) {
  const id = 'yukari-dsh-plugin/browser'
  const kind = 'yukari-browser'
  ctx.inject?.(['sidebarRightTabs', 'slots'], scope => {
    const registry = scope.get('sidebarRightTabs')
    if (!registry) return
    scope.effect(() => registry.register({
      id, kind, title: () => t('bAgent'),
      guide: [{ id: 'open', order: 31, title: () => t('bAgent'), icon: GlobeIcon }],
    }), 'yukari: browser tab')
    scope.effect(() => scope.slots.inject('sidebar.right.pane.tab', () =>
      scope.slots.register({ name: 'sidebar.right.pane.tab', key: id, locale: NS }, props => h(AgentBrowser, { t, useTabInfo: props.useTabInfo }))),
    'yukari: browser view')
  })
}
