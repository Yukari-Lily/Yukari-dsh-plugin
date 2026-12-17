/* --------------------------------------------------------------- runtime */

function RuntimeTab({ t, sources, onRestart }) {
  const [snap, setSnap] = React.useState(null)
  const [failure, setFailure] = React.useState(null)
  const [flash, show, clearFlash] = useFlash()
  const [busy, setBusy] = React.useState('')
  const [confirmRestart, setConfirmRestart] = React.useState(false)
  const [picking, setPicking] = React.useState(false)
  const [version, setVersion] = React.useState('')
  const { signal, alive } = useAbortOnUnmount()

  const load = React.useCallback(async () => {
    try {
      const payload = await sources.read('runtime', signal)
      if (!alive.current) return
      setSnap(payload.state)
      setFailure(null)
    } catch (error) {
      if (alive.current && error?.name !== 'AbortError') setFailure(failureOf(error))
    }
  }, [])

  React.useEffect(() => {
    load()
  }, [load])

  if (failure?.off) return h('div', { className: 'yk-body' }, h(OffState, { t, name: 'runtime' }))

  const run = async (name, operation) => {
    clearFlash()
    setBusy(name)
    setFailure(null)
    try {
      await operation()
    } catch (error) {
      setFailure(failureOf(error, name))
    } finally {
      setBusy('')
      setConfirmRestart(false)
    }
  }

  const check = () =>
    run('check', async () => {
      const payload = await postJson(`${API.runtime}/check`, {})
      if (payload.state !== undefined) setSnap(payload.state)
      if (payload.state?.update?.available !== true) show('check', t('rLatestShort'))
    })

  const update = (target) =>
    run('update', async () => {
      const payload = await postJson(`${API.runtime}/update`, { version: target, restart: true })
      if (payload.state !== undefined) setSnap(payload.state)
      show('update', payload.changed ? fill(t('rUpdated'), { version: payload.installed ?? '?' }) : fill(t('rUpdatedSame'), { version: payload.installed ?? '?' }))
      if (payload.restarted === true) onRestart()
    })

  const restart = () =>
    run('restart', async () => {
      await postJson(`${API.runtime}/restart`, { delayMs: 600 })
      onRestart()
    })

  const runtime = snap?.runtime
  const disk = snap?.disk
  const feed = snap?.update
  // Windows clients have no npm and own their process lifecycle; the host
  // hides both APIs there too.
  const updateSupported = feed?.supported !== false
  const restartSupported = snap?.restart?.supported !== false
  const previous = snap?.lastUpdate ?? null
  // 宿主已经判过：运行版本越过目标版本时那条记录不再说明任何事。旧宿主没有这个字段，
  // 退回原来的判断（磁盘上的目标被换掉）。
  const missed = previous !== null && (previous.missed ?? (previous.applied === false && previous.to !== (disk?.version ?? null)))
  const strategy = snap?.restart?.strategy === 'execve' ? t('rExecve') : snap?.restart?.strategy === 'command' ? t('rCommand') : t('rExit')
  const disabled = busy !== ''
  const checkError = failure?.action === 'check' ? failure : null

  return h(
    'div',
    { className: 'yk-body' },
    snap !== null
      ? h(
          'div',
          { className: 'yk-hero' + (feed?.available || missed ? ' yk-hero-warn' : '') },
          h('span', { className: 'yk-heroDot', 'aria-hidden': true }),
          h(
            'div',
            { className: 'yk-heroMain' },
            h('div', { className: 'yk-heroTitle yk-mono' }, `DSH ${runtime?.version ?? '?'}`),
            h(
              'div',
              { className: 'yk-heroSub' },
              checkError || flash?.key === 'update'
                ? h(ActionStatus, { kind: checkError ? 'error' : 'ok', text: checkError ? actionError(t, checkError) : flash.text })
                : !updateSupported || !restartSupported
                  ? t(snap?.restart?.missingCommand && updateSupported ? 'host_restart-command-required' : 'rDshUnsupported')
                  : missed
                    ? fill(t('rUpgradeMissed'), { version: previous.to, current: runtime?.version ?? '?' })
                    : disk?.stale
                      ? t('rNeedsRestart')
                      : feed?.available
                        ? fill(t('rUpdateReady'), { version: feed.latest })
                        : feed?.checkedAt
                          ? fill(t('rUpToDate'), { channel: runtime?.channel ?? '' })
                          : t('rNotChecked'),
            ),
          ),
          h(
            'div',
            { className: 'yk-heroActions' },
            updateSupported
              ? feed?.available
                ? h('button', { type: 'button', className: 'yk-btn yk-btn-solid', onClick: () => update(undefined), disabled }, busy === 'update' ? h(Spinner) : h(DownloadIcon), busy === 'update' ? t('rUpdating') : fill(t('rUpdateTo'), { version: feed.latest }))
                : h('button', { type: 'button', className: 'yk-btn', onClick: check, disabled, 'aria-label': t('rCheck'), title: busy === 'check' ? t('rChecking') : undefined },
                    h(ActionLabel, { busy: busy === 'check', done: flash?.key === 'check' ? flash.text : '' }, h(RefreshIcon), t('rCheck')))
              : null,
            restartSupported
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: disk?.stale || confirmRestart ? 'yk-btn yk-btn-solid' : 'yk-btn yk-btn-ghost',
                    'aria-expanded': confirmRestart ? 'true' : 'false',
                    onClick: () => setConfirmRestart((value) => !value),
                    disabled,
                  },
                  h(PowerIcon),
                  t('rRestart'),
                )
              : null,
          ),
        )
      : null,

    snap !== null && confirmRestart && restartSupported
      ? h(ConfirmStrip, {
          t,
          title: t('confirmRestart'),
          hint: t('confirmRestartHint'),
          confirmLabel: t('rRestart'),
          busy: busy === 'restart',
          onCancel: () => setConfirmRestart(false),
          onConfirm: restart,
        })
      : null,

    checkError ? null : h(Failure, { t, name: 'runtime', error: failure, onRetry: load }),
    snap === null && failure === null ? h(Loading, { text: t('loading') }) : null,

    snap !== null ? h('div', { className: 'yk-grid' },
      h(Card, {
        title: t('rCardVersion'),
        icon: h(DownloadIcon, { width: 16, height: 16 }),
        action: updateSupported
          ? h('button', { type: 'button', className: 'yk-cardAction', 'aria-expanded': picking ? 'true' : 'false', onClick: () => setPicking((value) => !value) }, picking ? t('rPickVersionClose') : t('rPickVersion'))
          : null,
      },
        h('div', { className: 'yk-rows' },
          disk?.stale ? h(Row, { label: t('rOnDisk'), value: disk?.version ?? '—', mono: true }) : null,
          h(Row, { label: t('rChannel'), value: runtime?.channel ?? '—', mono: true }),
          feed?.latest ? h(Row, { label: t('rLatest'), value: feed.latest, mono: true }) : null,
          previous?.from && updateSupported
            ? h(Row, {
              label: t('rPrevious'),
              value: previous.from,
              mono: true,
              action: h('button', {
                type: 'button',
                className: 'yk-btn yk-btn-ghost yk-btn-sm',
                title: fill(t('rRollbackTitle'), { version: previous.from }),
                onClick: () => update(previous.from),
                disabled,
              }, t('rRollback')),
            })
            : null,
          disk?.error ? h(Row, { label: t('rDiskError'), value: disk.error, mono: true, clamp: true }) : null,
        ),
        picking && updateSupported ? h('div', { className: 'yk-toolbar' },
          h('input', { className: 'yk-input yk-mono yk-fill', value: version, placeholder: t('rVersionInput'), onChange: (event) => setVersion(event.target.value) }),
          h('button', { type: 'button', className: 'yk-btn', onClick: () => update(version.trim()), disabled: disabled || version.trim() === '' }, t('rInstall')),
        ) : null,
      ),
      h(Card, { title: t('rCardProcess'), icon: h(PowerIcon, { width: 16, height: 16 }) },
        h('div', { className: 'yk-rows' },
          h(Row, { label: t('rNode'), value: runtime?.node ?? '—', mono: true }),
          h(Row, { label: t('rUptime'), value: runtime?.uptime ?? '—' }),
          restartSupported ? h(Row, { label: t('rStrategy'), value: strategy }) : null,
        ),
      ),
      snap.lastAction?.output ? h(Card, { title: t('rCardActivity'), span: true }, h('pre', { className: 'yk-out' }, snap.lastAction.output)) : null,
    ) : null,
    restartSupported ? h('div', { className: 'yk-foot' }, t('rHint')) : null,
  )
}
