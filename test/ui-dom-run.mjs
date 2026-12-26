/**
 * 真实 DOM 用例的执行体（在子进程里跑）。
 *
 * React 的调度器在本仓库的 node:test 进程里退出时会留下一个永不落地的微任务，
 * 直接把 `node --test` 挂住；所以这里用独立进程执行，跑完显式退出，
 * `ui-dom.test.mjs` 只负责拉起它并检查结果。
 *
 * 断言里只放字符串或布尔值，不要把 DOM 节点本身交给 `assert`：节点上挂着 React
 * 的 `__reactFiber$…` 引用，断言失败时 Node 要把它格式化进错误信息，顺着引用能
 * 展开整棵组件树，几百行的列表就足以把内存吃光，测试会变成拖垮机器而不是报错。
 */
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

// React 在模块加载时判断运行环境是否支持 `input` 事件；本文件顶部的
// `mountPanel` 是静态导入，会先于任何 JSDOM 创建。先放一个空文档再动态载入
// 面板，React 才会走真实的 onChange 路径，而不是 IE 的 propertychange 兜底。
const bootstrap = new JSDOM('<!doctype html><html><body></body></html>')
globalThis.window = bootstrap.window
globalThis.document = bootstrap.window.document
const { mountPanel } = await import('./ui-dom-harness.mjs')
// React 已在 harness 里随同一个 bootstrap 文档加载，这里复用同一份实例。
const React = (await import('react')).default
const ReactDOMClient = await import('react-dom/client')

/** 目录选择器记忆在浏览器本地存储里的键。 */
const PICKER_KEY = 'yukari-dsh-plugin:picker-directory'

const components = Object.fromEntries(
  ['chats', 'sites', 'files', 'rules', 'skills', 'presets', 'proxy', 'github', 'browser', 'purge', 'runtime', 'rewind']
    .map((name) => [name, { at: '2026-11-08T00:00:00.000Z' }]),
)
const routes = {
  '/yukari/api/overview': { ok: true, overview: { version: '1.0.0', pid: 1, components } },
  '/files/api/roots': { ok: true, roots: [{ id: 'w', title: 'w', path: '/workspace' }] },
  '/files/api/list': { ok: true, path: '', entries: [], truncated: false },
  '/chat-manager/api/state': {
    ok: true,
    state: {
      sessions: [{ id: 's1', title: 'S', cwd: '/workspace', workspaceId: 'w1', archived: false, live: true, running: false }],
      workspaces: [{ id: 'w1', title: 'W', path: '/workspace' }],
      totals: { all: 1, active: 1, archived: 0 },
    },
  },
}
const tabOf = (window, key) => window.document.querySelector(`[data-tab="${key}"]`)
const panelOf = (window, key) => window.document.querySelector(`#yukari-panel-${key}`)

async function caseTabs() {
  const panel = mountPanel(routes)
  await panel.renderMain()
  const tabs = [...panel.window.document.querySelectorAll('[role="tab"]')].map((node) => node.dataset.tab)
  assert.deepEqual(tabs, ['overview', 'chats', 'sites', 'files', 'rules', 'skills', 'presets', 'proxy', 'github', 'browser', 'purge', 'runtime'])
  assert.equal(panelOf(panel.window, 'overview')?.hidden, false)
  await panel.close()
}

async function caseKeepAlive() {
  const panel = mountPanel(routes)
  await panel.renderMain()
  const click = async (key) => {
    tabOf(panel.window, key).dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
    await panel.tick()
    await panel.tick()
  }
  await click('files')
  assert.equal(panelOf(panel.window, 'files')?.hidden, false, 'the files panel mounts on first visit')
  await click('overview')
  assert.equal(panelOf(panel.window, 'files')?.hidden, true, 'the files panel stays mounted, hidden')
  assert.equal(panelOf(panel.window, 'overview').hidden, false)
  // `hidden` 只是属性：`.yk-tabPanel` 自己的 display:flex 会盖掉浏览器默认样式，
  // 必须由面板的样式表显式写一条，否则访问过的页面会全部显示并堆叠。
  assert.equal(panel.window.getComputedStyle(panelOf(panel.window, 'files')).display, 'none', 'a hidden tab is actually not displayed')
  assert.equal(panel.window.getComputedStyle(panelOf(panel.window, 'overview')).display, 'flex')
  await panel.close()
}

async function caseConfirmFocus() {
  const panel = mountPanel(routes)
  await panel.renderMain()
  const click = async (node) => {
    node.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
    await panel.tick()
    await panel.tick()
  }
  await click(tabOf(panel.window, 'chats'))
  const trigger = [...panel.window.document.querySelectorAll('.yk-wsHeader button')]
    .find((node) => node.textContent.includes('cDeleteWorkspace'))
  assert.ok(trigger !== undefined, 'the workspace delete button rendered')
  await click(trigger)
  const dialog = panel.window.document.querySelector('[role="alertdialog"]')
  assert.ok(dialog !== null, 'the confirmation opened')
  assert.equal(dialog.getAttribute('aria-modal'), 'true')
  const focused = panel.window.document.activeElement
  assert.equal(focused?.textContent, 'cancel', 'focus lands on the cancel button, not the destructive one')
  const options = [...dialog.querySelectorAll('input[type="checkbox"]')]
  assert.ok(options.length >= 1, 'the file-output option is offered')
  assert.equal(options[0].checked, false, 'deleting the workspace folder is opt-in')
  await panel.close()
}

async function caseChatCounts() {
  // 一个父会话带一个子会话：子会话在列表里折在父会话下面，计数不该把它算进去。
  const state = {
    sessions: [
      { id: 'parent', title: 'P', cwd: '/workspace', workspaceId: 'w1', workspaceTitle: 'W', archived: false, live: true, running: false, parentSession: null, bytes: 100, updatedAt: Date.now() },
      { id: 'child', title: 'C', cwd: '/workspace', workspaceId: 'w1', workspaceTitle: 'W', archived: false, live: false, running: false, parentSession: 'parent', bytes: 20, updatedAt: Date.now() },
    ],
    workspaces: [{ id: 'w1', title: 'W', path: '/workspace' }],
    totals: { all: 1, active: 1, archived: 0, live: 1, running: 0, bytes: 100 },
  }
  const panel = mountPanel({ ...routes, '/chat-manager/api/state': { ok: true, state } })
  await panel.renderMain()
  tabOf(panel.window, 'chats').dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
  await panel.tick()
  await panel.tick()
  const text = panel.window.document.body.textContent
  // 行里的元信息以前读一个后端不提供的字段，每行显示「undefined 条事件」。
  assert.equal(/undefined/.test(text), false, 'no meta field renders as undefined')
  const chats = panelOf(panel.window, 'chats')
  // 夹具里没有 locale 服务，`t()` 返回键名：一位数走 `cTotalOne`，多位走 `cTotal`。
  assert.equal(chats.querySelector('.yk-foot').textContent, 'cTotalOne', 'the footer counts the top-level chat')
  assert.equal(chats.querySelector('.yk-wsCount').textContent, '1', 'the workspace header counts it once')
  assert.equal(chats.querySelectorAll('.yk-item').length, 1, 'the subagent chat stays folded under its parent')
  await panel.close()
}

async function caseChatPreview() {
  // 悬停会话行 → 240 ms 后拉预览 → 卡片带着标题、轮数与两条对话出现；
  // 移开、或切走标签页，卡片必须收起来（它挂在 body 上，不受标签页 hidden 约束）。
  const state = {
    sessions: [
      { id: 's1', title: '综合聊天讨论', cwd: '/workspace', workspaceId: 'w1', workspaceTitle: 'W', archived: false, live: true, running: false, parentSession: null, bytes: 100, updatedAt: 1 },
    ],
    workspaces: [{ id: 'w1', title: 'W', path: '/workspace' }],
    totals: { all: 1, active: 1, archived: 0, live: 1, running: 0, bytes: 100 },
  }
  const preview = {
    ok: true,
    preview: { id: 's1', live: true, turns: 2, messages: [{ role: 'user', text: '你好' }, { role: 'assistant', text: '你好，有什么可以帮你的吗？' }] },
  }
  const panel = mountPanel({
    ...routes,
    '/chat-manager/api/state': { ok: true, state },
    '/chat-manager/api/preview': preview,
  })
  await panel.renderMain()
  const click = async (node) => {
    node.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
    await panel.tick()
    await panel.tick()
  }
  await click(tabOf(panel.window, 'chats'))
  const row = panelOf(panel.window, 'chats').querySelector('.yk-item')
  assert.ok(row !== null, 'the chat row rendered')

  const hover = () => row.dispatchEvent(new panel.window.MouseEvent('mouseover', { bubbles: true, relatedTarget: panel.window.document.body }))
  const leave = () => row.dispatchEvent(new panel.window.MouseEvent('mouseout', { bubbles: true, relatedTarget: panel.window.document.body }))

  hover()
  assert.equal(panel.window.document.querySelector('.yk-chatPreview')?.textContent ?? null, null, 'nothing opens before the dwell time')
  await new Promise((resolve) => setTimeout(resolve, 320))
  await panel.tick()
  await panel.tick()

  const card = panel.window.document.querySelector('.yk-chatPreview')
  assert.ok(card !== null, 'the card appears after the dwell time')
  assert.equal(card.querySelector('.yk-chatPreviewTitle').textContent, '综合聊天讨论')
  assert.equal(card.querySelector('.yk-chatPreviewMeta').textContent, 'cPreviewTurns', 'the turn count is shown through a locale key')
  assert.deepEqual([...card.querySelectorAll('.yk-chatPreviewText')].map((node) => node.textContent), ['你好', '你好，有什么可以帮你的吗？'])
  assert.equal(card.getAttribute('role'), 'tooltip')

  leave()
  await panel.tick()
  assert.equal(panel.window.document.querySelector('.yk-chatPreview')?.textContent ?? null, null, 'leaving the row closes the card')

  // 卡片开着时切走标签页：卡片跟着收，不能停在一个隐藏的页面上。
  hover()
  await new Promise((resolve) => setTimeout(resolve, 320))
  await panel.tick()
  assert.ok(panel.window.document.querySelector('.yk-chatPreview') !== null)
  await click(tabOf(panel.window, 'overview'))
  assert.equal(panel.window.document.querySelector('.yk-chatPreview')?.textContent ?? null, null, 'switching tabs closes the card')
  await panel.close()
}

async function caseChatPreviewTap() {
  // 触屏没有悬停：点行的空白处打开预览，再点一下必须收起。手机上每次点击前还会补
  // 一次 mouseover（React 的 onMouseEnter 走的就是它），悬停计时不能把刚关掉的卡片
  // 又打开；行内按钮只做自己的事，不顺手切换预览。
  const state = {
    sessions: [{ id: 's1', title: '综合聊天讨论', cwd: '/workspace', workspaceId: 'w1', workspaceTitle: 'W', archived: false, live: true, running: false, parentSession: null, bytes: 100, updatedAt: 1 }],
    workspaces: [{ id: 'w1', title: 'W', path: '/workspace' }],
    totals: { all: 1, active: 1, archived: 0, live: 1, running: 0, bytes: 100 },
  }
  const panel = mountPanel({
    ...routes,
    '/chat-manager/api/state': { ok: true, state },
    '/chat-manager/api/preview': { ok: true, preview: { id: 's1', live: true, turns: 1, messages: [{ role: 'user', text: '你好' }] } },
  })
  await panel.renderMain()
  const click = async (node) => {
    node.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
    await panel.tick()
    await panel.tick()
  }
  const card = () => panel.window.document.querySelector('.yk-chatPreview')?.textContent ?? null
  await click(tabOf(panel.window, 'chats'))
  const row = panelOf(panel.window, 'chats').querySelector('.yk-item')
  assert.ok(row !== null, 'the chat row rendered')

  await click(row)
  assert.ok(card() !== null, 'tapping the row opens the preview')

  // 行内的删除按钮有自己的一步确认，点它时卡片保持原样。
  const trash = row.querySelector('.yk-itemActions button[aria-label="cDelete"]')
  assert.ok(trash !== null, 'the row has its own delete button')
  await click(trash)
  assert.ok(card() !== null, 'a row action leaves the preview alone')
  const cancel = [...panel.window.document.querySelectorAll('.yk-itemActionsConfirm button')]
    .find((node) => node.textContent === 'cancel')
  assert.ok(cancel !== undefined, 'the confirmation offers a cancel button')
  await click(cancel)

  // 第二下点击收起卡片，且 240 ms 的悬停计时不会把它重新打开。
  const second = panelOf(panel.window, 'chats').querySelector('.yk-item')
  second.dispatchEvent(new panel.window.MouseEvent('mouseover', { bubbles: true, relatedTarget: panel.window.document.body }))
  await click(second)
  assert.equal(card(), null, 'a second tap on the same row closes the preview')
  await new Promise((resolve) => setTimeout(resolve, 320))
  await panel.tick()
  assert.equal(card(), null, 'the hover timer does not reopen it')
  await panel.close()
}

async function caseChatPreviewGone() {
  // 卡片挂在 body 上，行的存在与否只能自己盯：行被删除、或被隐藏的祖先带走时，
  // 卡片必须立刻收起来，不能等用户滚动才想起来。
  const state = {
    sessions: [{ id: 's1', title: '综合聊天讨论', cwd: '/workspace', workspaceId: 'w1', workspaceTitle: 'W', archived: false, live: true, running: false, parentSession: null, bytes: 100, updatedAt: 1 }],
    workspaces: [{ id: 'w1', title: 'W', path: '/workspace' }],
    totals: { all: 1, active: 1, archived: 0, live: 1, running: 0, bytes: 100 },
  }
  const empty = { sessions: [], workspaces: [{ id: 'w1', title: 'W', path: '/workspace' }], totals: { all: 0, active: 0, archived: 0, live: 0, running: 0, bytes: 0 } }
  const panel = mountPanel({
    ...routes,
    '/chat-manager/api/state': { ok: true, state },
    '/chat-manager/api/preview': { ok: true, preview: { id: 's1', live: true, turns: 1, messages: [{ role: 'user', text: '你好' }] } },
    '/chat-manager/api/delete': { ok: true, state: empty, ids: ['s1'], deleted: 1, filesDeleted: 0, failed: [], notes: [] },
  })
  await panel.renderMain()
  const click = async (node) => {
    node.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
    await panel.tick()
    await panel.tick()
  }
  const card = () => panel.window.document.querySelector('.yk-chatPreview')?.textContent ?? null
  await click(tabOf(panel.window, 'chats'))
  const rowOf = () => panelOf(panel.window, 'chats').querySelector('.yk-item')
  // 用悬停打开：这条用例验的是"行消失之后卡片怎么办"，与点击开关无关。
  const open = async () => {
    rowOf().dispatchEvent(new panel.window.MouseEvent('mouseover', { bubbles: true, relatedTarget: panel.window.document.body }))
    await new Promise((resolve) => setTimeout(resolve, 320))
    await panel.tick()
    await panel.tick()
  }

  // 面板被宿主藏起来（行还在文档里，尺寸变成 0）：相交报告一响，卡片就收。
  await open()
  assert.ok(card() !== null, 'the preview opened')
  panel.reportIntersection(false)
  await panel.tick()
  await panel.tick()
  assert.equal(card(), null, 'a hidden panel closes the card')

  // 删除这一行：行从文档里消失，卡片跟着走。
  await open()
  assert.ok(card() !== null, 'the preview opened again')
  await click(rowOf().querySelector('.yk-itemActions button[aria-label="cDelete"]'))
  const confirm = [...panel.window.document.querySelectorAll('.yk-itemActionsConfirm button')].find((node) => node.className.includes('yk-dangerText'))
  assert.ok(confirm !== undefined, 'the row asks for confirmation first')
  await click(confirm)
  const gone = await panel.waitFor(() => card() === null)
  assert.equal(gone, true, 'deleting the row closes the card')
  assert.equal(panelOf(panel.window, 'chats').querySelectorAll('.yk-item').length, 0, 'the row is gone')
  await panel.close()
}

async function caseChatPreviewBelow() {
  // 卡片贴在行下方；下方放不下就翻到上方。无论如何都不能盖住被悬停的那一行，
  // 否则看不到自己正在预览哪一条。
  const state = {
    sessions: [{ id: 's1', title: 'S', cwd: '/workspace', workspaceId: 'w1', workspaceTitle: 'W', archived: false, live: true, running: false, parentSession: null, bytes: 1, updatedAt: 1 }],
    workspaces: [{ id: 'w1', title: 'W', path: '/workspace' }],
    totals: { all: 1, active: 1, archived: 0, live: 1, running: 0, bytes: 1 },
  }
  const panel = mountPanel({
    ...routes,
    '/chat-manager/api/state': { ok: true, state },
    '/chat-manager/api/preview': { ok: true, preview: { id: 's1', live: true, turns: 1, messages: [{ role: 'user', text: 'x' }] } },
  })
  Object.defineProperty(panel.window, 'innerWidth', { value: 1200, configurable: true })
  Object.defineProperty(panel.window, 'innerHeight', { value: 800, configurable: true })
  await panel.renderMain()
  const click = async (node) => {
    node.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
    await panel.tick()
    await panel.tick()
  }
  await click(tabOf(panel.window, 'chats'))
  const row = panelOf(panel.window, 'chats').querySelector('.yk-item')
  assert.ok(row !== null, 'the chat row rendered')

  const showAt = (rect) => {
    row.getBoundingClientRect = () => ({ ...rect, width: rect.right - rect.left, height: rect.bottom - rect.top })
    row.dispatchEvent(new panel.window.MouseEvent('mouseover', { bubbles: true, relatedTarget: panel.window.document.body }))
  }
  const box = async () => {
    await new Promise((resolve) => setTimeout(resolve, 320))
    await panel.tick()
    const card = panel.window.document.querySelector('.yk-chatPreview')
    assert.ok(card !== null, 'the card appeared')
    return { left: parseFloat(card.style.left), top: parseFloat(card.style.top), maxHeight: parseFloat(card.style.maxHeight) }
  }
  const leave = () => row.dispatchEvent(new panel.window.MouseEvent('mouseout', { bubbles: true, relatedTarget: panel.window.document.body }))

  // 行在面板上方：卡片在它下面展开，左边缘与行对齐。
  showAt({ left: 16, right: 296, top: 120, bottom: 156 })
  const belowCard = await box()
  assert.ok(belowCard.top >= 156, 'the card opens below the row')
  assert.equal(belowCard.left, 16, 'and stays aligned with the row instead of floating away')
  leave()
  await panel.tick()

  // 行贴近窗口底部：下方只剩几十像素，卡片翻到上方且整块留在视口里。
  showAt({ left: 16, right: 296, top: 700, bottom: 736 })
  const aboveCard = await box()
  assert.ok(aboveCard.top + aboveCard.maxHeight <= 700, 'a row near the bottom opens the card above it')
  assert.ok(aboveCard.top >= 8, 'and the card stays inside the viewport')
  leave()
  await panel.close()
}

async function caseFilesMarkdown() {
  // 文件预览把 markdown 交给宿主的 MarkdownText。宿主渲染代码块时要读
  // `labels.code.copyLabel`，漏传 labels 会抛 TypeError（reading 'code' of
  // undefined），整个文件页白屏——含代码块的文档一打开就中招。
  const entries = [{ name: 'notes.md', path: 'notes.md', type: 'file', size: 20 }]
  const panel = mountPanel({
    ...routes,
    '/files/api/list': { ok: true, path: '', truncated: false, entries },
    '/files/api/preview': { ok: true, kind: 'text', text: '# T\n\n```bash\necho hi\n```\n', truncated: false },
  })
  await panel.renderMain()
  const click = async (node) => {
    node.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
    await panel.tick()
    await panel.tick()
  }
  await click(tabOf(panel.window, 'files'))
  // 列表与预览都是异步请求；并行跑测试文件时两个 tick 不一定够，按结果等。
  const waitFor = async (read) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const found = read()
      if (found !== undefined && found !== null) return found
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return null
  }
  const title = await waitFor(() => [...panelOf(panel.window, 'files').querySelectorAll('.yk-itemTitle')]
    .find((node) => node.textContent === 'notes.md'))
  assert.ok(title !== null, 'the markdown file is listed')
  await click(title)
  const code = await waitFor(() => panelOf(panel.window, 'files').querySelector('.yk-previewDoc [data-markdown-code]'))
  assert.ok(code !== null, 'a markdown file with a fenced block renders through the host viewer')
  assert.equal(code.getAttribute('data-markdown-code'), 'copy', 'the code block receives its copy label')
  await panel.close()
}

async function caseFileLineLimit() {
  const text = Array.from({ length: 3100 }, (_, i) => 'line ' + (i + 1)).join('\n')
  const entries = [{ name: 'long.txt', path: 'long.txt', type: 'file', size: text.length }]
  const panel = mountPanel({
    ...routes,
    '/files/api/list': { ok: true, path: '', entries },
    '/files/api/preview': { ok: true, kind: 'text', text, truncated: false },
  }, { seed: window => window.localStorage.setItem('yukari-dsh-plugin:tab', 'files') })
  let copied
  const old = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async value => { copied = value } } })
  try {
    await panel.renderMain()
    const find = selector => panelOf(panel.window, 'files')?.querySelector(selector)
    assert.ok(await panel.waitFor(() => find('button.yk-itemTitle')?.textContent === 'long.txt'))
    find('button.yk-itemTitle').click()
    assert.ok(await panel.waitFor(() => find('.yk-previewNote')?.textContent === 'fLineCap', { timeout: 8000 }))
    const lines = panelOf(panel.window, 'files').querySelectorAll('.yk-previewLineText')
    assert.equal(lines.length, 3000)
    assert.equal(lines[2999].textContent, 'line 3000')
    find('[aria-label="fCopyAll"]').click()
    assert.equal(copied, text)
  } finally {
    if (old) Object.defineProperty(navigator, 'clipboard', old)
    else delete navigator.clipboard
    await panel.close()
  }
}

async function caseRulesSave() {
  let finish
  let sent
  const panel = mountPanel({
    ...routes,
    '/rules/api/config': { ok: true, settings: {}, workspaces: [] },
    '/rules/api/doc': (_, init) => {
      if (init?.method !== 'POST') return { ok: true, doc: { path: '/global', text: '', exists: true, revision: 'r1' } }
      sent = JSON.parse(init.body)
      return new Promise(resolve => { finish = () => resolve({ ok: true, doc: { path: '/global', text: sent.text, exists: true, revision: 'r2' } }) })
    },
  })
  try {
    await panel.renderMain()
    tabOf(panel.window, 'rules').click()
    const tab = () => panelOf(panel.window, 'rules')
    const findEditor = () => tab()?.querySelector('textarea')
    assert.ok(await panel.waitFor(findEditor))
    const editor = tab().querySelector('textarea')
    const type = value => {
      Object.getOwnPropertyDescriptor(panel.window.HTMLTextAreaElement.prototype, 'value').set.call(editor, value)
      editor.dispatchEvent(new panel.window.Event('input', { bubbles: true }))
    }
    const save = () => [...tab().querySelectorAll('button')].find(b => b.textContent === 'save')
    type('A')
    assert.ok(await panel.waitFor(() => save() && !save().disabled))
    save().click()
    assert.ok(await panel.waitFor(() => finish))
    assert.deepEqual(sent, { scope: 'global', text: 'A', revision: 'r1' })
    type('B')
    finish()
    assert.ok(await panel.waitFor(() => save() && !save().disabled))
    assert.equal(editor.value, 'B')
    assert.equal(tab().textContent.includes('kSavedNext'), false)
    save().click()
    assert.ok(await panel.waitFor(() => sent.revision === 'r2'))
    assert.equal(sent.text, 'B')
    finish()
    assert.ok(await panel.waitFor(() => tab().textContent.includes('kSavedNext')))
  } finally {
    await panel.close()
  }
}

async function caseDisabledAnchor() {
  const probe = { ok: true, sessionId: 'session-ab1234567890', hasHead: true, hasInject: true, hasAnchor: false }
  const panel = mountPanel({
    ...routes,
    '/rules/api/config': { ok: true, settings: { tailAnchor: false }, workspaces: [] },
    '/rules/api/doc': { ok: true, doc: { text: '', exists: true } },
    '/rules/api/probe': { ok: true, probe },
    '/purge/api/config': { ok: true, settings: { anchor: false }, prompt: '', defaultPrompt: '', presetRegistered: true },
    '/purge/api/probe': { ok: true, probe },
  })
  try {
    await panel.renderMain()
    for (const [name, label] of [['rules', 'kProbe'], ['purge', 'gProbe']]) {
      tabOf(panel.window, name).click()
      const tab = () => panelOf(panel.window, name)
      const trigger = () => [...tab().querySelectorAll('button')].find(button => button.textContent === label && !button.disabled)
      assert.ok(await panel.waitFor(() => tab() && trigger()), name)
      const status = trigger().nextElementSibling
      assert.equal(status?.getAttribute('role'), 'status')
      trigger().click()
      assert.ok(await panel.waitFor(() => status.textContent.includes('kProbeOk · probeAnchorOff')), name)
      assert.equal(status.textContent.includes('ab1234567890'), true)
      assert.equal(tab().textContent.includes('probeAnchorMissing'), false)
    }
  } finally {
    await panel.close()
  }
}

async function caseProbeNote() {
  // 自检接口的答案是一层信封里的 `probe`：`ok: false` 在里面表示"没有可自检的
  // 会话"，是查询成功的答案。接口要是把 `ok: false` 当信封直接发出来，面板会把
  // 它当 HTTP 错误，只显示一句「HTTP 200」。
  const routesWithProbe = {
    ...routes,
    '/purge/api/config': {
      ok: true,
      presetRegistered: true,
      isCustom: false,
      prompt: 'PROMPT',
      defaultPrompt: 'PROMPT',
      settings: { anchor: true, refusalRetry: true, stripHostLimits: true },
      stats: { assembled: 0, injected: 0, stripped: 0, scrubbed: 0, tools: 0, retried: 0, skipped: 0, sessions: 0, lastAt: null, recent: [] },
    },
    '/purge/api/probe': { ok: true, probe: { ok: false, reason: 'not-live', sessionId: 'nope' } },
  }
  const panel = mountPanel(routesWithProbe)
  await panel.renderMain()
  const click = async (node) => {
    node.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
    await panel.tick()
    await panel.tick()
  }
  await click(tabOf(panel.window, 'purge'))
  const trigger = [...panel.window.document.querySelectorAll('button')].find((node) => node.textContent === 'gProbe')
  assert.ok(trigger !== undefined, 'the self-check button rendered')
  await click(trigger)
  const text = panelOf(panel.window, 'purge').textContent
  assert.ok(trigger.nextElementSibling?.textContent.includes('gProbeFail'), 'the self-check answer is beside the button')
  assert.equal(text.includes('HTTP 200'), false, 'a self-check answer is not reported as an HTTP error')
  await panel.close()
}

async function caseRestartWatch() {
  // 更新后第一次探测仍可能由旧进程回答。只有启动标识变化才能刷新，否则页面
  // 会在真正的重启之前退回旧界面，看起来就像「重启按钮没反应」。
  let bootId = 'boot-old'
  let hangNext = false
  let aborted = 0
  const overview = async (_url, init) => {
    if (hangNext) {
      hangNext = false
      await new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => {
          aborted += 1
          reject(new Error('aborted'))
        }, { once: true })
      })
    }
    return { ok: true, overview: { version: '1.0.0', pid: 1, bootId, components } }
  }
  const panel = mountPanel({
    ...routes,
    '/yukari/api/overview': overview,
    '/yukari/api/update': (_url, init) => init?.method === 'POST'
      ? { ok: true, updated: true, installed: '1.0.1', restarted: false, update: { installed: '1.0.1', pendingRestart: true } }
      : { ok: true, update: { latest: '1.0.1', available: true, updatable: true, pendingRestart: false } },
    '/dshctl/api/restart': { ok: true, scheduled: true, strategy: 'execve' },
  })
  await panel.renderMain()
  const click = async (node) => {
    node.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
    await panel.tick()
    await panel.tick()
  }
  const button = (text) => [...panel.window.document.querySelectorAll('button')].find((node) => node.textContent === text)
  await click(button('upCheck'))
  await click(button('upNow'))
  hangNext = true
  await click(button('upRestart'))
  assert.equal(panel.window.document.querySelector('.yk-overlayTitle')?.textContent, 'rRestarting')
  await new Promise((resolve) => setTimeout(resolve, 3200))
  assert.equal(panel.window.document.querySelector('.yk-overlayTitle')?.textContent, 'rRestarting', 'the old boot answering 200 is not a completed restart')
  bootId = 'boot-new'
  assert.equal(await panel.waitFor(() => panel.window.document.querySelector('.yk-overlayTitle')?.textContent === 'rBack', { timeout: 8000 }), true, 'a hung probe is aborted and the next boot is still observed')
  assert.equal(aborted, 1, 'the pending overview request has a five-second budget')
  await panel.close()
}

async function caseRestartResume() {
  // 更新插件会换掉 client.js，客户端模块随之重载、面板重建。"正在重启"必须活过
  // 这次重建：重载之后直接回到等待界面，看到新进程就刷新，不需要再点任何按钮。
  let bootId = 'boot-old'
  // 核对要发一次真实的请求。这里把它按在一个可控的 promise 上：不按的话，核对
  // 可能在 renderMain 返回之前就结束，而 React 提交到 DOM 的层数又不固定，断言
  // 就变成在赌调度顺序——CI 上正是这样红的。
  let releaseOverview = () => {}
  const gate = new Promise((resolve) => { releaseOverview = resolve })
  const panel = mountPanel(
    {
      ...routes,
      '/yukari/api/overview': async () => {
        await gate
        return { ok: true, overview: { version: '1.0.0', pid: 1, bootId, components } }
      },
    },
    {
      seed: (window) => window.localStorage.setItem('yukari-dsh-plugin:restarting', JSON.stringify({ at: Date.now(), bootId: 'boot-old' })),
    },
  )
  const title = () => panel.window.document.querySelector('.yk-overlayTitle')?.textContent ?? null
  await panel.renderMain()
  // 等待界面要等核对本身走完一轮：意图先跟当前进程的启动标识对上，才会接过去。
  assert.equal(title(), null, 'the wait is not shown before the intent is verified')
  releaseOverview()
  assert.ok(await panel.waitFor(() => title() === 'rRestarting'), 'the reloaded panel resumes waiting instead of showing the tabs')
  await new Promise((resolve) => setTimeout(resolve, 3200))
  assert.equal(title(), 'rRestarting', 'the same boot is not a restart')
  bootId = 'boot-new'
  await new Promise((resolve) => setTimeout(resolve, 1100))
  assert.equal(title(), 'rBack', 'a new boot finishes the wait by itself')
  assert.equal(panel.window.localStorage.getItem('yukari-dsh-plugin:restarting'), null, 'the intent is cleared once it completes')
  await panel.close()
}

async function caseInlineChecks() {
  const github = { configured: true, account: { login: 'tester', tokenType: 'fine-grained', expiresAt: '2030-01-01' }, git: { managed: false } }
  const browser = { status: 'ready', version: '1', launch: { ok: true } }
  const runtime = { runtime: { version: '0.3.0-rc.1' }, update: { available: false } }
  let nextVerify
  let launchOk = true
  const panel = mountPanel({
    ...routes,
    '/github/api/state': { ok: true, state: github },
    '/github/api/verify': () => new Promise(resolve => { nextVerify = resolve }),
    '/github/api/clear': { ok: false, __status: 403, error: 'clear denied' },
    '/dshctl/api/state': { ok: true, state: runtime },
    '/dshctl/api/check': { ok: true, state: runtime },
    '/browser/api/state': { ok: true, state: browser },
    '/browser/api/install/retry': () => ({ ok: true, state: { ...browser, launch: { ok: launchOk } } }),
  })
  const button = (key, label) => [...(panelOf(panel.window, key)?.querySelectorAll('button') ?? [])].find(b => b.textContent === label)
  try {
    await panel.renderMain()
    tabOf(panel.window, 'github').click()
    assert.ok(await panel.waitFor(() => button('github', 'ghVerify')))
    const verify = button('github', 'ghVerify')
    const status = verify.nextElementSibling
    const body = verify.closest('.yk-body')
    const rows = body.childElementCount
    assert.equal(status?.getAttribute('role'), 'status')
    for (const success of [true, false]) {
      nextVerify = null
      verify.click()
      assert.ok(await panel.waitFor(() => nextVerify && status.getAttribute('aria-busy') === 'true'))
      assert.equal(status.textContent, '', 'retry clears old feedback immediately')
      assert.equal(verify.textContent, 'ghVerify')
      nextVerify(success ? { ok: true, state: github } : { ok: false, __status: 403, error: 'access denied' })
      assert.ok(await panel.waitFor(() => !verify.disabled && status.textContent === (success ? 'ghVerified' : 'access denied')))
      assert.equal(status.classList.contains('yk-flashNote-error'), !success)
      assert.equal(body.childElementCount, rows, 'feedback never adds a page-level row')
      assert.equal(verify.nextElementSibling === status, true, 'the same slot handles pending, success and failure')
    }
    button('github', 'ghClear').click()
    assert.ok(await panel.waitFor(() => button('github', 'ghClearConfirm')))
    button('github', 'ghClearConfirm').click()
    assert.ok(await panel.waitFor(() => button('github', 'ghClear')?.parentElement.textContent.includes('clear denied')))
    assert.equal(status.textContent, '', 'a failed clear is local to the clear action')

    tabOf(panel.window, 'runtime').click()
    assert.ok(await panel.waitFor(() => button('runtime', 'rCheck')))
    const update = button('runtime', 'rCheck')
    update.click()
    assert.ok(await panel.waitFor(() => update.textContent.includes('rLatestShort')))
    assert.equal(update.getAttribute('aria-label'), 'rCheck', 'status text does not remove the accessible button name')

    tabOf(panel.window, 'browser').click()
    assert.ok(await panel.waitFor(() => button('browser', 'bVerify')))
    const check = button('browser', 'bVerify')
    check.click()
    assert.ok(await panel.waitFor(() => check.nextElementSibling?.textContent === 'bChecked'))
    launchOk = false
    check.click()
    assert.ok(await panel.waitFor(() => check.nextElementSibling?.textContent === 'bLaunchFail'))
    assert.equal(check.nextElementSibling.classList.contains('yk-flashNote-error'), true)
    assert.equal(panelOf(panel.window, 'browser').textContent.includes('bChecked'), false)
  } finally {
    await panel.close()
  }
}

async function caseGithubSigning() {
  // 提交签名是 Host 侧的能力，但按钮、状态与公钥都在面板上；这里确认它们真的接
  // 到了对应的接口，而不是只渲染了一张空卡片。
  const off = {
    configured: true,
    host: 'github.com',
    account: { login: 'octocat', name: '', avatarUrl: '', htmlUrl: '', tokenType: 'fine-grained', scopes: [], expiresAt: null, expired: false, verifiedAt: null },
    git: {
      available: true,
      version: '2.39.5',
      helperInstalled: true,
      includePath: '/home/u/gitconfig',
      tokenFile: '/home/u/token',
      signingEnabled: false,
      identity: { name: 'Tester', email: 'tester@example.com' },
      error: null,
    },
    signing: { enabled: false, keyFile: '/home/u/signing-key', publicKey: null, fingerprint: null, registered: false, registeredAt: null, error: null },
    updatedAt: null,
  }
  const on = {
    ...off,
    git: { ...off.git, signingEnabled: true },
    signing: {
      enabled: true,
      keyFile: '/home/u/signing-key',
      publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample yukari-dsh-plugin',
      fingerprint: 'SHA256:examplefingerprint',
      registered: true,
      registeredAt: '2026-01-01T00:00:00.000Z',
      error: null,
    },
  }
  // 令牌缺 `admin:ssh_signing_key` 时自动登记会被拒：密钥已经在本地，面板必须给出
  // 公钥与手动添加的入口，而不是一句失败。
  const rejected = {
    ...on,
    signing: { ...on.signing, registered: false, registeredAt: null, error: '令牌无访问权限（GitHub 403）' },
  }
  const manual = {
    ...on,
    signing: { ...on.signing, registered: true, manual: true, registeredAt: '2026-01-02T00:00:00.000Z', error: null },
  }
  const posts = []
  let nextState = on
  const panel = mountPanel({
    ...routes,
    '/github/api/state': { ok: true, state: off },
    '/github/api/enable-signing': () => { posts.push('enable'); return { ok: true, state: nextState } },
    '/github/api/disable-signing': () => { posts.push('disable'); return { ok: true, state: off } },
    '/github/api/signing-manual': () => { posts.push('manual'); return { ok: true, state: manual } },
  })
  await panel.renderMain()
  const click = async (node) => {
    node.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
    await panel.tick()
    await panel.tick()
  }
  await click(tabOf(panel.window, 'github'))
  const github = panelOf(panel.window, 'github')
  const button = (text) => [...github.querySelectorAll('button')].find((node) => node.textContent === text)

  assert.ok(github.textContent.includes('ghSign'), 'the signing card rendered')
  assert.ok(button('ghSignEnable') !== undefined, 'signing starts off')
  await click(button('ghSignEnable'))
  assert.ok(await panel.waitFor(() => github.textContent.includes('ghSignRegisteredYes')), 'the registration is shown')
  assert.equal(github.textContent.includes('ghSignEnable'), false, 'the enable button gives way to the key')
  assert.equal(button('ghSignDisable').closest('.yk-card').textContent.includes('ghSignReady'), true, 'confirmation stays with the signing controls')
  assert.equal(github.querySelector('textarea')?.value ?? null, null, 'a registered key needs no manual step')
  assert.ok(github.textContent.includes('SHA256:examplefingerprint'), 'the fingerprint is shown')
  assert.ok(github.textContent.includes('Tester <tester@example.com>'), 'the global identity is shown next to the key')

  await click(button('ghSignDisable'))
  assert.ok(github.textContent.includes('ghSignDisableTitle'), 'disabling asks first')
  await click(button('ghSignDisableConfirm'))
  assert.ok(await panel.waitFor(() => button('ghSignEnable') !== undefined), 'signing is off again')
  assert.deepEqual(posts, ['enable', 'disable'], 'each button hits its own endpoint')

  nextState = rejected
  await click(button('ghSignEnable'))
  assert.ok(await panel.waitFor(() => github.textContent.includes('ghSignRegisteredNo')), 'a refused registration is visible')
  assert.ok(github.textContent.includes('令牌无访问权限（GitHub 403）'), 'the reason is shown')
  assert.equal(github.querySelector('textarea')?.value, on.signing.publicKey, 'the public key is offered for a manual upload')
  assert.ok(github.textContent.includes('ghSignRetry'), 'the registration can be retried')

  // 公钥已经手动加到账号上：点「已添加」后状态变成手动登记，不再要求重新登记。
  await click(button('ghSignAdded'))
  assert.ok(await panel.waitFor(() => github.textContent.includes('ghSignRegisteredManual')), 'the manual registration is recorded')
  assert.equal(github.querySelector('textarea') !== null, false, 'the manual block closes')
  assert.equal(button('ghSignAdded'), undefined, 'the confirmation is not offered again')
  assert.deepEqual(posts, ['enable', 'disable', 'enable', 'manual'], 'the confirmation hits its own endpoint')
  await panel.close()
}

async function caseUpdateApplies() {
  // HMR 已经运行新版时，更新到此完成；不能再给出一次多余的重启操作。
  const posts = []
  const panel = mountPanel({
    ...routes,
    '/yukari/api/overview': () => ({ ok: true, overview: { version: '1.0.0', pid: 1, bootId: 'boot-old', components } }),
    '/yukari/api/update': (_url, init) => {
      if (init?.method !== 'POST') return { ok: true, update: { latest: '1.0.1', available: true, updatable: true, pendingRestart: false } }
      posts.push(JSON.parse(init.body))
      return { ok: true, updated: true, installed: '1.0.1', restarted: false, update: { installed: '1.0.1', available: false, pendingRestart: false } }
    },
  })
  await panel.renderMain()
  const click = async (node) => {
    node.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
    await panel.tick()
    await panel.tick()
  }
  const button = (text) => [...panel.window.document.querySelectorAll('button')].find((node) => node.textContent === text)
  await click(button('upCheck'))
  await click(button('upNow'))
  assert.deepEqual(posts, [{ restart: true }], '仍允许 Host 在必须重启时完成同一次操作')
  assert.equal(panel.window.document.querySelector('.yk-updateText')?.textContent, 'upDone', '更新结果显示为已经生效')
  assert.equal(button('upRestart') !== undefined, false, '热更新完成后不再提供重启按钮')
  assert.equal(panel.window.document.querySelector('.yk-overlayTitle')?.textContent ?? null, null, '热更新不进入进程重启等待')
  assert.equal(panel.window.localStorage.getItem('yukari-dsh-plugin:restarting'), null, '热更新不写入重启意图')
  await panel.close()
}

async function caseUpdateUnknownVersion() {
  // Windows 上 Node 取不到 raw.githubusercontent.com 时只剩 commit 可信。界面必须说
  // 「(6ef03e4)」而不是「v0.7.8」——后者会让人以为要更新到当前版本。
  const panel = mountPanel(routes)
  await panel.renderMain()
  assert.equal(
    panel.exports.updateTargetLabel({ latest: '0.7.8', latestKnown: false, latestCommit: '6ef03e4' }),
    '(6ef03e4)',
    'an unknown target version is never shown as the current one',
  )
  assert.equal(
    panel.exports.updateTargetLabel({ latest: '0.8.0', latestKnown: true, latestCommit: '6ef03e4' }),
    'v0.8.0 (6ef03e4)',
    'a known version still names the version',
  )
  assert.equal(panel.exports.updateTargetLabel({ latest: '0.8.0', latestKnown: false }), '', 'no version and no commit shows nothing')
  await panel.close()
}

async function caseUpdateRestarts() {
  // 点一次「更新」就该走完：装上、重启、页面自己回来，不再出现「装好了，请再点重启」。
  const posts = []
  const panel = mountPanel({
    ...routes,
    '/yukari/api/overview': () => ({ ok: true, overview: { version: '1.0.0', pid: 1, bootId: 'boot-old', components } }),
    '/yukari/api/update': (_url, init) => {
      if (init?.method !== 'POST') return { ok: true, update: { latest: '1.0.1', available: true, updatable: true, pendingRestart: false } }
      posts.push(JSON.parse(init.body))
      return { ok: true, updated: true, installed: '1.0.1', restarted: true, update: { installed: '1.0.1', available: false, pendingRestart: true } }
    },
  })
  await panel.renderMain()
  const click = async (node) => {
    node.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
    await panel.tick()
    await panel.tick()
  }
  const button = (text) => [...panel.window.document.querySelectorAll('button')].find((node) => node.textContent === text)
  await click(button('upCheck'))
  await click(button('upNow'))
  assert.deepEqual(posts, [{ restart: true }], 'the update asks the host to restart in the same request')
  assert.equal(panel.window.document.querySelector('.yk-overlayTitle')?.textContent, 'rRestarting', 'the update goes straight to the restart wait')
  const saved = JSON.parse(panel.window.localStorage.getItem('yukari-dsh-plugin:restarting') ?? 'null')
  assert.equal(saved?.bootId, 'boot-old', 'the intent is stored so a reload can resume it')
  await panel.close()
}

async function caseUpdateWindows() {
  const panel = mountPanel({
    ...routes,
    '/yukari/api/update': (_url, init) => init?.method === 'POST'
      ? { ok: true, updated: true, installed: '1.0.1', restarted: false, update: { installed: '1.0.1', pendingRestart: true, restartSupported: false } }
      : { ok: true, update: { latest: '1.0.1', available: true, updatable: true, pendingRestart: false } },
  })
  await panel.renderMain()
  const click = async (node) => {
    node.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
    await panel.tick()
    await panel.tick()
  }
  const button = (text) => [...panel.window.document.querySelectorAll('button')].find((node) => node.textContent === text)
  await click(button('upCheck'))
  await click(button('upNow'))
  assert.equal(panel.window.document.querySelector('.yk-updateText')?.textContent, 'upPendingManual', 'Windows asks for the client-owned restart')
  assert.equal(button('upRestart'), undefined, 'Windows never offers the process-exit restart action')
  assert.equal(panel.window.localStorage.getItem('yukari-dsh-plugin:restarting'), null)
  await panel.close()
}

async function caseUpdateError() {
  // 顶栏胶囊只能一行，失败原因会被省略号截断；完整原因必须在页面里另起一行显示，
  // 且与胶囊用的是同一个字符串（测试里 t() 返回键名，因此这里比较两者是否一致）。
  const panel = mountPanel({
    ...routes,
    '/yukari/api/update': (_url, init) => init?.method === 'POST'
      ? { ok: false, error: 'fatal: unable to access https://github.com/owner/repo.git' }
      : { ok: true, update: { latest: '1.0.1', available: true, updatable: true, pendingRestart: false } },
  })
  await panel.renderMain()
  const click = async (node) => {
    node.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
    await panel.tick()
    await panel.tick()
  }
  const button = (text) => [...panel.window.document.querySelectorAll('button')].find((node) => node.textContent === text)
  await click(button('upCheck'))
  await click(button('upNow'))
  assert.equal(await panel.waitFor(() => panel.window.document.querySelector('.yk-headNote') !== null), true, 'the full reason appears under the header')
  const note = panel.window.document.querySelector('.yk-headNote')
  const pill = panel.window.document.querySelector('.yk-updateText')
  assert.ok(pill !== null, 'the pill still reports the failure')
  assert.equal(note.textContent.trim(), pill.getAttribute('title'), 'the banner shows the same untruncated text the pill can only ellipsize')
  assert.equal(note.textContent.trim() === '', false, 'the banner is not empty')
  const dismiss = [...note.querySelectorAll('button')].find((node) => node.getAttribute('aria-label') === 'close')
  assert.ok(dismiss !== undefined, 'the banner can be dismissed')
  await click(dismiss)
  assert.equal(await panel.waitFor(() => panel.window.document.querySelector('.yk-headNote') === null), true, 'a dismissed banner stays gone')
  await panel.close()
}

async function caseUpdateManual() {
  // 非 GitHub 来源的副本没有远端版本可比：按来源说清楚去哪儿装新版，且不给出更新按钮。
  const mount = async (sourceKind) => {
    const panel = mountPanel({
      ...routes,
      '/yukari/api/update': () => ({ ok: true, update: { latest: '1.0.0', available: false, updatable: false, pendingRestart: false, sourceKind } }),
    })
    await panel.renderMain()
    const pill = panel.window.document.querySelector('.yk-updatePill')
    pill.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
    await panel.tick()
    await panel.tick()
    const result = {
      text: panel.window.document.querySelector('.yk-updateText')?.textContent ?? null,
      offersUpdate: [...panel.window.document.querySelectorAll('button')].some((node) => node.textContent === 'upNow'),
    }
    await panel.close()
    return result
  }
  assert.deepEqual(await mount('registry'), { text: 'upManualNpm', offersUpdate: false }, 'npm 副本到「插件」页更新')
  assert.deepEqual(await mount('tarball'), { text: 'upManualPackage', offersUpdate: false }, '安装包副本重新安装新版本')
  assert.deepEqual(await mount('path'), { text: 'upManual', offersUpdate: false }, '其它来源沿用原来的一句')
}

async function caseRestartAlreadyDone() {
  // 安装新版本会先重载客户端模块，整页刷新也可能发生在重启完成之后。这时落盘的
  // 意图属于一个已经不存在的进程：打开面板不该再显示一次「正在重启」，更不该
  // 再刷新一次——重启早就完成了。
  const panel = mountPanel(
    {
      ...routes,
      '/yukari/api/overview': () => ({ ok: true, overview: { version: '1.0.0', pid: 1, bootId: 'boot-new', components } }),
    },
    {
      seed: (window) => window.localStorage.setItem('yukari-dsh-plugin:restarting', JSON.stringify({ at: Date.now(), bootId: 'boot-old' })),
    },
  )
  await panel.renderMain()
  await panel.waitFor(() => panelOf(panel.window, 'overview') || panel.window.document.querySelector('.yk-overlayTitle'))
  assert.equal(panel.window.document.querySelector('.yk-overlayTitle')?.textContent ?? null, null, 'a finished restart does not show the wait again')
  assert.equal(panelOf(panel.window, 'overview')?.hidden, false, 'the panel is usable right away')
  assert.equal(panel.window.localStorage.getItem('yukari-dsh-plugin:restarting'), null, 'the stale intent is dropped')
  // 等待界面没有出现，轮询也就没启动：等过它认出新进程所需的时间，仍然没有界面跳动。
  await new Promise((resolve) => setTimeout(resolve, 3300))
  assert.equal(panel.window.document.querySelector('.yk-overlayTitle')?.textContent ?? null, null, 'the second reload never happens')
  assert.equal(panelOf(panel.window, 'overview')?.hidden, false, 'the panel stays on screen')
  await panel.close()
}

async function caseRuntimeRollback() {
  // 装上去的版本没成为当前运行的版本时，面板要说明并给出回到上一版的入口；
  // 否则用户只会看到一个既不是旧的也不是新的版本号。
  const posts = []
  const state = {
    runtime: { version: '0.2.2-rc.2', pid: 1, node: 'v24.22.2', channel: 'rc', uptimeSec: 60, uptime: '1m' },
    disk: { version: '0.2.2-rc.2', stale: false, error: null },
    update: { latest: '0.2.2-rc.3', checkedAt: '2026-11-14T00:00:00.000Z', available: true },
    restart: { mode: 'auto', strategy: 'execve', delayMs: 800 },
    lastUpdate: { from: '0.2.1-rc.5', to: '0.2.2-rc.3', at: '2026-11-14T00:00:00.000Z', applied: false, missed: true },
    lastAction: null,
    busy: null,
  }
  const panel = mountPanel({
    ...routes,
    '/dshctl/api/state': { ok: true, state },
    '/dshctl/api/update': (_url, init) => {
      posts.push(JSON.parse(String(init?.body ?? '{}')))
      return { ok: true, target: '0.2.1-rc.5', installed: '0.2.1-rc.5', changed: true, restarted: true, state }
    },
  })
  await panel.renderMain()
  tabOf(panel.window, 'runtime').dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
  const page = () => panel.window.document.querySelector('#yukari-panel-runtime')
  assert.equal(await panel.waitFor(() => (page()?.textContent ?? '').includes('rUpgradeMissed')), true, 'a missed update is stated, not hidden')
  const rollback = [...(page()?.querySelectorAll('button') ?? [])].find((node) => node.textContent === 'rRollback')
  assert.ok(rollback !== undefined, 'the previous version offers a way back')
  rollback.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
  assert.equal(await panel.waitFor(() => posts.length === 1), true, 'the rollback installs that exact version')
  assert.deepEqual(posts[0], { version: '0.2.1-rc.5', restart: true }, 'a rollback also restarts, in the same request')
  assert.equal(
    await panel.waitFor(() => panel.window.document.querySelector('.yk-overlayTitle')?.textContent === 'rRestarting'),
    true,
    'the rollback goes straight to the restart wait',
  )
  await panel.close()
}

async function caseSkills() {
  // 技能页的三件事必须真的接到接口上：行按状态渲染、停用发的是 disable、编辑拿到的是正文。
  const skill = {
    key: 'demo-skill',
    form: 'file',
    state: 'enabled',
    name: 'demo-skill',
    description: 'A demo skill.',
    whenToUse: '',
    modelInvocable: true,
    userInvocable: true,
    path: '/home/u/.dsh/skills/demo-skill.md',
    size: 84,
    mtime: 1794375538352,
    problem: null,
    detail: null,
  }
  const broken = {
    ...skill,
    key: 'broken-skill',
    form: 'bundle',
    state: 'disabled',
    name: 'broken-skill',
    description: '',
    problem: 'missing-description',
    detail: '前言缺少 description。',
  }
  let items = [skill, broken]
  const posts = []
  const panel = mountPanel({
    ...routes,
    '/skills/api/state': () => ({
      ok: true,
      root: '/home/u/.dsh/skills',
      disabledRoot: '/home/u/.dsh/skills-disabled',
      items,
      limits: { uploadMb: 16, textKb: 256, entries: 500 },
    }),
    '/skills/api/skill': () => ({ ok: true, item: skill, text: '---\nname: demo-skill\ndescription: A demo skill.\n---\n', truncated: false }),
    '/skills/api/disable': (_url, init) => {
      posts.push(JSON.parse(String(init?.body ?? '{}')))
      items = items.map((item) => (item.key === 'demo-skill' ? { ...item, state: 'disabled' } : item))
      return { ok: true, item: { ...skill, state: 'disabled' } }
    },
  })
  await panel.renderMain()
  // 总览的技能一行要说清「启用几条 / 共几条」，只给启用数会让人以为被跳过的条目不存在。
  const skillsCard = () =>
    [...panel.window.document.querySelectorAll('.yk-service')].find((node) => node.querySelector('.yk-serviceTitle')?.textContent === 'compSkills') ?? null
  assert.equal(
    await panel.waitFor(() => skillsCard()?.querySelector('.yk-serviceValue')?.textContent === 'ovSkills'),
    true,
    'the row counts enabled against the total',
  )

  tabOf(panel.window, 'skills').dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
  const page = () => panel.window.document.querySelector('#yukari-panel-skills')
  assert.equal(await panel.waitFor(() => page()?.hidden === false), true, 'the skills panel mounts')
  assert.equal(await panel.waitFor(() => (page()?.textContent ?? '').includes('demo-skill')), true, 'the first row renders')
  const text = () => page()?.textContent ?? ''
  assert.ok(text().includes('A demo skill.'), 'the row carries the description')
  assert.ok(text().includes('skUnloadable'), 'a skill the host would skip is flagged, not hidden')
  assert.ok(text().includes('skDisabled'), 'a disabled skill is listed with its state')
  assert.equal(page()?.querySelector('input[type="file"]')?.getAttribute('accept'), '.md,.zip', 'the upload picker accepts both shapes')
  assert.ok(text().includes('/home/u/.dsh/skills'), 'the footer names the root the host scans')

  const buttonIn = (row, label) => [...(row?.querySelectorAll('button') ?? [])].find((node) => node.textContent === label)
  const rows = () => [...(page()?.querySelectorAll('.yk-itemWrap') ?? [])]
  const disableButton = buttonIn(rows()[0], 'skDisable')
  assert.ok(disableButton !== undefined, 'the enabled row offers 停用')
  disableButton.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
  assert.equal(await panel.waitFor(() => posts.length === 1), true, 'the disable request is sent')
  assert.deepEqual(posts[0], { key: 'demo-skill', form: 'file', state: 'enabled' }, 'disabling posts the entry identity')
  // 重新加载落地后，这一行的动作从「停用」换成「启用」，按钮也重新可用。
  const enableButton = () => buttonIn(rows()[0], 'skEnable')
  assert.equal(
    await panel.waitFor(() => enableButton() !== undefined && enableButton().disabled === false),
    true,
    'the row offers the opposite action once the reload lands',
  )

  const editButton = buttonIn(rows()[0], 'skEdit')
  editButton.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
  assert.equal(await panel.waitFor(() => page()?.querySelector('textarea') != null), true, 'the editor opens')
  assert.equal(page()?.querySelector('textarea')?.value, '---\nname: demo-skill\ndescription: A demo skill.\n---\n', 'the editor holds the file body')
  const save = buttonIn(page(), 'save')
  assert.equal(save?.disabled, true, 'saving an unchanged body is not offered')
  await panel.close()
}

async function pickerStub(calls) {
  return {
    openSession: () => {},
    async listDirectory(path) {
      calls.push(path)
      return { path, home: '/home/node', crumbs: [], entries: [], truncated: false }
    },
  }
}

async function casePickerMemory() {
  const calls = []
  const panel = mountPanel(routes, { uiWorkspace: await pickerStub(calls) })
  // 面板替换的是 ctx.uiWorkspace / ctx.workspaces 上的方法，所以从挂载结果里取回来调用。
  await panel.picker.listDirectory(undefined)
  assert.equal(calls.at(-1), undefined, '还没有记忆时走宿主默认（主目录）')
  await panel.workspaces.create({ path: '/workspace/proxy' })
  assert.equal(panel.window.localStorage.getItem(PICKER_KEY), '/workspace', '记住加入工作区的那个目录的上一级')
  await panel.picker.listDirectory(undefined)
  assert.equal(calls.at(-1), '/workspace', '下次从上一级打开，新建的目录在同级里可选')
  await panel.picker.listDirectory('/tmp')
  assert.equal(calls.at(-1), '/tmp', '显式路径原样透传')
  await panel.close()
  const after = await panel.workspaces.create({ path: '/workspace/other' })
  assert.equal(after.path, '/workspace/other', '卸载后 create 原样返回')
  assert.equal(panel.window.localStorage.getItem(PICKER_KEY), '/workspace', '卸载后不再记录位置')
}

async function casePickerMemorySeeded() {
  const calls = []
  const panel = mountPanel(routes, {
    uiWorkspace: await pickerStub(calls),
    seed: (window) => window.localStorage.setItem(PICKER_KEY, '/workspace'),
  })
  await panel.picker.listDirectory(undefined)
  assert.equal(calls.at(-1), '/workspace', '页面重载后仍从记忆的上一级开始')
  await panel.close()
}

async function casePickerMemoryStale() {
  const workspace = {
    openSession: () => {},
    async listDirectory(path) {
      if (path === '/workspace/gone') throw new Error('cannot list /workspace/gone: ENOENT')
      return { path, home: '/home/node', crumbs: [], entries: [], truncated: false }
    },
  }
  const panel = mountPanel(routes, {
    uiWorkspace: workspace,
    seed: (window) => window.localStorage.setItem(PICKER_KEY, '/workspace/gone'),
  })
  assert.equal((await panel.picker.listDirectory(undefined)).home, '/home/node')
  assert.equal(panel.window.localStorage.getItem(PICKER_KEY), null, '记下的目录不在了，清掉记忆')
  const newer = async () => ({ path: '/different' })
  panel.picker.listDirectory = newer
  await panel.close()
  assert.equal(panel.picker.listDirectory, newer)
}
async function caseImportPreview() {
  const base = {
    enabled: false,
    running: false,
    direct: true,
    listenerError: null,
    localPort: 17890,
    node: { server: '', port: 8388, method: 'aes-256-gcm', hasPassword: false },
    passwordStored: false,
    activeId: null,
    nodes: [],
    bypass: 'localhost,127.0.0.1,::1',
    methods: ['aes-128-gcm', 'aes-256-gcm', 'chacha20-ietf-poly1305'],
    stats: { active: 0, total: 0, bytesUp: 0, bytesDown: 0, failures: 0 },
    egress: null,
    lastError: null,
    lastTest: null,
    startedAt: null,
    stateFile: '/home/node/.dsh/ss-proxy.json',
  }
  const candidates = [
    { id: 'c1', name: 'HK 01', server: '1.2.3.4', port: 8388, method: 'aes-256-gcm', imported: false },
    { id: 'c2', name: 'JP 02', server: '5.6.7.8', port: 8388, method: 'aes-128-gcm', imported: false },
  ]
  const single = [{ id: 'c3', name: 'SG 03', server: '6.6.6.6', port: 9000, method: 'chacha20-ietf-poly1305', imported: false }]
  const calls = []
  let pauseImport = false
  let importPending = false
  let releaseImport = () => {}
  const panel = mountPanel({
    ...routes,
    '/ssproxy/api/state': { ok: true, state: base },
    '/ssproxy/api/import/preview': async (_url, init) => {
      const text = JSON.parse(init.body).text
      calls.push({ route: 'preview', text })
      if (text.startsWith('https://')) return { ok: true, source: 'subscription', candidates: single, skipped: 0, truncated: 0 }
      return { ok: true, source: 'text', candidates, skipped: 1, truncated: 0 }
    },
    '/ssproxy/api/import/select': async (_url, init) => {
      if (pauseImport) {
        pauseImport = false
        importPending = true
        await new Promise((resolve) => { releaseImport = resolve })
        importPending = false
      }
      const ids = JSON.parse(init.body).ids
      calls.push({ route: 'select', ids })
      const nodes = candidates
        .filter((candidate) => ids.includes(candidate.id))
        .map((candidate) => ({ ...candidate, hasPassword: true, active: false, lastTest: null }))
      const node = nodes[0]
      return {
        ok: true,
        added: nodes.length,
        updated: 0,
        state: {
          ...base,
          nodes,
          activeId: node?.id ?? null,
          node: node === undefined ? base.node : { server: node.server, port: node.port, method: node.method, hasPassword: true },
        },
      }
    },
  })
  await panel.renderMain()
  const click = async (node) => {
    node.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
    await panel.tick()
    await panel.tick()
  }
  await click(tabOf(panel.window, 'proxy'))
  const tab = panelOf(panel.window, 'proxy')
  assert.equal(await panel.waitFor(() => tab.querySelector('textarea') !== null), true, 'the import box rendered')
  const textarea = tab.querySelector('textarea')
  // React tracks the value on the DOM node; write through the native setter so
  // the following input event is seen as a change.
  const setValue = Object.getOwnPropertyDescriptor(panel.window.HTMLTextAreaElement.prototype, 'value').set
  setValue.call(textarea, 'ss://one\nss://two')
  textarea.dispatchEvent(new panel.window.Event('input', { bubbles: true }))
  const buttonWith = (text) => [...tab.querySelectorAll('button')].find((node) => node.textContent.includes(text))
  await panel.tick()
  assert.equal(await panel.waitFor(() => buttonWith('pImport')?.disabled === false), true, 'the import button is enabled by the typed text')
  assert.ok(buttonWith('pImportSelected') === undefined, 'no selection list before an import')
  await click(buttonWith('pImport'))
  assert.equal(await panel.waitFor(() => calls.length === 1), true, 'the pasted text was previewed')
  assert.equal(calls[0].route, 'preview')
  assert.equal(calls[0].text, 'ss://one\nss://two')
  assert.equal(await panel.waitFor(() => tab.textContent.includes('HK 01')), true, 'the candidates rendered for choosing')
  assert.equal(tab.textContent.includes('pSkippedUnsupported'), true, 'the skipped count is shown')
  assert.equal(tab.textContent.includes('pImported'), false, 'nothing was imported yet')

  const boxes = () => [...tab.querySelectorAll('[role="checkbox"]')]
  assert.equal(boxes().length, 2)
  assert.deepEqual(boxes().map((node) => node.getAttribute('aria-checked')), ['false', 'false'], 'nothing is selected by default')
  await click(buttonWith('pSelectAll'))
  assert.equal(await panel.waitFor(() => boxes().every((node) => node.getAttribute('aria-checked') === 'true')), true, 'select all checks every candidate')
  pauseImport = true
  await click(buttonWith('pImportSelected'))
  assert.equal(boxes().every((node) => node.disabled), true, 'a pending import locks every checkbox against unreported changes')
  assert.equal(await panel.waitFor(() => importPending), true)
  releaseImport()
  assert.equal(await panel.waitFor(() => calls.some((call) => call.route === 'select')), true, 'the selection was posted')
  assert.deepEqual(calls.find((call) => call.route === 'select').ids, ['c1', 'c2'])
  assert.equal(await panel.waitFor(() => tab.textContent.includes('pImportedNode')), true, 'imported candidates are marked')
  assert.equal(boxes().every((node) => node.disabled), true, 'imported candidates cannot be selected again')
  assert.equal(tab.querySelector('textarea').value, '', 'the box clears after a successful import')

  // A subscription link is always offered as a choice, even when it holds one node.
  setValue.call(tab.querySelector('textarea'), 'https://sub.example.com/only')
  tab.querySelector('textarea').dispatchEvent(new panel.window.Event('input', { bubbles: true }))
  await panel.tick()
  await click(buttonWith('pImport'))
  assert.equal(await panel.waitFor(() => calls.filter((call) => call.route === 'preview').length === 2), true, 'the link was previewed')
  assert.equal(await panel.waitFor(() => boxes().length === 1), true, 'a one-node link still shows its contents')
  assert.equal(calls.filter((call) => call.route === 'select').length, 1, 'a subscription link is never imported without a choice')
  await click(buttonWith('cancel'))
  assert.equal(await panel.waitFor(() => boxes().length === 0), true, 'cancel closes the choice list')
  await panel.close()
}


async function caseProxyBypass() {
  // 直连名单改成可展开的列表：看得见现有条目、逐条移除、按需添加；保存仍发逗号串。
  const base = {
    enabled: false,
    running: false,
    direct: true,
    listenerError: null,
    localPort: 17890,
    node: { server: '', port: 8388, method: 'aes-256-gcm', hasPassword: false },
    passwordStored: false,
    activeId: null,
    nodes: [],
    bypass: 'localhost,127.0.0.1,::1',
    methods: ['aes-128-gcm', 'aes-256-gcm', 'chacha20-ietf-poly1305'],
    stats: { active: 0, total: 0, bytesUp: 0, bytesDown: 0, failures: 0 },
    egress: null,
    lastError: null,
    lastTest: null,
    startedAt: null,
    stateFile: '/home/node/.dsh/ss-proxy.json',
  }
  const posted = []
  const panel = mountPanel({
    ...routes,
    '/ssproxy/api/state': { ok: true, state: base },
    '/ssproxy/api/configure': (_url, init) => {
      const body = JSON.parse(init.body)
      posted.push(body)
      return { ok: true, state: { ...base, localPort: body.localPort, bypass: body.bypass } }
    },
  })
  await panel.renderMain()
  const click = async (node) => {
    node.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
    await panel.tick()
    await panel.tick()
  }
  await click(tabOf(panel.window, 'proxy'))
  const tab = panelOf(panel.window, 'proxy')
  const buttonWith = (text) => [...tab.querySelectorAll('button')].find((node) => node.textContent.includes(text))
  assert.equal(await panel.waitFor(() => buttonWith('pSettings') !== undefined), true, 'the settings section is offered')
  await click(buttonWith('pSettings'))
  assert.equal(await panel.waitFor(() => buttonWith('pBypassCount') !== undefined), true, 'the direct list has its own entry')
  assert.equal(tab.querySelectorAll('.yk-bypassRow').length, 0, 'the entries stay hidden until the list is opened')
  await click(buttonWith('pBypassCount'))
  assert.equal(await panel.waitFor(() => tab.querySelectorAll('.yk-bypassRow').length === 3), true, 'every saved entry is listed')
  assert.deepEqual([...tab.querySelectorAll('.yk-bypassHost')].map((node) => node.textContent), ['localhost', '127.0.0.1', '::1'])
  assert.equal(tab.textContent.includes('pBypassNote'), true, 'the always-direct ranges are explained next to the list')
  await click(tab.querySelector('.yk-bypassRow button'))
  assert.equal(await panel.waitFor(() => tab.querySelectorAll('.yk-bypassRow').length === 2), true, 'an entry can be removed from the list')
  const input = tab.querySelector('.yk-bypassAdd input')
  const setValue = Object.getOwnPropertyDescriptor(panel.window.HTMLInputElement.prototype, 'value').set
  setValue.call(input, 'example.com')
  input.dispatchEvent(new panel.window.Event('input', { bubbles: true }))
  await panel.tick()
  await click(buttonWith('pBypassAdd'))
  assert.equal(await panel.waitFor(() => tab.querySelectorAll('.yk-bypassRow').length === 3), true, 'an entry can be added')
  assert.deepEqual([...tab.querySelectorAll('.yk-bypassHost')].map((node) => node.textContent), ['127.0.0.1', '::1', 'example.com'])
  await click(buttonWith('save'))
  assert.equal(await panel.waitFor(() => posted.length === 1), true, 'the list is saved with the port')
  assert.deepEqual(posted[0], { localPort: 17890, bypass: '127.0.0.1,::1,example.com' }, 'the API still takes one comma-separated string')
  await panel.close()
}

async function caseSitesLinks() {
  // Windows 客户端的页面用 dsh-app://app 加载，location.origin 点开没有反应；
  // 链接必须改由宿主回报的监听地址拼出来。默认路径也不能当已保存值回填。
  const posted = []
  const listPayload = (sitePath) => ({
    ok: true,
    sites: [{
      slug: 'demo',
      title: 'Demo',
      url: `${sitePath}/demo/`,
      files: 1,
      bytes: 12,
      version: 1,
      publishedAt: '2026-11-18T00:00:00.000Z',
    }],
    root: '/tmp/publish',
    localBase: 'http://127.0.0.1:3080',
    adoptedFrom: null,
    sitePath,
    defaultPath: '/p',
    customSitePath: sitePath !== '/p',
    pathFallback: null,
  })
  const panel = mountPanel({
    ...routes,
    '/publish/api/list': listPayload('/p'),
    '/publish/api/settings': (_target, init) => {
      const body = JSON.parse(init.body)
      posted.push(body)
      if (body.path === '/taken') {
        return { __status: 400, ok: false, error: '站点路径 /taken 已被其它功能占用', code: 'path-taken' }
      }
      return listPayload(body.path || '/p')
    },
  })
  await panel.renderMain()
  assert.equal(
    panel.exports.resolveLinkBase({ protocol: 'dsh-app:', origin: 'dsh-app://app' }, 'http://127.0.0.1:3080'),
    'http://127.0.0.1:3080',
    'an app-protocol page links through the host address',
  )
  assert.equal(
    panel.exports.resolveLinkBase({ protocol: 'file:', origin: 'null' }, 'http://127.0.0.1:3080'),
    'http://127.0.0.1:3080',
    'a file page links through the host address',
  )
  assert.equal(
    panel.exports.resolveLinkBase({ protocol: 'http:', origin: 'http://127.0.0.1:3080' }, null),
    'http://127.0.0.1:3080',
    'a browser page keeps its own origin',
  )
  assert.equal(
    panel.exports.resolveLinkBase({ protocol: 'dsh-app:', origin: 'dsh-app://app' }, null),
    '',
    'without a host address no link is offered',
  )

  tabOf(panel.window, 'sites').dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
  await panel.tick()
  await panel.tick()
  const tab = panelOf(panel.window, 'sites')
  assert.equal(await panel.waitFor(() => tab.querySelector('.yk-itemTitle') !== null), true, 'the site row rendered')
  const link = tab.querySelector('.yk-itemTitle')
  assert.equal(link.getAttribute('href'), 'http://127.0.0.1/p/demo/', 'the link uses the page origin')
  // 路径输入框在折叠区里：展开之后才能读到值。
  tab.querySelector('.yk-disclosureBtn').dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
  await panel.tick()
  await panel.tick()
  const input = tab.querySelector('.yk-input')
  assert.equal(input.value, '', 'the default path is not pre-filled as a saved value')
  assert.equal(input.getAttribute('placeholder'), '/p', 'the default path is only a placeholder')
  const buttonWith = (text) => [...tab.querySelectorAll('button')].find((node) => node.textContent.includes(text))
  assert.equal(buttonWith('save').disabled, true, 'nothing to save until the field changes')
  const setValue = Object.getOwnPropertyDescriptor(panel.window.HTMLInputElement.prototype, 'value').set
  setValue.call(input, '/sites')
  input.dispatchEvent(new panel.window.Event('input', { bubbles: true }))
  await panel.tick()
  buttonWith('save').dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
  assert.equal(await panel.waitFor(() => posted.length === 1), true, 'saving posts the new path')
  assert.deepEqual(posted[0], { path: '/sites' }, 'the panel sends only the path it shows')
  assert.equal(
    await panel.waitFor(() => tab.querySelector('.yk-itemTitle')?.getAttribute('href') === 'http://127.0.0.1/sites/demo/'),
    true,
    'the listed link follows the saved path without a reload',
  )
  const foot = [...tab.querySelectorAll('.yk-foot span')].map((node) => node.textContent)
  assert.ok(foot.includes('/sites'), 'the footer shows the path now in effect')

  // 路径被占用：失败走横幅，4xx 不给重试；输入框里的值留着，方便改一个再存。
  setValue.call(input, '/taken')
  input.dispatchEvent(new panel.window.Event('input', { bubbles: true }))
  await panel.tick()
  buttonWith('save').dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
  assert.equal(await panel.waitFor(() => tab.querySelector('.yk-bannerError') !== null), true, 'a refused path shows a banner')
  assert.deepEqual(posted[1], { path: '/taken' }, 'the refused path was still submitted')
  assert.equal(tab.querySelector('.yk-bannerError button') === null, true, 'a refused path offers no retry')
  assert.equal(input.value, '/taken', 'the refused value stays in the field')
  await panel.close()
}

async function caseFailureRetry() {
  // 4xx 是请求本身不成立（路径格式错这类），重试同一请求只会得到同一句话：
  // 横幅不给重试按钮，并且失败对象必须带着 code 走到面板，才能翻成自己的措辞。
  const panel = mountPanel({
    ...routes,
    '/publish/api/list': { __status: 400, ok: false, error: '站点路径不可用：路径必须以 / 开头', code: 'path-invalid' },
  })
  await panel.renderMain()
  tabOf(panel.window, 'sites').dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
  await panel.tick()
  await panel.tick()
  const tab = panelOf(panel.window, 'sites')
  assert.equal(await panel.waitFor(() => tab.querySelector('.yk-bannerError') !== null), true, 'the failure banner rendered')
  assert.equal(tab.querySelector('.yk-bannerError button') === null, true, 'a rejected request offers no retry')

  const thrown = Object.assign(new Error('raw'), { code: 'path-invalid', params: { n: 1 }, status: 400 })
  const kept = panel.exports.failureOf(thrown, 'save')
  assert.equal(kept.code, 'path-invalid', 'the banner keeps the stable code')
  assert.equal(kept.status, 400, 'the banner keeps the status')
  assert.equal(kept.action, 'save', 'the banner keeps which action failed')
  assert.deepEqual(kept.params, { n: 1 })
  const translate = (key) => (key === 'host_path-invalid' ? '站点路径格式不正确' : key)
  assert.equal(panel.exports.hostText(translate, kept), '站点路径格式不正确', 'the code reaches the translation table')

  assert.equal(panel.exports.retryable({ status: 400 }), false, '4xx is not retryable')
  assert.equal(panel.exports.retryable({ status: 422 }), false)
  assert.equal(panel.exports.retryable({ status: 500 }), true, '5xx is retryable')
  assert.equal(panel.exports.retryable({ status: 429 }), true)
  assert.equal(panel.exports.retryable({ message: 'Failed to fetch' }), true, 'a network failure is retryable')
  assert.equal(panel.exports.retryable({}), true)

  assert.equal(panel.exports.actionKeyOf('load'), 'actLoad')
  assert.equal(panel.exports.actionKeyOf('save-workspace'), 'actSave')
  assert.equal(panel.exports.actionKeyOf('delete'), 'actDelete')
  assert.equal(panel.exports.actionKeyOf('verify'), 'actVerify')
  assert.equal(panel.exports.actionKeyOf(undefined), 'actOperate', 'an unknown action reads as 操作')
  await panel.close()
}

async function caseFailureNetwork() {
  // 网络失败与 5xx 才是重试有意义的情况：横幅上要有重试按钮。
  const panel = mountPanel({
    ...routes,
    '/publish/api/list': () => { throw new TypeError('Failed to fetch') },
  })
  await panel.renderMain()
  tabOf(panel.window, 'sites').dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }))
  await panel.tick()
  await panel.tick()
  const tab = panelOf(panel.window, 'sites')
  assert.equal(await panel.waitFor(() => tab.querySelector('.yk-bannerError') !== null), true, 'the failure banner rendered')
  const action = tab.querySelector('.yk-bannerError button')
  assert.equal(action !== null, true, 'a network failure offers retry')
  assert.equal(action.textContent, 'retry')
  await panel.close()
}

async function caseRewindHiding() {
  // 回撤的隐藏区间只能覆盖被撤的那些行。回撤之后追加的命令卡片、压缩检查点既没有
  // 按钮也没有区间标记，过去被"藏到下一条打了标记的行"这条规则一起藏掉，界面上
  // 就是提示刚出现又消失；被撤的行仍然要收起来。
  const h = React.createElement
  const ActionBar = ({ extraActions }) => h('div', { className: 'hostActions' }, extraActions ?? null)
  const HostUserRow = ({ actions }) => h('div', { className: 'hostRow' }, typeof actions === 'function' ? actions('value') : null)
  const chatNode = { options: { key: 'user' }, component: (props) => h(HostUserRow, { actions: () => h(ActionBar, {}) }) }
  const cut = { start: 9, target: 9, marker: 47, ids: ['u9', 'a10'], turns: [30] }
  const panel = mountPanel({
    ...routes,
    '/rewind/api/cuts': (url) => (url.includes('sessionId=s1') ? { ok: true, cuts: [cut] } : { ok: true, cuts: [] }),
  }, { chatNodes: [chatNode] })

  const { document } = panel.window
  const scope = document.createElement('div')
  scope.setAttribute('data-conversation-session', 's1')
  document.body.appendChild(scope)
  const rail = document.createElement('nav')
  rail.setAttribute('aria-label', '轮次导航')
  const markOf = (index, label) => {
    const button = document.createElement('button')
    button.setAttribute('data-index', String(index))
    button.setAttribute('aria-label', label)
    rail.appendChild(button)
    return button
  }
  const mark29 = markOf(0, '跳转到第 29 轮')
  const mark30 = markOf(1, '跳转到第 30 轮')
  const mark31 = markOf(2, '跳转到第 31 轮')
  scope.appendChild(rail)
  const rowOf = (key, tag, turn) => {
    const element = document.createElement('div')
    element.setAttribute('data-chat-flow-key', key)
    element.setAttribute('data-chat-node-key', key)
    if (tag !== undefined) element.setAttribute('data-yk-rewind', tag)
    if (turn !== undefined) element.setAttribute('data-chat-turn', turn)
    scope.appendChild(element)
    return element
  }
  const target = rowOf('1:u9', 's1:9', '30')
  const answer = rowOf('2:a10', undefined, '30')
  const checkpoint = rowOf('0:manual-compaction', undefined, undefined)
  const later = rowOf('1:u60', 's1:60', '31')

  // 真挂一行：回撤按钮在官方操作行里，它挂上后才会给行打标并触发隐藏。
  const root = ReactDOMClient.createRoot(target)
  root.render(h(chatNode.component, { node: { data: { seq: 9, content: [{ type: 'text', text: '把对话退回这条' }] } }, inputActions: {} }))

  const hidden = (element) => element.style.display === 'none'
  assert.equal(await panel.waitFor(() => hidden(target)), true, 'the rewound row is hidden')
  assert.equal(hidden(answer), true, 'the assistant row inside the span is hidden')
  assert.equal(hidden(checkpoint), false, 'a row appended after the marker stays visible')
  assert.equal(hidden(later), false, 'the next user message stays visible')
  assert.equal(hidden(mark29), false, 'the previous turn mark stays visible')
  assert.equal(hidden(mark30), true, 'the rewound turn mark is hidden')
  assert.equal(hidden(mark31), false, 'the post-rewind turn mark stays visible')

  const facts = [
    { key: '1:u9', tag: 9, turn: '30' },
    { key: '2:a10', tag: null, turn: '30' },
    { key: '0:manual-compaction', tag: null, turn: null },
    { key: '1:u60', tag: 60, turn: '31' },
  ]
  assert.deepEqual(panel.exports.rewindHiddenRange(facts, cut), [0, 1], 'the span ends at the last matched row')
  assert.deepEqual(panel.exports.rewindHiddenRange(facts, { ...cut, ids: [] }), [0, 0], 'without ids only tagged rows bound the range')
  assert.equal(panel.exports.rewindHiddenRange(facts, { target: 9, ids: [] }), null, 'no usable range hides nothing')

  root.unmount()
  await panel.close()
}

async function caseRewindRail() {
  const h = React.createElement
  const items = Array.from({ length: 200 }, (_, i) => ({ turn: i + 1, anchor: { kind: i < 130 ? 'unloaded' : 'loaded' } }))
  let clicked
  function Rail({ items, onNavigate }) {
    return h('nav', { style: { height: items.length * 10 + 2 } },
      items.map(item => h('button', { key: item.turn, onClick: () => onNavigate(item) }, item.turn)))
  }
  const official = () => h('div', {}, h(Rail, { items, activeTurn: 200, busyTurn: null, onNavigate: item => { clicked = item } }), h('aside'))
  const view = { options: { id: 'chat' }, component: official }
  const cuts = [{ turns: items.slice(1, -1).map(item => item.turn) }]
  const panel = mountPanel({
    '/rewind/api/state': { ok: true },
    '/rewind/api/cuts': url => ({ ok: true, cuts: url.includes('cut-session') ? cuts : [] }),
  }, { chatViews: [view] })
  const target = panel.window.document.body.appendChild(panel.window.document.createElement('div'))
  const root = ReactDOMClient.createRoot(target)
  try {
    root.render(h(view.component, { sessionId: 'cut-session' }))
    assert.ok(await panel.waitFor(() => target.querySelectorAll('button').length === 2))
    assert.equal(target.querySelector('nav')?.style.height, '22px')
    target.querySelector('button:last-child').click()
    assert.equal(clicked, items.at(-1))
    root.render(h(view.component, { sessionId: 'other' }))
    assert.ok(await panel.waitFor(() => target.querySelectorAll('button').length === 200))
  } finally {
    root.unmount()
    await panel.close()
  }
  assert.equal(view.component, official)
}

async function caseRewindCompaction() {
  const h = React.createElement
  const Actions = ({ extraActions }) => h('div', {}, extraActions)
  const Row = ({ actions }) => h('div', {}, actions())
  const nodes = ['user', 'steering'].map(key => ({
    options: { key },
    component: () => h(Row, { actions: () => h(Actions, { extraActions: h('button', { className: 'copy' }) }) }),
  }))
  const entry = event => ({ type: 'event', event })
  const checkpoint = (seq, sources, manual = false) => entry({
    seq, type: 'user/message', surfaceOp: { op: 'replace', startSeq: sources[0], endSeq: sources.at(-1) },
    data: { source: { kind: 'compact-checkpoint', ...(manual ? { sourceCommandId: 'cmd' } : {}) } },
    sourceEventSeqs: [seq - 2, seq - 1, ...sources],
  })
  const listeners = new Set()
  let history = [checkpoint(30, [9, 10])]
  let reads = 0, snapshot = { revision: 0, entries: history }
  const feed = {
    getSnapshot: () => snapshot,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
  }
  const publish = (kind, entries) => {
    const next = kind === 'replace' ? entries : kind === 'prepend' ? [...entries, ...history] : [...history, ...entries]
    history = next
    snapshot = { revision: snapshot.revision + 1, change: { kind, entries }, get entries() { reads++; return next } }
    for (const fn of listeners) fn()
  }
  const panel = mountPanel({
    '/rewind/api/state': { ok: true },
    '/rewind/api/cuts': { ok: true, cuts: [] },
    '/rewind/api/plan': { ok: true, files: [], human: 1 },
  }, { chatNodes: nodes, services: { sessions: { binding: id => id === 's1' ? { eventSource: feed } : undefined } } })
  const { document } = panel.window
  const root = ReactDOMClient.createRoot(document.body.appendChild(document.createElement('div')))
  const render = (id, seqs) => root.render(h('div', { key: id, 'data-conversation-session': id },
    seqs.map(seq => h('div', { key: seq, 'data-chat-flow-key': seq },
      h(nodes[seq === 13 ? 1 : 0].component, { sessionId: id, node: { data: { seq, content: [] } } })))))
  const button = seq => document.querySelector(`[data-chat-flow-key="${seq}"] .yk-rewindBtn`)
  const dialog = () => document.querySelector('.yk-rewindPanel')
  render('s1', [9, 13, 20])
  assert.ok(await panel.waitFor(() => !!button(20) && listeners.size === 1))
  assert.ok(!button(9) && button(13), 'only rows included in the checkpoint lose the action')
  button(13).click()
  assert.ok(await panel.waitFor(() => !!dialog()))
  publish('append', [entry({ type: 'compaction/summary', data: { shadowedSeqs: [13] } })])
  await panel.tick()
  assert.ok(button(13) && dialog(), 'an uncommitted summary does not hide anything')
  reads = 0
  publish('append', [checkpoint(45, [30, 13], true)])
  assert.ok(await panel.waitFor(() => !button(13) && !dialog()))
  assert.equal(reads, 0, 'a live checkpoint needs no full-history scan')
  assert.ok(button(20), 'a retained message older than the checkpoint is still rewindable')
  assert.equal(document.querySelectorAll('.copy').length, 3, 'native actions and rows remain visible')
  publish('prepend', [checkpoint(8, [2, 3])])
  render('s1', [2, 9, 13, 20, 50])
  assert.ok(await panel.waitFor(() => !!button(50)))
  assert.ok(!button(2) && !button(9) && !button(13), 'loading older pages preserves every covered row')
  publish('replace', [checkpoint(30, [9, 10])])
  assert.ok(await panel.waitFor(() => !!button(13) && !button(9)))
  render('s2', [9])
  assert.ok(await panel.waitFor(() => listeners.size === 0 && !!button(9)), 'session change releases the feed')
  publish('append', [checkpoint(51, [30, 13])])
  render('s1', [9, 13, 20])
  assert.ok(await panel.waitFor(() => !!button(20) && listeners.size === 1))
  assert.ok(!button(9) && !button(13), 'returning to the session picks up compaction while away')
  root.unmount()
  assert.equal(listeners.size, 0)
  await panel.close()
}

async function caseOneRequestPerSource() {
  for (const initial of ['overview', 'files']) {
    const seen = new Map()
    const fixtures = { ...routes, '/rewind/api/state': { ok: true },
      '/publish/api/list': { ok: true, sites: [] }, '/dshctl/api/state': { ok: true }, '/ssproxy/api/state': { ok: true },
      '/browser/api/state': { ok: true }, '/rules/api/config': { ok: true }, '/purge/api/config': { ok: true },
      '/presets/api/state': { ok: true, items: [] }, '/skills/api/state': { ok: true, items: [] }, '/github/api/state': { ok: true },
    }
    const panel = mountPanel(Object.fromEntries(Object.entries(fixtures).map(([key, value]) => [key, async () => {
      seen.set(key, (seen.get(key) ?? 0) + 1)
      if (key === '/yukari/api/overview') await new Promise(resolve => setTimeout(resolve, 30))
      return value
    }])), { seed: w => w.localStorage.setItem('yukari-dsh-plugin:tab', initial) })
    await panel.renderMain()
    const expected = initial === 'overview' ? 13 : 4
    assert.ok(await panel.waitFor(() => seen.size >= expected && panel.container.textContent.includes('v1.0.0')))
    await panel.tick()
    assert.equal([...seen.values()].reduce((a, b) => a + b, 0), expected, JSON.stringify([...seen]))
    await panel.close()
  }
}

async function caseProgressiveTabs() {
  let chatCalls = 0
  let rootCalls = 0
  let releaseRoots
  const gate = new Promise(resolve => { releaseRoots = resolve })
  const panel = mountPanel({
    ...routes,
    '/chat-manager/api/state': () => { chatCalls++; return routes['/chat-manager/api/state'] },
    '/files/api/roots': async () => { rootCalls++; await gate; return routes['/files/api/roots'] },
  })
  await panel.renderMain()
  const find = (key, selector) => panelOf(panel.window, key)?.querySelector(selector)
  assert.ok(await panel.waitFor(() => rootCalls > 0 && find('overview', '.yk-serviceValue')?.textContent === 'cTotal'),
    'the chat count is visible while file roots are still loading')
  const flashes = []
  const observer = new panel.window.MutationObserver(() => {
    if (find('chats', '[role="status"]')?.textContent === 'loading') flashes.push('chats')
  })
  observer.observe(panel.container, { childList: true, subtree: true })
  tabOf(panel.window, 'chats').click()
  assert.ok(await panel.waitFor(() => find('chats', '.yk-wsHeader')))
  observer.disconnect()
  assert.deepEqual(flashes, [])
  assert.equal(chatCalls, 1, 'first visit consumes the completed overview response')
  find('chats', '[aria-label="refresh"]').click()
  assert.ok(await panel.waitFor(() => chatCalls === 2), 'manual refresh still calls the host')
  tabOf(panel.window, 'files').click()
  assert.ok(await panel.waitFor(() => find('files', '[role="status"]')?.textContent === 'loading'),
    'a slow request still shows its progress')
  assert.equal(rootCalls, 1, 'the pending request is shared')
  releaseRoots()
  assert.ok(await panel.waitFor(() => find('files', 'select')?.value === 'w' && !find('files', '[role="status"]')))
  await panel.close()
}

async function caseDisabledStoredTab() {
  const panel = mountPanel({
    ...routes,
    '/yukari/api/overview': { ok: true, overview: { version: '1.0.0', components: { chats: {} } } },
  }, { seed: w => w.localStorage.setItem('yukari-dsh-plugin:tab', 'files') })
  await panel.renderMain()
  assert.ok(await panel.waitFor(() => !tabOf(panel.window, 'files') && panelOf(panel.window, 'overview')?.hidden === false))
  assert.equal(tabOf(panel.window, 'overview').getAttribute('aria-controls'), 'yukari-panel-overview')
  await panel.close()
}

async function caseFileNavigation() {
  let releaseFolder
  const gate = new Promise(resolve => { releaseFolder = resolve })
  const folder = { type: 'dir', name: 'src', path: 'src' }
  const file = { type: 'file', name: 'a.txt', path: 'a.txt', size: 1 }
  const panel = mountPanel({
    ...routes,
    '/files/api/roots': { ok: true, roots: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] },
    '/files/api/list': async url => {
      const { searchParams } = new URL(url, 'http://localhost')
      const inFolder = searchParams.get('path') === 'src'
      if (inFolder) await gate
      const entries = searchParams.get('root') === 'b' ? [] : inFolder ? [{ ...file, path: 'src/a.txt' }] : [folder, file]
      return { ok: true, entries }
    },
    '/files/api/preview': { ok: true, kind: 'text', text: 'a', truncated: false },
  }, { seed: w => w.localStorage.setItem('yukari-dsh-plugin:tab', 'files') })
  await panel.renderMain()
  const find = selector => panelOf(panel.window, 'files')?.querySelector(selector)
  const previewAndSelect = async () => {
    assert.ok(await panel.waitFor(() => find('[aria-label="a.txt"]')))
    find('[aria-label="a.txt"]').click()
    find('[aria-label="fPreview"]').click()
    assert.ok(await panel.waitFor(() => find('.yk-preview') && find('.yk-toolbar .yk-btn-solid')?.disabled === false))
  }
  const cleared = () => !find('.yk-preview') && !find('[data-yk-file]') && find('.yk-toolbar .yk-btn-solid')?.disabled
  await previewAndSelect()
  find('[data-yk-file="src"] .yk-itemTitle').click()
  assert.ok(await panel.waitFor(cleared), 'changing folder drops the preview, stale entries and selection before listing')
  releaseFolder()
  await previewAndSelect()
  const workspace = find('select')
  workspace.value = 'b'
  workspace.dispatchEvent(new panel.window.Event('change', { bubbles: true }))
  assert.ok(await panel.waitFor(() => cleared() && workspace.value === 'b'), 'switching workspace clears the old file too')
  await panel.close()
}

async function caseBrowserDownloads() {
  const downloads = []
  const requests = []
  let pickers = 0
  const panel = mountPanel({
    ...routes,
    '/files/api/list': { ok: true, entries: [
      { type: 'file', name: '中文.txt', path: '中文.txt', size: 4 },
      { type: 'dir', name: 'src', path: 'src' },
    ] },
    '/files/api/archive/prepare': (_url, init) => {
      requests.push([init.method, JSON.parse(init.body)])
      return { ok: true, ticket: 'token', name: 'w.zip' }
    },
  }, { seed: w => w.localStorage.setItem('yukari-dsh-plugin:tab', 'files') })
  panel.window.showSaveFilePicker = () => { pickers++; throw new Error('unexpected picker') }
  panel.window.HTMLAnchorElement.prototype.click = function () {
    downloads.push([this.getAttribute('href'), this.download])
  }
  await panel.renderMain()
  const find = selector => panelOf(panel.window, 'files')?.querySelector(selector)
  assert.ok(await panel.waitFor(() => find('[aria-label="fDownload"]')))
  find('[aria-label="fDownload"]').click()
  find('[role="checkbox"][aria-label="src"]').click()
  assert.ok(await panel.waitFor(() => find('.yk-toolbar .yk-btn-solid')?.disabled === false))
  find('.yk-toolbar .yk-btn-solid').click()
  assert.ok(await panel.waitFor(() => downloads.length === 2))
  assert.equal(pickers, 0)
  assert.deepEqual(requests, [['POST', { root: 'w', paths: ['src'] }]])
  assert.deepEqual(downloads, [
    ['/files/api/download?root=w&path=' + encodeURIComponent('中文.txt'), '中文.txt'],
    ['/files/api/archive?ticket=token', 'w.zip'],
  ])
  await panel.close()
}

async function caseNoRewindScans() {
  const h = React.createElement
  const Actions = props => h('div', {}, props.extraActions)
  const Row = props => h('div', {}, props.actions())
  const entry = { options: { key: 'user' }, component: () => h(Row, { actions: () => h(Actions) }) }
  let calls = 0, scans = 0
  const panel = mountPanel({
    '/rewind/api/state': { ok: true },
    '/rewind/api/cuts': () => { calls++; return { ok: true, cuts: [] } },
  }, { chatNodes: [entry] })
  const scope = panel.window.document.createElement('div')
  scope.setAttribute('data-conversation-session', 'test')
  panel.window.document.body.appendChild(scope)
  const root = ReactDOMClient.createRoot(scope)
  const query = scope.querySelectorAll.bind(scope)
  scope.querySelectorAll = selector => {
    if (selector === '[data-chat-flow-key]') scans++
    return query(selector)
  }
  root.render(Array.from({ length: 100 }, (_, seq) => h('div', { key: seq, 'data-chat-flow-key': seq },
    h(entry.component, { node: { data: { seq, content: [{ type: 'text', text: 'Hello' }] } }, inputActions: {} }))))
  assert.ok(await panel.waitFor(() => query('[data-yk-rewind]').length === 100 && calls > 0))
  await panel.tick()
  assert.equal(calls, 1)
  assert.equal(scans, 0)
  root.unmount()
  await panel.close()
}

const cases = [['summary-requests', caseOneRequestPerSource], ['progressive-tabs', caseProgressiveTabs], ['disabled-stored-tab', caseDisabledStoredTab], ['browser-downloads', caseBrowserDownloads], ['file-navigation', caseFileNavigation], ['no-rewind-scans', caseNoRewindScans], ['failure-retry', caseFailureRetry], ['failure-network', caseFailureNetwork], ['tabs', caseTabs], ['keep-alive', caseKeepAlive], ['confirm-focus', caseConfirmFocus], ['chat-counts', caseChatCounts], ['chat-preview', caseChatPreview], ['chat-preview-below', caseChatPreviewBelow], ['chat-preview-tap', caseChatPreviewTap], ['chat-preview-gone', caseChatPreviewGone], ['files-markdown', caseFilesMarkdown], ['file-line-limit', caseFileLineLimit], ['disabled-anchor', caseDisabledAnchor], ['probe-note', caseProbeNote], ['restart-watch', caseRestartWatch], ['update-applies', caseUpdateApplies], ['update-unknown-version', caseUpdateUnknownVersion], ['update-restarts', caseUpdateRestarts], ['update-windows', caseUpdateWindows], ['update-error', caseUpdateError], ['update-manual', caseUpdateManual], ['restart-resume', caseRestartResume], ['restart-already-done', caseRestartAlreadyDone], ['runtime-rollback', caseRuntimeRollback], ['rewind-hiding', caseRewindHiding], ['inline-checks', caseInlineChecks], ['github-signing', caseGithubSigning], ['skills', caseSkills], ['picker-memory', casePickerMemory], ['picker-memory-seeded', casePickerMemorySeeded], ['picker-memory-stale', casePickerMemoryStale], ['import-preview', caseImportPreview], ['sites-links', caseSitesLinks], ['proxy-bypass', caseProxyBypass]]
cases.push(['rewind-compaction', caseRewindCompaction])
cases.push(['rewind-rail', caseRewindRail])
cases.push(['rules-save', caseRulesSave])
for (const [name, run] of cases) {
  await run()
  process.stdout.write(`ok ${name}\n`)
}
process.exit(0)
