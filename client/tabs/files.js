/* ---------------------------------------------------------------- files */

/** 面板预览最多画这么多行；再多的部分直接省略，文件本身仍可完整下载。 */
const MAX_PREVIEW_LINES = 3000

/** Breadcrumb + listing of one workspace, with download and an in-panel preview. */
function FilesTab({ t, active }) {
  const [roots, setRoots] = React.useState(null)
  const [rootId, setRootId] = React.useState('')
  const [path, setPath] = React.useState('')
  const [entries, setEntries] = React.useState([])
  // 一次列目录最多 5000 条：被截断时要说出来，否则看到的就是「半个目录」。
  const [listing, setListing] = React.useState({ truncated: false, limit: 0 })
  const [selected, setSelected] = React.useState([])
  const [busy, setBusy] = React.useState('')
  const [failure, setFailure] = React.useState(null)
  const [previewTarget, setPreviewTarget] = React.useState(null)
  const [previewData, setPreviewData] = React.useState(null)
  const [previewFailure, setPreviewFailure] = React.useState('')
  const [previewLoading, setPreviewLoading] = React.useState(false)
  // 预览顶栏的状态：与宿主文档预览一致的那几项开关。
  const [wrapLines, setWrapLines] = React.useState(true)
  const [autoRefresh, setAutoRefresh] = React.useState(false)
  const [copied, setCopied] = React.useState(false)
  const [zoom, setZoom] = React.useState(0)
  const { signal, alive } = useAbortOnUnmount()
  // 请求代次：慢响应回来时如果已经点了别的文件/目录，就丢弃它。
  const previewSeq = React.useRef(0)
  const listSeq = React.useRef(0)
  // 宿主的 MarkdownText 渲染代码块和脚注时要读 labels；不传就是
  // 「Cannot read properties of undefined (reading 'code')」，整页白屏。
  const markdownLabels = React.useMemo(
    () => ({
      code: {
        copyLabel: t('copy'),
        copiedLabel: t('copied'),
        toolbarLabels: { codeLabel: t('fCode'), wrapLabel: t('fWrap'), unwrapLabel: t('fUnwrap') },
      },
      footnotes: t('fFootnotes'),
    }),
    [t],
  )

  const root = roots === null ? null : roots.find((item) => item.id === rootId) ?? null

  // 面板的可视高度不等于视口高度（外面还有标题与导航），量出来再给预览定高：
  // 上下各留 12px，剩下一撑满，列表怎么滚都不会把预览推出屏幕。
  const splitRef = React.useRef(null)
  React.useEffect(() => {
    const split = splitRef.current
    const scroller = split?.closest('.yk-page')
    if (split === null || scroller === null || scroller === undefined) return undefined
    const sync = () => {
      // 页面高度本身会被预览撑大，单用它当高度源就是正反馈：夹到视口高度，
      // 值不变就不写，避免 ResizeObserver 自己吵自己。
      const viewport = window.innerHeight > 0 ? window.innerHeight : scroller.clientHeight
      const next = `${Math.max(240, Math.min(scroller.clientHeight, viewport) - 24)}px`
      if (split.style.getPropertyValue('--yk-preview-height') === next) return
      split.style.setProperty('--yk-preview-height', next)
    }
    sync()
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(sync)
    observer.observe(scroller)
    return () => observer.disconnect()
  }, [])

  const loadRoots = React.useCallback(async () => {
    try {
      const payload = await getJson(`${API.files}/roots`, signal)
      if (!alive.current) return
      setRoots(payload.roots ?? [])
      setFailure(null)
      setRootId((current) => (current !== '' ? current : payload.roots?.[0]?.id ?? ''))
    } catch (error) {
      if (alive.current && error?.name !== 'AbortError') setFailure(failureOf(error))
    }
  }, [])

  const load = React.useCallback(async () => {
    // Without roots there is nothing to list: retry the roots request, not the path.
    if (rootId === '') {
      await loadRoots()
      return
    }
    const seq = ++listSeq.current
    setBusy('load')
    try {
      const query = `?root=${encodeURIComponent(rootId)}&path=${encodeURIComponent(path)}`
      const payload = await getJson(`${API.files}/list${query}`, signal)
      if (!alive.current || seq !== listSeq.current) return
      setEntries(payload.entries ?? [])
      setListing({ truncated: payload.truncated === true, limit: Number(payload.limit) || 0 })
      setSelected([])
      setFailure(null)
    } catch (error) {
      if (alive.current && seq === listSeq.current && error?.name !== 'AbortError') setFailure(failureOf(error))
    } finally {
      if (alive.current && seq === listSeq.current) setBusy('')
    }
  }, [rootId, path])

  React.useEffect(() => { load() }, [load])

  const crumbs = path === '' ? [] : path.split('/')
  const closePreview = () => {
    setPreviewTarget(null)
    setPreviewData(null)
    setPreviewFailure('')
    setPreviewLoading(false)
  }
  // 换目录时收起预览：右栏留着上一个目录的文件会让人看错。
  const go = (next) => { setPath(next); setSelected([]); closePreview() }
  const toggle = (entry) => setSelected((current) =>
    current.includes(entry.path) ? current.filter((item) => item !== entry.path) : [...current, entry.path])

  /**
   * 在面板内打开预览。
   *
   * 与会话无关：内容由本组件的 `/files/api/preview` 读，图片直接用同源的
   * 内联下载地址，所以不需要切会话、也不碰右侧栏。
   * @param entry - 列表里的一行。
   */
  const showPreview = async (entry, quiet = false) => {
    if (root === null || entry.type !== 'file') return
    const seq = ++previewSeq.current
    setPreviewTarget(entry)
    if (!quiet) {
      setPreviewData(null)
      setPreviewLoading(true)
    }
    setPreviewFailure('')
    try {
      const query = `?root=${encodeURIComponent(root.id)}&path=${encodeURIComponent(entry.path)}`
      const payload = await getJson(`${API.files}/preview${query}`, signal)
      if (alive.current && seq === previewSeq.current) setPreviewData(payload)
    } catch (error) {
      if (alive.current && seq === previewSeq.current && error?.name !== 'AbortError') setPreviewFailure(messageOf(error))
    } finally {
      if (alive.current && seq === previewSeq.current) setPreviewLoading(false)
    }
  }

  // 自动刷新：与宿主的自动刷新同一语义，只是这里按固定间隔重新读一次。
  usePolling(
    () => showPreview(previewTarget, true),
    active && autoRefresh && previewTarget !== null ? 3000 : 0,
    [active, autoRefresh, previewTarget],
  )

  // 放大查看期间按 Esc 退出。
  React.useEffect(() => {
    if (zoom === 0) return undefined
    const onKey = (event) => { if (event.key === 'Escape') setZoom(0) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [zoom])

  const downloadOne = (entry) => {
    if (root === null) return
    const query = `?root=${encodeURIComponent(root.id)}&path=${encodeURIComponent(entry.path)}`
    const anchor = document.createElement('a')
    anchor.href = `${API.files}/download${query}`
    anchor.download = entry.name
    anchor.click()
  }

  /** 在左侧列表里定位当前预览的文件：切到它所在目录，滚到那一行。 */
  const revealInTree = () => {
    const target = previewTarget
    if (target === null) return
    const cut = target.path.lastIndexOf('/')
    const directory = cut === -1 ? '' : target.path.slice(0, cut)
    if (directory !== path) setPath(directory)
    window.requestAnimationFrame(() => {
      const row = document.querySelector(`[data-yk-file="${CSS.escape(target.path)}"]`)
      row?.scrollIntoView({ block: 'center' })
    })
  }

  /** 顶栏的一个图标按钮：尺寸与面板里其它图标按钮一致，必带 title 与 aria-label。 */
  const barButton = (label, pressed, onClick, Icon) =>
    h(
      'button',
      {
        type: 'button',
        className: 'yk-btn yk-btn-ghost yk-iconBtn yk-btn-sm',
        title: label,
        'aria-label': label,
        ...(pressed === undefined ? {} : { 'aria-pressed': pressed ? 'true' : 'false' }),
        onClick,
      },
      h(Icon, { width: 14, height: 14 }),
    )

  /**
   * 右栏内容：顶栏 + 正文。
   *
   * 顶栏照宿主文档预览那一排：查看器名称、换行、自动刷新、复制、刷新、关闭；
   * markdown 交给宿主的渲染件，其余文本按原生排版（等宽、行号、不加高亮），
   * 图片走同源内联地址，点开可整屏放大。
   * @returns 预览区的节点。
   */
  const renderPreview = () => {
    if (previewTarget === null) return null
    const name = previewTarget.name
    const isMarkdown = /\.(md|markdown|mdx)$/i.test(name)
    const isImage = previewData?.kind === 'image'
    const isText = previewData?.kind === 'text'
    const imageUrl =
      isImage && root !== null
        ? `${API.files}/download?root=${encodeURIComponent(root.id)}&path=${encodeURIComponent(previewTarget.path)}&inline=1`
        : ''

    const text = typeof previewData?.text === 'string' ? previewData.text : ''
    const lines = isText && !(isMarkdown && MarkdownView !== null) ? text.split('\n', MAX_PREVIEW_LINES + 1) : []
    const capped = lines.length > MAX_PREVIEW_LINES
    if (capped) lines.pop()
    const copyAll = async () => {
      try {
        await navigator.clipboard.writeText(text)
        setCopied(true)
        setTimeout(() => setCopied(false), 1800)
      } catch {
        /* 剪贴板被拒时保持原样，不打断阅读 */
      }
    }

    // 路径行照宿主文档预览的样子：左边完整路径，右边工具按钮依次排开。
    const head = h(
      'div',
      { className: 'yk-previewHead' },
      h(
        'span',
        // 行里放工作区相对路径：面板只有这么宽，绝对路径会把工具按钮挤掉；完整路径放 title。
        { className: 'yk-previewPath', title: `${root === null ? '' : `${root.path}/`}${previewTarget.path}` },
        previewTarget.path,
      ),
      isText ? barButton(t('fWrap'), wrapLines, () => setWrapLines((value) => !value), WrapIcon) : null,
      isText ? barButton(t('fAutoRefresh'), autoRefresh, () => setAutoRefresh((value) => !value), autoRefresh ? PauseIcon : PlayIcon) : null,
      isText ? barButton(copied ? t('copied') : t('fCopyAll'), undefined, copyAll, copied ? CheckIcon : CopyIcon) : null,
      isImage ? barButton(t('fFullscreen'), undefined, () => setZoom(1), FullscreenIcon) : null,
      barButton(t('refresh'), undefined, () => showPreview(previewTarget), RefreshIcon),
      barButton(t('fRevealInTree'), undefined, revealInTree, FolderIcon),
      barButton(t('close'), undefined, closePreview, ClearIcon),
    )

    let body = null
    if (previewLoading) {
      body = h(Loading, { text: t('loading') })
    } else if (previewFailure !== '') {
      body = h('p', { className: 'yk-previewError' }, previewFailure)
    } else if (previewData !== null) {
      if (isImage) {
        body = h('img', {
          className: 'yk-previewImage',
          alt: name,
          src: imageUrl,
          onClick: () => setZoom(1),
        })
      } else if (previewData.kind === 'binary') {
        body = h('div', { className: 'yk-previewEmpty' }, t('fPreviewBinary'))
      } else {
        const text = typeof previewData.text === 'string' ? previewData.text : ''
        if (isMarkdown && MarkdownView !== null) {
          body = h('div', { className: 'yk-previewDoc' }, h(MarkdownView, { text, labels: markdownLabels }))
        } else {
          // 与宿主的文档预览同一形态：等宽、保留空白、左侧行号；行数封顶，避免几万行撑死。
          body = h(
            'div',
            { className: wrapLines ? 'yk-previewCode' : 'yk-previewCode yk-previewCode-nowrap' },
            lines.map((line, index) =>
              h(
                'div',
                { className: 'yk-previewLine', key: index },
                h('span', { className: 'yk-previewLineNo', 'aria-hidden': true }, String(index + 1)),
                h('span', { className: 'yk-previewLineText' }, line === '' ? '\u200b' : line),
              ),
            ),
          )
        }
      }
    }

    return h(
      React.Fragment,
      null,
      head,
      body,
      (previewData?.truncated || capped) ? h('div', { className: 'yk-previewNote' }, previewData?.truncated ? t('fPreviewTruncated') : fill(t('fLineCap'), { n: MAX_PREVIEW_LINES })) : null,
      zoom === 0 || !isImage
        ? null
        : ReactDOM.createPortal(
            h(
              'div',
              {
                className: 'yk-lightbox',
                role: 'dialog',
                // 同回撤浮层：body 上的浮层要自己声明免拖拽区域（仅 macOS Desktop 需要）。
                'data-window-drag-exclude': '',
                'aria-label': name,
                onClick: () => setZoom(0),
                onWheel: (event) => {
                  event.preventDefault()
                  setZoom((value) => Math.min(8, Math.max(0.25, value - event.deltaY * 0.0016)))
                },
              },
              h('img', {
                className: 'yk-lightboxImage',
                alt: name,
                src: imageUrl,
                style: { transform: `scale(${zoom})` },
                onClick: (event) => event.stopPropagation(),
              }),
              h(
                'div',
                { className: 'yk-lightboxBar', onClick: (event) => event.stopPropagation() },
                barButton(t('fZoomOut'), undefined, () => setZoom((value) => Math.max(0.25, value - 0.25)), MinusIcon),
                barButton(t('fZoomIn'), undefined, () => setZoom((value) => Math.min(8, value + 0.25)), PlusIcon),
                barButton(t('close'), undefined, () => setZoom(0), ClearIcon),
              ),
            ),
            document.body,
          ),
    )
  }

  /** Files alone go straight to the browser; a folder (or a large batch) becomes one ZIP. */
  const entryOf = (target) => entries.find((entry) => entry.path === target) ?? null
  const hasDirectory = selected.some((target) => entryOf(target)?.type === 'dir')
  const packAsZip = hasDirectory || selected.length > 10

  const downloadSelected = async () => {
    if (root === null || selected.length === 0) return
    if (!packAsZip) {
      for (const target of selected) {
        const entry = entryOf(target)
        if (entry !== null) downloadOne(entry)
      }
      return
    }
    setBusy('archive')
    setFailure(null)
    try {
      const filename = `${root.title || 'workspace'}.zip`.replace(/[\\/:*?"<>|]/g, '_')
      const handle = typeof window.showSaveFilePicker === 'function' &&
        (hasDirectory || selected.reduce((sum, key) => sum + (entryOf(key)?.size ?? 0), 0) >= 64 * 1024 * 1024)
        ? await window.showSaveFilePicker({ suggestedName: filename })
        : null
      const response = await fetch(`${API.files}/archive`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ root: root.id, paths: selected }),
      })
      if (!response.ok) {
        const type = response.headers.get('content-type') ?? ''
        const payload = type.includes('json') ? await response.json() : null
        throw new Error(payload?.error ?? `HTTP ${response.status}`)
      }
      if (handle && response.body) {
        await response.body.pipeTo(await handle.createWritable())
        return
      }
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = filename
      anchor.click()
      setTimeout(() => URL.revokeObjectURL(url), 10000)
    } catch (error) {
      if (alive.current && error?.name !== 'AbortError') setFailure(failureOf(error, 'archive'))
    } finally {
      if (alive.current) setBusy('')
    }
  }

  const allPicked = entries.length > 0 && entries.every((entry) => selected.includes(entry.path))

  // 关闭态必须放在所有 hook 之后：提前 return 会让下一次渲染少调用几个
  // useEffect，React 直接抛 "Rendered fewer hooks than expected" 并白屏。
  if (failure?.off) return h('div', { className: 'yk-body' }, h(OffState, { t, name: 'files' }))

  return h(
    'div',
    { className: 'yk-body' },
    h(
      'div',
      { className: 'yk-toolbar' },
      roots === null
        ? null
        : h(
            'select',
            {
              className: 'yk-input yk-select',
              value: rootId,
              'aria-label': t('fWorkspace'),
              onChange: (event) => { setRootId(event.target.value); setPath(''); setSelected([]) },
            },
            roots.map((item) => h('option', { key: item.id, value: item.id }, item.title)),
          ),
      h(
        'div',
        { className: 'yk-crumbs' },
        h('button', { type: 'button', className: 'yk-crumb', onClick: () => go('') }, root?.title ?? t('fRoot')),
        crumbs.map((name, index) =>
          h(
            'span',
            { key: `${name}-${index}`, className: 'yk-crumbWrap' },
            h(ChevronRightIcon, { width: 12, height: 12 }),
            h('button', { type: 'button', className: 'yk-crumb', onClick: () => go(crumbs.slice(0, index + 1).join('/')) }, name),
          ),
        ),
      ),
      h(RefreshButton, { t, onClick: load, spinning: busy === 'load' }),
      h(
        'button',
        {
          type: 'button',
          className: 'yk-btn yk-btn-solid',
          onClick: downloadSelected,
          disabled: busy !== '' || selected.length === 0,
          title: !packAsZip || hasDirectory ? undefined : fill(t('fZipReason'), { n: 10 }),
        },
        busy === 'archive' ? h(Spinner) : h(DownloadIcon),
        packAsZip ? fill(t('fZipN'), { n: selected.length }) : counted(t, 'fDownloadFilesOne', 'fDownloadFilesN', selected.length),
      ),
    ),
    h(Failure, { t, name: 'files', error: failure, onRetry: load }),

    h(
      'div',
      // 默认只有列表；点了文件才让出右栏，避免空着一块预览区占地方。
      { className: previewTarget === null ? 'yk-filesBody' : 'yk-filesSplit', ref: splitRef },
      entries.length === 0
        ? busy === 'load'
          ? h(Loading, { text: t('loading') })
          // 目录读失败时 Failure 已经在上面报过了，这里再说「该目录为空」就是自相矛盾。
          : failure !== null
            ? null
            : h(Empty, { icon: h(FolderIcon, { width: 22, height: 22 }), title: t('fEmpty'), hint: t('fEmptyHint') })
        : h(
            'div',
            { className: 'yk-list' },
            h(
              'div',
              { className: 'yk-item yk-itemHead' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'yk-check',
                  role: 'checkbox',
                  'aria-checked': allPicked ? 'true' : selected.length > 0 ? 'mixed' : 'false',
                  'aria-label': t('fSelectAll'),
                  onClick: () => setSelected(allPicked ? [] : entries.map((entry) => entry.path)),
                },
                allPicked ? h(CheckIcon, { width: 11, height: 11 }) : null,
              ),
              h('span', { className: 'yk-itemTitle' }, t('fName')),
              h('span', { className: 'yk-itemMeta yk-metaRight' }, t('fSize')),
            ),
            entries.map((entry) => {
              const checked = selected.includes(entry.path)
              const isDir = entry.type === 'dir'
              return h(
                'div',
                { className: checked ? 'yk-item yk-item-selected' : 'yk-item', key: entry.path, 'data-yk-file': entry.path },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'yk-check',
                    role: 'checkbox',
                    'aria-checked': checked ? 'true' : 'false',
                    'aria-label': entry.name,
                    onClick: () => toggle(entry),
                  },
                  checked ? h(CheckIcon, { width: 11, height: 11 }) : null,
                ),
                h(
                  'div',
                  { className: 'yk-itemMain' },
                  h(
                    'div',
                    { className: 'yk-itemTitleRow' },
                    isDir
                      ? h('button', { type: 'button', className: 'yk-itemTitle', onClick: () => go(entry.path) }, `${entry.name}/`)
                      : h('button', { type: 'button', className: 'yk-itemTitle', onClick: () => showPreview(entry), title: t('fPreview') }, entry.name),
                    entry.type === 'symlink' ? h(Chip, { kind: 'warn' }, t('fSymlink')) : null,
                  ),
                ),
                h('span', { className: 'yk-itemMeta yk-metaRight yk-mono' }, isDir ? '' : entry.size > 0 ? formatBytes(entry.size) : '—'),
                h(
                  'div',
                  { className: 'yk-itemActions' },
                  isDir
                    ? null
                    : h('button', { type: 'button', className: 'yk-btn yk-btn-ghost yk-iconBtn yk-btn-sm', title: t('fPreview'), 'aria-label': t('fPreview'), onClick: () => showPreview(entry) }, h(OpenIcon, { width: 14, height: 14 })),
                  isDir
                    ? null
                    : h('button', { type: 'button', className: 'yk-btn yk-btn-ghost yk-iconBtn yk-btn-sm', title: t('fDownload'), 'aria-label': t('fDownload'), onClick: () => downloadOne(entry) }, h(DownloadIcon, { width: 14, height: 14 })),
                ),
              )
            }),
          ),

      previewTarget === null ? null : h('section', { className: 'yk-preview', 'aria-label': t('fPreview') }, renderPreview()),
    ),
    listing.truncated
      ? h(Banner, { kind: 'warn', text: fill(t('fTruncated'), { n: listing.limit }) })
      : null,
    h('div', { className: 'yk-foot' }, fill(t('fHint'), { n: selected.length })),
  )
}
