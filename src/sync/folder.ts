// 「WebDAV 地址」与实际同步目录的换算。用户填写父目录，同步文件放在其中的 `sprig/` 文件夹；
// 设置里保存的是实际目录的绝对地址。本文件不依赖同步模块的其他部分，应用外壳可以直接引用而不拖入同步代码。

/** 同步文件夹的名称，也是同步时唯一允许自动创建的目录。 */
export const SYNC_FOLDER_NAME = 'sprig'

function parse(raw: string): URL | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    return new URL(trimmed)
  } catch {
    return null
  }
}

/** 去掉路径末尾的所有斜杠后按 `/` 切分，根路径返回空数组。 */
function segments(url: URL): string[] {
  return url.pathname.replace(/\/+$/, '').split('/').filter((part, i) => i > 0 || part !== '')
}

/** 地址路径的最后一段是否为 `sprig`（区分大小写，忽略末尾斜杠）。 */
export function isSyncFolderUrl(raw: string): boolean {
  const url = parse(raw)
  return !!url && segments(url).at(-1) === SYNC_FOLDER_NAME
}

/**
 * 把「WebDAV 地址」的输入换算成实际同步目录（路径以 `/` 结尾）：在所填目录下追加 `sprig/`；
 * 所填地址的最后一段已是 `sprig` 时原样使用，因此粘贴完整的同步目录不会重复追加。
 * 空输入或无法解析时返回 null。查询参数和片段原样保留，由地址校验报错。
 */
export function syncFolderUrl(input: string): string | null {
  const url = parse(input)
  if (!url) return null
  const parts = segments(url)
  const base = parts.length ? `/${parts.join('/')}` : ''
  url.pathname = parts.at(-1) === SYNC_FOLDER_NAME ? `${base}/` : `${base}/${SYNC_FOLDER_NAME}/`
  return url.href
}

/**
 * 已保存的同步目录在「WebDAV 地址」中显示的内容：
 * - `kind: 'parent'`：目录是某个父目录下的 `sprig/`，显示父目录。
 * - `kind: 'folder'`：目录本身以 `sprig` 结尾，但去掉一层后无法换算回来（如 `.../sprig/sprig/`），显示完整目录。
 * - `kind: 'custom'`：旧版本保存的自定义目录，最后一段不是 `sprig`，显示完整目录；地址不变时继续使用该目录。
 * 空地址返回 `kind: 'none'`。
 */
export function syncAddressInput(stored: string): { kind: 'none' | 'parent' | 'folder' | 'custom'; value: string } {
  const trimmed = stored.trim()
  const url = parse(trimmed)
  if (!url) return { kind: trimmed ? 'custom' : 'none', value: trimmed }
  const parts = segments(url)
  if (parts.at(-1) !== SYNC_FOLDER_NAME) return { kind: 'custom', value: trimmed }
  const dir = syncFolderUrl(trimmed)
  const parent = new URL(url.href)
  parent.pathname = `/${parts.slice(0, -1).map(p => `${p}/`).join('')}`
  if (syncFolderUrl(parent.href) === dir) return { kind: 'parent', value: parent.href }
  return { kind: 'folder', value: dir ?? trimmed }
}
