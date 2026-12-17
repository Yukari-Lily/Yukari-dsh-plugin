/* ---------------------------------------------------------------- proxy */

function ProxyTab({ t, sources }) {
  const [state, setState] = React.useState(null)
  const [failure, setFailure] = React.useState(null)
  const [flash, show] = useFlash()
  const [busy, setBusy] = React.useState('')
  const [importText, setImportText] = React.useState('')
  const [candidates, setCandidates] = React.useState([])
  const [selected, setSelected] = React.useState([])
  const [preview, setPreview] = React.useState(null)
  const [removing, setRemoving] = React.useState('')
  const [confirmReset, setConfirmReset] = React.useState(false)
  const [showSettings, setShowSettings] = React.useState(false)
  const [settings, setSettings] = React.useState({ localPort: '', bypass: '' })
  const [bypassOpen, setBypassOpen] = React.useState(false)
  const [bypassDraft, setBypassDraft] = React.useState('')
  const { signal, alive } = useAbortOnUnmount()

  const adopt = (next) => {
    if (next === null || next === undefined) return
    setState(next)
    setSettings({ localPort: String(next.localPort ?? ''), bypass: next.bypass ?? '' })
    setBypassDraft('')
  }

  const load = React.useCallback(async () => {
    setBusy('load')
    try {
      const payload = await sources.read('proxy', signal)
      if (!alive.current) return
      adopt(payload.state)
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

  if (failure?.off) return h('div', { className: 'yk-body' }, h(OffState, { t, name: 'proxy' }))

  const run = async (name, operation) => {
    setBusy(name)
    setFailure(null)
    try {
      await operation()
    } catch (error) {
      setFailure(failureOf(error, name))
      // A failed test or switch is what makes the host fail closed, and that
      // decision is not in the error body: re-read the state instead.
      void load()
    } finally {
      setBusy('')
      setRemoving('')
      setConfirmReset(false)
    }
  }

  const nodes = state?.nodes ?? []
  const nameOf = (id) => nodes.find((node) => node.id === id)?.name ?? id
  const importableCandidates = candidates.filter((candidate) => !candidate.imported)

  const toggle = () =>
    run('toggle', async () => {
      const wasOn = state?.enabled === true
      const payload = await postJson(`${API.proxy}/${wasOn ? 'disable' : 'enable'}`, {})
      adopt(payload.state)
    })

  /** Adopt an import result and report what it did. */
  const finishImport = (payload) => {
    adopt(payload.state)
    setImportText('')
    let text = fill(t('pImported'), { added: payload.added ?? 0 })
    if (payload.updated > 0) text += fill(t('pImportedUpdated'), { updated: payload.updated })
    if (payload.skipped > 0) text += fill(t('pImportedSkipped'), { skipped: payload.skipped })
    show('import', text)
  }

  /**
   * One input for every shape of node data.
   *
   * A single node is imported at once; several nodes or a subscription
   * link are offered as checkboxes, so a hundred-node config does not
   * flood the list with nodes the operator did not pick.
   */
  const importNodes = () =>
    run('import', async () => {
      const offered = await postJson(`${API.proxy}/import/preview`, { text: importText })
      const list = offered.candidates ?? []
      setSelected([])
      setPreview({ skipped: offered.skipped ?? 0, truncated: offered.truncated ?? 0, empty: list.length === 0 })
      if (list.length === 0) {
        setCandidates([])
        return
      }
      if (list.length === 1 && offered.source !== 'subscription') {
        // A single pasted node needs no choice; a subscription link always
        // shows its contents first.
        setCandidates([])
        finishImport(await postJson(`${API.proxy}/import/select`, { ids: [list[0].id] }))
        return
      }
      setCandidates(list)
    })

  const select = (id) =>
    run(`select:${id}`, async () => {
      const payload = await postJson(`${API.proxy}/select`, { id })
      adopt(payload.state)
    })

  const test = (id) =>
    run(`test:${id}`, async () => {
      // The result lands on the node's latency chip; a failed probe is a result too, not an error banner.
      try {
        adopt((await postJson(`${API.proxy}/test`, { id })).state)
      } catch (error) {
        if (error?.state === undefined) throw error
        adopt(error.state)
      }
    })

  const testAll = () =>
    run('test-all', async () => {
      adopt((await postJson(`${API.proxy}/test-all`, {})).state)
    })

  const removeNode = (id) =>
    run(`remove:${id}`, async () => {
      adopt((await postJson(`${API.proxy}/remove`, { id })).state)
      setRemoving('')
    })

  const reset = () =>
    run('reset', async () => {
      adopt((await postJson(`${API.proxy}/reset`, {})).state)
      setCandidates([])
      setSelected([])
      setPreview(null)
    })

  const toggleCandidate = (id) =>
    setSelected((current) => (current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id]))

  const selectAllCandidates = () =>
    setSelected(candidates.filter((candidate) => !candidate.imported).map((candidate) => candidate.id))

  const cancelPreview = () => {
    setCandidates([])
    setSelected([])
    setPreview(null)
  }

  const importSelected = () =>
    run('import-select', async () => {
      const ids = [...selected]
      const payload = await postJson(`${API.proxy}/import/select`, { ids })
      setCandidates((current) => current.map((candidate) => (ids.includes(candidate.id) ? { ...candidate, imported: true } : candidate)))
      setSelected([])
      finishImport(payload)
    })

  const bypassList = settings.bypass.split(/[\s,]+/).filter((entry) => entry !== '')

  const addBypass = () => {
    const entry = bypassDraft.trim().toLowerCase()
    if (entry === '') return
    if (!bypassList.includes(entry)) {
      setSettings((current) => ({ ...current, bypass: [...bypassList, entry].join(',') }))
    }
    setBypassDraft('')
  }

  const removeBypass = (entry) =>
    setSettings((current) => ({ ...current, bypass: bypassList.filter((value) => value !== entry).join(',') }))

  const saveSettings = () => {
    const localPort = Number(settings.localPort)
    if (!Number.isInteger(localPort) || localPort < 1024 || localPort > 65535) {
      setFailure({ message: t('pInvalidPort'), off: false })
      return
    }
    run('settings', async () => {
      adopt((await postJson(`${API.proxy}/configure`, { localPort, bypass: settings.bypass.trim() })).state)
      show('settings', t('saved'))
    })
  }

  const latency = (node) => {
    const result = node.lastTest
    if (result === null || result === undefined) return null
    if (result.ok === false) return h(Chip, { kind: 'danger' }, result.error ? String(result.error).slice(0, 40) : t('rFail'))
    const ms = Number(result.ms)
    return h(Chip, { kind: ms < 400 ? 'ok' : 'warn' }, `${ms}ms`)
  }

  const stats = state?.stats
  const statusText = state === null ? '' : state.enabled ? (state.running ? t('pEnabled') : t('pPending')) : t('pDisabled')

  return h(
    'div',
    { className: 'yk-body' },
    state !== null
      ? h(
          'div',
          { className: state.enabled ? 'yk-hero yk-hero-on' : 'yk-hero' },
          h('span', { className: 'yk-heroDot', 'aria-hidden': true }),
          h(
            'div',
            { className: 'yk-heroMain' },
            h('div', { className: 'yk-heroTitle' }, statusText),
            h(
              'div',
              { className: 'yk-heroSub' },
              state.node?.server ? `${nodes.find((node) => node.active)?.name ?? state.node.server} · 127.0.0.1:${state.localPort}` : t('pNoNodes'),
              stats && state.enabled && stats.active > 0 ? ` · ${stats.active} ${t('pActive')}` : '',
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              className: state.enabled ? 'yk-btn yk-btn-danger' : 'yk-btn yk-btn-solid',
              onClick: toggle,
              disabled: busy !== '' || nodes.length === 0,
            },
            busy === 'toggle' ? h(Spinner) : h(PowerIcon),
            state.enabled ? t('pDisable') : t('pEnable'),
          ),
        )
      : null,

    h(Failure, { t, name: 'proxy', error: failure, onRetry: load }),
    state?.lastError ? h(Banner, { kind: 'warn', text: `${t('pLastError')} · ${state.lastError}` }) : null,
    state === null && busy === 'load' ? h(Loading, { text: t('loading') }) : null,

    state !== null
      ? h(
          Card,
          {
            title: t('pNodes'),
            span: true,
            icon: h(RouteIcon, { width: 16, height: 16 }),
            note: nodes.length > 0 ? String(nodes.length) : undefined,
            action: h(
              'div',
              { className: 'yk-cardTools' },
              nodes.length > 1
                ? h('button', { type: 'button', className: 'yk-btn yk-btn-ghost yk-btn-sm', onClick: testAll, disabled: busy !== '' }, busy === 'test-all' ? h(Spinner, { size: 13 }) : null, busy === 'test-all' ? t('pTesting') : t('pTestAll'))
                : null,
              h(RefreshButton, { t, onClick: load, spinning: busy === 'load' }),
            ),
          },
          nodes.length === 0
            ? h(Empty, { icon: h(RouteIcon, { width: 22, height: 22 }), title: t('pNoNodes'), hint: t('pNoNodesHint') })
            : h(
                'div',
                { className: 'yk-nodeList', role: 'radiogroup', 'aria-label': t('pNodes') },
                nodes.map((node) => {
                  const asking = removing === node.id
                  return h(
                    'div',
                    { key: node.id, className: 'yk-itemWrap' },
                    h(
                      'div',
                      { className: node.active ? 'yk-node yk-node-active' : 'yk-node' },
                      h(
                        'button',
                        {
                          type: 'button',
                          role: 'radio',
                          className: 'yk-radio',
                          'aria-checked': node.active ? 'true' : 'false',
                          'aria-label': `${t('pUse')} ${node.name}`,
                          disabled: busy !== '' || node.active,
                          onClick: () => select(node.id),
                        },
                        busy === `select:${node.id}` ? h(Spinner, { size: 12 }) : null,
                      ),
                      h(
                        'div',
                        { className: 'yk-itemMain' },
                        h(
                          'div',
                          { className: 'yk-itemTitleRow' },
                          h('span', { className: 'yk-nodeName', title: node.name }, node.name),
                          node.active ? h(Chip, { kind: 'ok', dot: true }, t('pInUse')) : null,
                          latency(node),
                        ),
                        h('div', { className: 'yk-itemMeta' }, h('span', { className: 'yk-mono' }, `${node.server}:${node.port}`), h('span', { className: 'yk-mono' }, node.method)),
                      ),
                      h(
                        'div',
                        { className: asking ? 'yk-itemActions yk-itemActionsConfirm' : 'yk-itemActions' },
                        asking
                          ? h(ConfirmActions, {
                              t,
                              title: t('confirmRemoveNodeHint'),
                              busy,
                              busyKey: `remove:${node.id}`,
                              confirmLabel: t('pRemove'),
                              onCancel: () => setRemoving(''),
                              onConfirm: () => removeNode(node.id),
                            })
                          : h(
                              React.Fragment,
                              null,
                              h(
                                'button',
                                { type: 'button', className: 'yk-btn yk-btn-ghost yk-btn-sm', onClick: () => test(node.id), disabled: busy !== '' },
                                busy === `test:${node.id}` || busy === 'test-all' ? h(Spinner, { size: 13 }) : null,
                                t('pTest'),
                              ),
                              node.active
                                ? null
                                : h('button', { type: 'button', className: 'yk-btn yk-btn-ghost yk-btn-sm', onClick: () => select(node.id), disabled: busy !== '' }, t('pUse')),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'yk-btn yk-btn-ghost yk-iconBtn yk-btn-sm yk-dangerHover',
                                  title: t('pRemove'),
                                  'aria-label': t('pRemove'),
                                  onClick: () => setRemoving(node.id),
                                  disabled: busy !== '',
                                },
                                h(TrashIcon, { width: 14, height: 14 }),
                              ),
                            ),
                      ),
                    ),
                  )
                }),
              ),
          h(
            'div',
            { className: 'yk-importBox' },
            h('textarea', {
              className: 'yk-input yk-textarea',
              rows: 3,
              value: importText,
              placeholder: t('pImportPlaceholder'),
              'aria-label': t('pImportTitle'),
              spellCheck: false,
              onChange: (event) => setImportText(event.target.value),
            }),
            h(
              'button',
              { type: 'button', className: 'yk-btn yk-btn-solid', onClick: importNodes, disabled: busy !== '' || importText.trim() === '' },
              busy === 'import' ? h(Spinner) : h(DownloadIcon),
              t('pImport'),
            ),
          ),
          preview?.empty
            ? h(Banner, {
                kind: 'warn',
                text: preview.skipped > 0 ? fill(t('pNoImportableSkipped'), { n: preview.skipped }) : t('pNoImportable'),
              })
            : null,
          candidates.length === 0
            ? null
            : h(
                'div',
                { className: 'yk-stack' },
                h(
                  'div',
                  { className: 'yk-toolbar' },
                  h(
                    'div',
                    { className: 'yk-listHead' },
                    h('div', { className: 'yk-listTitle' }, t('pImportChoice')),
                    h('div', { className: 'yk-cardHint' }, t('pImportChoiceHint')),
                  ),
                  h('span', { className: 'yk-grow' }),
                  h(
                    'button',
                    { type: 'button', className: 'yk-btn yk-btn-ghost yk-btn-sm', onClick: selectAllCandidates, disabled: busy !== '' || importableCandidates.length === 0 },
                    t('pSelectAll'),
                  ),
                  h(
                    'button',
                    { type: 'button', className: 'yk-btn yk-btn-ghost yk-btn-sm', onClick: () => setSelected([]), disabled: busy !== '' || selected.length === 0 },
                    t('pSelectNone'),
                  ),
                  h('button', { type: 'button', className: 'yk-btn yk-btn-ghost yk-btn-sm', onClick: cancelPreview, disabled: busy !== '' }, t('cancel')),
                  h(
                    'button',
                    { type: 'button', className: 'yk-btn yk-btn-solid', onClick: importSelected, disabled: busy !== '' || selected.length === 0 },
                    busy === 'import-select' ? h(Spinner) : h(DownloadIcon),
                    fill(t('pImportSelected'), { n: selected.length }),
                  ),
                ),
                preview !== null && preview.skipped > 0
                  ? h('div', { className: 'yk-cardHint' }, fill(t('pSkippedUnsupported'), { n: preview.skipped, methods: (state?.methods ?? []).join(' / ') }))
                  : null,
                preview !== null && preview.truncated > 0 ? h('div', { className: 'yk-cardHint' }, fill(t('pTruncated'), { n: candidates.length })) : null,
                h(
                  'div',
                  { className: 'yk-nodeList', role: 'group', 'aria-label': t('pImportChoice') },
                  candidates.map((candidate) => {
                    const isSelected = selected.includes(candidate.id)
                    return h(
                      'div',
                      { key: candidate.id, className: isSelected ? 'yk-item yk-item-selected' : 'yk-item' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: candidate.imported ? 'yk-check yk-check-locked' : 'yk-check',
                          role: 'checkbox',
                          'aria-checked': candidate.imported || isSelected ? 'true' : 'false',
                          'aria-label': candidate.name,
                          title: candidate.imported ? t('pImportedNode') : undefined,
                          disabled: busy !== '' || candidate.imported,
                          onClick: () => toggleCandidate(candidate.id),
                        },
                        candidate.imported || isSelected ? h(CheckIcon, { width: 11, height: 11 }) : null,
                      ),
                      h(
                        'div',
                        { className: 'yk-itemMain' },
                        h(
                          'div',
                          { className: 'yk-itemTitleRow' },
                          h('span', { className: 'yk-nodeName', title: candidate.name }, candidate.name),
                          candidate.imported ? h(Chip, { kind: 'ok' }, t('pImportedNode')) : null,
                        ),
                        h(
                          'div',
                          { className: 'yk-itemMeta' },
                          h('span', { className: 'yk-mono' }, `${candidate.server}:${candidate.port}`),
                          h('span', { className: 'yk-mono' }, candidate.method),
                        ),
                      ),
                    )
                  }),
                ),
              ),
          h(FlashNote, { flash, keys: ['import'] }),
        )
      : null,

    state !== null
      ? h(
          'div',
          { className: 'yk-disclosure' },
          h(
            'button',
            { type: 'button', className: 'yk-disclosureBtn', 'aria-expanded': showSettings ? 'true' : 'false', onClick: () => setShowSettings((value) => !value) },
            h(showSettings ? ChevronDownIcon : ChevronRightIcon, { width: 14, height: 14 }),
            t('pSettings'),
          ),
          showSettings
            ? h(
                'div',
                { className: 'yk-disclosureBody' },
                h(
                  'div',
                  { className: 'yk-form' },
                  h(
                    'label',
                    { className: 'yk-field' },
                    h('span', { className: 'yk-fieldLabel' }, t('pLocalPort')),
                    h('input', { className: 'yk-input', value: settings.localPort, inputMode: 'numeric', onChange: (event) => setSettings((s) => ({ ...s, localPort: event.target.value })) }),
                  ),
                  h(
                    'div',
                    { className: 'yk-field yk-fieldWide' },
                    h('span', { className: 'yk-fieldLabel' }, t('pBypass')),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'yk-btn yk-btn-ghost yk-bypassToggle',
                        'aria-expanded': bypassOpen ? 'true' : 'false',
                        onClick: () => setBypassOpen((value) => !value),
                      },
                      h(bypassOpen ? ChevronDownIcon : ChevronRightIcon, { width: 14, height: 14 }),
                      fill(t('pBypassCount'), { n: bypassList.length }),
                    ),
                    bypassOpen
                      ? h(
                          'div',
                          { className: 'yk-bypassList' },
                          bypassList.length === 0
                            ? h('div', { className: 'yk-cardHint' }, t('pBypassEmpty'))
                            : bypassList.map((entry) =>
                                h(
                                  'div',
                                  { className: 'yk-bypassRow', key: entry },
                                  h('span', { className: 'yk-mono yk-bypassHost' }, entry),
                                  h(
                                    'button',
                                    {
                                      type: 'button',
                                      className: 'yk-btn yk-btn-ghost yk-iconBtn',
                                      title: t('pBypassRemove'),
                                      'aria-label': fill(t('pBypassRemoveOf'), { host: entry }),
                                      onClick: () => removeBypass(entry),
                                    },
                                    h(MinusIcon, { width: 14, height: 14 }),
                                  ),
                                )),
                          h(
                            'div',
                            { className: 'yk-bypassAdd' },
                            h('input', {
                              className: 'yk-input yk-mono',
                              value: bypassDraft,
                              placeholder: 'example.com',
                              'aria-label': t('pBypassAdd'),
                              onChange: (event) => setBypassDraft(event.target.value),
                              onKeyDown: (event) => {
                                if (event.key === 'Enter') {
                                  event.preventDefault()
                                  addBypass()
                                }
                              },
                            }),
                            h(
                              'button',
                              { type: 'button', className: 'yk-btn', disabled: bypassDraft.trim() === '', onClick: addBypass },
                              h(PlusIcon, { width: 14, height: 14 }),
                              t('pBypassAdd'),
                            ),
                          ),
                          h('div', { className: 'yk-cardHint' }, t('pBypassNote')),
                        )
                      : null,
                  ),
                ),
                h(
                  'div',
                  { className: 'yk-toolbar' },
                  h('button', { type: 'button', className: 'yk-btn', onClick: saveSettings, disabled: busy !== '' }, busy === 'settings' ? h(Spinner) : null, flashed(flash, 'settings', t('save'))),
                  h('span', { className: 'yk-grow' }),
                  confirmReset
                    ? h(
                        React.Fragment,
                        null,
                        h('button', { type: 'button', className: 'yk-btn yk-btn-ghost', onClick: () => setConfirmReset(false) }, t('cancel')),
                        h('button', { type: 'button', className: 'yk-btn yk-btn-danger', onClick: reset, disabled: busy !== '' }, t('pConfirmReset')),
                      )
                    : h('button', { type: 'button', className: 'yk-btn yk-btn-ghost yk-dangerHover', onClick: () => setConfirmReset(true), disabled: busy !== '' || nodes.length === 0 }, t('pReset')),
                ),
                stats && (stats.active > 0 || stats.failures > 0)
                  ? h('div', { className: 'yk-rows yk-rows-2col' },
                      h(Row, { label: t('pActive'), value: String(stats.active ?? 0) }),
                      h(Row, { label: t('pFailures'), value: String(stats.failures ?? 0) }),
                    )
                  : null,
                h('div', { className: 'yk-foot' }, t('pStateFile')),
              )
            : null,
        )
      : null,
  )
}
