/* ----------------------------------------------------------- primitives */

function Chip({ kind, dot, children }) {
  return h(
    'span',
    { className: kind === undefined ? 'yk-chip' : `yk-chip yk-chip-${kind}` },
    dot === true ? h('span', { className: 'yk-chip-dot', 'aria-hidden': true }) : null,
    children,
  )
}

function Row({ label, value, mono, chips, clamp, action }) {
  return h(
    'div',
    { className: 'yk-row' },
    h('span', { className: 'yk-key' }, label),
    h(
      'span',
      { className: ['yk-val', mono === true ? 'yk-mono' : '', clamp === true ? 'yk-val-clamp' : ''].filter(Boolean).join(' ') },
      value,
      action ?? null,
      (chips ?? []).map((chip, index) =>
        h(Chip, { key: index, kind: chip.kind, dot: chip.dot }, chip.text),
      ),
    ),
  )
}

function SubpageHeader({ t, title, note, onBack, action }) {
  return h(
    'div',
    { className: 'yk-subpageHead' },
    h(
      'button',
      { type: 'button', className: 'yk-btn yk-btn-ghost yk-iconBtn yk-backBtn', onClick: onBack, title: t('pBack'), 'aria-label': t('pBack') },
      h(BackIcon, { width: 17, height: 17 }),
    ),
    h('div', { className: 'yk-subpageTitle' }, h('h2', { className: 'yk-cardTitle' }, title), note ? h('div', { className: 'yk-itemMeta' }, note) : null),
    action ?? null,
  )
}

function Card({ title, icon, note, action, span, children }) {
  return h(
    'section',
    { className: span === true ? 'yk-card yk-card-wide' : 'yk-card' },
    h(
      'div',
      { className: 'yk-cardHead' },
      h(
        'div',
        { className: 'yk-cardTitleWrap' },
        icon ?? null,
        h('h2', { className: 'yk-cardTitle' }, title),
        note !== undefined ? h('span', { className: 'yk-cardNote' }, note) : null,
      ),
      action ?? null,
    ),
    children,
  )
}

function Banner({ kind, text, action }) {
  return h(
    'div',
    { className: `yk-banner yk-banner${kind === undefined ? 'Info' : kind === 'error' ? 'Error' : kind === 'warn' ? 'Warn' : 'Info'}` },
    h('span', { className: 'yk-bannerText' }, text),
    action ?? null,
  )
}

function Empty({ icon, title, hint }) {
  return h(
    'div',
    { className: 'yk-empty' },
    icon !== undefined ? icon : null,
    h('div', { className: 'yk-emptyTitle' }, title),
    hint !== undefined ? h('div', { className: 'yk-emptyHint' }, hint) : null,
  )
}

function Segmented({ value, items, onChange, label }) {
  const onKeyDown = (event) => {
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0
    if (step === 0) return
    event.preventDefault()
    const index = items.findIndex((item) => item.key === value)
    const next = items[(index + step + items.length) % items.length]
    if (next === undefined) return
    onChange(next.key)
    const buttons = event.currentTarget.querySelectorAll('[role="radio"]')
    buttons[(index + step + items.length) % items.length]?.focus()
  }
  return h(
    'div',
    { className: 'yk-seg', role: 'radiogroup', 'aria-label': label, onKeyDown },
    items.map((item) =>
      h(
        'button',
        {
          key: item.key,
          type: 'button',
          role: 'radio',
          className: 'yk-segItem',
          'aria-checked': item.key === value ? 'true' : 'false',
          tabIndex: item.key === value ? 0 : -1,
          onClick: () => onChange(item.key),
        },
        item.label,
        item.count !== undefined ? h('span', { className: 'yk-segBadge' }, String(item.count)) : null,
      ),
    ),
  )
}

function CopyButton({ text, label, t }) {
  // idle / copied / failed：剪贴板可能被权限策略拒掉，静默失败会让人以为已经复制了。
  const [state, setState] = React.useState('idle')
  const settle = (next) => {
    setState(next)
    setTimeout(() => setState('idle'), 1800)
  }
  const onCopy = async (e) => {
    e.preventDefault()
    e.stopPropagation()
    if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
      settle('failed')
      return
    }
    try {
      await navigator.clipboard.writeText(text)
      settle('copied')
    } catch {
      settle('failed')
    }
  }
  const hint = state === 'copied' ? t('copied') : state === 'failed' ? t('copyFailed') : label ?? t('copy')
  return h(
    'button',
    {
      type: 'button',
      className: state === 'failed' ? 'yk-copyBtn yk-copyBtn-failed' : 'yk-copyBtn',
      title: hint,
      'aria-label': hint,
      onClick: onCopy,
    },
    state === 'copied' ? h(CheckIcon, { width: 13, height: 13 }) : h(CopyIcon, { width: 13, height: 13 }),
  )
}

/* ------------------------------------------------------- shared pieces */

/** Component key → its label key, in tab order. */
const COMPONENT_LABEL = {
  chats: 'compChats',
  sites: 'compSites',
  files: 'compFiles',
  rules: 'compRules',
  skills: 'compSkills',
  presets: 'compPresets',
  proxy: 'compProxy',
  github: 'compGithub',
  purge: 'compPurge',
  browser: 'compBrowser',
  runtime: 'compRuntime',
}

/**
 * 卡片级的破坏性确认：一行后果说明 + 取消 + 危险动作，带框、渲染在触发它的
 * 区块下面。列表行不用它——行内确认换掉操作区就够（见 ConfirmActions）。
 */
function ConfirmStrip({ t, title, hint, confirmLabel, onCancel, onConfirm, busy }) {
  const cancelRef = React.useRef(null)
  React.useEffect(() => {
    cancelRef.current?.focus()
  }, [])
  React.useEffect(() => {
    const onKey = (event) => {
      if (event.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])
  return h(
    'div',
    { className: 'yk-confirm yk-confirmInline', role: 'alertdialog', 'aria-label': title },
    h('div', { className: 'yk-confirmTitle' }, title),
    hint ? h('div', { className: 'yk-confirmHint' }, hint) : null,
    h(
      'div',
      { className: 'yk-confirmActions' },
      h('button', { ref: cancelRef, type: 'button', className: 'yk-btn yk-btn-ghost yk-btn-sm', onClick: onCancel, disabled: busy === true }, t('cancel')),
      h(
        'button',
        { type: 'button', className: 'yk-btn yk-btn-danger yk-btn-sm', onClick: onConfirm, disabled: busy === true },
        busy === true ? h(Spinner, { size: 13 }) : null,
        confirmLabel,
      ),
    ),
  )
}

/**
 * 单行删除的二次确认：这一行照旧显示（标题、时间、标记都在），只把操作区换成
 * 「取消 · 删除」——没有外框，确认那个字是红的，也不把下面的行推走。
 *
 * `onToggleFiles` 只在真能删文件产物的行（会话）上传；其余行不给勾选框。
 */
function ConfirmActions({ t, title, busy, busyKey = 'delete', confirmLabel, checked, onToggleFiles, onCancel, onConfirm }) {
  const cancelRef = React.useRef(null)
  React.useEffect(() => {
    cancelRef.current?.focus()
  }, [])
  React.useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onCancel])
  return h(
    React.Fragment,
    null,
    onToggleFiles === undefined ? null : h(Option, { checked, onChange: onToggleFiles, label: t('cDeleteFiles') }),
    h('button', { ref: cancelRef, type: 'button', className: 'yk-btn yk-btn-ghost yk-btn-sm', onClick: onCancel, disabled: busy !== '' }, t('cancel')),
    h(
      'button',
      {
        type: 'button',
        className: 'yk-btn yk-btn-ghost yk-btn-sm yk-dangerText',
        title,
        'aria-label': title,
        onClick: onConfirm,
        disabled: busy !== '',
      },
      busy === busyKey ? h(Spinner, { size: 13 }) : null,
      confirmLabel ?? t('cDelete'),
    ),
  )
}

/** Placeholder shown instead of an error when a component row is turned off. */
function OffState({ t, name }) {
  const label = t(COMPONENT_LABEL[name] ?? name)
  return h(Empty, {
    icon: h(PowerIcon, { width: 22, height: 22 }),
    title: fill(t('offTitle'), { name: label }),
    hint: fill(t('offHint'), { name: label }),
  })
}

/** 浏览器 fetch 层失败没有错误码，直接透出英文的 "Failed to fetch" 等于没说。 */
function isNetworkFailure(error) {
  return /failed to fetch|networkerror|load failed|fetch failed/i.test(String(error?.message ?? ''))
}

/**
 * 这条失败值不值得重试。
 *
 * 请求本身不成立（令牌错、前缀格式错、目标不存在）时，同一个请求再发一次
 * 只会得到同一句话；只有网络失败、服务端 5xx 与 408/429 才可能换个结果。
 * @param error - 失败对象。
 * @returns 是否显示重试。
 */
function retryable(error) {
  if (isNetworkFailure(error)) return true
  const status = Number(error?.status)
  if (!Number.isInteger(status)) return true
  return status >= 500 || status === 408 || status === 429
}

/** 失败横幅里的动作词，取不到就按「操作」算。 */
function actionKeyOf(name) {
  const key = String(name ?? '')
  if (key === 'load') return 'actLoad'
  if (key.startsWith('save')) return 'actSave'
  if (key === 'delete' || key === 'remove') return 'actDelete'
  if (key === 'import' || key === 'add') return 'actImport'
  if (key === 'upload') return 'actUpload'
  if (key === 'update') return 'actUpdate'
  if (key === 'verify') return 'actVerify'
  return 'actOperate'
}

/** Error banner, or the off placeholder when the component is gone. */
function Failure({ t, name, error, onRetry }) {
  if (error === null || error === undefined) return null
  if (error.off === true) return h(OffState, { t, name })
  const label = t(COMPONENT_LABEL[name] ?? name)
  const reason = actionError(t, error)
  return h(Banner, {
    kind: 'error',
    text: fill(t('failureSubject'), { name: label, action: t(actionKeyOf(error.action)), reason }),
    action:
      onRetry && retryable(error)
        ? h('button', { type: 'button', className: 'yk-btn', onClick: onRetry }, t('retry'))
        : undefined,
  })
}

/**
 * 宿主错误优先按稳定码翻成当前语言。
 *
 * 服务端仍回中文原文（日志与 curl 直接看时有用），面板只替换"有词条且
 * 带着参数"的那些；没有码或没有词条时退回原文，不猜。
 * @param t - translator.
 * @param error - 带 `code` 与可选 `params` 的失败对象。
 */
function hostText(t, error) {
  const code = error?.code
  if (typeof code === 'string' && code !== '') {
    const key = `host_${code}`
    const text = t(key)
    if (text !== key) {
      const params = error?.params
      return params !== null && typeof params === 'object' ? fill(text, params) : text
    }
  }
  return error?.message ?? String(error)
}

/** Normalise a thrown value into `{ message, off }`. */
/**
 * 把抛出的值整理成横幅读的对象。
 *
 * `code` / `params` / `status` 必须跟着走：宿主错误靠 `code` 翻成当前语言，
 * 丢了就只能显示服务端原文；`status` 决定这条失败值不值得重试。
 * @param error - 抛出的值。
 * @param action - 失败的动作（`load` / `save` / `delete`…），决定横幅措辞。
 */
const failureOf = (error, action = 'load') => ({
  message: messageOf(error),
  off: error?.off === true,
  code: typeof error?.code === 'string' && error.code !== '' ? error.code : undefined,
  params: error?.params ?? undefined,
  status: Number.isInteger(error?.status) ? error.status : undefined,
  action,
})

/** Checkbox row with an optional hint underneath. */
function Option({ checked, onChange, label, hint, danger, disabled }) {
  return h(
    'label',
    { className: danger ? 'yk-option yk-option-danger' : 'yk-option' },
    h('input', { type: 'checkbox', checked, disabled, onChange: (event) => onChange(event.target.checked) }),
    h('span', { className: 'yk-optionText' }, h('span', null, label), hint ? h('span', { className: 'yk-optionHint' }, hint) : null),
  )
}

/**
 * Short-lived confirmation shown where the action happened (on the button
 * or next to it) instead of a banner row that pushes the page around.
 * @returns `[flash, show, clear]`. A new action can dismiss stale feedback immediately.
 */
function useFlash(ms = 3200) {
  const [flash, setFlash] = React.useState(null)
  const timer = React.useRef(null)
  React.useEffect(() => () => clearTimeout(timer.current), [])
  const show = React.useCallback(
    (key, text = '') => {
      clearTimeout(timer.current)
      setFlash({ key, text })
      timer.current = setTimeout(() => setFlash(null), ms)
    },
    [ms],
  )
  const clear = React.useCallback(() => {
    clearTimeout(timer.current)
    setFlash(null)
  }, [])
  return [flash, show, clear]
}

/** Button content that briefly turns into "✓ text" after its action. */
const flashed = (flash, key, content) =>
  flash?.key === key ? h('span', { className: 'yk-flash' }, h(CheckIcon, { width: 13, height: 13 }), flash.text) : content

function StatusText({ text }) {
  return h(Tooltip, { label: text, onlyWhenClipped: true, openOnClick: true, side: 'bottom', portal: true },
    h('span', { className: 'yk-statusText', tabIndex: 0, title: primitives.Tooltip ? undefined : text }, text))
}

/** The action stays put while its neighbouring live region changes. */
function ActionStatus({ text, kind = 'ok', busy = false }) {
  return h(
    'span',
    { className: `yk-flashNote yk-flashNote-${kind}`, role: 'status', 'aria-atomic': true, 'aria-busy': busy },
    busy ? h(Spinner, { size: 13 }) : text ? h(
      React.Fragment,
      null,
      kind === 'ok' ? h(CheckIcon, { width: 13, height: 13 }) : null,
      h(StatusText, { text }),
    ) : null,
  )
}

const FlashNote = ({ flash, keys }) =>
  flash && keys.includes(flash.key) ? h(ActionStatus, { text: flash.text }) : null

/** Keep the original label's width and accessible name while waiting. */
const ActionLabel = ({ busy, done, children }) =>
  h('span', { className: 'yk-actionLabel', 'aria-busy': busy },
    h('span', { 'aria-hidden': Boolean(done) }, children),
    busy ? h(Spinner, { size: 13 }) : done ? h('span', { className: 'yk-flash', role: 'status' }, h(CheckIcon), done) : null,
  )

function actionError(t, error) {
  return isNetworkFailure(error) ? t('failureNetwork') : hostText(t, error)
}

function ProbeAction({ t, label, onClick, busy, disabled, probe, anchor, error, unavailable }) {
  const injected = probe?.hasHead ?? probe?.hasInject
  const complete = injected && (anchor === false || probe?.hasAnchor)
  let text = ''
  if (error) text = actionError(t, error)
  else if (probe?.ok) {
    const session = probe.sessionId?.replace(/^session-/, '').slice(0, 12) || '?'
    const parts = [
      t(injected ? 'kProbeOk' : 'kProbeMiss'),
      t(anchor === false ? 'probeAnchorOff' : probe.hasAnchor ? 'probeAnchorOn' : 'probeAnchorMissing'),
      session,
    ]
    if (probe.bytes) parts.push(formatBytes((probe.bytes.head ?? 0) + (probe.bytes.anchor ?? 0)))
    text = parts.join(' · ')
  } else if (probe) text = unavailable(probe.reason ?? 'unknown')
  return h('div', { className: 'yk-actionLine' },
    h('button', { type: 'button', className: 'yk-btn yk-btn-ghost yk-btn-sm', onClick, disabled }, label),
    h(ActionStatus, { busy, text, kind: error ? 'error' : complete ? 'ok' : 'muted' }),
  )
}

/** Collapsible "advanced settings" section at the bottom of a tab. */
function Disclosure({ title, badge, children, defaultOpen }) {
  const [open, setOpen] = React.useState(defaultOpen === true)
  return h(
    'div',
    { className: 'yk-disclosure' },
    h(
      'button',
      { type: 'button', className: 'yk-disclosureBtn', 'aria-expanded': open ? 'true' : 'false', onClick: () => setOpen((value) => !value) },
      h(open ? ChevronDownIcon : ChevronRightIcon, { width: 14, height: 14 }),
      title,
      badge ?? null,
    ),
    open ? h('div', { className: 'yk-disclosureBody' }, children) : null,
  )
}

/**
 * Wait for a different Host boot to answer after a restart, then reload.
 * @param props - `bootId` of the process that owed the restart; `onDone` once it is seen.
 */
function RestartWatch({ t, bootId, onDone }) {
  const [phase, setPhase] = React.useState('waiting')
  React.useEffect(() => {
    const startedAt = Date.now()
    let count = 0
    let stopped = false
    let reloadTimer = 0
    let timer = 0
    let requestTimer = 0
    let requestController = null
    const schedule = (ms) => {
      timer = setTimeout(tick, ms)
    }
    const tick = async () => {
      if (stopped) return
      count += 1
      // Give the old process time to go away before the first probe.
      if (count <= 2) {
        schedule(1000)
        return
      }
      // A slow boot is still a boot: after the first minute, keep probing at a
      // relaxed pace instead of giving up. Giving up left the page on the old
      // module graph, where the updated plugin's sidebar entry had already been
      // torn down and could not come back without a manual reload.
      if (Date.now() - startedAt >= 60000) setPhase('slow')
      requestController = new AbortController()
      requestTimer = setTimeout(() => requestController.abort(), 5000)
      try {
        const response = await fetch(API.overview, {
          headers: { accept: 'application/json' },
          cache: 'no-store',
          signal: requestController.signal,
        })
        if (stopped) return
        if (response.ok) {
          const payload = await response.json().catch(() => null)
          if (stopped) return
          const nextBoot = payload?.overview?.bootId
          // HTTP 200 只证明有进程在回答，不证明重启已经发生。更新文件会触发 HMR，
          // 旧进程也可能先回应一次；execve 又保持 PID，所以必须比较启动标识。
          if (typeof nextBoot === 'string' && nextBoot !== '' && nextBoot !== bootId) {
            clearTimeout(timer)
            setPhase('back')
            onDone?.()
            reloadTimer = setTimeout(() => window.location.reload(), 800)
            return
          }
        }
      } catch {
        /* still down, or this probe exceeded its five-second budget */
      } finally {
        clearTimeout(requestTimer)
        requestController = null
      }
      if (!stopped) schedule(Date.now() - startedAt < 60000 ? 1000 : 5000)
    }
    schedule(1000)
    return () => {
      stopped = true
      clearTimeout(timer)
      clearTimeout(requestTimer)
      requestController?.abort()
      clearTimeout(reloadTimer)
    }
  }, [])
  return h(
    'div',
    { className: 'yk-overlay', role: 'status' },
    phase === 'back' ? h(CheckIcon, { width: 26, height: 26 }) : h(Spinner, { size: 26 }),
    h('div', { className: 'yk-overlayTitle' }, phase === 'back' ? t('rBack') : t('rRestarting')),
    h('div', { className: 'yk-overlayHint' }, phase === 'slow' ? t('rRestartSlow') : t('rRestartingHint')),
  )
}

/** Ask whichever restart endpoint is available. */
async function requestRestart(components) {
  if (components?.runtime) {
    await postJson(`${API.runtime}/restart`, { delayMs: 600 })
  } else {
    await postJson(API.restart, {})
  }
}

/** Search box with a clear button. */
function SearchBox({ value, onChange, placeholder, t }) {
  return h(
    'label',
    { className: 'yk-search' },
    h(SearchIcon),
    h('input', { value, placeholder, 'aria-label': placeholder, onChange: (event) => onChange(event.target.value) }),
    value !== ''
      ? h(
          'button',
          {
            type: 'button',
            className: 'yk-searchClear',
            title: t('clearSearch'),
            'aria-label': t('clearSearch'),
            onClick: (event) => {
              event.preventDefault()
              onChange('')
            },
          },
          h(ClearIcon, { width: 12, height: 12 }),
        )
      : null,
  )
}

const RefreshButton = ({ t, onClick, spinning }) =>
  h(
    'button',
    { type: 'button', className: 'yk-btn yk-iconBtn yk-btn-ghost', onClick, disabled: spinning, title: t('refresh'), 'aria-label': t('refresh') },
    h(RefreshIcon, { className: spinning ? 'yk-spin' : undefined }),
  )
