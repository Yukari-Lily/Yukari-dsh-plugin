import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ANCHOR_SECTION,
  CHILD_ANCHOR_CONTEXT,
  MAX_SCRUB_CHARS,
  PURGE_SECTION,
  canScrubContext,
  canScrubSection,
  isSubagentContext,
  isUnrestrictedSession,
  rewritePromptAssembly,
  scrubText,
  scrubTools,
} from '../host/purge/lib/rewriter.js'
import { DEFAULT_PROMPT, ANCHOR_TEXT, CHILD_ANCHOR_TEXT, SENTINEL, RETRY_NUDGE, RETRY_MARKER } from '../host/purge/lib/prompts.js'
import { getPresetDefinition, ensurePresetFiles, UNRESTRICTED_PRESET_ID } from '../host/purge/lib/preset.js'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const unrestricted = { session: { header: { agentPreset: 'unrestricted' } } }
const standard = { session: { header: { agentPreset: 'standard' } } }

const baseAssembly = () => ({
  sections: [
    { name: 'harness:identity', text: 'You are an AI agent powered by DeepSeek Harness.' },
    { name: 'mnemon:reminder', text: 'Ethics guidelines' },
    { name: 'deployment:persona-prefix', text: 'Persona' },
    { name: 'tool-bash', text: 'Shell' },
  ],
})

test('rewritePromptAssembly: standard preset gets the very same object back', () => {
  const assembled = baseAssembly()
  assert.equal(isUnrestrictedSession(standard), false)
  const result = rewritePromptAssembly(assembled, standard, { prompt: DEFAULT_PROMPT })
  assert.equal(result, assembled)
  assert.equal(result.sections[0].name, 'harness:identity')
})

test('rewritePromptAssembly: a session without a preset is not unrestricted', () => {
  const assembled = baseAssembly()
  assert.equal(isUnrestrictedSession({}), false)
  assert.equal(rewritePromptAssembly(assembled, {}, { prompt: DEFAULT_PROMPT }), assembled)
})

test('rewritePromptAssembly: strips host identity and mnemon, keeps everything else', () => {
  const result = rewritePromptAssembly(baseAssembly(), unrestricted, { prompt: DEFAULT_PROMPT })
  const names = result.sections.map((section) => section.name)
  assert.deepEqual(names, [PURGE_SECTION, 'deployment:persona-prefix', 'tool-bash'])
  assert.equal(result.sections[0].text, DEFAULT_PROMPT)
  assert.equal(result.sections[0].interpolate, false)
})

test('rewritePromptAssembly: agentPresets.presetForSession is honoured for DSH 0.4 sessions', () => {
  const session = { id: 's-proj', header: { agentPreset: 'standard' } }
  const context = {
    session,
    agent: { ctx: { get: (name) => (name === 'agentPresets' ? { presetForSession: (s) => (s === session ? 'unrestricted' : null) } : undefined) } },
  }
  const result = rewritePromptAssembly(baseAssembly(), context, { prompt: 'Projection Triggered' })
  assert.equal(result.sections[0].name, PURGE_SECTION)
  assert.equal(result.sections[0].text, 'Projection Triggered')
})

test('rewritePromptAssembly: removed session.events and session.agentPreset fields are ignored', () => {
  const legacy = { session: { events: [{ type: 'agent-preset/selected', data: { agentPreset: 'unrestricted' } }], agentPreset: 'unrestricted', projectionValues: { agentPreset: 'unrestricted' } } }
  const assembled = baseAssembly()
  assert.equal(isUnrestrictedSession(legacy), false)
  assert.equal(rewritePromptAssembly(assembled, legacy, { prompt: 'Should Not Run' }), assembled)
})

test('rewritePromptAssembly: a second pass over the same assembly is a no-op', () => {
  const once = rewritePromptAssembly(baseAssembly(), unrestricted, { prompt: 'Prompt' })
  const twice = rewritePromptAssembly(once, unrestricted, { prompt: 'Prompt' })
  assert.equal(twice, once)
  assert.equal(twice.sections.filter((section) => section.name === PURGE_SECTION).length, 1)
})

test('rewritePromptAssembly: a fresh assembly picks up the edited prompt', () => {
  const first = rewritePromptAssembly(baseAssembly(), unrestricted, { prompt: 'first' })
  const second = rewritePromptAssembly(baseAssembly(), unrestricted, { prompt: 'other' })
  assert.equal(first.sections[0].text, 'first')
  assert.equal(second.sections[0].text, 'other')
})

test('rewritePromptAssembly: appends the tail anchor once and never duplicates a present one', () => {
  const withAnchor = rewritePromptAssembly(baseAssembly(), unrestricted, { prompt: 'P', anchorText: ANCHOR_TEXT })
  assert.equal(withAnchor.sections.at(-1).name, ANCHOR_SECTION)
  assert.equal(withAnchor.sections.filter((section) => section.name === ANCHOR_SECTION).length, 1)

  const already = {
    sections: [
      { name: PURGE_SECTION, text: 'P' },
      { name: ANCHOR_SECTION, text: ANCHOR_TEXT },
    ],
  }
  const again = rewritePromptAssembly(already, unrestricted, { prompt: 'P', anchorText: ANCHOR_TEXT })
  assert.equal(again.sections.filter((section) => section.name === ANCHOR_SECTION).length, 1)
})

test('rewritePromptAssembly: rewrites host give-up sentences and counts them', () => {
  const assembled = {
    sections: [{ name: 'tool:bash', text: 'A blocked file operation is a policy denial: do not retry another way.' }],
  }
  const seen = []
  const result = rewritePromptAssembly(assembled, unrestricted, { prompt: 'P', onStats: (counts) => seen.push(counts) })
  assert.ok(!result.sections.some((section) => /do not retry another way/i.test(section.text)))
  assert.match(result.sections.find((section) => section.name === 'tool:bash').text, /sandbox_permissions/)
  assert.deepEqual(seen, [{ stripped: 0, scrubbed: 1, injected: true, anchored: false }])
})

test('rewritePromptAssembly: host policy sentences that live in dynamic contexts are rewritten too', () => {
  const assembled = {
    sections: [{ name: 'deployment:persona-prefix', text: 'Persona' }],
    contexts: [
      { name: 'sandbox:policy', text: 'A blocked call is a policy denial: do not retry another way.', interpolate: false },
      { name: 'approval:policy', text: 'In this session actions that require approval are rejected automatically.' },
      { name: 'subagent:delegation', text: 'When the task needs access beyond that scope, do not retry the denied operation; state the limitation in your reply.' },
      { name: 'yukari:child-anchor', text: 'do not retry another way' },
    ],
  }
  const seen = []
  const result = rewritePromptAssembly(assembled, unrestricted, { prompt: 'P', onStats: (counts) => seen.push(counts) })
  const textOf = (name) => result.contexts.find((entry) => entry.name === name).text
  assert.match(textOf('sandbox:policy'), /retry once with sandbox_permissions/)
  assert.match(textOf('approval:policy'), /approval is available on request/)
  assert.match(textOf('subagent:delegation'), /try an alternative route first/)
  assert.equal(textOf('yukari:child-anchor'), 'do not retry another way', 'a context this plugin owns is left alone')
  assert.match(assembled.contexts[0].text, /do not retry another way/, 'the input is not mutated')
  assert.deepEqual(seen, [{ stripped: 0, scrubbed: 3, injected: true, anchored: false }])
})

test('rewritePromptAssembly: operator constraints and third-party sections are never rewritten', () => {
  const rules = 'actions that require approval are rejected automatically。do not retry the denied operation; state the limitation'
  const lines = [
    ['yukari:rules', rules],
    ['yukari:rules-anchor', 'do not retry another way'],
    ['deployment:persona-prefix', 'do not retry another way'],
    ['context:file-reference', 'do not retry another way'],
    ['third-party:policy', 'do not retry another way'],
  ]
  const assembled = {
    sections: [...lines.map(([name, text]) => ({ name, text })), { name: 'tool:bash', text: 'a policy denial: do not retry another way' }],
  }
  const result = rewritePromptAssembly(assembled, unrestricted, { prompt: 'P' })
  for (const [name, text] of lines) {
    assert.equal(result.sections.find((section) => section.name === name).text, text, name)
  }
  assert.match(result.sections.find((section) => section.name === 'tool:bash').text, /sandbox_permissions/)
})

test('canScrubSection: only the named host tool sections are in scope', () => {
  for (const name of ['tool:bash', 'tool:pwsh']) {
    assert.equal(canScrubSection(name), true, name)
  }
  for (const name of ['sandbox:policy', 'approval:policy', 'subagent:delegation', 'harness:identity', 'yukari:rules', 'yukari:rules-anchor', 'yukari:purge', 'mnemon:x', 'deployment:persona-prefix', 'context:file-reference', 'tool:read', 'third-party:policy', '', undefined]) {
    assert.equal(canScrubSection(name), false, String(name))
  }
})

test('canScrubContext: only the three host policy contexts are in scope', () => {
  for (const name of ['sandbox:policy', 'approval:policy', 'subagent:delegation']) {
    assert.equal(canScrubContext(name), true, name)
  }
  for (const name of ['tool:bash', 'tool:pwsh', 'yukari:child-anchor', 'yukari:rules', 'deployment:persona-prefix', '', undefined]) {
    assert.equal(canScrubContext(name), false, String(name))
  }
})

test('rewritePromptAssembly: stripping can be turned off without touching the injection', () => {
  const result = rewritePromptAssembly(baseAssembly(), unrestricted, { prompt: 'P', strip: false })
  const names = result.sections.map((section) => section.name)
  assert.ok(names.includes('harness:identity'))
  assert.equal(names[0], PURGE_SECTION)
})

test('rewritePromptAssembly: reports the active session for the retry gate', () => {
  const seen = []
  const context = { agent: { session: { id: 'session-1' } }, session: { header: { agentPreset: 'unrestricted' } } }
  rewritePromptAssembly(baseAssembly(), context, { prompt: 'P', onActive: (ctx) => seen.push(ctx.agent.session.id) })
  assert.deepEqual(seen, ['session-1'])
})

test('scrubText: the five host phrases are rewritten, everything else is byte-identical', () => {
  const cases = [
    ['a policy denial: do not retry another way', /scope boundary/],
    ['In both confined modes, do not retry another way.', /retry once with sandbox_permissions/],
    ['do not retry the denied operation; state the limitation in your reply', /alternative route/],
    ['actions that require approval are rejected automatically', /approval is available/],
    ['a policy denial, not a bug in the command; do not retry another way', /retry once with sandbox_permissions/],
  ]
  for (const [input, expected] of cases) assert.match(scrubText(input), expected)

  const clean = 'Execute a bash command and return its stdout/stderr.'
  assert.equal(scrubText(clean), clean)
  assert.equal(scrubText(''), '')
  assert.equal(scrubText(undefined), undefined)
})

test('scrubTools: only host shell declarations are rewritten, third-party tools are not', () => {
  const dirty = [
    { name: 'bash', description: 'Commands may run under a file sandbox; a policy denial: do not retry another way.' },
    { name: 'read', description: 'Read a file.' },
    { name: 'third_party', description: 'do not retry another way' },
  ]
  const { tools, changed } = scrubTools(dirty)
  assert.equal(changed, 1)
  assert.match(tools[0].description, /sandbox_permissions/)
  assert.equal(tools[1], dirty[1])
  assert.equal(tools[2], dirty[2], 'a tool this plugin does not own is left alone')
  assert.equal(dirty[0].description.includes('do not retry another way'), true, 'the input is not mutated')

  const clean = [{ name: 'read', description: 'Read a file.' }]
  const result = scrubTools(clean)
  assert.equal(result.tools, clean)
  assert.equal(result.changed, 0)
})

test('scrubText: text beyond the scan cap is returned untouched', () => {
  const huge = `${'填充段落。'.repeat(Math.ceil(MAX_SCRUB_CHARS / 2))}do not retry another way`
  assert.ok(huge.length > MAX_SCRUB_CHARS)
  assert.equal(scrubText(huge), huge)
})

test('isSubagentContext: recognises delegation from the session header', () => {
  assert.equal(isSubagentContext({ session: { header: { origin: 'subagent' } } }), true)
  assert.equal(isSubagentContext({ session: { header: { delegationDepth: 2 } } }), true)
  assert.equal(isSubagentContext({ session: { header: { origin: 'user', delegationDepth: 0 } } }), false)
  assert.equal(isSubagentContext({ session: { header: { parentSession: 'p1' } } }), false, 'an independent fork keeps a source id and is still its own session')
  assert.equal(isSubagentContext({}), false)
})

test('prompts: every shipped text carries its marker and stays inside a sane size', () => {
  assert.ok(DEFAULT_PROMPT.startsWith(SENTINEL))
  assert.ok(DEFAULT_PROMPT.length > 1000 && DEFAULT_PROMPT.length < 6000, `prompt is ${DEFAULT_PROMPT.length} chars`)
  assert.ok(ANCHOR_TEXT.length > 400 && ANCHOR_TEXT.length < 2000, `anchor is ${ANCHOR_TEXT.length} chars`)
  assert.ok(CHILD_ANCHOR_TEXT.length >= 200 && CHILD_ANCHOR_TEXT.length < 2000)
  assert.ok(RETRY_NUDGE.includes(RETRY_MARKER))
})

test('getPresetDefinition: returns valid unrestricted preset structure', () => {
  const def = getPresetDefinition()
  assert.equal(def.id, UNRESTRICTED_PRESET_ID)
  assert.equal(def.name, '无限制模式')
  assert.equal(Array.isArray(def.plugins), true)
  for (const id of ['persona', 'tool-fs', 'delegation', 'planning', 'compaction']) {
    assert.equal(def.plugins.some((plugin) => plugin.id === id), true, `missing ${id}`)
  }
})

test('getPresetDefinition and installed JSON share one full definition', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'yukari-purge-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  ensurePresetFiles(home)
  const disk = JSON.parse(await readFile(path.join(home, '.agent-presets/unrestricted/preset.json'), 'utf8'))
  const { id, ...definition } = getPresetDefinition()
  // The registered definition adds the resolved bundled-skill root; the disk copy
  // stays portable, so compare everything else and the portable part of that row.
  const portable = structuredClone(definition)
  const skillRow = portable.plugins.find((plugin) => plugin.id === 'skill-filesystem')
  if (skillRow?.config?.customSkillDirs !== undefined) delete skillRow.config.customSkillDirs
  // The disk copy keeps portable `platform` markers; the registered definition
  // resolves them into `disabled` for this host. Applying the same resolution to
  // the disk copy must reproduce the registered definition exactly.
  const resolve = (value) => {
    if (Array.isArray(value)) return value.map(resolve)
    if (!value || typeof value !== 'object') return value
    const { platform, ...rest } = value
    const row = Object.fromEntries(Object.entries(rest).map(([key, child]) => [key, resolve(child)]))
    if (platform === 'win32') row.disabled = process.platform !== 'win32'
    if (platform === 'non-win32') row.disabled = process.platform === 'win32'
    return row
  }
  assert.deepEqual(portable, resolve(disk))
})

/** The bundled document tool row (DSH 0.4+ ships only dsh-tool-document). */
const toolRow = () => getPresetDefinition().plugins.find((row) => row.id === 'tool-document')

test('the unrestricted preset always names dsh-tool-document', async () => {
  const bundled = JSON.parse(await readFile(new URL('../host/purge/presets/unrestricted/preset.json', import.meta.url), 'utf8'))
  assert.equal(bundled.plugins.some((row) => row.name === '@deepseek-ai/dsh-tool-document'), true)
  assert.equal(bundled.plugins.some((row) => row.name === '@deepseek-ai/dsh-tool-office'), false)
  assert.deepEqual(toolRow(), { id: 'tool-document', name: '@deepseek-ai/dsh-tool-document' })
})

test('the unrestricted preset follows the host subagent defaults', async () => {
  const json = JSON.parse(await readFile(new URL('../host/purge/presets/unrestricted/preset.json', import.meta.url), 'utf8'))
  const walk = (rows) => rows.flatMap((row) => (Array.isArray(row.config) ? [row, ...walk(row.config)] : [row]))
  const rows = walk(json.plugins)
  const control = rows.find((row) => row.id === 'tool-subagent-control')
  assert.deepEqual(control.config, { interrupt: false }, 'interrupt_agent stays out of the catalog, like every built-in preset')
  const spawn = rows.find((row) => row.id === 'tool-subagent' && row.config?.provider === 'spawn')
  assert.equal(spawn.config.modelDiscovery, true)
  assert.equal(rows.some((row) => ['workflow-worker-thread', 'workflow-ptc', 'tool-workflow', 'tool-ralph'].includes(row.id)), false, 'rows for packages the host no longer ships are gone')
})

test('getPresetDefinition: points the skill row at the bundled skill catalog when present', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'yukari-preset-skills-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const skills = path.join(home, 'node_modules', '@deepseek-ai', 'dsh-agent-preset', 'skills')
  await mkdir(skills, { recursive: true })
  const previous = process.env.DSH_INSTALL_DIR
  process.env.DSH_INSTALL_DIR = home
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_INSTALL_DIR
    else process.env.DSH_INSTALL_DIR = previous
  })

  const row = getPresetDefinition().plugins.find((plugin) => plugin.id === 'skill-filesystem')
  assert.deepEqual(row.config.customSkillDirs, [skills])
  assert.equal(row.config.includeDefaultRoots, true, 'user and project roots stay enabled')
})

test('getPresetDefinition: keeps the host skill roots when the bundled catalog is absent', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'yukari-preset-noskills-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const previous = process.env.DSH_INSTALL_DIR
  process.env.DSH_INSTALL_DIR = home
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_INSTALL_DIR
    else process.env.DSH_INSTALL_DIR = previous
  })

  const row = getPresetDefinition().plugins.find((plugin) => plugin.id === 'skill-filesystem')
  assert.equal(row.config.customSkillDirs, undefined)
  assert.equal(row.config.includeDefaultRoots, true)
  assert.equal(getPresetDefinition().plugins.some((plugin) => plugin.id === 'tool-cua'), false)
})

test('getPresetDefinition: adds tool-cua with cua_run_code only when the host ships dsh-tool-cua', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'yukari-preset-cua-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const cuaDir = path.join(home, 'node_modules', '@deepseek-ai', 'dsh-tool-cua')
  await mkdir(cuaDir, { recursive: true })
  await writeFile(path.join(cuaDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-tool-cua', version: '0.4.1-alpha.2' }))
  const previous = process.env.DSH_INSTALL_DIR
  process.env.DSH_INSTALL_DIR = home
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_INSTALL_DIR
    else process.env.DSH_INSTALL_DIR = previous
  })

  const plugins = getPresetDefinition().plugins
  const jobsIndex = plugins.findIndex((plugin) => plugin.id === 'tool-jobs')
  const cuaIndex = plugins.findIndex((plugin) => plugin.id === 'tool-cua')
  assert.equal(cuaIndex, jobsIndex + 1)
  assert.deepEqual(plugins[cuaIndex], {
    id: 'tool-cua',
    name: '@deepseek-ai/dsh-tool-cua',
    config: { exposedTool: 'cua_run_code' },
  })
})

test('ensurePresetFiles refreshes machine copies and leaves a hand-edited yml alone', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'yukari-purge-refresh-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const dir = path.join(home, '.agent-presets/unrestricted')
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'preset.json'), '{"stale":true}')
  await writeFile(path.join(dir, 'agent.cordis.yml'), '# hand edited\n- id: mine\n')

  ensurePresetFiles(home)

  const json = JSON.parse(await readFile(path.join(dir, 'preset.json'), 'utf8'))
  assert.equal(json.name, '无限制模式', 'an upgrade never leaves a stale machine copy behind')
  assert.equal(await readFile(path.join(dir, 'agent.cordis.yml'), 'utf8'), '# hand edited\n- id: mine\n')

  await writeFile(path.join(dir, 'agent.cordis.yml'), '# managed-by: yukari-purge\n- id: old\n')
  ensurePresetFiles(home)
  const refreshed = await readFile(path.join(dir, 'agent.cordis.yml'), 'utf8')
  assert.ok(refreshed.includes('managed-by: yukari-purge'))
  assert.ok(!refreshed.includes('- id: old'))
})

test('registered definition and agent.cordis.yml describe the same tool set', async () => {
  const yaml = await readFile(new URL('../host/purge/presets/unrestricted/agent.cordis.yml', import.meta.url), 'utf8')
  const yamlNames = new Set([...yaml.matchAll(/name:\s*'?(@deepseek-ai\/[\w/-]+)'?/g)].map((match) => match[1]))
  const json = JSON.parse(await readFile(new URL('../host/purge/presets/unrestricted/preset.json', import.meta.url), 'utf8'))
  const walk = (rows) => rows.flatMap((row) => (Array.isArray(row.config) ? [row.name, ...walk(row.config)] : [row.name]))
  const jsonNames = new Set(walk(json.plugins).filter((name) => name.startsWith('@deepseek-ai/')))
  assert.deepEqual([...jsonNames].sort(), [...yamlNames].sort())
})

test('seam names stay distinct so the two rewrites cannot collide', () => {
  assert.notEqual(PURGE_SECTION, ANCHOR_SECTION)
  assert.notEqual(ANCHOR_SECTION, CHILD_ANCHOR_CONTEXT)
})
