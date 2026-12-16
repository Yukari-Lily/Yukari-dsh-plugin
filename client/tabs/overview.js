/* ---------------------------------------------------------------- overview */

/** Panel order for the overview grid: mounted components are buttons, the rest are greyed. */
const OVERVIEW_ORDER = ['chats', 'files', 'rules', 'skills', 'presets', 'sites', 'proxy', 'github', 'browser', 'purge', 'runtime']

const summarySources = {
  chats: ['state', 'state'], runtime: ['state', 'state'], sites: ['list'],
  proxy: ['state', 'state'], browser: ['state', 'state'], files: ['roots'],
  purge: ['config'], rules: ['config'], github: ['state', 'state'],
  presets: ['state', 'items'], skills: ['state', 'items'],
}

function OverviewTab({ t, components, onGo, ready }) {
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
    const settled = await Promise.allSettled(entries.map(async ([name, [route, key]]) => {
      const result = await getJson(`${API[name]}/${route}`, signal)
      return [name, key ? result[key] : result]
    }))
    if (!alive.current || id !== latest.current) return
    const broken = settled.find(item => item.status === 'rejected' && item.reason?.name !== 'AbortError')
    setState(Object.fromEntries(settled.filter(item => item.status === 'fulfilled').map(item => item.value)))
    setFailure(broken === undefined ? null : failureOf(broken.reason))
    setBusy(false)
  }, [ready, components])

  React.useEffect(() => { load() }, [load])

  const { chats, runtime, sites, proxy, browser, files, purge, rules, github, presets, skills } = state ?? {}
  const activeNode = proxy?.nodes?.find((node) => node.active)
  const browserBusy = browser?.status === 'installing' || browser?.status === 'checking'
  const pending = busy ? t('loading') : ''

  const detail = {
    chats: [chats ? fill(t('cTotal'), { n: chats.totals.all }) : '—', chats ? `${chats.totals.archived} ${t('ovArchived')} · ${formatBytes(chats.totals.bytes)}` : pending],
    files: [files?.roots ? fill(t('ovFiles'), { n: files.roots.length }) : '—', files?.roots?.[0]?.title ?? pending],
    sites: [sites ? counted(t, 'sCountOne', 'sCount', sites.sites.length) : '—', sites?.sites?.[0]?.title ?? t('sEmpty')],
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
    state === null && busy
      ? h(Loading, { text: t('loading') })
      : h(
          'div',
          { className: 'yk-serviceGrid' },
          OVERVIEW_ORDER.map((key) => {
            const [value, hint] = detail[key]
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
