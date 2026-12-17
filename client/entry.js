window.__ModuleLoader__.load({
  id: 'yukari-dsh-plugin',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    const h = React.createElement
    // 旧宿主没有 Tooltip：按钮照常工作，只少一条提示。
    const Tooltip = primitives.Tooltip ?? (({ children }) => children)
    // 面板内的文件预览复用宿主的 markdown 渲染件：原生文档预览用的就是它。
    const MarkdownView = primitives.MarkdownText ?? null

    /** Locale namespace of the merged panel. */
    const NS = 'yukari'
    /** Sidebar list id, and the key of the matching main panel. */
    const PANEL_ID = 'yukari'

    /** Host endpoints, one per merged subsystem. */
    const API = {
      overview: '/yukari/api/overview',
      update: '/yukari/api/update',
      restart: '/yukari/api/restart',
      icon: '/yukari/api/icon',
      chats: '/chat-manager/api',
      runtime: '/dshctl/api',
      sites: '/publish/api',
      proxy: '/ssproxy/api',
      purge: '/purge/api',
      files: '/files/api',
      rules: '/rules/api',
      skills: '/skills/api',
      presets: '/presets/api',
      github: '/github/api',
      browser: '/browser/api',
      rewind: '/rewind/api',
    }

    // @include locale/zh.js
    // @include locale/en.js
    // @include styles/panel.css as styles
    // @include shared/helpers.js
    // @include shared/icons.js
    // @include shared/components.js
    // @include tabs/overview.js
    // @include styles/browser.css as CAST_STYLES
    // @include browser/stream.js
    // @include browser/input.js
    // @include browser/sidebar.js
    // @include tabs/browser.js
    // @include tabs/chats.js
    // @include tabs/sites.js
    // @include tabs/files.js
    // @include tabs/proxy.js
    // @include tabs/github.js
    // @include tabs/rules.js
    // @include tabs/purge.js
    // @include tabs/runtime.js
    // @include tabs/skills.js
    // @include tabs/presets.js
    // @include shell.js
    // @include styles/rewind.css as REWIND_STYLES
    // @include rewind.js
    // @include picker.js

    return {
      inject: ['slots', 'locale', 'uiWorkspace', 'workspaces'],
      // 地址解析与失败整理单独暴露，方便真实 DOM 用例直接断言；宿主只读 inject 与 apply。
      resolveLinkBase,
      updateTargetLabel,
      failureOf,
      retryable,
      hostText,
      actionKeyOf,
      rewindHiddenRange,
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, 'en', en))
        ctx.effect(() => ctx.locale.register(NS, 'zh-CN', zh))
        ctx.effect(() => ctx.locale.register(NS, 'zh', zh))
        const t = ctx.locale.bind(NS)
        const ui = {
          openSession: (id) => {
            if (ctx.uiWorkspace === undefined || typeof ctx.uiWorkspace.openSession !== 'function') {
              throw new Error('uiWorkspace is unavailable')
            }
            ctx.uiWorkspace.openSession(id)
          },
        }
        ctx.effect(() =>
          ctx.slots.inject('main', () =>
            ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS }, (props) => h(YukariPanel, { ...props, t, ui })),
          ),
        )
        ctx.effect(() =>
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 20, locale: NS, label: () => t('title') }, PanelIcon),
          ),
        )
        registerAgentBrowser(ctx, t)
        // 会话回撤：接管用户消息操作行、按区间隐藏被撤的行。
        ctx.effect(() => mountRewind(ctx, t), 'yukari-rewind: rows')
        // 目录选择器：省略路径时从记忆里的目录开始。
        ctx.effect(() => mountPickerMemory(ctx), 'yukari: picker memory')
      },
    }
  },
})
