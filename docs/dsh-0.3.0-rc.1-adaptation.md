# 适配 DSH 0.3.0-rc.1 的核对报告

面向这次升级：插件现在跑在 0.2.2-rc.5 上，目标是 `dsh-v0.3.0-rc.1`（2026-12-12 发布）。
结论都带源码位置，路径相对目标版本的仓库（tag `dsh-v0.3.0-rc.1`）或本仓库。

## 一、结论

1. **0.3.0-rc.1 上有三处会让插件直接坏掉**，都已修（0.8.6）：
   - 读 `ctx.root` 会抛错 → 12 个组件的挂载记录全失败；
   - 面板 API 的 `ctx.connection.requestRejection()` 已被删除 → 每个请求 500；
   - WebServer 路由默认要求已认证连接 → 已发布站点与面板图标变 503。
2. **两处功能级回归也已修**：无限制模式的文档工具行还写着 `dsh-tool-office`（已改名 `dsh-tool-document`）；
   会话列表的冷标题读的是被删除的 `sessionProjectionCache.cachedSnapshot`。
3. **客户端不用改**：`__ModuleLoader__`、slots、对话视图、`conversation.chat.node` 的 `user`/`steering`、
   DOM 标记（`data-chat-flow-key` 等）、React 19、locale 九项逐一核对都兼容；只补了一条
   `dsh.client.external` 声明。
4. **顺手删了 140 行从不生效的代码**（0.8.7）：回撤里那套「包装宿主对话视图、改写节点可见性」的
   Proxy 一直是空转，被撤的行一直靠 DOM 兜底隐藏。
5. **升级前必须先把 Node 升到 24.22.3 以上**（现在是 24.22.2）。0.3.0-rc.1 的 `engines.node`
   是 `^24.22.3 || >=26.13.1`。

## 二、这次升级里与插件相关的变更

对照 0.2.2-rc.5 的安装副本与 0.3.0-rc.1 的源码，只有下面这些触及我们的用法：

| 变更 | 目标版本位置 | 对本插件的影响 |
| --- | --- | --- |
| Cordis 4 把根上下文从 `ctx.root` 属性挪到 `Symbol.for('cordis.root')`，读旧属性会抛 | `vendor/cordis/src/context.ts:17,44`；`vendor/cordis/src/reflect.ts:189-200` | 硬伤：`host/shared/mounted.js` |
| Connection 删除 `requestRejection`，改由路由 `auth` 声明 + `admit()` | `docs/upgrade-guide/v0.2.2-rc.2/connection-page-peer`；`packages/client/connection/src/rpc.ts:229` | 硬伤：`host/shared/http.js` |
| WebServer 路由 `auth` 默认 `required`，没有决策时 `required` 回 503 | `packages/host/webserver/src/index.ts:117-124,781-793` | 公开路由必须显式匿名 |
| `dsh-tool-office` 改名 `dsh-tool-document` | `docs/upgrade-guide/v0.2.3-alpha.2/office-tools-renamed-document` | 无限制模式预设失效 |
| `sessionProjectionCache.cachedSnapshot` 删除，改读 `sessionProjections.getProjectionsFromCache` | `docs/upgrade-guide/v0.2.3-alpha.4/projection-cache-cached-snapshot-options`；`packages/session/session-projection/src/index.ts:649` | 冷会话标题缺失 |
| `ctx.emit()` 改为一轮跑完所有监听器再抛 `AggregateError` | `docs/upgrade-guide/v0.2.3-alpha.3/cordis-emit-error-isolation` | 我们只有 1 处 emit，行为兼容 |
| 会话数据层拆包（`dsh-session-data` / `session-store` / `session-data-persisted`） | `docs/upgrade-guide/v0.2.3-alpha.3/session-data-package` | 用到的 `sessions` / `sessionPersistence` / `sessionQuery` 方法都在 |
| `snapshotEvents()` 标记 deprecated，新增 `readEvents()` | `packages/core/session/src/session.ts:90,99` | 目前仍可用，升级后再迁 |
| `register(tool, { when })` 删除 | `docs/upgrade-guide/v0.2.3-alpha.2/tool-registry-roots` | 我们只用 `register(tool)` |
| 客户端新增 `conversation.chat.user-actions` 槽 | `packages/client/ui-chat/src/client/contract/slots.ts:524-529` | 可替代回撤按钮的猴补丁（见第六节） |
| Node 最低 24.22.3 | 根 `package.json` 的 `engines.node` | 升级前置条件 |

不相关但常被误读的两点：

- 实验性的 `dsh-client-ui-rewind` bundle 在 0.3.0-alpha.1 被移除，那是宿主自带的回撤组件，
  与本插件无关；`origin: 'rewind'` 的会话仍可正常读取。
- `docs/upgrade-guide/v0.x.y/` 的目录名不等于「首次发布版本」。例如 `v0.2.2-rc.2/` 里的
  `ctx.root` 删除与 `requestRejection` 删除，在 0.2.2-rc.5 的安装副本里都还没发生
  （`dsh-client-connection/lib/index.js:737` 仍有该方法）。判断「已生效与否」只认安装副本的代码。

## 三、逐组件核对

Host 侧，服务名与方法逐个对过；「结论」列都是目标版本源码。

| 组件 | 用到的宿主能力 | 结论 |
| --- | --- | --- |
| browser | `tools.register`、`webServer.register`、`connection` | 兼容；工具定义字段（`output.schema`/`render`/`timeoutMs`）未变 |
| chats | `sessionQuery.listSessions`、`sessionPersistence.open/list`、`sessions`、`workspaceRegistry` | 兼容；格式仍 v4，日志仍是 `<root>/<projectKey>/<id>/session.v4.jsonl.zstd`，按老路径扫描/删除有效 |
| rewind | `sessions.get`、`snapshotEvents`、`sessionPersistence.open`、`tools/execute` | 兼容；`snapshotEvents` 已 deprecated，未来换 `readEvents()` |
| files | `fs.writeText`、`webServer`、`tools.register` | 兼容；`writeText(target, content, expected?, signal?, policy?)` 未变 |
| sites | `webServer.register` | 兼容，但必须声明 `auth: 'anonymous'` |
| presets | `agentPresets`、`configEditor.entries/edit`、`sessionPersistence` | 兼容；`$DSH_HOME/.agent-presets` 是我们自己的约定，宿主不读 |
| rules | `systemPrompt.section/context/assemble` | 兼容；`assemble` 仍会捕获 `renderedSections` 再返回闭包 |
| purge | `systemPrompt`、`llm.stream`、`llm/stream`、`agents.get/list`、`agentPresets.register` | 兼容；`llm/stream` 瀑布签名不变 |
| proxy / github / runtime / skills | `pluginManager`、`webServer`、`settings` | 兼容；`pluginManager` 四个方法签名未变 |

客户端九项核对（`client.js`）：

- `window.__ModuleLoader__.load({id, factory})`：契约未变。
- `require('react')` / `require('react-dom')` / 包根 `@deepseek-ai/dsh-client-ui-primitives`：
  浏览器模块表仍答裸包名；该包从 0.2.3-alpha.2 起是 `immediately` 的动态包，
  已补 `dsh.client.external` 让图顺序变成声明而不是巧合。
- `ctx.slots.register/inject/entries/subscribe`：未变；新增的标准 props（`useTheme`、`useMediaQuery` 等）
  由渲染器自动发给每个槽组件，只有手工拼 props 才需要补。
- `conversation.chat.node` 的 `user`/`steering` 条目、`props.node.data.seq/content`、
  `row.props.actions` / `extraActions`：都在（`register-node-renderers.ts:38-49`、`records.ts:42-51`、
  `MessageItem.tsx:364-401`）。
- `data-chat-flow-key` / `data-chat-node-key` / `data-chat-turn`：仍在 `ChatNodeSeat.tsx:167-172`。
- `uiConversation.views` 的 `{ target, create() }` 与 builder 的 `replace/apply`：未变。
- `ctx.locale.register`、`ctx.uiWorkspace.openSession`、`ctx.inject/get`：未变。
- React 19：只用 `createPortal`，无已移除 API。
- 主题 token：插件用到的 29 个 `--dsw-*` 与目标主题差集为空。

## 四、已经改的（0.8.6 / 0.8.7）

### 0.8.6：跑在 0.3.0-rc.1 上

1. **`host/shared/mounted.js`**：根上下文先读 `ctx[Symbol.for('cordis.root')]`，读不到再回退 `ctx.root`。
   符号键不会进 Cordis 的属性解析瀑布，旧版读它只得到 `undefined`，所以一套代码两版都对。
   记录键也从字符串 `yukari.mounted` 改成 `Symbol.for('yukari.mounted')`：符号不经过代理的
   「未知属性」判定，不再依赖「根上下文允许新属性」这个隐含前提。
2. **`host/shared/http.js`**：`guardRoute` 改调 `ctx.connection.admit(req)`，按返回的
   `{ rejection }` 决定状态码。0.2.2 的 `requestRejection` 本身就是 `admit` 的包装，
   0.3.0 两者都没有旧方法，所以这是一套代码覆盖两版的唯一写法。
3. **`host/sites/index.js`**：站点前缀路由声明 `auth: 'anonymous'`；0.2.2 的 `register` 是纯表登记，
   多出来的字段被忽略。
4. **`index.js`**：面板 API 路由的 `auth` 用选择器——`/icon` 匿名（`<img>` 不带凭证），其余 `required`。
5. **`host/purge/lib/preset.js`**：按宿主实际安装的包决定文档工具行。bundled 预设写新的
   `dsh-tool-document`；宿主只装了 `dsh-tool-office` 时，内存定义与写入 `$DSH_HOME/.agent-presets/`
   的 `preset.json` / `agent.cordis.yml` 都换回旧名，面板展示与真实注册保持一致。
   发行目录认不出时保持新名，不把 0.3.0 的行改坏。
6. **`host/chats/lib/admin.js`**：冷标题优先读 `sessionProjections.getProjectionsFromCache(header, ['title'], { acceptLowerFormatVersion: true })`，
   旧服务缺失时回退原来的 `sessionProjectionCache.cachedSnapshot`。
7. **`package.json`**：`dsh.client.external: ['@deepseek-ai/dsh-client-ui-primitives']`。
8. `engines.dsh` 保持 `>=0.2.1-rc.5`：这套代码同时在 0.2.2 与 0.3.0 上工作，抬下限会把当前宿主挡在门外。
   等确认只在 0.3.x 上跑，再抬到 `>=0.3.0-rc.1`。

回归用例：`test/mounted.test.mjs` 覆盖新旧两种根上下文（模拟 0.3.0 的 `ctx.root` 抛错）；
各 API 用例的 `connection` 桩改为 `admit`；预设用例覆盖「宿主有 document / 只有 office / 认不出发行目录」
三种情形与磁盘副本同步。

### 0.8.7：删掉从不生效的隐藏逻辑

回撤标记是带 `surfaceOp: { op: 'replace' }` 的 `user/message`，而宿主对话视图只按追加型
surface 事件建节点（`conversation-nodes/message.ts:85-92`，两版相同），所以标记从来不会成为一行，
客户端那段「从节点流里找标记、把区间节点标成 hidden」的 Proxy 包装一直是空转。
被撤的行始终由按 DOM 行的隐藏完成（`test/ui-dom-run.mjs` 的 `rewind-hiding` 覆盖）。
删除后行为不变，少了一处对宿主 `definition.create` 的猴补丁。

## 五、升级当天要做的

1. **先把 Node 升到 24.22.3+（或 26.13.1+）**：当前是 v24.22.2，目标版本的 `engines.node` 是
   `^24.22.3 || >=26.13.1`。
2. 在面板里更新 DSH 到 0.3.0-rc.1（或按平常的方式装）。插件本身不需要重新安装，但插件行会随
   Host 重启重新加载。
3. 逐项确认（这些是本次改动直接对应的行为）：
   - 面板首页能打开，且 12 个组件都显示为「已挂载」；关闭某个组件后首页把它显示为未启用而不是 404；
   - 规则页、会话页、文件页、预设页、代理页、GitHub 页都能出数据（说明面板 API 没被连接校验挡掉）；
   - 已发布的静态站点用外链能打开（`auth: 'anonymous'` 生效）；
   - 侧栏的插件图标能显示（图标路由匿名生效）；
   - 无限制模式能选中、工具齐全（文档工具行按新包名注册）；
   - 会话列表里冷会话的标题不再是空白；
   - 回撤一条消息后继续 `/compact` 仍然正常（0.8.2 的老回归）。
4. 若某个组件页显示未启用，先看 Host 日志里有没有 `yukari-*` 的加载错误；`ctx.root` 与 `admit`
   两处若没生效，表现分别是「组件全部未挂载」与「所有 API 500」。

## 六、还能更优雅 / 更简化（尚未做）

按「收益 ÷ 风险」排序。前两条要等升级稳定后单独做，不要和这次混在一个提交里。

1. **回撤按钮改用官方槽 `conversation.chat.user-actions`**（0.3.0 新增）：
   现在是把 `conversation.chat.node` 里 `user`/`steering` 条目的 `component` 换掉、再改
   `row.props.actions` 的返回值，靠的是宿主组件内部形状。官方槽只给 `messageId`，
   需要 Host 侧把 `messageId` 反查成 `seq` 与正文；代价是 steering 行不再有按钮（官方槽只覆盖 user 行）。
   建议 0.3.0 稳定后再做，同时把 `engines.dsh` 抬到 `>=0.3.0-rc.1`。
2. **不再支持 0.2.2 之后可以删的兼容层**：
   - `host/rules/index.js` 的 `installBackstop`/`ensureSections`：0.3.0 的 `assemble()` 会在
     瀑布之后恢复 `complete` 段落，且 `renderedSections` 在瀑布之前就被捕获，这层兜底对模型无效；
   - `host/purge/index.js` 的 assemble 包装里「重写章节」那一半：同样无效，只剩 `scrubTools` 有意义；
   - `host/shared/http.js` 的鉴权那一半：路由声明 `auth: 'required'` 后服务器已经挡在前面，只留错误边界；
   - `Session.snapshotEvents()` → `readEvents()`。
3. **浮层改用宿主标准 props**：`useDocumentPortal` / `useDocumentViewport` / `useTheme` / `useMediaQuery`
   可以替掉会话悬停预览、文件预览里自写的 `position: fixed` + `getBoundingClientRect()` 重定位与
   `body[data-ds-dark-theme]` 主题嗅探。属于行为级重构，改细节会变，单独排期。
4. **评估过但建议不做**：用 `sessionQuery.readSurface()` 替掉 `host/rewind/lib/surface.js` 的自写折叠。
   我们用的是纯函数、有回归用例，而 `readSurface` 要处理「活跃会话 / 冷日志」两种来源，
   收益不明确、风险更大。

## 七、风险与未核实

- **未在真实 0.3.0-rc.1 上跑过**：本机没有安装该版本（按约定不动本机），所有结论来自目标版本的
  源码与自带的升级指南；插件侧用完整用例（583 项）与真实 DOM 用例验证了改动本身。
- **Cordis 的 `vendor/` 只核对了生成的 API 目录与源码**，没有在 0.3.0 进程里实测代理行为；
  `ctx.root` 那条结论由 `vendor/cordis/src/reflect.ts` 的代理实现直接推出。
- **Node 版本闸门的位置未核实**：目标仓库的 `apps/cli` 不在这次 sparse checkout 里，
  无法确认低版本 Node 是「安装期拒绝」还是「启动时拒绝」。按 npm 的 `engines` 语义两者都可能发生，
  所以把「先升 Node」写成前置条件。
- **宿主行为的小变化**：`ctx.emit()` 现在一轮跑完再抛 `AggregateError`；我们唯一一处
  `api-session/removed` 没有依赖「后面的监听器不跑」，日志里可能看到聚合错误。
- **会话存储**：SQLite 后端仍需手动启用，默认仍是 JSONL；若将来启用，`host/chats/lib/cleanup.js`
  按目录删日志的兜底要跟着看一遍。

## 八、这次核对用到的关键源码位置（目标版本）

- `vendor/cordis/src/context.ts`、`vendor/cordis/src/reflect.ts`：根上下文符号与代理陷阱。
- `packages/host/webserver/src/index.ts`：`WebRoute.auth` 与 `authorize()`。
- `packages/client/connection/src/rpc.ts`：`admit()` 的入参与返回值。
- `packages/core/system-prompt/src/index.ts`：`assemble()`、`PromptAssembly.systemUpdates/tools`。
- `packages/client/ui-chat/src/client/...`：节点注册、`MessageItem`、`ChatNodeSeat`、`chat-visibility`。
- `packages/client/ui-conversation/src/client/contract/conversation.ts`：View Definition / builder。
- `packages/session/session-projection/src/index.ts`：`getProjectionsFromCache()`。
- `packages/core/session/src/types.ts`：`SESSION_FORMAT_VERSION = 4`。
