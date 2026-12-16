/* ----------------------------------------------------------------- rules */

const shortSessionLabel = id => id ? id.replace(/^session-/, '').slice(0, 12) : '?'

function probeLabel(head, anchor, requested, t) {
  const main = head ? t('kProbeOk') : t('kProbeMiss')
  const suffix = requested === false ? t('probeAnchorOff') : anchor ? t('probeAnchorOn') : t('probeAnchorMissing')
  return main + ' · ' + suffix
}

function RulesTab({ t }) {
  const [config, setConfig] = React.useState(null)
  const [failure, setFailure] = React.useState(null)
  const [busy, setBusy] = React.useState('')
  const [flash, show] = useFlash()
  const [probe, setProbe] = React.useState(null)
  const [globalDoc, setGlobalDoc] = React.useState(null)
  const [workspaceId, setWorkspaceId] = React.useState('')
  const [projectDoc, setProjectDoc] = React.useState(null)
  const [pendingSwitch, setPendingSwitch] = React.useState(null)
  const [confirmClear, setConfirmClear] = React.useState('')
  const { signal, alive } = useAbortOnUnmount()

  const withDoc = (doc) => ({ ...doc, draft: doc.text })

  const load = React.useCallback(async (targetId) => {
    setBusy('load')
    try {
      const payload = await getJson(`${API.rules}/config`, signal)
      if (!alive.current) return
      const ids = (payload.workspaces ?? []).map((workspace) => workspace.id)
      const id = typeof targetId === 'string' && ids.includes(targetId) ? targetId : ids[0] ?? ''
      const [globalPayload, projectPayload] = await Promise.all([
        getJson(`${API.rules}/doc?scope=global`, signal),
        id === '' ? Promise.resolve(null) : getJson(`${API.rules}/doc?scope=workspace&id=${encodeURIComponent(id)}`, signal),
      ])
      if (!alive.current) return
      setWorkspaceId(id)
      setConfig(payload)
      setGlobalDoc(withDoc(globalPayload.doc))
      setProjectDoc(projectPayload === null ? null : withDoc(projectPayload.doc))
      setFailure(null)
      setPendingSwitch(null)
    } catch (error) {
      if (alive.current && error?.name !== 'AbortError') setFailure(failureOf(error))
    } finally {
      if (alive.current) setBusy('')
    }
  }, [])

  React.useEffect(() => {
    load()
  }, [load])

  if (failure?.off) return h('div', { className: 'yk-body' }, h(OffState, { t, name: 'rules' }))
  if (config === null) {
    return h(
      'div',
      { className: 'yk-body' },
      h(Failure, { t, name: 'rules', error: failure, onRetry: () => load() }),
      failure === null ? h(Loading, { text: t('loading') }) : null,
    )
  }

  const run = async (name, operation) => {
    setBusy(name)
    setFailure(null)
    try {
      await operation()
    } catch (error) {
      setFailure(failureOf(error, name))
    } finally {
      setBusy('')
      setConfirmClear('')
    }
  }

  const refreshConfig = async () => {
    const next = await getJson(`${API.rules}/config`, signal)
    if (alive.current) setConfig(next)
  }

  const saveDoc = (scope) => {
    const state = scope === 'global' ? globalDoc : projectDoc
    if (state === null) return undefined
    return run(`save-${scope}`, async () => {
      const body =
        scope === 'global'
          ? { scope: 'global', text: state.draft }
          : { scope: 'workspace', id: workspaceId, text: state.draft }
      const payload = await postJson(`${API.rules}/doc`, body)
      if (!alive.current) return
      if (scope === 'global') setGlobalDoc(withDoc(payload.doc))
      else setProjectDoc(withDoc(payload.doc))
      setProbe(null)
      show(`save-${scope}`, t('kSavedNext'))
      await refreshConfig()
    })
  }

  const clearDoc = (scope) =>
    run(`clear-${scope}`, async () => {
      const body = scope === 'global' ? { scope: 'global' } : { scope: 'workspace', id: workspaceId }
      const payload = await postJson(`${API.rules}/reset`, body)
      if (!alive.current) return
      if (scope === 'global') setGlobalDoc(withDoc(payload.doc))
      else setProjectDoc(withDoc(payload.doc))
      setProbe(null)
      show(`clear-${scope}`, t('kClearDone'))
      await refreshConfig()
    })

  const importDoc = (scope) =>
    run(`import-${scope}`, async () => {
      const query = scope === 'global' ? '?scope=global' : `?scope=workspace&id=${encodeURIComponent(workspaceId)}`
      const payload = await getJson(`${API.rules}/import${query}`, signal)
      if (!alive.current) return
      if (payload.source === null || payload.source === undefined) {
        show(`import-${scope}`, t('kImportNone'))
        return
      }
      const file = String(payload.source).split(/[\\/]/).pop()
      if (scope === 'global') setGlobalDoc((current) => ({ ...current, draft: payload.text }))
      else setProjectDoc((current) => ({ ...current, draft: payload.text }))
      show(`import-${scope}`, fill(t('kImported'), { file }))
    })

  const flip = (key) =>
    run(key, async () => {
      const payload = await postJson(`${API.rules}/settings`, { [key]: !(config.settings?.[key] ?? true) })
      if (!alive.current) return
      setConfig((current) => ({ ...current, settings: payload.settings }))
      setProbe(null)
    })

  const runProbe = () =>
    run('probe', async () => {
      const payload = await getJson(`${API.rules}/probe`, signal)
      if (alive.current) setProbe(payload.probe ?? null)
    })

  const openWorkspace = async (id) => {
    setPendingSwitch(null)
    setBusy('doc')
    try {
      const payload = await getJson(`${API.rules}/doc?scope=workspace&id=${encodeURIComponent(id)}`, signal)
      if (!alive.current) return
      setWorkspaceId(id)
      setProjectDoc(withDoc(payload.doc))
      setProbe(null)
    } catch (error) {
      if (alive.current && error?.name !== 'AbortError') setFailure(failureOf(error))
    } finally {
      if (alive.current) setBusy('')
    }
  }

  const switchWorkspace = (id) => {
    if (id === workspaceId || busy !== '') return
    const dirty = projectDoc !== null && projectDoc.draft !== projectDoc.text
    if (dirty) {
      setPendingSwitch(id)
      return
    }
    openWorkspace(id)
  }

  const settings = config.settings ?? {}
  const stats = config.stats
  const workspaces = config.workspaces ?? []
  const selected = workspaces.find((workspace) => workspace.id === workspaceId) ?? null
  const disabled = busy !== ''

  const pathRow = (doc) =>
    h(
      'div',
      { className: 'yk-foot' },
      h('span', { className: 'yk-fieldLabel' }, t('kPath')),
      h('span', { className: 'yk-mono yk-link', title: doc?.path ?? '' }, doc?.path ?? '—'),
      h(CopyButton, { text: doc?.path ?? '', label: t('copy'), t }),
      doc !== null && doc.exists ? h(Chip, { kind: 'ok' }, t('kExists')) : h(Chip, { kind: 'warn' }, t('kMissing')),
      doc?.truncated === true ? h(Chip, { kind: 'warn' }, t('kTruncated')) : null,
    )

  const editorNodes = (scope, doc) => {
    if (doc === null) return []
    const dirty = doc.draft !== doc.text
    return [
      h('textarea', {
        key: 'editor',
        className: 'yk-input yk-textarea yk-editor',
        value: doc.draft,
        placeholder: t('kPlaceholder'),
        spellCheck: false,
        disabled: busy === 'load',
        onChange: (event) => {
          const value = event.target.value
          if (scope === 'global') setGlobalDoc((current) => ({ ...current, draft: value }))
          else setProjectDoc((current) => ({ ...current, draft: value }))
        },
      }),
      // 面板显示全文不代表模型看得到全文：注入上限是另一道闸。
      doc.injected?.truncated === true
        ? h(Banner, { kind: 'warn', text: fill(t('kInjectedTruncated'), { n: formatBytes(config.limits?.maxBytes ?? 0) }) })
        : null,
      h(
        'div',
        { key: 'bar', className: 'yk-toolbar' },
        h(
          'button',
          { type: 'button', className: 'yk-btn yk-btn-solid', onClick: () => saveDoc(scope), disabled: disabled || !dirty },
          busy === `save-${scope}` ? h(Spinner) : null,
          flashed(flash, `save-${scope}`, t('save')),
        ),
        h('button', { type: 'button', className: 'yk-btn yk-btn-ghost', onClick: () => importDoc(scope), disabled }, t('kImport')),
        h('span', { className: 'yk-grow' }),
        confirmClear === scope
          ? h(
              React.Fragment,
              null,
              h('button', { type: 'button', className: 'yk-btn yk-btn-ghost', onClick: () => setConfirmClear('') }, t('cancel')),
              h('button', { type: 'button', className: 'yk-btn yk-btn-danger', onClick: () => clearDoc(scope), disabled }, t('kClear')),
            )
          : h(
              'button',
              {
                type: 'button',
                className: 'yk-btn yk-btn-ghost yk-dangerHover',
                onClick: () => setConfirmClear(scope),
                disabled: disabled || !doc.exists,
              },
              t('kClear'),
            ),
      ),
      confirmClear === scope
        ? h(
            'div',
            { key: 'confirm', className: 'yk-foot' },
            h('span', { className: 'yk-fieldLabel' }, t('kConfirmClear')),
            fill(t('kConfirmClearHint'), { path: doc.path }),
          )
        : null,
      h(
        'div',
        { key: 'note', className: 'yk-foot' },
        h(FlashNote, { flash, keys: [`import-${scope}`, `clear-${scope}`] }),
        h('span', { className: 'yk-cardNote' }, dirty ? t('kUnsaved') : fill(t('kChars'), { n: doc.draft.length })),
      ),
    ]
  }

  const actionChip = (doc) => {
    const dirty = doc !== null && doc.draft !== doc.text
    return h(
      Chip,
      { kind: dirty ? 'warn' : undefined },
      dirty ? t('kUnsaved') : fill(t('kChars'), { n: (doc?.draft ?? '').length }),
    )
  }

  const probeNote =
    probe === null
      ? null
      : h(
          'div',
          { className: 'yk-foot' },
          probe.ok === true
            ? `${probeLabel(probe.hasHead, probe.hasAnchor, settings.tailAnchor, t)} · ${shortSessionLabel(probe.sessionId)} · ${formatBytes(
                (probe.bytes?.head ?? 0) + (probe.bytes?.anchor ?? 0),
              )}`
            : probe.reason === 'no-session' || probe.reason === 'not-live'
              ? t('kProbeNone')
              : fill(t('kProbeFail'), { reason: probe.reason ?? 'unknown' }),
        )

  const statsNote = h(
    'div',
    { className: 'yk-foot' },
    stats && stats.assembled > 0
      ? fill(t('kStats'), { a: stats.assembled, b: stats.globalHits ?? 0, c: stats.projectHits ?? 0 })
      : t('kStatsNone'),
  )

  const settingsChips = [
    ['global', t('kToggleGlobal')],
    ['project', t('kToggleProject')],
    ['tailAnchor', t('kToggleAnchor')],
  ].map(([key, label]) =>
    h(
      'button',
      {
        key,
        type: 'button',
        className: 'yk-chip yk-chip-toggle',
        'aria-pressed': settings[key] ? 'true' : 'false',
        title: `${label}：${settings[key] ? t('gOn') : t('gOff')}`,
        disabled,
        onClick: () => flip(key),
      },
      h('span', { className: 'yk-chip-dot', 'aria-hidden': true }),
      label,
    ),
  )

  const workspaceHeader = h(
    'div',
    { key: 'workspace', className: 'yk-toolbar' },
    h(
      'select',
      {
        className: 'yk-input yk-select',
        value: workspaceId,
        'aria-label': t('fWorkspace'),
        disabled,
        onChange: (event) => switchWorkspace(event.target.value),
      },
      workspaces.map((workspace) => h('option', { key: workspace.id, value: workspace.id }, workspace.title || workspace.path)),
    ),
    selected !== null && selected.dirExists === false ? h(Chip, { kind: 'danger' }, t('kDirMissing')) : null,
  )

  const workspaceChildren =
    projectDoc === null
      ? [workspaceHeader, h('div', { key: 'empty', className: 'yk-foot' }, workspaces.length === 0 ? t('kNoWorkspaces') : t('loading'))]
      : [workspaceHeader, pathRow(projectDoc), ...editorNodes('workspace', projectDoc)]

  return h(
    'div',
    { className: 'yk-body' },
    h(Failure, { t, name: 'rules', error: failure, onRetry: () => load(workspaceId) }),
    // 注册表不可用时注入侧会退回进程目录：不说明，用户会以为看到的就是注入的那一份。
    config?.workspacesDegraded
      ? h(Banner, { kind: 'warn', text: fill(t('kDegraded'), { reason: String(config.workspacesDegraded.message ?? config.workspacesDegraded.reason ?? '') }) })
      : null,
    h(
      Card,
      {
        title: t('kTitle'),
        span: true,
        icon: h(RulesIcon, { width: 16, height: 16 }),
        action: h(
          'div',
          { className: 'yk-cardTools' },
          h(Chip, { kind: 'accent' }, fill(t('kLimit'), { n: formatBytes(config.limits?.maxBytes ?? 0) })),
        ),
      },
      h(
        'div',
        { className: 'yk-toggleRow' },
        settingsChips,
        h('span', { className: 'yk-grow' }),
        h(
          'button',
          { type: 'button', className: 'yk-btn yk-btn-ghost yk-btn-sm', onClick: runProbe, disabled },
          busy === 'probe' ? h(Spinner, { size: 13 }) : t('kProbe'),
        ),
      ),
      probeNote,
      h(Disclosure, { title: t('kDetails') }, statsNote, h('div', { className: 'yk-foot' }, t('kPrecedence')), h('div', { className: 'yk-foot' }, t('kAgentsNote'))),
    ),
    h(
      'div',
      { className: 'yk-grid' },
      h(
        Card,
        {
          key: 'global',
          title: t('kGlobalTitle'),
          icon: h(RulesIcon, { width: 16, height: 16 }),
          action: actionChip(globalDoc),
        },
        h('div', { className: 'yk-cardNote' }, t('kGlobalNote')),
        pathRow(globalDoc),
        ...editorNodes('global', globalDoc),
      ),
      h(
        Card,
        {
          key: 'workspace',
          title: t('kProjectTitle'),
          icon: h(RulesIcon, { width: 16, height: 16 }),
          action: actionChip(projectDoc),
        },
        h('div', { className: 'yk-cardNote' }, t('kProjectNote')),
        ...workspaceChildren,
      ),
    ),
    pendingSwitch !== null
      ? h(ConfirmStrip, {
          t,
          title: t('kSwitchDirty'),
          confirmLabel: t('kDiscard'),
          busy: false,
          onCancel: () => setPendingSwitch(null),
          onConfirm: () => openWorkspace(pendingSwitch),
        })
      : null,
  )
}
