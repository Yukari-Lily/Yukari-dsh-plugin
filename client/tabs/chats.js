/* ---------------------------------------------------------------- chats */

const CHATS_GROUP_KEY = 'yukari-dsh-plugin:chats-group'

/**
 * 格式化预览消息中的行内标记（加粗与行内代码），使对话摘要更易读。
 * @param text - 纯文本内容。
 */
function formatPreviewText(text) {
  if (typeof text !== 'string' || text === '') return ''
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
  if (parts.length === 1) return text
  return parts.map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
      return h('strong', { key: index, className: 'yk-chatPreviewStrong' }, part.slice(2, -2))
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return h('code', { key: index, className: 'yk-chatPreviewCode' }, part.slice(1, -1))
    }
    return part
  })
}

function ChatPreviewCard({ t, title, rect, data, error }) {
  const gap = 8
  const edge = 8
  const width = Math.min(380, window.innerWidth - edge * 2)
  const left = Math.max(edge, Math.min(rect.left, window.innerWidth - width - edge))
  const below = window.innerHeight - edge - (rect.bottom + gap)
  const above = rect.top - gap - edge
  const placeBelow = below >= 180 || below >= above
  const maxHeight = Math.max(120, Math.min(360, placeBelow ? below : above))
  const top = placeBelow ? rect.bottom + gap : Math.max(edge, rect.top - gap - maxHeight)
  const style = placeBelow
    ? { left, top, width, maxHeight }
    : { left, top, bottom: window.innerHeight - rect.top + gap, width, maxHeight }
  return h(
    'div',
    {
      className: placeBelow ? 'yk-chatPreview yk-chatPreview-below' : 'yk-chatPreview yk-chatPreview-above',
      role: 'tooltip',
      'aria-hidden': 'true',
      style,
    },
    h(
      'div',
      { className: 'yk-chatPreviewHead' },
      h(ChatIcon, { className: 'yk-chatPreviewIcon', width: 14, height: 14 }),
      h('span', { className: 'yk-chatPreviewTitle', title }, title),
      data === null ? null : h('span', { className: 'yk-chatPreviewMeta' }, fill(t('cPreviewTurns'), { n: data.turns })),
    ),
    error !== null
      ? h('div', { className: 'yk-chatPreviewNote' }, fill(t('cPreviewFail'), { reason: error }))
      : data === null
        ? h('div', { className: 'yk-chatPreviewNote' }, h(Spinner, { size: 12 }), h('span', null, t('loading')))
        : data.messages.length === 0
          ? h('div', { className: 'yk-chatPreviewNote' }, t('cPreviewEmpty'))
          : h(
              'div',
              { className: 'yk-chatPreviewList' },
              data.messages.map((message, index) =>
                h(
                  'div',
                  { key: index, className: message.role === 'user' ? 'yk-chatPreviewMsg yk-chatPreviewMine' : 'yk-chatPreviewMsg' },
                  h('div', { className: 'yk-chatPreviewText' }, formatPreviewText(message.text)),
                ),
              )
                      ),
  )
}

function ChatsTab({ t, sources, ui, active }) {
  const [data, setData] = React.useState(null)
  const [failure, setFailure] = React.useState(null)
  const [flash, show] = useFlash()
  const [busy, setBusy] = React.useState('')
  const [query, setQuery] = React.useState('')
  const [filter, setFilter] = React.useState('all')
  const [groupBy, setGroupByState] = React.useState(() => {
    try {
      return window.localStorage.getItem(CHATS_GROUP_KEY) === 'flat' ? 'flat' : 'workspace'
    } catch {
      return 'workspace'
    }
  })
  const [collapsed, setCollapsed] = React.useState([])
  const [selected, setSelected] = React.useState([])
  const [confirming, setConfirming] = React.useState(null)
  // 打开确认时把焦点交给"取消"：键盘用户不会误按 Enter 直接删掉会话。
  const confirmCancelRef = React.useRef(null)
  React.useEffect(() => {
    if (confirming === null) return
    confirmCancelRef.current?.focus()
  }, [confirming])
  const [rowConfirm, setRowConfirm] = React.useState(null)
  const [expandedKids, setExpandedKids] = React.useState([])
  const [deleteFiles, setDeleteFiles] = React.useState(false)
  const [deleteDir, setDeleteDir] = React.useState(false)
  const { signal, alive } = useAbortOnUnmount()

  /** 悬停预览：{ row, node, rect, data, error }，null 表示卡片关着。 */
  const [hint, setHint] = React.useState(null)
  const hintTimer = React.useRef(0)
  /** 预览按行的 `updatedAt` 缓存：会话没变就不重复读日志。 */
  const hintCache = React.useRef(new Map())

  const hideHint = () => {
    window.clearTimeout(hintTimer.current)
    setHint(null)
  }

  /**
   * 悬停 240 ms 才去读日志：鼠标划过整个列表时不该每行都请求一次。
   * @param row - 列表行。
   * @param node - 行元素，用来定位并跟随滚动。
   */
  const showHint = (row, node) => {
    const rect = node.getBoundingClientRect()
    // 同一行已经开着（或正在加载）时只跟着挪位置：触屏一按会先触发悬停计时，
    // 再点又立刻打开，重复发一次请求只会让卡片闪一下加载态。
    if (hint !== null && hint.row.id === row.id && hint.row.updatedAt === row.updatedAt && hint.error === null) {
      setHint((current) => (current === null ? current : { ...current, rect }))
      return
    }
    const cached = hintCache.current.get(row.id)
    const fresh = cached !== undefined && cached.at === row.updatedAt
    setHint({ row, node, rect, data: fresh ? cached.data : null, error: null })
    if (fresh) return
    // 卡片有高度上限：只要末尾四条，宁少勿被裁掉半句。
    getJson(`${API.chats}/preview?limit=4&sessionId=${encodeURIComponent(row.id)}`, signal)
      .then((payload) => {
        if (!alive.current) return
        // 重新插入，让最近用过的留在末尾，超量的先丢最早的。
        hintCache.current.delete(row.id)
        hintCache.current.set(row.id, { at: row.updatedAt, data: payload.preview })
        while (hintCache.current.size > 50) hintCache.current.delete(hintCache.current.keys().next().value)
        setHint((current) => (current !== null && current.row.id === row.id ? { ...current, data: payload.preview } : current))
      })
      .catch((error) => {
        if (!alive.current || error?.name === 'AbortError') return
        setHint((current) => (current !== null && current.row.id === row.id ? { ...current, error: messageOf(error) } : current))
      })
  }

  const queueHint = (row, node) => {
    window.clearTimeout(hintTimer.current)
    hintTimer.current = window.setTimeout(() => showHint(row, node), 240)
  }

  /**
   * 点行的空白处切换预览。触屏没有悬停，卡片只能靠点击打开，
   * 也就必须再点一下才收得起来，否则它会一直压在列表上。
   * @param row - 列表行。
   * @param node - 行元素，用来定位。
   * @param target - 点击到的元素，行内按钮上放过。
   */
  const toggleHint = (row, node, target) => {
    // 勾选、打开、子会话、归档、删除各有自己的动作，点它们不该顺手切换预览。
    if (typeof target?.closest === 'function' && target.closest('button, a') !== null) return
    if (hint !== null && hint.row.id === row.id) hideHint()
    else showHint(row, node)
  }

  React.useEffect(() => () => window.clearTimeout(hintTimer.current), [])

  // 切走标签页时卡片必须收起来：它挂在 body 上，不受标签页的 hidden 约束。
  React.useEffect(() => {
    if (active !== true) hideHint()
  }, [active])

  // 卡片开着时跟随滚动与缩放；行滑出视口就收起来，别停在半截。
  const hintNode = hint === null ? null : hint.node
  React.useEffect(() => {
    if (hintNode === null) return undefined
    const follow = () => {
      if (!hintNode.isConnected) {
        setHint(null)
        return
      }
      const rect = hintNode.getBoundingClientRect()
      if (rect.bottom < 0 || rect.top > window.innerHeight) {
        setHint(null)
        return
      }
      setHint((current) => (current === null ? current : { ...current, rect }))
    }
    window.addEventListener('scroll', follow, true)
    window.addEventListener('resize', follow)
    return () => {
      window.removeEventListener('scroll', follow, true)
      window.removeEventListener('resize', follow)
    }
  }, [hintNode])

  // 删除、归档、换筛选之后行直接从文档里消失，卡片却还挂在 body 上：
  // 每一轮渲染后确认行还在，不在就收起来，别等用户滚动才想起来。
  React.useEffect(() => {
    if (hint !== null && !hint.node.isConnected) setHint(null)
  })

  // 行还在文档里、但祖先被隐藏时（切回主界面时宿主可能只藏面板而不卸载），
  // 尺寸变成 0，IntersectionObserver 会立刻报告不相交，卡片跟着收。
  React.useEffect(() => {
    if (hintNode === null || typeof IntersectionObserver !== 'function') return undefined
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting === false)) setHint(null)
    })
    observer.observe(hintNode)
    return () => observer.disconnect()
  }, [hintNode])

  const setGroupBy = (value) => {
    setGroupByState(value)
    try {
      window.localStorage.setItem(CHATS_GROUP_KEY, value)
    } catch {
      /* memory only */
    }
  }

  const load = React.useCallback(async () => {
    setBusy('load')
    try {
      const payload = await sources.read('chats', signal)
      if (!alive.current) return
      setData(payload.state)
      setFailure(null)
      setSelected((current) => current.filter((id) => payload.state.sessions.some((row) => row.id === id)))
    } catch (error) {
      if (alive.current && error?.name !== 'AbortError') setFailure(failureOf(error))
    } finally {
      if (alive.current) setBusy('')
    }
  }, [])

  React.useEffect(() => {
    load()
  }, [load])

  React.useEffect(() => {
    if (confirming === null) return undefined
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setConfirming(null)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [confirming])

  if (failure?.off) return h('div', { className: 'yk-body' }, h(OffState, { t, name: 'chats' }))

  const rows = data === null ? [] : data.sessions
  const blocks = new Map(rows.filter(row => row.deleteBlocked).map(row => [row.id, t(`cReason_${row.deleteBlocked}`)]))
  const deletionBlock = ids => blocks.get(ids.find(id => blocks.has(id)))
  // Archiving needs the host's workspace registry; a composition without it
  // hides the control instead of letting the click fail.
  const canArchive = data?.canArchive !== false
  const needle = query.trim().toLowerCase()
  const visible = rows.filter((row) => {
    if (filter === 'active' && row.archived) return false
    if (filter === 'archived' && !row.archived) return false
    if (needle === '') return true
    return [row.title ?? '', row.id, row.cwd ?? '', row.workspaceTitle ?? ''].join('\n').toLowerCase().includes(needle)
  })

  const visibleIds = new Set(visible.map((row) => row.id))

  const groups = (() => {
    if (groupBy !== 'workspace') return null
    const map = new Map()
    for (const ws of data?.workspaces ?? []) {
      map.set(ws.id, { id: ws.id, registered: true, title: ws.title || ws.path || ws.id, path: ws.path || '', rows: [] })
    }
    const loose = { id: '__none__', registered: false, title: t('cWorkspaceUnassigned'), path: '', rows: [] }
    // Everything, not just the filtered rows: deleting a workspace or a parent
    // must not leave the chats a search happens to hide behind.
    for (const row of rows) {
      if (row.workspaceId && map.has(row.workspaceId)) {
        map.get(row.workspaceId).rows.push(row)
      } else if (row.cwd) {
        const key = `cwd:${row.cwd}`
        if (!map.has(key)) {
          const base = row.cwd.replace(/\\/g, '/').split('/').filter(Boolean).pop() || row.cwd
          map.set(key, { id: key, registered: false, title: base, path: row.cwd, rows: [] })
        }
        map.get(key).rows.push(row)
      } else {
        loose.rows.push(row)
      }
    }
    // Registered workspaces without chats stay listed (unfiltered view) so they can be deleted too.
    const showEmpty = needle === '' && filter === 'all'
    const list = [...map.values()].filter((group) => group.rows.length > 0 || (showEmpty && group.registered))
    if (loose.rows.length > 0) list.push(loose)
    return list
  })()


  const ask = (target) => {
    setRowConfirm(null)
    setDeleteFiles(false)
    // 目录删除不可逆，且宿主没有回收站：默认不勾，由操作者显式选择。
    setDeleteDir(false)
    setConfirming(target)
  }

  const run = async (name, operation) => {
    setBusy(name)
    setFailure(null)
    try {
      return await operation()
    } catch (error) {
      setFailure(failureOf(error, name))
      return null
    } finally {
      setBusy('')
    }
  }

  /**
   * One delete request, shared by the inline row confirm and the batch or
   * workspace panel at the top of the list.
   */
  const performDelete = ({ ids, deleteFiles: withFiles, workspace, deleteWorkspaceDir }) =>
    run('delete', async () => {
      const payload = await postJson(`${API.chats}/delete`, {
        ids,
        deleteFiles: withFiles === true,
        deleteWorkspace: workspace !== undefined,
        deleteWorkspaceDir: workspace !== undefined && deleteWorkspaceDir === true,
        workspaceId: workspace?.registered ? workspace.id : undefined,
        workspacePath: workspace?.path || undefined,
      })
      setData(payload.state)
      setSelected((current) => current.filter((id) => !payload.ids.includes(id)))
      setConfirming(null)
      setRowConfirm(null)
      const parts = [counted(t, 'cDeletedOne', 'cDeleted', payload.deleted ?? 0)]
      if (payload.filesDeleted > 0) parts.push(fill(t('cFilesDeleted'), { n: payload.filesDeleted }))
      if (payload.workspaceDirDeleted) parts.push(t('cDirDeleted'))
      else if (payload.workspaceRemoved) parts.push(t('cWorkspaceRemoved'))
      show('delete', parts.join(' · '))
      const problems = [
        // A reason with no translation is a raw message from the host: show
        // it rather than the key that would have named it.
        ...(payload.failed ?? []).map((item) => {
          const row = rows.find((candidate) => candidate.id === item.id)
          const label = t(`cReason_${item.reason}`)
          const text = label.startsWith('cReason_')
            ? item.detail ?? item.reason
            : item.detail
              ? `${label}（${item.detail}）`
              : label
          return `${row?.title ?? item.id} · ${text}`
        }),
        ...(payload.notes ?? []),
      ]
      if (problems.length > 0) {
        // 每条都是完整句子，先去掉句号再统一补一个，别出现「。；」。
        const line = problems.slice(0, 6).map((text) => text.replace(/。$/, '')).join('；')
        setFailure({ message: `${line}。`, off: false })
      }
    })

  const remove = () => {
    const target = confirming
    if (target === null) return
    return performDelete({
      ids: target.ids,
      deleteFiles,
      workspace: target.workspace,
      deleteWorkspaceDir: deleteDir,
    })
  }

  const archive = (row) =>
    run('archive', async () => {
      const payload = await postJson(`${API.chats}/archive`, { id: row.id, archived: !row.archived })
      setData(payload.state)
    })

  const openSession = (id) => {
    try {
      ui.openSession(id)
    } catch (error) {
      setFailure(failureOf(error, 'open'))
    }
  }

  const confirmTitle =
    confirming === null
      ? ''
      : confirming.workspace !== undefined
        ? fill(t('cConfirmWorkspace'), { name: confirming.workspace.title, n: confirming.ids.length })
        : confirming.ids.length === 1
          ? t('cDeleteOne')
          : fill(t('cConfirm'), { n: confirming.ids.length })

  /** Children of one chat that the current filter actually shows. */
  const childrenOf = (group, id) => group.rows.filter((row) => row.parentSession === id && visibleIds.has(row.id))

  /** Every descendant id of one chat, depth first — hidden ones included. */
  const descendantsOf = (group, id) => {
    const found = []
    for (const child of group.rows.filter((row) => row.parentSession === id)) {
      found.push(child.id, ...descendantsOf(group, child.id))
    }
    return found
  }

  /**
   * Selecting a chat selects its subagent chats too and deselecting clears
   * them: deleting a parent must never leave its children behind, so a
   * child cannot be unticked while an ancestor is selected.
   */
  const toggleRow = (row, group) => {
    const family = descendantsOf(group, row.id)
    setSelected((current) => {
      if (current.includes(row.id)) return current.filter((id) => id !== row.id && !family.includes(id))
      return [...new Set([...current, row.id, ...family])]
    })
  }

  /**
   * One chat row. A single delete confirms on the row's own delete button;
   * only batch and whole-workspace deletes use the panel at the top.
   */
  const renderRow = (row, group, depth = 0, locked = false) => {
    const checked = selected.includes(row.id)
    const pending = rowConfirm !== null && rowConfirm.id === row.id ? rowConfirm : null
    const kids = depth < 3 ? childrenOf(group, row.id) : []
    const kidsOpen = depth === 0 ? expandedKids.includes(row.id) : true
    const meta = [
      groupBy === 'flat' ? row.workspaceTitle ?? null : null,
      relativeTime(row.updatedAt, t),
      row.bytes === null ? null : formatBytes(row.bytes),
    ].filter((item) => item !== null && item !== '')

    // Deleting a parent takes its subagent chats with it; otherwise they
    // would be left behind as orphans.
    const family = descendantsOf(group, row.id)
    const blocked = deletionBlock([row.id, ...family])
    const confirmTitle = family.length > 0 ? fill(t('cDeleteOneSub'), { n: family.length }) : t('cDeleteOne')
    const confirmActions = pending === null ? null : h(ConfirmActions, {
      key: `${row.id}-confirm`,
      t,
      title: confirmTitle,
      busy,
      checked: pending.deleteFiles === true,
      onToggleFiles: (value) => setRowConfirm({ ...pending, deleteFiles: value }),
      onCancel: () => setRowConfirm(null),
      onConfirm: () => performDelete({ ids: [row.id, ...family], deleteFiles: pending.deleteFiles === true }),
    })

    const rowNode = h(
      'div',
      {
        className: checked ? 'yk-item yk-item-selected' : 'yk-item',
        onMouseEnter: (event) => queueHint(row, event.currentTarget),
        onMouseLeave: hideHint,
        onClick: (event) => toggleHint(row, event.currentTarget, event.target),
      },
      h(
        'button',
        {
          type: 'button',
          className: locked ? 'yk-check yk-check-locked' : 'yk-check',
          role: 'checkbox',
          'aria-checked': checked ? 'true' : 'false',
          'aria-disabled': locked || blocked ? 'true' : undefined,
          title: blocked ?? (locked ? t('cLockedByParent') : undefined),
          'aria-label': row.title ?? row.id,
          disabled: locked || !!blocked,
          onClick: () => toggleRow(row, group),
        },
        checked ? h(CheckIcon, { width: 11, height: 11 }) : null,
      ),
      h(
        'div',
        { className: 'yk-itemMain' },
        h(
          'div',
          { className: 'yk-itemTitleRow' },
          h('button', { type: 'button', className: 'yk-itemTitle', onClick: () => { hideHint(); openSession(row.id) } }, row.title ?? row.id),
          row.origin === 'subagent' ? h(Chip, null, t('cSubagentTag')) : null,
          row.stored === false ? h(Chip, { kind: 'danger', dot: true }, t('cMissingRecord')) : null,
          row.archived ? h(Chip, null, t('cArchivedTag')) : null,
          row.running ? h(Chip, { kind: 'warn', dot: true }, t('cRunning')) : row.live ? h(Chip, { kind: 'ok', dot: true }, t('cLive')) : null,
          kids.length > 0
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'yk-subToggle',
                  'aria-expanded': kidsOpen ? 'true' : 'false',
                  title: kidsOpen ? t('collapse') : t('expand'),
                  onClick: () => setExpandedKids((current) => current.includes(row.id) ? current.filter((id) => id !== row.id) : [...current, row.id]),
                },
                h(kidsOpen ? ChevronDownIcon : ChevronRightIcon, { width: 12, height: 12 }),
                fill(t('cSubSessions'), { n: kids.length }),
              )
            : null,
        ),
        h('div', { className: 'yk-itemMeta' }, meta.map((part, index) => h('span', { key: index }, part))),
      ),
      h(
        'div',
        { className: pending === null ? 'yk-itemActions' : 'yk-itemActions yk-itemActionsConfirm' },
        pending === null
          ? h(
              React.Fragment,
              null,
              h('button', { type: 'button', className: 'yk-btn yk-btn-ghost yk-iconBtn', onClick: () => { hideHint(); openSession(row.id) }, title: t('open'), 'aria-label': t('open') }, h(OpenIcon)),
              canArchive
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'yk-btn yk-btn-ghost yk-iconBtn',
                      onClick: () => archive(row),
                      disabled: busy !== '',
                      title: row.archived ? t('cUnarchive') : t('cArchive'),
                      'aria-label': row.archived ? t('cUnarchive') : t('cArchive'),
                    },
                    h(ArchiveIcon),
                  )
                : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'yk-btn yk-btn-ghost yk-iconBtn yk-dangerHover',
                  title: blocked ?? t('cDelete'),
                  'aria-label': blocked ?? t('cDelete'),
                  disabled: busy !== '' || !!blocked,
                  onClick: () => setRowConfirm({ id: row.id, deleteFiles: false }),
                },
                h(TrashIcon),
              ),
            )
          : confirmActions,
      ),
    )

    return h(
      'div',
      { className: depth === 0 ? 'yk-itemWrap' : 'yk-itemWrap yk-childWrap', key: row.id },
      rowNode,
      kids.length > 0 && kidsOpen
        ? h('div', { className: 'yk-children' }, kids.map((kid) => renderRow(kid, group, depth + 1, locked || checked)))
        : null,
    )
  }

  const renderGroup = (group) => {
    const isCollapsed = collapsed.includes(group.id)
    const ids = group.rows.map((row) => row.id)
    const shown = group.rows.filter((row) => visibleIds.has(row.id))
    // 勾选范围跟着当前筛选走：在「已归档」里点工作区，选中的只能是看得到的那些；
    // 删除工作区仍然用全部 ids，那是整组连同目录一起删，另有确认和目录校验。
    const selectable = shown.filter((row) => !row.deleteBlocked).map((row) => row.id)
    const picked = selectable.filter((id) => selected.includes(id)).length
    const allPicked = selectable.length > 0 && picked === selectable.length
    const roots = shown.filter((row) => !row.parentSession || !shown.some((candidate) => candidate.id === row.parentSession))
    return h(
      'section',
      { className: 'yk-wsGroup', key: group.id },
      h(
        'div',
        { className: 'yk-wsHeader' },
        h(
          'button',
          {
            type: 'button',
            className: 'yk-check',
            role: 'checkbox',
            'aria-checked': allPicked ? 'true' : picked > 0 ? 'mixed' : 'false',
            'aria-label': `${t('cSelectWorkspace')} ${group.title}`,
            disabled: selectable.length === 0,
            onClick: () => setSelected((current) => (allPicked ? current.filter((id) => !selectable.includes(id)) : [...new Set([...current, ...selectable])])),
          },
          allPicked ? h(CheckIcon, { width: 11, height: 11 }) : null,
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'yk-wsToggleBtn',
            'aria-expanded': isCollapsed ? 'false' : 'true',
            title: isCollapsed ? t('expand') : t('collapse'),
            onClick: () => setCollapsed((current) => (current.includes(group.id) ? current.filter((id) => id !== group.id) : [...current, group.id])),
          },
          h(isCollapsed ? ChevronRightIcon : ChevronDownIcon, { width: 14, height: 14 }),
          h(FolderIcon, { width: 15, height: 15 }),
          h('span', { className: 'yk-wsTitle' }, group.title),
          h('span', { className: 'yk-wsCount' }, String(roots.length)),
          group.path ? h('span', { className: 'yk-wsPath', title: group.path }, group.path) : null,
        ),
        group.path
          ? h(
              'button',
              {
                type: 'button',
                className: 'yk-btn yk-btn-ghost yk-btn-sm yk-dangerHover',
                disabled: busy !== '' || !!deletionBlock(ids),
                title: deletionBlock(ids) ?? t('cDeleteWorkspace'),
                onClick: () => ask({ ids, workspace: group }),
              },
              h(TrashIcon, { width: 13, height: 13 }),
              h('span', { className: 'yk-btnLabel' }, t('cDeleteWorkspace')),
            )
          : null,
      ),
      isCollapsed ? null : h('div', { className: 'yk-list' }, roots.map((row) => renderRow(row, group))),
    )
  }

  return h(
    'div',
    { className: 'yk-body' },
    h(
      'div',
      { className: 'yk-toolbar' },
      h(SearchBox, { value: query, onChange: (value) => { setQuery(value); setSelected([]) }, placeholder: t('cSearch'), t }),
      h(Segmented, {
        value: filter,
        onChange: (value) => { setFilter(value); setSelected([]) },
        label: t('cFilter'),
        items: [
          { key: 'all', label: t('cAll'), count: data?.totals?.all },
          { key: 'active', label: t('cActive'), count: data?.totals?.active },
          { key: 'archived', label: t('cArchived'), count: data?.totals?.archived },
        ],
      }),
      h(Segmented, {
        value: groupBy,
        onChange: (value) => { setGroupBy(value); setSelected([]) },
        label: t('cGroupByWorkspace'),
        items: [
          { key: 'workspace', label: t('cGroupByWorkspace') },
          { key: 'flat', label: t('cFlatList') },
        ],
      }),
      h(RefreshButton, { t, onClick: load, spinning: busy === 'load' }),
      h(FlashNote, { flash, keys: ['delete'] }),
    ),

    selected.length > 0
      ? h(
          'div',
          { className: 'yk-batchBar' },
          h('span', null, fill(t('cSelected'), { n: selected.length })),
          h(
            'div',
            { className: 'yk-batchActions' },
            h('button', { type: 'button', className: 'yk-btn yk-btn-ghost', onClick: () => setSelected([]) }, t('cancel')),
            h(
              'button',
              { type: 'button', className: 'yk-btn yk-btn-danger', disabled: busy !== '' || !!deletionBlock(selected), title: deletionBlock(selected), onClick: () => ask({ ids: [...selected] }) },
              h(TrashIcon),
              fill(t('cDeleteN'), { n: selected.length }),
            ),
          ),
        )
      : null,

    h(Failure, { t, name: 'chats', error: failure, onRetry: load }),

    // 宿主在快照里带着「哪一段没读出来」的原因，不显示的话坏掉的会话只剩一个 id。
    ...(data?.warnings ?? []).map((warning, index) =>
      h(Banner, { key: `warn-${index}`, kind: 'warn', text: String(warning) }),
    ),

    confirming !== null
      ? h(
          'div',
          { className: 'yk-confirm', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': confirmTitle },
          h('div', { className: 'yk-confirmTitle' }, confirmTitle),
          h('div', { className: 'yk-confirmHint' }, t('cConfirmHint')),
          h(
            'div',
            { className: 'yk-options' },
            h(Option, {
              checked: deleteFiles,
              onChange: setDeleteFiles,
              label: t('cDeleteFiles'),
              hint: t('cDeleteFilesHint'),
            }),
            confirming.workspace?.path && data?.canDeleteWorkspaceDir !== false
              ? h(Option, {
                  checked: deleteDir,
                  onChange: setDeleteDir,
                  danger: true,
                  label: t('cDeleteWorkspaceDir'),
                  hint: fill(t('cDeleteWorkspaceDirHint'), { path: confirming.workspace.path }),
                })
              : null,
          ),
          h(
            'div',
            { className: 'yk-confirmActions' },
            h('button', { type: 'button', className: 'yk-btn yk-btn-ghost', ref: confirmCancelRef, onClick: () => setConfirming(null), disabled: busy !== '' }, t('cancel')),
            h(
              'button',
              { type: 'button', className: 'yk-btn yk-btn-danger', onClick: remove, disabled: busy !== '' },
              busy === 'delete' ? h(Spinner) : h(TrashIcon),
              t('cDelete'),
            ),
          ),
        )
      : null,

    data === null && busy === 'load'
      ? h(Loading, { text: t('loading') })
      : visible.length === 0
        ? data === null
          ? null
          : h(Empty, {
              icon: h(needle !== '' ? SearchIcon : ChatIcon, { width: 22, height: 22 }),
              title: rows.length === 0 ? t('cNoChats') : t('cNoMatch'),
              hint: rows.length === 0 ? t('cNoChatsHint') : t('cNoMatchHint'),
            })
        : groups !== null
          ? h('div', { className: 'yk-groups' }, groups.map(renderGroup))
          : h('div', { className: 'yk-list' }, (() => {
              const flat = { id: '__flat__', rows }
              const roots = visible.filter((row) => !row.parentSession || !visible.some((candidate) => candidate.id === row.parentSession))
              return roots.map((row) => renderRow(row, flat))
            })()),

    data !== null ? h('div', { className: 'yk-foot' }, counted(t, 'cTotalOne', 'cTotal', visible.filter((row) => row.parentSession === null).length)) : null,

    hint === null
      ? null
      : ReactDOM.createPortal(
          h(ChatPreviewCard, {
            t,
            title: hint.row.title ?? hint.row.id,
            rect: hint.rect,
            data: hint.data,
            error: hint.error,
          }),
          document.body,
        ),
  )
}

/**
 * 站点链接的绝对地址前缀。
 *
 * 只有页面本身跑在 http(s) 上时，`location.origin` 才是能导航的地址；Windows
 * 客户端用 `dsh-app://app` 加载页面，那个来源点开没有反应，只能换成宿主回报的
 * 监听地址。两者都没有时返回空串，调用方不渲染链接。
 * @param location - 页面自身的位置对象。
 * @param localBase - 宿主回报的监听来源，例如 `http://127.0.0.1:3080`。
 * @returns 不带尾斜杠的来源，或空串。
 */
function resolveLinkBase(location, localBase) {
  const protocol = typeof location?.protocol === 'string' ? location.protocol : ''
  const origin = typeof location?.origin === 'string' ? location.origin : ''
  if ((protocol === 'http:' || protocol === 'https:') && origin !== '' && origin !== 'null') return origin
  return typeof localBase === 'string' ? localBase : ''
}
