function BrowserUserAgent({ t, value, fallback, onSaved }) {
  const [draft, setDraft] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const [failure, setFailure] = React.useState(null)
  const [flash, show, clear] = useFlash()
  const { signal, alive } = useAbortOnUnmount()
  const text = draft ?? value
  const save = async userAgent => {
    clear()
    setFailure(null)
    setBusy(true)
    try {
      const { state } = await postJson(`${API.browser}/user-agent`, { userAgent }, signal)
      if (!alive.current) return
      onSaved(state)
      setDraft(null)
      show('save', t(state.userAgent ? 'saved' : 'bUaRestored'))
    } catch (error) {
      if (alive.current && error?.name !== 'AbortError') setFailure(failureOf(error))
    } finally {
      if (alive.current) setBusy(false)
    }
  }
  return h(Card, { title: 'User-Agent' },
    h('textarea', {
      className: 'yk-input yk-textarea yk-mono', 'aria-label': 'User-Agent', rows: 3,
      value: text, disabled: busy, placeholder: fallback || t('bUaDefault'), spellCheck: false, autoComplete: 'off',
      onChange: event => { clear(); setFailure(null); setDraft(event.target.value) },
    }),
    h('div', { className: 'yk-cardHint' }, t('bUaHint')),
    h('div', { className: 'yk-actionLine' },
      h('button', { type: 'button', className: 'yk-btn yk-btn-solid', disabled: busy || text === value, onClick: () => save(text) }, t('save')),
      h('button', { type: 'button', className: 'yk-btn yk-btn-ghost', disabled: busy || !value && !text, onClick: () => save('') }, t('bUaReset')),
      h(ActionStatus, { busy, kind: failure ? 'error' : 'ok', text: failure ? actionError(t, failure) : flash?.text }),
    ),
  )
}

function BrowserTab({ t, sources, active }) {
  const [state, setState] = React.useState(null)
  const [failure, setFailure] = React.useState(null)
  const { signal, alive } = useAbortOnUnmount()
  const revision = React.useRef(0)
  const load = React.useCallback(async (quiet = false) => {
    const current = revision.current
    try {
      const payload = await sources.read('browser', signal)
      if (alive.current && current === revision.current) { setState(payload.state); setFailure(null) }
    } catch (error) {
      if (!quiet && alive.current && current === revision.current && error?.name !== 'AbortError') setFailure(failureOf(error))
    }
  }, [])
  React.useEffect(() => { load() }, [load])
  const status = state?.status
  // Keep polling through `error` too: the host retries provisioning on its own
  // (0/15/45s), so a first-boot failure that already succeeded by the time you
  // open the tab must not require a page refresh to disappear. The tick budget
  // covers that window and then stops.
  const provisioning = status === 'installing' || status === 'checking' || status === 'error'
  usePolling(() => load(true), active && provisioning ? 1500 : 0, [active, provisioning, load], { maxTicks: 60 })
  const [flash, show, clearFlash] = useFlash()
  const [checking, setChecking] = React.useState(false)
  const retry = async () => {
    clearFlash()
    setChecking(true)
    try {
      setFailure(null)
      const { state: next } = await postJson(`${API.browser}/install/retry`, {}, signal)
      if (!alive.current) return
      setState(current => ({ ...next, userAgent: current?.userAgent ?? next.userAgent }))
      if (next?.launch?.ok === false) setFailure({ action: 'check', message: t('bLaunchFail') })
      else if (next?.status === 'ready') show('check', t('bChecked'))
    } catch (error) {
      if (alive.current && error?.name !== 'AbortError') setFailure(failureOf(error, 'check'))
    } finally {
      if (alive.current) setChecking(false)
    }
  }
  if (failure?.off) return h('div', { className: 'yk-body' }, h(OffState, { t, name: 'browser' }))
  const checkError = failure?.action === 'check' ? failure : null
  const busy = status === 'installing' || status === 'checking'
  // The runtime reports `progress.percent`; reading `state.percent` left the bar at 5%.
  const installed = /^(Chromium|Google Chrome(?: for Testing)?) (\d+\.\d+\.\d+\.\d+)\b/.exec(state?.launch?.detail ?? '')
  const modeGuide = state?.displayMode === 'virtual' ? 'bVirtualGuide' : state?.displayMode === 'headed' ? 'bWindowGuide' : 'bHeadlessGuide'
  const percent = Number.isFinite(state?.progress?.percent) ? state.progress.percent : null
  return h('div', { className: 'yk-body' },
    checkError ? null : h(Failure, { t, name: 'browser', error: failure, onRetry: load }),
    h(Card, { title: t('compBrowser'), icon: h(GlobeIcon, { width: 16, height: 16 }), action: h(RefreshButton, { t, onClick: load, spinning: busy || checking }) },
      state === null ? h(Loading, { text: t('loading') }) : h(React.Fragment, null,
        h('div', { className: 'yk-toolbar' },
          h(Chip, { kind: status === 'ready' && state.launch?.ok !== false ? 'ok' : 'warn', dot: true },
            busy ? t('bInstalling') : state.launch?.ok === false ? t('bLaunchFail') : status === 'ready' ? t(state.launch?.ok ? 'bLaunchOk' : 'ovReady') : t('bInstall')),
          status === 'ready' && h(Chip, null, t(state.blockWebRtcApi === false ? 'bRtcUdpOnly' : 'bRtcOff')),
          state.sandbox?.enabled === false && h(Chip, { kind: 'warn' }, t('bSandboxOff'))),
        state.displayMode && h('div', { className: 'yk-rows' },
          h(Row, { label: t('bMode'), value: browserModeLabel(t, state) }),
          (state.version || installed) && h(Row, { label: state.version ? 'Chrome for Testing' : installed[1], value: state.version || installed[2], mono: true }),
          typeof state.persistentProfile === 'boolean' && h(Row, { label: t('bProfile'), value: t(state.persistentProfile ? 'bRemembered' : 'bTemporary') })),
        h('div', { className: 'yk-cardHint' }, t('bGuide'), state.displayMode && ' ' + t(modeGuide)),
        state?.libraries
          ? h('div', { className: 'yk-cardHint' }, fill(t('bLibraries'), { n: state.libraries.packages }))
          : null,
        status === 'ready' && state.launch?.ok === false
          ? h(React.Fragment, null,
                state.launch.missing?.length > 0
                  ? h(Chip, { kind: 'warn' }, fill(t('bMissingLibs'), { n: state.launch.missing.length }))
                  : null,
                h(Banner, { kind: 'warn', text: t('bLaunchFailHint') }),
                state.launch.missing?.length > 0
                  ? h('div', { className: 'yk-mono yk-libs' }, state.launch.missing.slice(0, 8).join(', ') + (state.launch.missing.length > 8 ? ` +${state.launch.missing.length - 8}` : ''))
                  : null,
                state.launch.command
                  ? h(React.Fragment, null,
                      h('div', { className: 'yk-cardHint' }, t('bFixHint')),
                      h('div', { className: 'yk-cmdRow' },
                        h('pre', { className: 'yk-out' }, state.launch.command),
                        h(CopyButton, { text: state.launch.command, label: t('copy'), t }),
                      ),
                    )
                  : null,
              )
          : null,
        busy
          ? h(
              'div',
              { className: 'yk-progress', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': percent ?? 0 },
              h('div', { className: 'yk-progressBar', style: { width: `${percent ?? 5}%` } }),
            )
          : null,
        status === 'error' ? h(Banner, { kind: 'error', text: state.error }) : null,
        status === 'error' ? h('div', { className: 'yk-cardHint' }, t('bRetrying')) : null,
        !busy
          ? h('div', { className: 'yk-actionLine' },
              h('button', { type: 'button', className: 'yk-btn', onClick: retry, disabled: checking },
                h(status === 'ready' ? RefreshIcon : DownloadIcon),
                status === 'ready' ? t('bVerify') : t('bInstall')),
              h(ActionStatus, { busy: checking, kind: checkError ? 'error' : 'ok', text: checkError ? actionError(t, checkError) : flash?.text }),
            )
          : null,
      ),
    ),
    typeof state?.userAgent === 'string' && h(BrowserUserAgent, {
      t, value: state.userAgent, fallback: state.userAgentDefault,
      onSaved: next => { revision.current++; setState(next) },
    }),
  )
}
