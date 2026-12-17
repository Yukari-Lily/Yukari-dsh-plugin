/* ---------------------------------------------------------------- skills */

/** 一个技能为什么不会被加载 → 面板文案键。 */
const SKILL_PROBLEM_LABEL = {
  'no-frontmatter': 'skProblemNoFrontmatter',
  'bad-yaml': 'skProblemBadYaml',
  'missing-name': 'skProblemMissingName',
  'missing-description': 'skProblemMissingDescription',
  'bad-name': 'skProblemBadName',
  'bad-invocation': 'skProblemBadInvocation',
  unreadable: 'skProblemUnreadable',
}

const skillIdentity = ({ key, form, state, revision }) => ({ key, form, state, revision })
const skillQuery = item => Object.entries(skillIdentity(item))
  .filter(([, value]) => value !== undefined)
  .map(([key, value]) => key + '=' + encodeURIComponent(value)).join('&')
const skillDownload = item => `${API.skills}/download?${skillQuery(item)}`

/**
 * 本地技能库：列表、上传、编辑、下载、启停与删除。
 *
 * 技能本身由宿主发现：`$DSH_HOME/skills` 是 user-dsh 根，改动由监听器送进
 * 下一次模型步，所以这里没有「重启后生效」这一步，页面也只说文件写了什么。
 */
function SkillsTab({ t, sources }) {
  const [payload, setPayload] = React.useState(null)
  const [failure, setFailure] = React.useState(null)
  const [busy, setBusy] = React.useState('')
  const [flash, show] = useFlash()
  const [query, setQuery] = React.useState('')
  const [confirming, setConfirming] = React.useState('')
  const [notes, setNotes] = React.useState([])
  const [editor, setEditor] = React.useState(null)
  const fileRef = React.useRef(null)
  const { signal, alive } = useAbortOnUnmount()

  // 写操作之后的重载不抢 busy：按钮上的进度与「已完成」还要留在原地。
  const load = React.useCallback(async (quiet = false) => {
    if (!quiet) setBusy('load')
    try {
      const next = await sources.read('skills', signal)
      if (!alive.current) return
      setPayload(next)
      setFailure(null)
    } catch (error) {
      if (alive.current && error?.name !== 'AbortError') setFailure(failureOf(error))
    } finally {
      if (!quiet && alive.current) setBusy('')
    }
  }, [])

  React.useEffect(() => {
    load()
  }, [load])

  if (failure?.off) return h('div', { className: 'yk-body' }, h(OffState, { t, name: 'skills' }))

  const run = async (name, operation) => {
    setBusy(name)
    setFailure(null)
    setNotes([])
    try {
      await operation()
    } catch (error) {
      if (alive.current) setFailure(failureOf(error, name))
    } finally {
      if (alive.current) {
        setBusy('')
        setConfirming('')
      }
    }
  }

  const toggle = (item) => {
    const off = item.state === 'enabled'
    return run(off ? 'disable' : 'enable', async () => {
      await postJson(`${API.skills}/${off ? 'disable' : 'enable'}`, skillIdentity(item))
      if (!alive.current) return
      show(off ? 'disable' : 'enable', fill(t(off ? 'skDisabledDone' : 'skEnabledDone'), { name: item.name }))
      await load(true)
    })
  }

  const remove = (item) =>
    run('delete', async () => {
      await postJson(`${API.skills}/delete`, skillIdentity(item))
      if (!alive.current) return
      show('delete', fill(t('skDeleted'), { name: item.name }))
      await load(true)
    })

  const upload = (file) =>
    run('upload', async () => {
      const bytes = await file.arrayBuffer()
      const result = await request(`${API.skills}/upload?filename=${encodeURIComponent(file.name)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: bytes,
      })
      if (!alive.current) return
      setNotes(result.notes ?? [])
      show('upload', fill(t('skUploaded'), { name: result.item?.name ?? file.name }))
      await load(true)
    })

  const openEditor = async (item) => {
    setBusy('open')
    try {
      const next = await getJson(`${API.skills}/skill?${skillQuery(item)}`, signal)
      if (!alive.current) return
      setEditor({ ...next.item, text: next.text, draft: next.text, truncated: next.truncated === true })
      setFailure(null)
    } catch (error) {
      if (alive.current && error?.name !== 'AbortError') setFailure(failureOf(error))
    } finally {
      if (alive.current) setBusy('')
    }
  }

  const saveEditor = () =>
    run('save', async () => {
      const result = await postJson(`${API.skills}/save`, { ...skillIdentity(editor), text: editor.draft })
      if (!alive.current) return
      setNotes(result.notes ?? [])
      setEditor(null)
      show('save', t('skSaved'))
      await load(true)
    })

  const textKb = payload?.limits?.textKb ?? 256

  if (editor !== null) {
    return h(
      'div',
      { className: 'yk-body' },
      h(SubpageHeader, { t, title: editor.name === '' ? editor.key : editor.name, note: editor.path, onBack: () => setEditor(null) }),
      editor.problem !== null
        ? h(Banner, { kind: 'warn', text: fill(t('skProblemLine'), { reason: t(SKILL_PROBLEM_LABEL[editor.problem] ?? 'skProblemOther') }) })
        : null,
      editor.truncated === true ? h(Banner, { kind: 'warn', text: fill(t('skTruncated'), { kb: textKb }) }) : null,
      h('textarea', {
        className: 'yk-input yk-textarea yk-editor',
        value: editor.draft,
        spellCheck: false,
        'aria-label': t('skEditorTitle'),
          readOnly: editor.truncated,
        disabled: busy === 'save',
        onChange: (event) => setEditor((current) => (current === null ? null : { ...current, draft: event.target.value })),
      }),
      h(
        'div',
        { className: 'yk-toolbar' },
        h('span', { className: 'yk-foot' }, fill(t('skEditorHint'), { kb: textKb })),
        h('span', { className: 'yk-grow' }),
        h('button', { type: 'button', className: 'yk-btn yk-btn-ghost', disabled: busy !== '', onClick: () => setEditor(null) }, t('close')),
        h(
          'button',
          {
            type: 'button',
            className: 'yk-btn yk-btn-solid',
            disabled: busy !== '' || editor.truncated || editor.draft === editor.text,
            onClick: saveEditor,
          },
          busy === 'save' ? h(Spinner) : null,
          flashed(flash, 'save', t('save')),
        ),
      ),
      h(Failure, { t, name: 'skills', error: failure, onRetry: () => setFailure(null) }),
    )
  }

  const items = payload?.items ?? null
  const needle = query.trim().toLowerCase()
  const visible = (items ?? []).filter(
    (item) =>
      needle === '' ||
      item.name.toLowerCase().includes(needle) ||
      item.key.toLowerCase().includes(needle) ||
      item.description.toLowerCase().includes(needle),
  )

  const renderItem = (item) => {
    const asking = confirming === `${item.state}:${item.form}:${item.key}`
    const problem = item.problem === null ? '' : t(SKILL_PROBLEM_LABEL[item.problem] ?? 'skProblemOther')
    return h(
      'div',
      { className: 'yk-itemWrap', key: `${item.state}:${item.form}:${item.key}` },
      h(
        'div',
        { className: 'yk-item' },
        h('span', { className: 'yk-itemIcon' }, h(SkillIcon, { width: 18, height: 18 })),
        h(
          'div',
          { className: 'yk-itemMain' },
          h(
            'div',
            { className: 'yk-itemTitleRow' },
            h('span', { className: 'yk-itemTitle', title: item.path }, item.name === '' ? item.key : item.name),
            item.state === 'enabled' ? h(Chip, { kind: 'ok' }, t('skEnabled')) : h(Chip, null, t('skDisabled')),
            item.problem === null ? null : h(Chip, { kind: 'warn' }, t('skUnloadable')),
            item.modelInvocable === true ? null : h(Chip, null, t('skUserOnly')),
            h(Chip, null, item.form === 'bundle' ? t('skFormBundle') : t('skFormFile')),
          ),
          h('div', { className: 'yk-itemDesc' }, item.description === '' ? t('skNoDescription') : item.description),
          h(
            'div',
            { className: 'yk-itemMeta' },
            h('span', { className: 'yk-mono' }, item.key),
            h('span', null, formatBytes(item.size)),
            item.mtime === null ? null : h('span', null, formatTime(item.mtime)),
            problem === '' ? null : h('span', { className: 'yk-dangerText' }, problem),
          ),
        ),
        h(
          'div',
          { className: asking ? 'yk-itemActions yk-itemActionsConfirm' : 'yk-itemActions' },
          asking
            ? h(ConfirmActions, {
                t,
                title: t('skDeleteHint'),
                busy,
                confirmLabel: t('skDelete'),
                onCancel: () => setConfirming(''),
                onConfirm: () => remove(item),
              })
            : h(
                React.Fragment,
                null,
                h('button', { type: 'button', className: 'yk-btn yk-btn-ghost yk-btn-sm', disabled: busy !== '', onClick: () => openEditor(item) }, t('skEdit')),
                h(
                  'a',
                  { className: 'yk-btn yk-btn-ghost yk-iconBtn', href: skillDownload(item), title: t('skDownload'), 'aria-label': t('skDownload') },
                  h(DownloadIcon, { width: 15, height: 15 }),
                ),
                h(
                  'button',
                  { type: 'button', className: 'yk-btn yk-btn-ghost yk-btn-sm', disabled: busy !== '', onClick: () => toggle(item) },
                  t(item.state === 'enabled' ? 'skDisable' : 'skEnable'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'yk-btn yk-btn-ghost yk-btn-sm yk-dangerHover',
                    disabled: busy !== '',
                    onClick: () => setConfirming(`${item.state}:${item.form}:${item.key}`),
                  },
                  t('skDelete'),
                ),
              ),
        ),
      ),
    )
  }

  return h(
    'div',
    { className: 'yk-body' },
    h(
      'div',
      { className: 'yk-toolbar' },
      h(SearchBox, { value: query, onChange: setQuery, placeholder: t('skSearch'), t }),
      h('span', { className: 'yk-grow' }),
      h(FlashNote, { flash, keys: ['upload', 'delete', 'enable', 'disable', 'save'] }),
      h('input', {
        ref: fileRef,
        type: 'file',
        accept: '.md,.zip',
        className: 'yk-fileInput',
        tabIndex: -1,
        'aria-hidden': 'true',
        onChange: (event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file !== undefined) upload(file)
        },
      }),
      h(
        'button',
        { type: 'button', className: 'yk-btn yk-btn-solid', disabled: busy !== '', onClick: () => fileRef.current?.click() },
        busy === 'upload' ? h(Spinner) : h(UploadIcon, { width: 14, height: 14 }),
        t('skUpload'),
      ),
      h(RefreshButton, { t, onClick: () => load(), spinning: busy === 'load' }),
    ),
    h(Failure, { t, name: 'skills', error: failure, onRetry: () => load() }),
    notes.includes('name-differs') ? h(Banner, { kind: 'warn', text: t('skNameDiffers') }) : null,
    items === null
      ? busy === 'load'
        ? h(Loading, { text: t('loading') })
        : null
      : items.length === 0
        ? h(Empty, { icon: h(SkillIcon, { width: 22, height: 22 }), title: t('skEmpty'), hint: t('skEmptyHint') })
        : visible.length === 0
          ? h(Empty, { icon: h(SearchIcon, { width: 22, height: 22 }), title: t('skNoMatch') })
          : h('div', { className: 'yk-list' }, visible.map(renderItem)),
    payload === null
      ? null
      : h(
          'div',
          { className: 'yk-foot' },
          h('span', null, counted(t, 'skCountOne', 'skCount', visible.length)),
          h('span', { className: 'yk-footDot' }, '·'),
          h('span', { className: 'yk-mono' }, payload.root),
          h(CopyButton, { text: payload.root, label: t('copy'), t }),
          h('span', { className: 'yk-footDot' }, '·'),
          h('span', { className: 'yk-mono' }, payload.disabledRoot),
        ),
  )
}
