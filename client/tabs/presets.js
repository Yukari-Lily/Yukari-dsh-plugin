/* ----------------------------------------------------------------- presets */

/** One preset row's source tag. */
const PRESET_SOURCE_LABEL = {
  store: 'pSourceStore',
  declared: 'pSourceDeclared',
  builtin: 'pSourceBuiltin',
  runtime: 'pSourceRuntime',
}

/** Group heading and hint for each source, in reading order. */
const PRESET_GROUPS = [
  ['store', 'pMine', 'pMineHint'],
  ['declared', 'pDeclared', 'pDeclaredHint'],
  ['builtin', 'pBuiltin', 'pBuiltinHint'],
  ['runtime', 'pRuntimeGroup', 'pRuntimeHint'],
]

/** A copy id that is both valid and unused. */
function copyPresetId(from, taken) {
  const base = `${from === '' || from === undefined ? 'preset' : from}-copy`
  if (!taken.has(base)) return base
  for (let index = 2; index < 100; index += 1) {
    const candidate = `${base}-${index}`
    if (!taken.has(candidate)) return candidate
  }
  return `${base}-${Date.now().toString(36)}`
}

/** Whether a row's disable flag is a `!!js` condition the panel must not flip. */
const rowCondition = (row) =>
  row !== null && typeof row === 'object' && row.disabled !== null && typeof row.disabled === 'object' && typeof row.disabled.__jsExpr === 'string'
    ? row.disabled.__jsExpr
    : null

/** Rows an import picker can offer: the top level of one composition. */
function importableRows(plugins) {
  return (plugins ?? []).filter((row) => row !== null && typeof row === 'object' && typeof row.name === 'string')
}

function PresetsTab({ t, sources }) {
  const [state, setState] = React.useState(null)
  const [failure, setFailure] = React.useState(null)
  const [busy, setBusy] = React.useState('')
  const [flash, show] = useFlash(4200)
  const [view, setView] = React.useState('list')
  const [draft, setDraft] = React.useState(null)
  const [composition, setComposition] = React.useState(null)
  const [confirmId, setConfirmId] = React.useState('')
  const [pickPurpose, setPickPurpose] = React.useState('template')
  const [importFrom, setImportFrom] = React.useState(null)
  const [chosen, setChosen] = React.useState([])
  const [advanced, setAdvanced] = React.useState(null)
  const [jsonError, setJsonError] = React.useState('')
  const [customRow, setCustomRow] = React.useState(null)
  const { signal, alive } = useAbortOnUnmount()

  const load = React.useCallback(async () => {
    setBusy('load')
    try {
      const payload = await sources.read('presets', signal)
      if (!alive.current) return
      setState(payload)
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

  const items = state?.items ?? []
  const busyNow = busy !== ''

  const run = async (name, operation) => {
    setBusy(name)
    setFailure(null)
    try {
      await operation()
    } catch (error) {
      setFailure(failureOf(error, name))
    } finally {
      setBusy('')
      setCustomRow(null)
    }
  }

  const readTemplate = async (id) => {
    const payload = await getJson(`${API.presets}/template?id=${encodeURIComponent(id)}`, signal)
    return payload
  }

  /** Start a new preset from `item`'s composition, or from nothing. */
  const startCreate = (item) =>
    run('template', async () => {
      const taken = new Set(items.map((row) => row.id))
      let plugins = []
      let source = 'blank'
      let notes = []
      if (item !== null && item !== undefined) {
        const payload = await readTemplate(item.id)
        plugins = payload.plugins ?? []
        source = payload.source ?? item.source
        notes = payload.notes ?? []
      }
      if (!alive.current) return
      setComposition(null)
      setAdvanced(null)
      setJsonError('')
      setDraft({
        mode: 'create',
        declared: false,
        id: item === null || item === undefined ? '' : copyPresetId(item.id, taken),
        name: item === null || item === undefined ? '' : fill(t('pCopyName'), { name: item.name ?? item.id }),
        description: item?.description ?? '',
        order: '',
        plugins,
        template: item === null || item === undefined ? null : { id: item.id, name: item.name ?? item.id, source, notes },
      })
      setView('edit')
    })

  const startEdit = (item) =>
    run('get', async () => {
      const payload = await getJson(`${API.presets}/get?id=${encodeURIComponent(item.id)}`, signal)
      if (!alive.current) return
      if (!payload.item?.canEdit || !Array.isArray(payload.plugins)) throw new Error(t('host_preset-stale'))
      const current = payload.item
      setComposition(null)
      setAdvanced(null)
      setJsonError('')
      setDraft({
        mode: 'edit',
        revision: current.revision,
        declared: current.source !== 'store',
        id: current.id,
        name: current.name ?? '',
        description: current.description ?? '',
        order: current.order === null || current.order === undefined ? '' : String(current.order),
        plugins: payload.plugins,
        template: null,
      })
      setView('edit')
    })

  const showComposition = (item) =>
    run('get', async () => {
      const payload = await getJson(`${API.presets}/get?id=${encodeURIComponent(item.id)}`, signal)
      if (!alive.current) return
      setComposition({ item, plugins: payload.plugins, yaml: payload.yaml })
      setView('composition')
    })

  const save = () =>
    run('save', async () => {
      if (draft === null) return
      const body = {
        id: draft.id.trim(),
        revision: draft.revision,
        name: draft.name.trim(),
        description: draft.description.trim(),
        plugins: draft.plugins,
      }
      if (String(draft.order).trim() !== '') body.order = Number(draft.order)
      const action = draft.mode === 'create' ? 'create' : 'update'
      await postJson(`${API.presets}/${action}`, body, signal)
      if (!alive.current) return
      setDraft(null)
      setView('list')
      show('save', t('pSaved'))
      await load()
    })

  const removeItem = ({ id, revision }) =>
    run('delete', async () => {
      await postJson(`${API.presets}/delete`, { id, revision }, signal)
      if (!alive.current) return
      setConfirmId('')
      show('delete', t('pDeleted'))
      await load()
    })

  const startImport = () => {
    setPickPurpose('import')
    setImportFrom(null)
    setChosen([])
    setView('template')
  }

  const chooseImport = (item) =>
    run('template', async () => {
      const payload = await readTemplate(item.id)
      if (!alive.current) return
      const rows = importableRows(payload.plugins)
      setImportFrom({ id: item.id, name: item.name ?? item.id, rows })
      setChosen(rows.map(() => false))
      setPickPurpose('import')
      setView('import')
    })

  const confirmImport = () => {
    if (importFrom === null) return
    const picked = importFrom.rows.filter((row, index) => chosen[index] === true)
    setDraft((current) =>
      current === null ? current : { ...current, plugins: [...current.plugins, ...structuredClone(picked)] },
    )
    setView('edit')
    setImportFrom(null)
    setChosen([])
  }

  /* ------------------------------------------------------------- editor ops */

  const patchRow = (index, change) =>
    setDraft((current) =>
      current === null
        ? current
        : { ...current, plugins: current.plugins.map((row, position) => (position === index ? change(structuredClone(row)) : row)) },
    )

  const removeRow = (index) =>
    setDraft((current) =>
      current === null ? current : { ...current, plugins: current.plugins.filter((row, position) => position !== index) },
    )

  const addRow = (row) => setDraft((current) => (current === null ? current : { ...current, plugins: [...current.plugins, row] }))

  const personaIndex =
    draft === null ? -1 : draft.plugins.findIndex((row) => row !== null && typeof row === 'object' && row.name === '@deepseek-ai/dsh-persona')
  const persona = personaIndex === -1 ? null : draft.plugins[personaIndex]

  const setPersona = (field, value) =>
    patchRow(personaIndex, (row) => ({
      ...row,
      config: { ...(row.config && typeof row.config === 'object' ? row.config : {}), [field]: value },
    }))

  const applyAdvanced = () => {
    let parsed
    try {
      parsed = JSON.parse(advanced ?? JSON.stringify(draft?.plugins ?? [], null, 2))
    } catch (error) {
      setJsonError(fill(t('pJsonInvalid'), { error: messageOf(error) }))
      return
    }
    if (!Array.isArray(parsed)) {
      setJsonError(t('pJsonShape'))
      return
    }
    const bad = parsed.findIndex((row) => row === null || typeof row !== 'object' || typeof row.name !== 'string' || row.name === '')
    if (bad !== -1) {
      setJsonError(`${t('pJsonShape')}（${fill(t('pJsonRow'), { n: bad + 1 })}）`)
      return
    }
    setJsonError('')
    setDraft((current) => (current === null ? current : { ...current, plugins: parsed }))
    setAdvanced(null)
  }

  /* ------------------------------------------------------------------ views */

  const closeEditor = () => {
    setDraft(null)
    setAdvanced(null)
    setJsonError('')
    setView('list')
  }

  const editorHeader = () =>
    h(SubpageHeader, {
      t,
      title: draft.mode === 'create' ? t('pNewTitle') : t('pEditTitle'),
      note:
        draft.template === null
          ? draft.mode === 'create' ? t('pBlankTitle') : draft.declared ? t('pDeclaredHint') : t('pMine')
          : fill(t('pTemplateTag'), { name: draft.template.name }),
      onBack: closeEditor,
    })

  const field = (labelKey, control, hint) =>
    h(
      'label',
      { className: 'yk-field' },
      h('span', { className: 'yk-fieldLabel' }, t(labelKey)),
      control,
      hint === undefined ? null : h('span', { className: 'yk-itemMeta' }, hint),
    )

  const renderRow = (row, index) => {
    const condition = rowCondition(row)
    const group = row.group === true && Array.isArray(row.config)
    return h(
      'li',
      { className: 'yk-presetRow', key: `${row.id ?? row.name}-${index}` },
      h(
        'div',
        { className: 'yk-presetRowHead' },
        h('code', { className: 'yk-presetRowName' }, row.name),
        row.id === undefined ? null : h('span', { className: 'yk-itemMeta' }, row.id),
        group ? h(Chip, { kind: 'accent' }, `${t('pRowGroup')} ${row.config.length}`) : null,
        condition !== null ? h(Chip, { kind: 'warn' }, `${t('pRowCondition')}: ${condition}`) : null,
        row.disabled === true && condition === null ? h(Chip, { kind: 'danger' }, t('pRowDisabled')) : null,
      ),
      h(
        'div',
        { className: 'yk-itemActions' },
        condition !== null
          ? null
          : h(
              'button',
              {
                type: 'button',
                className: 'yk-btn yk-btn-ghost yk-btn-sm',
                'aria-pressed': row.disabled !== true,
                onClick: () => patchRow(index, (next) => ({ ...next, disabled: next.disabled === true ? false : true })),
              },
              row.disabled === true ? t('pRowEnable') : t('pRowDisable'),
            ),
        h(
          'button',
          { type: 'button', className: 'yk-btn yk-btn-ghost yk-btn-sm yk-iconBtn', title: t('pRemoveRow'), 'aria-label': t('pRemoveRow'), onClick: () => removeRow(index) },
          h(TrashIcon, { width: 13, height: 13 }),
        ),
      ),
    )
  }

  if (view === 'composition') {
    return h(
      'div',
      { className: 'yk-body' },
      h(SubpageHeader, {
        t,
        title: composition?.item?.name ?? composition?.item?.id ?? '',
        note: composition?.item?.id ?? '',
        onBack: () => setView('list'),
      }),
      composition?.plugins === null || composition?.plugins === undefined
        ? h('p', { className: 'yk-foot' }, t('pNoStructure'))
        : h('pre', { className: 'yk-out yk-outTall' }, JSON.stringify(composition.plugins, null, 2)),
      composition?.yaml === null || composition?.yaml === undefined
        ? null
        : h(Card, { title: t('pYaml'), note: t('pYamlHint'), span: true }, h('pre', { className: 'yk-out yk-outTall' }, composition.yaml)),
    )
  }

  if (view === 'template' && pickPurpose === 'import') {
    return h(
      'div',
      { className: 'yk-body' },
      h(Failure, { t, name: 'presets', error: failure, onRetry: () => load() }),
      h(SubpageHeader, { t, title: t('pImportRows'), onBack: () => setView('edit') }),
      h('p', { className: 'yk-foot' }, t('pImportPick')),
      h(
        'ul',
        { className: 'yk-list' },
        items.filter((item) => item.canTemplate).map((item) =>
          h(
            'li',
            { className: 'yk-item', key: item.id },
            h(
              'div',
              { className: 'yk-itemMain' },
              h('div', { className: 'yk-itemTitleRow' }, h('span', { className: 'yk-itemTitle' }, item.name ?? item.id)),
              h(
                'div',
                { className: 'yk-itemMeta' },
                h('span', null, item.id),
                h('span', null, item.rows === null ? t('pRowsUnknown') : fill(t('pRowsCount'), { n: item.rows })),
              ),
            ),
            h(
              'div',
              { className: 'yk-itemActions' },
              h('button', { type: 'button', className: 'yk-btn yk-btn-sm', onClick: () => chooseImport(item), disabled: busyNow }, t('pImportChoose')),
            ),
          ),
        ),
      ),
    )
  }

  if (view === 'import' && importFrom !== null) {
    const pickedCount = chosen.filter(Boolean).length
    return h(
      'div',
      { className: 'yk-body' },
      h(Failure, { t, name: 'presets', error: failure, onRetry: () => load() }),
      h(SubpageHeader, {
        t,
        title: fill(t('pImportFrom'), { name: importFrom.name }),
        note: t('pImportHint'),
        onBack: () => setView('template'),
      }),
      h(
        'ul',
        { className: 'yk-list' },
        importFrom.rows.map((row, index) =>
          h(
            'li',
            { className: 'yk-item', key: `${row.id ?? row.name}-${index}` },
            h(
              'label',
              { className: 'yk-itemMain yk-itemMain-row' },
              h('input', {
                type: 'checkbox',
                checked: chosen[index] === true,
                onChange: (event) =>
                  setChosen((current) => current.map((value, position) => (position === index ? event.target.checked : value))),
              }),
              h('code', { className: 'yk-presetRowName' }, row.name),
              row.group === true ? h(Chip, { kind: 'accent' }, t('pRowGroup')) : null,
            ),
          ),
        ),
      ),
      h(
        'div',
        { className: 'yk-toolbar' },
        h(
          'button',
          {
            type: 'button',
            className: 'yk-btn yk-btn-sm',
            onClick: () => setChosen((current) => current.map(() => true)),
          },
          t('pSelectAll'),
        ),
        h('span', { className: 'yk-grow' }),
        h(
          'button',
          { type: 'button', className: 'yk-btn yk-btn-solid yk-btn-sm', onClick: confirmImport, disabled: pickedCount === 0 },
          fill(t('pImportAdd'), { n: pickedCount }),
        ),
      ),
    )
  }

  if (view === 'template') {
    return h(
      'div',
      { className: 'yk-body' },
      h(Failure, { t, name: 'presets', error: failure, onRetry: () => load() }),
      h(SubpageHeader, {
        t,
        title: t('pChooseTemplate'),
        note: t('pChooseTemplateHint'),
        onBack: () => (draft === null ? setView('list') : setView('edit')),
      }),
      h(
        'ul',
        { className: 'yk-list' },
        h(
          'li',
          { className: 'yk-item', key: '__blank' },
          h(
            'div',
            { className: 'yk-itemMain' },
            h('div', { className: 'yk-itemTitleRow' }, h('span', { className: 'yk-itemTitle' }, t('pBlankTitle'))),
            h('div', { className: 'yk-itemMeta' }, h('span', null, t('pBlankHint'))),
          ),
          h(
            'div',
            { className: 'yk-itemActions' },
            h('button', { type: 'button', className: 'yk-btn yk-btn-sm', onClick: () => startCreate(null), disabled: busyNow }, t('pUseTemplate')),
          ),
        ),
        items
          .filter((item) => item.canTemplate)
          .map((item) =>
            h(
              'li',
              { className: 'yk-item', key: item.id },
              h(
                'div',
                { className: 'yk-itemMain' },
                h(
                  'div',
                  { className: 'yk-itemTitleRow' },
                  h('span', { className: 'yk-itemTitle' }, item.name ?? item.id),
                  h(Chip, { kind: item.source === 'store' ? 'accent' : undefined }, t(PRESET_SOURCE_LABEL[item.source])),
                  item.isDefault ? h(Chip, { kind: 'ok' }, t('pDefault')) : null,
                ),
                h(
                  'div',
                  { className: 'yk-itemMeta' },
                  h('span', null, item.id),
                  h('span', null, item.rows === null ? t('pRowsUnknown') : fill(t('pRowsCount'), { n: item.rows })),
                  item.description ? h('span', null, item.description) : null,
                ),
              ),
              h(
                'div',
                { className: 'yk-itemActions' },
                h('button', { type: 'button', className: 'yk-btn yk-btn-sm', onClick: () => showComposition(item), disabled: busyNow }, t('pView')),
                h('button', { type: 'button', className: 'yk-btn yk-btn-solid yk-btn-sm', onClick: () => startCreate(item), disabled: busyNow }, t('pUseTemplate')),
              ),
            ),
          ),
      ),
      busy === 'template' ? h(Loading, { text: t('loading') }) : null,
    )
  }

  if (view === 'edit' && draft !== null) {
    return h(
      'fieldset',
      { className: 'yk-body yk-presetEditor', disabled: busy === 'save' },
      h(Failure, { t, name: 'presets', error: failure, onRetry: () => load() }),
      editorHeader(),
      h(
        'div',
        { className: 'yk-form' },
        field(
          'pName',
          h('input', {
            className: 'yk-input',
            value: draft.name,
            placeholder: t('pNamePlaceholder'),
            maxLength: state?.limits?.nameMax ?? 80,
            onChange: (event) => setDraft({ ...draft, name: event.target.value }),
          }),
        ),
        field(
          'pId',
          h('input', {
            className: 'yk-input',
            value: draft.id,
            placeholder: t('pIdPlaceholder'),
            spellCheck: false,
            disabled: draft.mode === 'edit',
            onChange: (event) => setDraft({ ...draft, id: event.target.value }),
          }),
          draft.mode === 'edit' ? t('pIdLocked') : t('pIdHint'),
        ),
        field(
          'pOrder',
          h('input', {
            className: 'yk-input',
            value: draft.order,
            inputMode: 'numeric',
            placeholder: t('pOrderHint'),
            onChange: (event) => setDraft({ ...draft, order: event.target.value }),
          }),
        ),
      ),
      field(
        'pDescription',
        h('input', {
          className: 'yk-input',
          value: draft.description,
          maxLength: state?.limits?.descMax ?? 500,
          placeholder: t('pDescriptionPlaceholder'),
          onChange: (event) => setDraft({ ...draft, description: event.target.value }),
        }),
      ),
      h(
        Card,
        { title: t('pPersona'), note: t('pPersonaHint'), span: true },
        persona === null
          ? h(
              'div',
              { className: 'yk-toolbar' },
              h('span', { className: 'yk-foot' }, t('pPersonaMissing')),
              h(
                'button',
                {
                  type: 'button',
                  className: 'yk-btn yk-btn-sm',
                  onClick: () => addRow({ id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: '' } }),
                },
                t('pPersonaAdd'),
              ),
            )
          : h(
              'div',
              { className: 'yk-stack' },
              h('textarea', {
                className: 'yk-input yk-textarea yk-textareaTall',
                value: typeof persona.config?.prefix === 'string' ? persona.config.prefix : '',
                placeholder: t('pPersonaPlaceholder'),
                onChange: (event) => setPersona('prefix', event.target.value),
              }),
              h('input', {
                className: 'yk-input',
                value: typeof persona.config?.suffix === 'string' ? persona.config.suffix : '',
                placeholder: t('pPersonaSuffix'),
                onChange: (event) => setPersona('suffix', event.target.value),
              }),
            ),
      ),
      h(
        Card,
        {
          title: fill(t('pRowsTitle'), { n: draft.plugins.length }),
          note: t('pRowsHint'),
          span: true,
          action: h(
            'div',
            { className: 'yk-itemActions' },
            h('button', { type: 'button', className: 'yk-btn yk-btn-sm', onClick: startImport, disabled: busyNow }, t('pImportRows')),
            h('button', { type: 'button', className: 'yk-btn yk-btn-sm', onClick: () => setCustomRow({ name: '', id: '', config: '' }) }, t('pAddRow')),
          ),
        },
        draft.plugins.length === 0
          ? h('p', { className: 'yk-foot' }, t('pEmptyComposition'))
          : h('ul', { className: 'yk-presetRows' }, draft.plugins.map((row, index) => renderRow(row, index))),
        customRow === null
          ? null
          : h(
              'div',
              { className: 'yk-customRow' },
              h('input', {
                className: 'yk-input',
                value: customRow.name,
                placeholder: t('pRowName'),
                onChange: (event) => setCustomRow({ ...customRow, name: event.target.value }),
              }),
              h('input', {
                className: 'yk-input',
                value: customRow.id,
                placeholder: t('pRowId'),
                onChange: (event) => setCustomRow({ ...customRow, id: event.target.value }),
              }),
              h('textarea', {
                className: 'yk-input yk-textarea',
                value: customRow.config,
                placeholder: t('pRowConfig'),
                onChange: (event) => setCustomRow({ ...customRow, config: event.target.value }),
              }),
              h(
                'div',
                { className: 'yk-toolbar' },
                h('button', { type: 'button', className: 'yk-btn yk-btn-ghost yk-btn-sm', onClick: () => setCustomRow(null) }, t('pCancel')),
                h('span', { className: 'yk-grow' }),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'yk-btn yk-btn-solid yk-btn-sm',
                    onClick: () =>
                      run('row', async () => {
                        const name = customRow.name.trim()
                        if (name === '') throw new Error(t('pRowNameRequired'))
                        let config
                        if (customRow.config.trim() !== '') {
                          try {
                            config = JSON.parse(customRow.config)
                          } catch (error) {
                            throw new Error(fill(t('pJsonInvalid'), { error: messageOf(error) }))
                          }
                        }
                        const row = { name }
                        if (customRow.id.trim() !== '') row.id = customRow.id.trim()
                        if (config !== undefined) row.config = config
                        addRow(row)
                      }),
                  },
                  t('pAdd'),
                ),
              ),
            ),
      ),
      h(
        Disclosure,
        { title: t('pAdvanced') },
        h('div', { className: 'yk-foot' }, t('pAdvancedHint')),
        h('textarea', {
          className: 'yk-input yk-textarea yk-textareaCode',
          value: advanced ?? JSON.stringify(draft.plugins, null, 2),
          spellCheck: false,
          onChange: (event) => setAdvanced(event.target.value),
        }),
        jsonError === '' ? null : h('p', { className: 'yk-foot yk-footError', role: 'alert' }, jsonError),
        h('div', { className: 'yk-toolbar' }, h('span', { className: 'yk-grow' }), h('button', { type: 'button', className: 'yk-btn yk-btn-sm', onClick: applyAdvanced }, t('pApply'))),
      ),
      h(
        'div',
        { className: 'yk-toolbar' },
        h('button', { type: 'button', className: 'yk-btn yk-btn-ghost', onClick: closeEditor, disabled: busyNow }, t('pCancel')),
        h('span', { className: 'yk-grow' }),
        flash?.key === 'save' ? h('span', { className: 'yk-flash' }, flash.text) : null,
        h(
          'button',
          { type: 'button', className: 'yk-btn yk-btn-solid', onClick: save, disabled: busyNow || advanced !== null },
          busy === 'save' ? h(Spinner, { size: 13 }) : null,
          t('pSave'),
        ),
      ),
    )
  }

  /* ------------------------------------------------------------------- list */

  return h(
    'div',
    { className: 'yk-body' },
    h(Failure, { t, name: 'presets', error: failure, onRetry: () => load() }),
    state?.storeError ? h(Banner, { kind: 'error', text: fill(t('pStoreBroken'), { error: state.storeError }) }) : null,
    state?.declaredError ? h(Banner, { kind: 'warn', text: state.declaredError }) : null,
    h(
      'div',
      { className: 'yk-toolbar' },
      h(
        'div',
        { className: 'yk-grow yk-listHead' },
        h('div', { className: 'yk-listTitle' }, t('tabPresets')),
        h('div', { className: 'yk-itemMeta' }, `${t('pIntro')} ${t('pTrust')}`),
      ),
      flash?.key === 'save' ? h('span', { className: 'yk-flash' }, flash.text) : null,
      flash?.key === 'delete' ? h('span', { className: 'yk-flash' }, flash.text) : null,
      h(RefreshButton, { t, onClick: load, spinning: busy === 'load' }),
      h(
        'button',
        {
          type: 'button',
          className: 'yk-btn yk-btn-solid yk-btn-sm',
          onClick: () => {
            setPickPurpose('template')
            setView('template')
          },
          disabled: busyNow,
        },
        t('pNew'),
      ),
    ),
    state === null && busy === 'load' ? h(Loading, { text: t('loading') }) : null,
    PRESET_GROUPS.map(([source, titleKey, hintKey]) => {
      const rows = items.filter((item) => item.source === source)
      if (rows.length === 0 && source !== 'store') return null
      return h(
        'section',
        { className: 'yk-presetGroup', key: source },
        h('div', { className: 'yk-presetGroupHead' }, h('span', null, t(titleKey)), h('span', { className: 'yk-itemMeta' }, t(hintKey))),
        rows.length === 0
          ? h('p', { className: 'yk-foot' }, t('pEmptyList'))
          : h(
              'ul',
              { className: 'yk-list' },
              rows.map((item) => [
                h(
                  'li',
                  { className: 'yk-item', key: item.id },
                  h(
                    'div',
                    { className: 'yk-itemMain' },
                    h(
                      'div',
                      { className: 'yk-itemTitleRow' },
                      h('span', { className: 'yk-itemTitle' }, item.name ?? item.id),
                      item.isDefault ? h(Chip, { kind: 'accent' }, t('pDefault')) : null,
                      item.broken ? h(Chip, { kind: 'danger' }, t('pConflict')) : null,
                    ),
                    h(
                      'div',
                      { className: 'yk-itemMeta' },
                      h('code', { className: 'yk-presetId' }, item.id),
                      h('span', null, item.rows === null ? t('pRowsUnknown') : fill(t('pRowsCount'), { n: item.rows })),
                      item.description ? h('span', null, item.description) : null,
                      item.reason ? h('span', null, item.reason) : null,
                      item.broken ? h('span', null, item.broken) : null,
                    ),
                  ),
                  h(
                    'div',
                    { className: confirmId === item.id ? 'yk-itemActions yk-itemActionsConfirm' : 'yk-itemActions' },
                    confirmId === item.id
                      ? h(ConfirmActions, {
                          t,
                          title: t('pDeleteHint'),
                          busy,
                          confirmLabel: t('pDelete'),
                          onCancel: () => setConfirmId(''),
                          onConfirm: () => removeItem(item),
                        })
                      : h(
                          React.Fragment,
                          null,
                          h('button', { type: 'button', className: 'yk-btn yk-btn-ghost yk-btn-sm', onClick: () => showComposition(item), disabled: busyNow }, t('pView')),
                          item.canTemplate
                            ? h('button', { type: 'button', className: 'yk-btn yk-btn-ghost yk-btn-sm', onClick: () => startCreate(item), disabled: busyNow }, t('pCopy'))
                            : null,
                          item.canEdit
                            ? h('button', { type: 'button', className: 'yk-btn yk-btn-sm', onClick: () => startEdit(item), disabled: busyNow }, t('pEdit'))
                            : null,
                          item.canDelete
                            ? h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'yk-btn yk-btn-ghost yk-btn-sm yk-dangerHover',
                                  onClick: () => setConfirmId(item.id),
                                  disabled: busyNow,
                                },
                                t('pDelete'),
                              )
                            : null,
                        ),
                  ),
                ),
              ]),
            ),
      )
    }),
  )
}
