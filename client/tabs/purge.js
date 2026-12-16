/* ---------------------------------------------------------------- purge */

function PurgeTab({ t }) {
  const [config, setConfig] = React.useState(null)
  const [prompt, setPrompt] = React.useState('')
  const [busy, setBusy] = React.useState('')
  const [flash, show] = useFlash()
  const [failure, setFailure] = React.useState(null)
  const [confirmReset, setConfirmReset] = React.useState(false)
  const [probe, setProbe] = React.useState(null)
  const { signal, alive } = useAbortOnUnmount()

  const load = React.useCallback(async () => {
    setBusy('load')
    try {
      const payload = await getJson(`${API.purge}/config`, signal)
      if (!alive.current) return
      setConfig(payload)
      setPrompt(payload.prompt ?? '')
      setFailure(null)
    } catch (error) {
      if (alive.current && error?.name !== 'AbortError') setFailure(failureOf(error))
    } finally {
      if (alive.current) setBusy('')
    }
  }, [])

  React.useEffect(() => {
    load()
  }, [load])

  if (failure?.off) return h('div', { className: 'yk-body' }, h(OffState, { t, name: 'purge' }))

  const run = async (name, operation) => {
    setBusy(name)
    setFailure(null)
    try {
      await operation()
    } catch (error) {
      setFailure(failureOf(error, name))
    } finally {
      setBusy('')
      setConfirmReset(false)
    }
  }

  const save = () =>
    run('save', async () => {
      await postJson(`${API.purge}/config`, { prompt })
      setConfig((current) => ({ ...current, prompt, isCustom: true }))
      show('save', t('saved'))
    })

  const reset = () =>
    run('reset', async () => {
      const payload = await postJson(`${API.purge}/reset`, {})
      setConfig(payload)
      setPrompt(payload.prompt ?? '')
      show('reset', t('gResetDone'))
    })

  const flip = (key) =>
    run(key, async () => {
      const payload = await postJson(`${API.purge}/config`, { [key]: !(config.settings?.[key] ?? true) })
      setConfig((current) => ({ ...current, settings: payload.settings, stats: payload.stats }))
      setProbe(null)
    })

  const runProbe = () =>
    run('probe', async () => {
      setProbe((await getJson(`${API.purge}/probe`, signal)).probe ?? null)
    })

  const dirty = config !== null && prompt !== (config.prompt ?? '')

  const switches = config?.settings ?? {}
  const stats = config?.stats
  const capabilityRow = h(
    'div',
    { className: 'yk-toggleRow' },
    [
      ['anchor', t('gAnchor')],
      ['refusalRetry', t('gRetry')],
      ['stripHostLimits', t('gScrub')],
    ].map(([key, label]) =>
      h(
        'button',
        {
          key,
          type: 'button',
          className: 'yk-chip yk-chip-toggle',
          'aria-pressed': switches[key] ? 'true' : 'false',
          title: `${label}：${switches[key] ? t('gOn') : t('gOff')}`,
          disabled: busy !== '',
          onClick: () => flip(key),
        },
        h('span', { className: 'yk-chip-dot', 'aria-hidden': true }),
        label,
      ),
    ),
    h('span', { className: 'yk-grow' }),
    h(
      'button',
      { type: 'button', className: 'yk-btn yk-btn-ghost yk-btn-sm', onClick: runProbe, disabled: busy !== '' },
      busy === 'probe' ? h(Spinner, { size: 13 }) : t('gProbe'),
    ),
  )
  const probeNote =
    probe === null
      ? null
      : h(
          'div',
          { className: 'yk-foot' },
          probe.ok === true
            ? `${probeLabel(probe.hasInject, probe.hasAnchor, switches.anchor, t)} · ${shortSessionLabel(probe.sessionId)}`
            : fill(t('gProbeFail'), { reason: probe.reason ?? 'unknown' }),
        )
  const statsNote = h(
    'div',
    { className: 'yk-foot' },
    stats && stats.assembled > 0
      ? `${fill(t('gStats'), { a: stats.assembled, b: (stats.scrubbed ?? 0) + (stats.tools ?? 0), c: stats.retried ?? 0 })}${
          stats.lastAt ? ` · ${String(stats.lastAt).slice(11, 19)}` : ''
        }`
      : t('gStatsNone'),
  )

  return h(
    'div',
    { className: 'yk-body' },
    h(Failure, { t, name: 'purge', error: failure, onRetry: load }),
    config === null && busy === 'load' ? h(Loading, { text: t('loading') }) : null,
    config !== null
      ? h(
          Card,
          {
            title: t('gTitle'),
            span: true,
            icon: h(PurgeIcon, { width: 16, height: 16 }),
            action: h(
              'div',
              { className: 'yk-cardTools' },
              h(Chip, { kind: 'accent', dot: true }, t('gPresetUnrestricted')),
              h(Chip, { kind: config.isCustom ? 'warn' : undefined }, config.isCustom ? t('gCustom') : t('gDefault')),
            ),
          },
          capabilityRow,
          probeNote,
          statsNote,
          h(
            'div',
            { className: 'yk-editorHead' },
            h('span', { className: 'yk-fieldLabel' }, t('gPrompt')),
            h('span', { className: 'yk-cardNote' }, dirty ? t('gUnsaved') : fill(t('gChars'), { n: prompt.length })),
          ),
          h('textarea', {
            className: 'yk-input yk-textarea yk-editor',
            value: prompt,
            placeholder: t('gPlaceholder'),
            spellCheck: false,
            disabled: busy === 'load',
            onChange: (event) => setPrompt(event.target.value),
          }),
          h(
            'div',
            { className: 'yk-toolbar' },
            h('button', { type: 'button', className: 'yk-btn yk-btn-solid', onClick: save, disabled: busy !== '' || (!dirty && flash?.key !== 'save') }, busy === 'save' ? h(Spinner) : null, flashed(flash, 'save', t('gSave'))),
            h(CopyButton, { text: prompt, label: t('copy'), t }),
            h(FlashNote, { flash, keys: ['reset'] }),
            h('span', { className: 'yk-grow' }),
            confirmReset
              ? h(
                  React.Fragment,
                  null,
                  h('button', { type: 'button', className: 'yk-btn yk-btn-ghost', onClick: () => setConfirmReset(false) }, t('cancel')),
                  h('button', { type: 'button', className: 'yk-btn yk-btn-danger', onClick: reset, disabled: busy !== '' }, t('gConfirmReset')),
                )
              : config.isCustom
                ? h('button', { type: 'button', className: 'yk-btn yk-btn-ghost', onClick: () => setConfirmReset(true), disabled: busy !== '' }, t('gReset'))
                : null,
          ),
        )
      : null,
  )
}
