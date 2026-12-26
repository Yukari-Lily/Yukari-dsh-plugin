/* ---------------------------------------------------------------- github */

function GithubTab({ t, sources }) {
  const [state, setState] = React.useState(null)
  const [failure, setFailure] = React.useState(null)
  const [busy, setBusy] = React.useState('')
  const [token, setToken] = React.useState('')
  const [reveal, setReveal] = React.useState(false)
  const [repo, setRepo] = React.useState('')
  const [repoResult, setRepoResult] = React.useState(null)
  const [repoFailure, setRepoFailure] = React.useState(null)
  const [confirmClear, setConfirmClear] = React.useState(false)
  const [confirmSigningOff, setConfirmSigningOff] = React.useState(false)
  const [flash, show, clearFlash] = useFlash()
  const { signal, alive } = useAbortOnUnmount()

  const load = React.useCallback(async () => {
    setBusy('load')
    try {
      const payload = await sources.read('github', signal)
      if (!alive.current) return
      setState(payload.state)
      setFailure(null)
    } catch (error) {
      if (alive.current && error?.name !== 'AbortError') setFailure(failureOf(error))
    } finally {
      if (alive.current) setBusy('')
    }
  }, [])

  React.useEffect(() => { load() }, [load])

  // Keep a single operation in flight and clear its old result before retrying.
  const run = async (name, endpoint, done, headers) => {
    if (busy !== '') return
    clearFlash()
    setBusy(name)
    setFailure(null)
    try {
      const payload = await request(`${API.github}/${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
        body: '{}',
        signal,
      })
      if (!payload?.state) throw new Error(t('ghNoState'))
      if (!alive.current) return
      setState(payload.state)
      done(payload.state)
    } catch (error) {
      if (!alive.current || error?.name === 'AbortError') return
      if (name === 'clear') setConfirmClear(false)
      if (name === 'signOff') setConfirmSigningOff(false)
      setFailure(failureOf(error, name))
    } finally {
      if (alive.current) setBusy('')
    }
  }

  const result = (...actions) => {
    const error = actions.includes(failure?.action) ? failure : null
    return h(ActionStatus, {
      busy: actions.includes(busy) && !['clear', 'signOff'].includes(busy),
      kind: error ? 'error' : 'ok',
      text: error ? actionError(t, error) : actions.includes(flash?.key) ? flash.text : '',
    })
  }

  const resetAccountFields = () => {
    setToken('')
    setReveal(false)
    setRepoResult(null)
    setRepoFailure(null)
  }

  const save = () => {
    const value = token.trim()
    if (value === '') return
    return run('save', 'token', next => {
      resetAccountFields()
      // First connection replaces the form with the new account card.
      show(state.configured ? 'save' : 'connect', t(next.git?.managed === false ? 'ghSavedAccount' : next.git?.helperInstalled ? 'ghTokenSaved' : 'ghSavedNoHelper'))
    }, { 'x-yukari-github-token': value })
  }

  const verify = () => run('verify', 'verify', () => show('verify', t('ghVerified')))
  const repair = () => run('repair', 'install', () => show('repair', t('ghRepaired')))
  const clear = () => run('clear', 'clear', () => {
    setConfirmClear(false)
    resetAccountFields()
  })

  const enableSigning = () => run('sign', 'enable-signing', next => {
    if (next.signing.enabled) show('sign', t(next.signing.registered ? 'ghSignReady' : 'ghSignReadyUnregistered'))
  })
  const disableSigning = () => run('signOff', 'disable-signing', () => {
    setConfirmSigningOff(false)
    show('signOff', t('ghSignOffDone'))
  })
  const markSigningManual = () => run('signManual', 'signing-manual', () => show('signManual', t('ghSignManualDone')))

  const checkRepo = async () => {
    const value = repo.trim()
    if (value === '' || busy !== '') return
    clearFlash()
    setBusy('repo')
    setRepoFailure(null)
    try {
      const payload = await postJson(`${API.github}/repo`, { repo: value }, signal)
      if (!payload?.repo) throw new Error(t('ghNoRepo'))
      if (!alive.current) return
      setRepoResult(payload.repo)
    } catch (error) {
      if (alive.current) {
        setRepoResult(null)
        setRepoFailure(failureOf(error))
      }
    } finally {
      if (alive.current) setBusy('')
    }
  }

  const tokenFields = (withSteps) =>
    h(
      React.Fragment,
      null,
      withSteps ? h('p', { className: 'yk-cardText' }, t('ghStepAccess')) : null,
      h(
        'div',
        { className: 'yk-toolbar' },
        h('input', {
          className: 'yk-input yk-mono yk-fill',
          type: reveal ? 'text' : 'password',
          value: token,
          placeholder: t('ghTokenPlaceholder'),
          'aria-label': t('ghTokenLabel'),
          autoComplete: 'off',
          spellCheck: false,
          disabled: busy === 'save',
          onChange: event => {
            setToken(event.target.value)
            if (flash?.key === 'save') clearFlash()
            if (failure?.action === 'save') setFailure(null)
          },
        }),
        h(
          'button',
          { type: 'button', className: 'yk-btn yk-btn-ghost yk-btn-sm', onClick: () => setReveal((value) => !value) },
          h(reveal ? EyeOffIcon : EyeIcon, { width: 14, height: 14 }),
          t(reveal ? 'ghHide' : 'ghShow'),
        ),
      ),
      h(
        'div',
        { className: 'yk-toolbar' },
        h('div', { className: 'yk-actionLine' },
          h('button', { type: 'button', className: 'yk-btn yk-btn-solid', onClick: save, disabled: busy !== '' || token.trim() === '' }, t('ghSave')),
          result('save'),
        ),
        h(
          'a',
          { className: 'yk-link', href: 'https://github.com/settings/personal-access-tokens/new', target: '_blank', rel: 'noreferrer noopener' },
          t('ghCreate'),
        ),
      ),
      h('div', { className: 'yk-foot' }, `${t('ghStorage')} ${t('ghSecurityHint')}`),
    )

  if (state === null) {
    return h(
      'div',
      { className: 'yk-body' },
      h(Failure, { t, name: 'github', error: failure, onRetry: load }),
      failure === null ? h(Loading, { text: t('loading') }) : null,
    )
  }

  const account = state.account
  const managed = state.git?.managed !== false
  const typeLabel =
    account?.tokenType === 'fine-grained' ? t('ghFineGrained')
      : account?.tokenType === 'classic' ? t('ghClassic')
        : t('ghUnknown')
  const expiry = account?.expiresAt === null || account?.expiresAt === undefined ? t('ghNeverExpires') : formatTime(account.expiresAt)
  const expiresAt = account?.expiresAt === null || account?.expiresAt === undefined ? NaN : Date.parse(account.expiresAt)
  const expiresSoon = Number.isFinite(expiresAt) && expiresAt > Date.now() && expiresAt - Date.now() < 7 * 86400000
  const warnings = [
    account?.expired ? h(Banner, { key: 'expired', kind: 'error', text: t('ghExpired') }) : null,
    account?.tokenType === 'classic' ? h(Banner, { key: 'classic', kind: 'warn', text: t('ghClassicWarning') }) : null,
    account !== null && account?.expiresAt === null ? h(Banner, { key: 'expiry', kind: 'warn', text: t('ghExpiryWarning') }) : null,
    expiresSoon ? h(Banner, { key: 'soon', kind: 'warn', text: fill(t('ghExpiringSoon'), { time: formatTime(account.expiresAt) }) }) : null,
  ].filter(Boolean)

  return h(
    'div',
    { className: 'yk-body' },
    failure?.action === 'load' ? h(Failure, { t, name: 'github', error: failure, onRetry: load }) : null,

    state.configured
      ? h(
          React.Fragment,
          null,
          h(
            'div',
            { className: 'yk-grid' },
            h(
              Card,
              {
                title: t('ghAccount'),
                icon: h(GithubIcon, { width: 16, height: 16 }),
                action: h(Chip, { kind: account?.verifiedAt && !account.expired ? 'ok' : 'warn', dot: true }, t('ghConfigured')),
              },
              h(
                'div',
                { className: 'yk-rows' },
                h(Row, { label: t('ghLogin'), value: account?.login ?? '—', mono: true }),
                h(Row, { label: t('ghTokenType'), value: typeLabel }),
                h(Row, {
                  label: t('ghExpiry'),
                  value: expiry,
                  chips: account?.expired ? [{ kind: 'danger', text: t('ghExpired') }] : [],
                }),
              ),
              h(
                'div',
                { className: 'yk-actionLine' },
                h('button', { type: 'button', className: 'yk-btn yk-btn-ghost', onClick: verify, disabled: busy !== '' }, t('ghVerify')),
                result('verify', 'connect'),
              ),
            ),
            h(
              Card,
              {
                title: t('ghGit'),
                icon: h(GithubIcon, { width: 16, height: 16 }),
                action: !managed ? h(Chip, null, t('ghExternal')) : h(
                  Chip,
                  { kind: state.git.helperInstalled ? 'ok' : 'danger', dot: true },
                  flash?.key === 'repair' ? h('span', { role: 'status' }, flash.text) : t(state.git.helperInstalled ? 'ghHelperOn' : 'ghHelperOff'),
                ),
              },
              h(
                'div',
                { className: 'yk-rows' },
                h(Row, { label: t('ghGitVersion'), value: state.git.version ?? '—', mono: true }),
                h(Row, { label: t('ghTokenFile'), value: state.git.tokenFile ?? '—', mono: true, clamp: true }),
                state.git.includePath ? h(Row, { label: 'include.path', value: state.git.includePath, mono: true, clamp: true }) : null,
              ),
              !managed ? h('p', { className: 'yk-cardText' }, t('ghAccountOnly')) : state.git.error ? h(Banner, { kind: 'error', text: state.git.error }) : null,
              managed && !state.git.helperInstalled
                ? h(
                    'div',
                    { className: 'yk-actionLine' },
                    h('button', { type: 'button', className: 'yk-btn', onClick: repair, disabled: busy !== '' }, t('ghRepair')),
                    result('repair'),
                  )
                : null,
            ),
          ),
          warnings.length > 0 ? warnings : null,
          !managed || state.signing?.managed === false ? null : h(
            Card,
            {
              title: t('ghSign'),
              icon: h(GithubIcon, { width: 16, height: 16 }),
              action: h(
                Chip,
                { kind: state.signing.enabled ? (state.signing.registered ? 'ok' : 'warn') : undefined, dot: true },
                state.signing.enabled ? t('ghSignOn') : t('ghSignOff'),
              ),
            },
            state.signing.publicKey === null
              ? h(
                  React.Fragment,
                  null,
                  h(
                    'div',
                    { className: 'yk-actionLine' },
                    h('button', { type: 'button', className: 'yk-btn yk-btn-solid', onClick: enableSigning, disabled: busy !== '' }, t('ghSignEnable')),
                    result('sign', 'signOff'),
                  ),
                  state.signing.error ? h(Banner, { kind: 'error', text: state.signing.error }) : null,
                )
              : h(
                  React.Fragment,
                  null,
                  h(
                    'div',
                    { className: 'yk-rows' },
                    h(Row, { label: t('ghSignFingerprint'), value: state.signing.fingerprint ?? '—', mono: true, clamp: true }),
                    h(Row, { label: t('ghSignKeyFile'), value: state.signing.keyFile, mono: true, clamp: true }),
                    h(Row, {
                      label: t('ghSignRegistered'),
                      value: state.signing.registeredAt === null ? '—' : formatTime(state.signing.registeredAt),
                      chips: [{
                        kind: state.signing.registered ? 'ok' : 'warn',
                        text: state.signing.registered
                          ? (state.signing.manual ? t('ghSignRegisteredManual') : t('ghSignRegisteredYes'))
                          : t(state.signing.error ? 'ghSignRegisteredNo' : 'ghSignVerify'),
                      }],
                    }),
                    state.git.identity?.email
                      ? h(Row, {
                          label: t('ghSignIdentity'),
                          value: `${state.git.identity.name || '—'} <${state.git.identity.email}>`,
                          mono: true,
                          clamp: true,
                        })
                      : null,
                  ),
                  !state.signing.enabled && state.signing.error === null ? h(Banner, { kind: 'warn', text: t('ghSignInactive') }) : null,
                  state.signing.error ? h(Banner, { kind: 'error', text: state.signing.error }) : null,
                  state.signing.registered
                    ? null
                    : h(
                        React.Fragment,
                        null,
                        h('p', { className: 'yk-cardText' }, t('ghSignManual')),
                        h('textarea', {
                          className: 'yk-input yk-textarea yk-mono',
                          readOnly: true,
                          value: state.signing.publicKey,
                          rows: 3,
                          'aria-label': t('ghSignPublicKey'),
                        }),
                        h(
                          'div',
                          { className: 'yk-toolbar' },
                          h(CopyButton, { text: state.signing.publicKey, t }),
                          h(
                            'a',
                            { className: 'yk-link', href: 'https://github.com/settings/ssh/new', target: '_blank', rel: 'noreferrer noopener' },
                            t('ghSignOpen'),
                          ),
                          h('span', { className: 'yk-grow' }),
                          h(
                            'button',
                            { type: 'button', className: 'yk-btn', onClick: markSigningManual, disabled: busy !== '' },
                            t('ghSignAdded'),
                          ),
                          h(
                            'button',
                            { type: 'button', className: 'yk-btn yk-btn-ghost', onClick: enableSigning, disabled: busy !== '' },
                            t('ghSignRetry'),
                          ),
                        ),
                        h('div', { className: 'yk-foot' }, t('ghSignScope')),
                      ),
                  h(
                    'div',
                    { className: 'yk-actionLine' },
                    // 密钥已在账号上、只是本机配置没生效时，这里给一次重试；未登记的
                    // 情况由上面的「重新登记」负责，不再放第二个同样的按钮。
                    !state.signing.enabled && state.signing.registered
                      ? h(
                          'button',
                          { type: 'button', className: 'yk-btn yk-btn-solid', onClick: enableSigning, disabled: busy !== '' },
                          t('ghSignEnable'),
                        )
                      : null,
                    result('sign', 'signManual', 'signOff'),
                    confirmSigningOff
                      ? null
                      : h(
                          'button',
                          { type: 'button', className: 'yk-btn yk-btn-ghost yk-dangerHover', onClick: () => setConfirmSigningOff(true), disabled: busy !== '' },
                          t('ghSignDisable'),
                        ),
                  ),
                  confirmSigningOff
                    ? h(ConfirmStrip, {
                        t,
                        title: t('ghSignDisableTitle'),
                        hint: state.signing.manual ? t('ghSignDisableManualHint') : t('ghSignDisableHint'),
                        confirmLabel: t('ghSignDisableConfirm'),
                        busy: busy === 'signOff',
                        onCancel: () => setConfirmSigningOff(false),
                        onConfirm: disableSigning,
                      })
                    : null,
                ),
          ),
          h(
            Card,
            {
              title: t('ghRepoCheck'),
              icon: h(SearchIcon),
            },
            h(
              'div',
              { className: 'yk-toolbar' },
              h('input', {
                className: 'yk-input yk-mono yk-fill',
                value: repo,
                disabled: busy === 'repo',
                placeholder: t('ghRepoPlaceholder'),
                'aria-label': t('ghRepoPlaceholder'),
                spellCheck: false,
                onChange: (event) => {
                  setRepo(event.target.value)
                  setRepoResult(null)
                  setRepoFailure(null)
                },
              }),
              h(
                'button',
                { type: 'button', className: 'yk-btn', onClick: checkRepo, disabled: busy !== '' || repo.trim() === '' },
                h(ActionLabel, { busy: busy === 'repo' }, t('ghCheck')),
              ),
            ),
            repoFailure ? h(Banner, { kind: 'error', text: repoFailure.message }) : null,
            repoResult
              ? h(
                  'div',
                  { className: 'yk-rows' },
                  h(Row, { label: t('ghRepo'), value: repoResult.fullName, mono: true }),
                  h(Row, {
                    label: t('ghVisibility'),
                    value: repoResult.private ? t('ghRepoPrivate') : t('ghRepoPublic'),
                    chips: [{ kind: repoResult.canPush ? 'ok' : 'danger', text: repoResult.canPush ? t('ghCanPush') : t('ghCannotPush') }],
                  }),
                  h(Row, { label: t('ghDefaultBranch'), value: repoResult.defaultBranch || '—', mono: true }),
                  repoResult.latestCommit
                    ? h(Row, {
                        label: t('ghLatestCommit'),
                        value: repoResult.latestCommit.sha.slice(0, 7),
                        mono: true,
                        chips: [{
                          kind: repoResult.latestCommit.verification.verified ? 'ok' : 'warn',
                          text: repoResult.latestCommit.verification.verified ? t('ghCommitVerified') : t('ghCommitUnverified'),
                        }],
                      })
                    : null,
                  repoResult.latestCommit !== null && !repoResult.latestCommit.verification.verified
                    ? h(Row, { label: t('ghSignature'), value: repoResult.latestCommit.verification.reason || '—', mono: true })
                    : null,
                )
              : null,
            repoResult?.latestCommitError ? h(Banner, { kind: 'error', text: repoResult.latestCommitError }) : null,
            repoResult !== null && repoResult.latestCommit === null && !repoResult.latestCommitError
              ? h('div', { className: 'yk-cardHint' }, t('ghNoCommits'))
              : null,
            h('div', { className: 'yk-foot' }, t('ghRepoCheckHint')),
          ),
          h(Disclosure, { title: t('ghReplace') }, h('div', { className: 'yk-stack' }, tokenFields(false))),
          h(
            Card,
            {
              title: t('ghDanger'),
              icon: h(TrashIcon, { width: 16, height: 16 }),
            },
            h('div', { className: 'yk-foot' }, t('ghClearHint')),
            h(
              'div',
              { className: 'yk-actionLine' },
              result('clear'),
              confirmClear
                ? null
                : h(
                    'button',
                    { type: 'button', className: 'yk-btn yk-btn-ghost yk-dangerHover', onClick: () => setConfirmClear(true), disabled: busy !== '' },
                    t('ghClear'),
                  ),
            ),
            confirmClear
              ? h(ConfirmStrip, {
                  t,
                  title: t('ghClearTitle'),
                  hint: t('ghClearHint'),
                  confirmLabel: t('ghClearConfirm'),
                  busy: busy === 'clear',
                  onCancel: () => setConfirmClear(false),
                  onConfirm: clear,
                })
              : null,
          ),
        )
      : h(
          Card,
          {
            title: t('ghIntro'),
            icon: h(GithubIcon, { width: 16, height: 16 }),
            action: h(Chip, { kind: 'warn', dot: true }, t('ghUnconfigured')),
          },
          !managed ? h('p', { className: 'yk-cardText' }, t('ghAccountOnly')) : null,
          state.signing?.error ? h(Banner, { kind: 'warn', text: state.signing.error }) : null,
          state.git?.error ? h(Banner, { kind: 'warn', text: state.git.error }) : null,
          tokenFields(true),
        ),
  )
}
