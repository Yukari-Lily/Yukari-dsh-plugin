/** 目录选择器的起点：上次加入工作区的那个目录的上一级。跟着浏览器走，不写进配置。 */
const PICKER_DIRECTORY_KEY = 'yukari-dsh-plugin:picker-directory'

/** 记忆里的目录；没有记忆、或浏览器禁用了存储时返回 null。 */
function rememberedDirectory() {
  try {
    return window.localStorage.getItem(PICKER_DIRECTORY_KEY)
  } catch {
    return null
  }
}

/** 记住下一次的起点；传 null 表示清掉。写不进去只影响下次的起点。 */
function rememberDirectory(directory) {
  try {
    if (directory === null) window.localStorage.removeItem(PICKER_DIRECTORY_KEY)
    else window.localStorage.setItem(PICKER_DIRECTORY_KEY, directory)
  } catch (error) {
    console.warn('[yukari] 记忆目录选择器位置失败', error)
  }
}

/** 上一级目录；到根了返回 null。 */
function parentOf(directory) {
  const separator = directory.includes('\\') ? '\\' : '/'
  const trimmed = directory.endsWith(separator) ? directory.slice(0, -1) : directory
  const cut = trimmed.lastIndexOf(separator)
  if (cut === -1) return null
  if (cut === 0) return separator
  // Windows 盘根：`C:\a` 的上一级是 `C:\`，不是 `C:`。
  return trimmed[cut - 1] === ':' ? trimmed.slice(0, cut + 1) : trimmed.slice(0, cut)
}

/**
 * 让目录选择器从上次的位置开始。
 *
 * 宿主的 browse 后端在客户端省略路径时列主目录（`homedir()`，即 `HOME`），三个入口
 * （侧栏添加工作区、对话首页、工作区选择器）都走同一个 `uiWorkspace.listDirectory`。
 * 记忆的是**加入工作区那个目录的上一级**：新建的目录躺在同级里，下次直接可选；
 * 记住最深一级会在目录被移走后让选择器打不开。宿主的组合与实现都不动。
 */
function mountPickerMemory(ctx) {
  const workspace = ctx.uiWorkspace
  const workspaces = ctx.workspaces
  if (workspace === undefined || typeof workspace.listDirectory !== 'function'
    || workspaces === undefined || typeof workspaces.create !== 'function') {
    console.warn('[yukari] 目录选择器或工作区服务不完整，目录选择器保持宿主默认起点')
    return () => {}
  }
  const originalList = workspace.listDirectory
  const originalCreate = workspaces.create
  const list = async (path, signal) => {
    const start = path === undefined ? rememberedDirectory() ?? undefined : path
    try {
      return await originalList.call(workspace, start, signal)
    } catch (error) {
      // 记下的目录已经不在了：这一次如实报错，但不该让它一直挡住下一次打开。
      const missing = ['ENOENT', 'ENOTDIR'].includes(error?.code) || /\b(ENOENT|ENOTDIR)\b|no longer exists|目录不存在/i.test(messageOf(error))
      if (path !== undefined || start === undefined || !missing || signal?.aborted) throw error
      rememberDirectory(null)
      return originalList.call(workspace, undefined, signal)
    }
  }
  const create = async (input) => {
    const created = await originalCreate.call(workspaces, input)
    const parent = parentOf(String(input?.path ?? ''))
    if (parent !== null) rememberDirectory(parent)
    return created
  }
  workspace.listDirectory = list
  workspaces.create = create
  return () => {
    if (workspace.listDirectory === list) workspace.listDirectory = originalList
    if (workspaces.create === create) workspaces.create = originalCreate
  }
}
