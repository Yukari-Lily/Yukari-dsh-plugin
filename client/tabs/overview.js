/* ---------------------------------------------------------------- overview */

/** Panel order for the overview grid: mounted components are buttons, the rest are greyed. */
const OVERVIEW_ORDER = ['chats', 'files', 'rules', 'skills', 'presets', 'sites', 'proxy', 'github', 'browser', 'purge', 'runtime']

const summarySources = {
  chats: ['state', 'state'], runtime: ['state', 'state'], sites: ['list'],
  proxy: ['state', 'state'], browser: ['state', 'state'], files: ['roots'],
  purge: ['config'], rules: ['config'], github: ['state', 'state'],
  presets: ['state', 'items'], skills: ['state', 'items'],
}

// A panel may reuse its own overview requests on first visit only. Manual
// refreshes, writes, retries and newly mounted panels always read the host.
function createPanelSources() {
  const pending = new Map()
  const opened = new Set()
  const fetchSource = (name, signal) => getJson(`${API[name]}/${summarySources[name][0]}`, signal)
  return {
    overview(name, signal) {
      const promise = fetchSource(name, signal)
      if (!opened.has(name)) {
        const entry = { promise, expires: Infinity }
        pending.set(name, entry)
        promise.then(
          () => { entry.expires = Date.now() + 5000 },
          () => { if (pending.get(name) === entry) pending.delete(name) },
        )
      }
      return promise
    },
    read(name, signal) {
      opened.add(name)
      const entry = pending.get(name)
      pending.delete(name)
      return entry && Date.now() < entry.expires ? entry.promise : fetchSource(name, signal)
    },
  }
}

function OverviewTab({ t, sources, components, onGo, ready }) {
  const [state, setState] = React.useState(null)
  const [failure, setFailure] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const { signal, alive } = useAbortOnUnmount()
  const on = name => components === null || Boolean(components[name])
  const latest = React.useRef(0)
  const load = React.useCallback(async () => {
    if (!ready) return
    const id = ++latest.current
    setBusy(true)
    const entries = Object.entries(summarySources).filter(([name]) => on(name))
    const settled = await Promise.allSettled(entries.map(async ([name, [, key]]) => {
      const result = await sources.overview(name, signal)
      if (!alive.current || id !== latest.current) return
      setState(current => ({ ...current, [name]: key ? result[key] : result }))
    }))
    if (!alive.current || id !== latest.current) return
    const broken = settled.find(item => item.status === 'rejected' && item.reason?.name !== 'AbortError')
    setFailure(broken === undefined ? null : failureOf(broken.reason))
    setBusy(false)
  }, [ready, components, sources])

  React.useEffect(() => { load() }, [load])

  const { chats, runtime, sites, proxy, browser, files, purge, rules, github, presets, skills } = state ?? {}
  const activeNode = proxy?.nodes?.find((node) => node.active)
  const browserBusy = browser?.status === 'installing' || browser?.status === 'checking'

  const detail = {
    chats: [chats?.totals ? fill(t('cTotal'), { n: chats.totals.all }) : '—', chats?.totals ? `${chats.totals.archived} ${t('ovArchived')} · ${formatBytes(chats.totals.bytes)}` : ''],
    files: [files?.roots ? fill(t('ovFiles'), { n: files.roots.length }) : '—', files?.roots?.[0]?.title ?? ''],
    sites: [sites?.sites ? counted(t, 'sCountOne', 'sCount', sites.sites.length) : '—', sites?.sites?.[0]?.title ?? t('sEmpty')],
    proxy: [proxy ? (proxy.enabled ? t('pEnabled') : t('pDisabled')) : '—', activeNode?.name ?? t('pNoNodes')],
    github: [
      github ? (github.configured ? t('ghConnected') : t('ghDisconnected')) : '—',
      github?.account?.login ?? (github?.git?.helperInstalled ? t('ghHelperOn') : t('ghHelperOff')),
    ],
    browser: [
      browser?.status === 'ready' ? t('ovReady') : browserBusy ? t('bInstalling') : t('bAutomatic'),
      browser?.version ?? `${components?.browser?.viewportWidth ?? 1280}×${components?.browser?.viewportHeight ?? 900}`,
    ],
    purge: [
      purge?.stats?.assembled > 0 ? fill(t('ovPurgeUsed'), { n: purge.stats.assembled }) : t('ovReady'),
      t('ovPurgeHow'),
    ],
    rules: [
      rules
        ? fill(t('ovRulesActive'), {
            n:
              (rules.global?.exists && rules.global.bytes > 0 ? 1 : 0) +
              (rules.workspaces ?? []).filter((workspace) => workspace.exists && workspace.bytes > 0).length,
          })
        : '—',
      rules?.stats?.assembled > 0 ? fill(t('ovPurgeUsed'), { n: rules.stats.assembled }) : t('ovRulesHow'),
    ],
    presets: [
      presets ? fill(t('ovPresets'), { n: presets.length }) : '—',
      presets?.find((item) => item.isDefault)?.name ?? t('ovPresetsHow'),
    ],
    skills: [
      skills ? fill(t('ovSkills'), { a: skills.filter((item) => item.state === 'enabled').length, b: skills.length }) : '—',
      skills?.find((item) => item.state === 'enabled')?.name ?? t('skEmpty'),
    ],
    runtime: [`DSH ${runtime?.runtime?.version ?? '—'}`, runtime?.disk?.stale ? t('rNeedsRestart') : runtime?.runtime?.uptime ?? t('rCheck')],
  }
  const icons = { chats: ChatIcon, files: FolderIcon, rules: RulesIcon, skills: SkillIcon, presets: PresetsIcon, sites: SitesIcon, proxy: RouteIcon, github: GithubIcon, browser: GlobeIcon, purge: PurgeIcon, runtime: PowerIcon }

  return h(
    'div',
    { className: 'yk-body' },
    h(
      'div',
      { className: 'yk-toolbar' },
      h('span', { className: 'yk-foot' }, fill(t('ovCount'), { n: OVERVIEW_ORDER.filter(on).length })),
      h('span', { className: 'yk-grow' }),
      h(RefreshButton, { t, onClick: load, spinning: busy }),
    ),
    h(Failure, { t, name: 'overview', error: failure, onRetry: load }),
    h(
      'div',
      { className: 'yk-serviceGrid', 'aria-busy': !ready || busy },
      OVERVIEW_ORDER.map((key) => {
        const [value, hint] = state?.[key] == null ? ['—', ''] : detail[key]
        const Icon = icons[key]
        return on(key)
          ? h(
              'button',
              { type: 'button', className: 'yk-service', key, onClick: () => onGo(key) },
              h('div', { className: 'yk-serviceHead' }, h(Icon, { width: 16, height: 16 }), h('span', { className: 'yk-serviceTitle' }, t(COMPONENT_LABEL[key])), h('span', { className: 'yk-serviceArrow' }, '→')),
              h('div', { className: 'yk-serviceValue' }, value),
              h('div', { className: 'yk-serviceHint' }, hint),
            )
          : h(
              'div',
              { className: 'yk-service yk-service-off', key, 'aria-disabled': 'true' },
              h('div', { className: 'yk-serviceHead' }, h(Icon, { width: 16, height: 16 }), h('span', { className: 'yk-serviceTitle' }, t(COMPONENT_LABEL[key]))),
              h('div', { className: 'yk-serviceHint' }, t('ovOff')),
            )
      }),
    ),
  )
}
