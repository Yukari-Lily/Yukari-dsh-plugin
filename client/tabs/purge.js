/* ---------------------------------------------------------------- purge */

function PurgeTab({ t, sources }) {
  const [config, setConfig] = React.useState(null)
  const [prompt, setPrompt] = React.useState('')
  const [busy, setBusy] = React.useState('')
  const [flash, show, clearFlash] = useFlash()
  const [failure, setFailure] = React.useState(null)
  const [confirmReset, setConfirmReset] = React.useState(false)
  const [probe, setProbe] = React.useState(null)
  const { signal, alive } = useAbortOnUnmount()

  const load = React.useCallback(async () => {
    setBusy('load')
    try {
      const payload = await sources.read('purge', signal)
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
    clearFlash()
    if (name === 'probe') setProbe(null)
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
      setProbe(null)
      show('save', t('saved'))
    })

  const reset = () =>
    run('reset', async () => {
      const payload = await postJson(`${API.purge}/reset`, {})
      setConfig(payload)
      setPrompt(payload.prompt ?? '')
      setProbe(null)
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
    h(ProbeAction, {
      t, label: t('gProbe'), onClick: runProbe, disabled: busy !== '', busy: busy === 'probe',
      probe, anchor: switches.anchor, error: failure?.action === 'probe' ? failure : null,
      unavailable: reason => fill(t('gProbeFail'), { reason }),
    }),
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
    failure?.action === 'probe' ? null : h(Failure, { t, name: 'purge', error: failure, onRetry: load }),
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
            h('div', { className: 'yk-actionLine' },
              h('button', { type: 'button', className: 'yk-btn yk-btn-solid', onClick: save, disabled: busy !== '' || !dirty }, h(ActionLabel, { busy: busy === 'save' }, t('gSave'))),
              h(CopyButton, { text: prompt, label: t('copy'), t }),
              h(FlashNote, { flash, keys: ['save', 'reset'] }),
            ),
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
