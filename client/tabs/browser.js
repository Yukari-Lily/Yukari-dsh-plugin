function BrowserTab({ t, sources, active }) {
  const [state, setState] = React.useState(null)
  const [failure, setFailure] = React.useState(null)
  const { signal, alive } = useAbortOnUnmount()
  const load = React.useCallback(async (quiet = false) => {
    try { const payload = await sources.read('browser', signal); if (alive.current) { setState(payload.state); setFailure(null) } }
    catch (error) { if (!quiet && alive.current && error?.name !== 'AbortError') setFailure(failureOf(error)) }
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
      setState(next)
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
  const percent = Number.isFinite(state?.progress?.percent) ? state.progress.percent : null
  return h('div', { className: 'yk-body' },
    checkError ? null : h(Failure, { t, name: 'browser', error: failure, onRetry: load }),
    h(Card, { title: t('compBrowser'), icon: h(GlobeIcon, { width: 16, height: 16 }), action: h(RefreshButton, { t, onClick: load, spinning: busy || checking }) },
      state === null ? h(Loading, { text: t('loading') }) : h(React.Fragment, null,
        h('div', { className: 'yk-heroTitle' }, busy ? t('bInstalling') : status === 'ready' ? t('ovReady') : t('bInstall')),
        h('div', { className: 'yk-cardHint' }, t('bGuide')),
        state?.version ? h('div', { className: 'yk-cardHint' }, `Chrome for Testing ${state.version}`) : null,
        state?.libraries
          ? h('div', { className: 'yk-cardHint' }, fill(t('bLibraries'), { n: state.libraries.packages }))
          : null,
        status === 'ready' && state?.launch
          ? state.launch.ok
            ? h(Chip, { kind: 'ok', dot: true }, t('bLaunchOk'))
            : h(React.Fragment, null,
                h('div', { className: 'yk-toolbar' },
                  h(Chip, { kind: 'danger', dot: true }, t('bLaunchFail')),
                  state.launch.missing?.length > 0
                    ? h(Chip, { kind: 'warn' }, fill(t('bMissingLibs'), { n: state.launch.missing.length }))
                    : null,
                ),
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
                h(DownloadIcon),
                status === 'ready' ? t('bVerify') : t('bInstall')),
              h(ActionStatus, { busy: checking, kind: checkError ? 'error' : 'ok', text: checkError ? actionError(t, checkError) : flash?.text }),
            )
          : null,
      ),
    ),
  )
}
