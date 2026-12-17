/* ---------------------------------------------------------------- sites */

function SitesTab({ t, sources }) {
  const [payload, setPayload] = React.useState(null)
  const [failure, setFailure] = React.useState(null)
  const [flash, show] = useFlash()
  const [busy, setBusy] = React.useState('')
  const [query, setQuery] = React.useState('')
  const [confirming, setConfirming] = React.useState('')
  const [path, setPath] = React.useState('')
  const [pathTouched, setPathTouched] = React.useState(false)
  const { signal, alive } = useAbortOnUnmount()

  const adopt = (next) => {
    setPayload(next)
    // 默认路径显示成已保存的值会让人以为要保存它；留空加占位符更诚实。
    setPath(next.customSitePath ? next.sitePath ?? '' : '')
    setPathTouched(false)
  }

  const load = React.useCallback(async () => {
    setBusy('load')
    try {
      const next = await sources.read('sites', signal)
      if (!alive.current) return
      adopt(next)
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

  if (failure?.off) return h('div', { className: 'yk-body' }, h(OffState, { t, name: 'sites' }))

  const run = async (name, operation) => {
    setBusy(name)
    setFailure(null)
    try {
      await operation()
    } catch (error) {
      setFailure(failureOf(error, name))
    } finally {
      setBusy('')
    }
  }

  const savePath = (value) =>
    run('save-path', async () => {
      adopt(await postJson(`${API.sites}/settings`, { path: value }))
      show('path', t('saved'))
    })

  const remove = (slug) =>
    run('delete', async () => {
      const result = await postJson(`${API.sites}/delete`, { slug })
      setPayload((current) => ({ ...(current ?? {}), sites: result.sites }))
      setConfirming('')
    })

  const sites = payload?.sites ?? null
  const needle = query.trim().toLowerCase()
  const visible = (sites ?? []).filter(
    (site) => needle === '' || String(site.title).toLowerCase().includes(needle) || String(site.slug).toLowerCase().includes(needle),
  )
  const linkBase = resolveLinkBase(window.location, payload?.localBase)
  const linkOf = (site) => {
    if (/^https?:\/\//i.test(site.url)) return site.url
    return linkBase === '' ? '' : `${linkBase}${site.url}`
  }

  return h(
    'div',
    { className: 'yk-body' },
    h(
      'div',
      { className: 'yk-toolbar' },
      h(SearchBox, { value: query, onChange: setQuery, placeholder: t('sSearch'), t }),
      h(RefreshButton, { t, onClick: load, spinning: busy === 'load' }),
    ),
    h(Failure, { t, name: 'sites', error: failure, onRetry: load }),

    sites === null
      ? busy === 'load'
        ? h(Loading, { text: t('loading') })
        : null
      : sites.length === 0
        ? h(Empty, { icon: h(SitesIcon, { width: 22, height: 22 }), title: t('sEmpty'), hint: t('sEmptyHint') })
        : visible.length === 0
          ? h(Empty, { icon: h(SearchIcon, { width: 22, height: 22 }), title: t('sNoMatch') })
          : h(
              'div',
              { className: 'yk-list' },
              visible.map((site) => {
                const href = linkOf(site)
                // 没有可用的绝对来源时不渲染锚点：点一个 app 协议路径不会有任何反应。
                const label = href === '' ? site.url : href
                const asking = confirming === site.slug
                return h(
                  'div',
                  { className: 'yk-itemWrap', key: site.slug },
                  h(
                    'div',
                    { className: 'yk-item' },
                    h('span', { className: 'yk-itemIcon' }, h(GlobeIcon, { width: 18, height: 18 })),
                    h(
                      'div',
                      { className: 'yk-itemMain' },
                      h(
                        'div',
                        { className: 'yk-itemTitleRow' },
                        href === ''
                          ? h('span', { className: 'yk-itemTitle' }, site.title)
                          : h('a', { className: 'yk-itemTitle', href, target: '_blank', rel: 'noreferrer noopener', title: href }, site.title),
                        h(Chip, null, fill(t('sVersion'), { version: site.version })),
                      ),
                      h(
                        'div',
                        { className: 'yk-itemMeta' },
                        h('span', { className: 'yk-mono yk-link' }, label),
                        h('span', null, fill(t('sPublished'), { time: relativeTime(site.publishedAt, t) })),
                        h('span', null, `${fill(t('sFiles'), { n: site.files })} · ${formatBytes(site.bytes)}`),
                      ),
                    ),
                    h(
                      'div',
                      { className: asking ? 'yk-itemActions yk-itemActionsConfirm' : 'yk-itemActions' },
                      asking
                        ? h(ConfirmActions, {
                            t,
                            title: t('confirmUnpublishHint'),
                            busy,
                            confirmLabel: t('sUnpublish'),
                            onCancel: () => setConfirming(''),
                            onConfirm: () => remove(site.slug),
                          })
                        : h(
                            React.Fragment,
                            null,
                            h(CopyButton, { text: label, label: t('copy'), t }),
                            href === ''
                              ? null
                              : h('a', { className: 'yk-btn yk-btn-ghost yk-iconBtn', href, target: '_blank', rel: 'noreferrer noopener', title: t('open'), 'aria-label': t('open') }, h(OpenIcon)),
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'yk-btn yk-btn-ghost yk-dangerHover',
                                onClick: () => setConfirming(site.slug),
                                disabled: busy !== '',
                              },
                              t('sUnpublish'),
                            ),
                          ),
                    ),
                  ),
                )
              }),
            ),

    payload !== null
      ? h(
          Disclosure,
          { title: t('sSettings'), badge: payload.customSitePath ? null : h(Chip, null, t('sSitePathUnsetTag')) },
          payload.pathFallback === null || payload.pathFallback === undefined
            ? null
            : h('div', { className: 'yk-settingHint yk-settingWarn' }, fill(t('sPathFallback'), { path: payload.pathFallback.path })),
          h(
            'div',
            { className: 'yk-settingRow' },
            h('span', { className: 'yk-settingLabel' }, h(LinkIcon, { width: 14, height: 14 }), t('sSitePath')),
            h('input', {
              className: 'yk-input yk-mono',
              value: path,
              placeholder: payload.defaultPath,
              'aria-label': t('sSitePath'),
              onChange: (event) => {
                setPath(event.target.value)
                setPathTouched(true)
              },
              onKeyDown: (event) => {
                if (event.key === 'Enter' && pathTouched) savePath(path)
              },
            }),
            h(
              'button',
              { type: 'button', className: 'yk-btn yk-btn-solid', disabled: busy !== '' || !pathTouched, onClick: () => savePath(path) },
              busy === 'save-path' ? h(Spinner) : null,
              flashed(flash, 'path', t('save')),
            ),
            payload.customSitePath
              ? h('button', { type: 'button', className: 'yk-btn yk-btn-ghost', disabled: busy !== '', onClick: () => savePath('') }, t('sSitePathDefault'))
              : null,
          ),
          h('div', { className: 'yk-settingHint' }, t('sPublicNote')),
            h('div', { className: 'yk-settingHint' }, payload.customSitePath ? t('sSitePathHint') : fill(t('sSitePathUnset'), { path: payload.defaultPath })),
        )
      : null,

    payload !== null
      ? h(
          'div',
          { className: 'yk-foot' },
          h('span', null, counted(t, 'sCountOne', 'sCount', visible.length)),
          h('span', { className: 'yk-footDot' }, '·'),
          h('span', null, payload.sitePath),
        )
      : null,
  )
}
