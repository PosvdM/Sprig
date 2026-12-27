import type { Dav, Platform } from '../contracts'
import { encodeBase64Bytes } from '../base64'
import { imageType, isImageId } from '../images'
import { SYNC_FOLDER_NAME, isSyncFolderUrl } from './folder'

export const LIBRARY_FILE_NAME = 'library.v1.json'
export const SECRETS_FILE_NAME = 'secrets.v1.json'
export const IMAGE_FOLDER_NAME = 'images'

export class DavError extends Error {
  readonly code:
    | 'INVALID_CONFIG'
    | 'INSECURE_URL'
    | 'AUTH_FAILED'
    | 'REDIRECT_BLOCKED'
    | 'CONFLICT'
    | 'MISSING_FOLDER'
    | 'HTTP_ERROR'
    | 'NETWORK_ERROR'
  readonly status?: number

  constructor(
    code: DavError['code'],
    message: string,
    status?: number,
  ) {
    super(message)
    this.name = 'DavError'
    this.code = code
    this.status = status
  }
}

/**
 * 允许使用 HTTP 的回环主机，与 `src/platform/net.ts` 的白名单一致。
 * 平台层和 Tauri 权限只放行这两个主机，其他回环地址在这里同样拒绝。
 */
export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === 'localhost' || lower === '127.0.0.1'
}

/**
 * Validate that a URL uses HTTPS or loopback HTTP without embedded credentials,
 * returning its canonical origin (`scheme://host[:port]`).
 */
export function validateSafeOrigin(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return null
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return null
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return null
  }
  if (parsed.protocol === 'https:') {
    return parsed.origin
  }
  if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) {
    return parsed.origin
  }
  return null
}

export interface ResolvedDavConfig {
  baseDirUrl: string
  /** Whether `baseDirUrl` ends in the `sprig/` folder, the only directory sync may create; see `davMkcol`. */
  creatable: boolean
  libraryUrl: string
  secretsUrl: string
  /** The folder of the images, with a trailing slash. */
  imagesUrl: string
  authHeader: string
  passphrase: string | null
}

function buildBasicAuthHeader(username: string, password: string): string {
  const utf8 = new TextEncoder().encode(`${username}:${password}`)
  return `Basic ${encodeBase64Bytes(utf8)}`
}

export function resolveDavConfig(config: Dav): ResolvedDavConfig {
  if (!config || typeof config !== 'object') {
    throw new DavError('INVALID_CONFIG', 'WebDAV 配置缺失')
  }
  if (typeof config.url !== 'string' || config.url.trim().length === 0) {
    throw new DavError('INVALID_CONFIG', 'WebDAV 地址未配置')
  }
  let parsed: URL
  try {
    parsed = new URL(config.url.trim())
  } catch {
    throw new DavError('INVALID_CONFIG', 'WebDAV 地址格式无效')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new DavError('INSECURE_URL', 'WebDAV 地址不可内嵌凭据，请通过用户名和密码字段配置')
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new DavError('INVALID_CONFIG', 'WebDAV 目录地址不可包含查询参数或片段')
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
    throw new DavError('INSECURE_URL', 'WebDAV 仅允许使用 HTTPS 或本机回环 HTTP 地址')
  }
  if (typeof config.username !== 'string' || config.username.trim().length === 0) {
    throw new DavError('INVALID_CONFIG', 'WebDAV 用户名未配置')
  }
  if (typeof config.password !== 'string' || config.password.length === 0) {
    throw new DavError('INVALID_CONFIG', 'WebDAV 密码未配置')
  }

  const normalized = new URL(parsed.href)
  if (!normalized.pathname.endsWith('/')) {
    normalized.pathname = `${normalized.pathname}/`
  }

  const passphrase =
    typeof config.passphrase === 'string' && config.passphrase.trim().length > 0
      ? config.passphrase
      : null

  return {
    baseDirUrl: normalized.href,
    creatable: isSyncFolderUrl(normalized.href),
    libraryUrl: new URL(LIBRARY_FILE_NAME, normalized).href,
    secretsUrl: new URL(SECRETS_FILE_NAME, normalized).href,
    imagesUrl: new URL(`${IMAGE_FOLDER_NAME}/`, normalized).href,
    authHeader: buildBasicAuthHeader(config.username, config.password),
    passphrase,
  }
}

export type DavGetResult =
  | { exists: false; etag: null; lastModified: null; body: null }
  | { exists: true; etag: string | null; lastModified: string | null; body: string }

const REDIRECT_HINT = '为避免把密码发往其他地址已拒绝。请改填服务器实际使用的地址（常见原因：缺少 WebDAV 路径前缀、应使用 HTTPS 或另一个域名）'

/** `folder` is the name of the folder a MKCOL was to create. */
function mapHttpError(status: number, operation: 'GET' | 'PUT' | 'MKCOL' | 'PROPFIND' | 'DELETE', folder = SYNC_FOLDER_NAME): DavError {
  if (status >= 300 && status < 400) {
    return new DavError(
      'REDIRECT_BLOCKED',
      `WebDAV 返回了重定向（HTTP ${status}），${REDIRECT_HINT}`,
      status,
    )
  }
  if (status === 401) {
    return new DavError(
      'AUTH_FAILED',
      'WebDAV 鉴权失败（HTTP 401），请检查用户名和密码',
      status,
    )
  }
  if (status === 403) {
    return new DavError(
      'AUTH_FAILED',
      operation === 'MKCOL'
        ? `没有权限在${folder === SYNC_FOLDER_NAME ? '所填' : '同步'}目录中创建 ${folder} 文件夹（HTTP 403），请检查账号权限，或在服务器上手动创建该文件夹`
        : '没有访问同步目录的权限（HTTP 403），请检查账号权限和地址中的目录',
      status,
    )
  }
  if (operation === 'MKCOL' && status === 409) {
    return new DavError(
      'MISSING_FOLDER',
      '所填目录在服务器上不存在（HTTP 409），请检查「WebDAV 地址」，或先在服务器上创建该目录',
      status,
    )
  }
  if (status === 507) {
    return new DavError(
      'HTTP_ERROR',
      `WebDAV 存储空间不足${operation === 'MKCOL' ? `，无法创建 ${folder} 文件夹` : ''}（HTTP 507）`,
      status,
    )
  }
  if (status === 413) {
    return new DavError(
      'HTTP_ERROR',
      '文件超过服务器允许的大小（HTTP 413），请调大 WebDAV 服务器或反向代理的上传上限',
      status,
    )
  }
  if (status === 412) {
    return new DavError(
      'CONFLICT',
      '远端同步文件已被其他设备更新，发生并发冲突（HTTP 412）',
      status,
    )
  }
  if (operation === 'PUT' && (status === 404 || status === 409)) {
    // Servers answer a PUT into a missing collection with 409 (RFC 4918) or 404.
    return new DavError(
      'MISSING_FOLDER',
      `同步目录在服务器上不存在或无法写入（HTTP ${status}），请检查「WebDAV 地址」`,
      status,
    )
  }
  if (status === 409) {
    return new DavError('CONFLICT', `WebDAV ${operation} 请求冲突（HTTP 409）`, status)
  }
  if (status === 405 || status === 501) {
    return new DavError(
      'HTTP_ERROR',
      `远端服务不支持所需的 WebDAV 方法（HTTP ${status}）`,
      status,
    )
  }
  if (status === 429) {
    return new DavError(
      'HTTP_ERROR',
      'WebDAV 请求过于频繁（HTTP 429），请稍后重试',
      status,
    )
  }
  if (status >= 500 && status < 600) {
    return new DavError(
      'HTTP_ERROR',
      `WebDAV 服务端异常（HTTP ${status}），请稍后重试`,
      status,
    )
  }
  return new DavError(
    'HTTP_ERROR',
    `WebDAV ${operation} 请求失败（HTTP ${status}）`,
    status,
  )
}

async function cancelBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel()
  } catch {
    // Ignore body cancellation failures when discarding unused responses.
  }
}

/** Runs one request and replaces what it throws. `failure` is the message for anything but a redirect. */
async function safely<T>(
  request: () => Promise<T>,
  failure = 'WebDAV 网络请求失败（网络断开、服务不可达或触发禁止的重定向）',
): Promise<T> {
  try {
    return await request()
  } catch (err) {
    // Map explicit redirect rejections from platform fetch wrappers without forwarding raw details.
    if (err instanceof Error && err.message.includes('重定向')) {
      throw new DavError('REDIRECT_BLOCKED', `WebDAV 返回了重定向，${REDIRECT_HINT}`)
    }
    // Do not forward raw fetch errors, which may contain URLs or credentials.
    throw new DavError('NETWORK_ERROR', failure)
  }
}

const safeFetch = (platform: Platform, url: string, init: RequestInit): Promise<Response> =>
  safely(() => platform.fetch(url, { ...init, redirect: 'error' }))

export async function davGet(
  platform: Platform,
  url: string,
  authHeader: string,
): Promise<DavGetResult> {
  const res = await safeFetch(platform, url, {
    method: 'GET',
    headers: {
      Authorization: authHeader,
      'Cache-Control': 'no-cache',
    },
  })

  if (res.status === 404) {
    await cancelBody(res)
    return { exists: false, etag: null, lastModified: null, body: null }
  }
  if (res.status !== 200) {
    await cancelBody(res)
    throw mapHttpError(res.status, 'GET')
  }

  let body: string
  try {
    body = await res.text()
  } catch {
    throw new DavError('NETWORK_ERROR', '读取 WebDAV 响应内容失败')
  }

  const etag = res.headers.get('etag')?.trim() || null
  const lastModified = res.headers.get('last-modified')?.trim() || null
  return { exists: true, etag, lastModified, body }
}

export interface DavPutPrecondition {
  remoteExisted: boolean
  etag: string | null
  lastModified: string | null
}

export type DavPutResult =
  | { ok: true; etag: string | null }
  | { ok: false; conflict: true; status: number }

export async function davPut(
  platform: Platform,
  url: string,
  authHeader: string,
  body: string,
  precondition: DavPutPrecondition,
): Promise<DavPutResult> {
  const headers: Record<string, string> = {
    Authorization: authHeader,
    'Content-Type': 'application/json; charset=utf-8',
  }

  if (!precondition.remoteExisted) {
    headers['If-None-Match'] = '*'
  } else if (precondition.etag) {
    headers['If-Match'] = precondition.etag
  } else if (precondition.lastModified) {
    headers['If-Unmodified-Since'] = precondition.lastModified
  }

  const res = await safeFetch(platform, url, {
    method: 'PUT',
    headers,
    body,
  })

  if (res.status === 200 || res.status === 201 || res.status === 204) {
    await cancelBody(res)
    return { ok: true, etag: res.headers.get('etag')?.trim() || null }
  }
  if (res.status === 412) {
    await cancelBody(res)
    return { ok: false, conflict: true, status: 412 }
  }
  await cancelBody(res)
  throw mapHttpError(res.status, 'PUT')
}

/**
 * Creates the sync folder itself, or the image folder in it, with one MKCOL request. Only a
 * directory whose last path segment is `sprig` or `images` is accepted, so sync never creates the
 * parent directory the user entered or any level above it; a missing parent fails with
 * `MISSING_FOLDER` (HTTP 409).
 *
 * MKCOL never overwrites: on an existing resource the server answers 405 (RFC 4918), which is
 * reported as `'exists'`, so another device creating the folder at the same time is not an error.
 * The request carries the same Authorization header as GET and PUT, goes only to `url` and refuses
 * redirects like every other request here.
 */
export async function davMkcol(
  platform: Platform,
  url: string,
  authHeader: string,
): Promise<'created' | 'exists'> {
  const folder = isSyncFolderUrl(url) ? SYNC_FOLDER_NAME : IMAGE_FOLDER_NAME
  if (!url.endsWith(`/${folder}/`)) {
    throw new DavError('INVALID_CONFIG', `只能自动创建 ${SYNC_FOLDER_NAME} 和 ${IMAGE_FOLDER_NAME} 文件夹`)
  }
  const res = await safeFetch(platform, url, {
    method: 'MKCOL',
    headers: { Authorization: authHeader },
  })
  await cancelBody(res)
  if (res.status === 201 || res.status === 200 || res.status === 204) return 'created'
  if (res.status === 405) return 'exists'
  throw mapHttpError(res.status, 'MKCOL', folder)
}

const LIST_BODY = '<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:getcontentlength/></D:prop></D:propfind>'

/**
 * The images in a folder with the size in bytes the server reports, undefined when it reports none.
 * Null when the folder does not exist. Other files are left out.
 *
 * A listing can come in pages: 坚果云 returns at most 750 entries and gives the address of the next
 * page in a `Link` header. Only the query of that address is used, so the credentials go nowhere but
 * to `url`. A page that fails fails the listing, because an image missing from it is uploaded again.
 */
export async function davListImages(
  platform: Platform,
  url: string,
  authHeader: string,
): Promise<Map<string, number | undefined> | null> {
  const sizes = new Map<string, number | undefined>()
  const pages = new Set<string>()
  let page: string | undefined = ''
  while (page !== undefined && !pages.has(page)) {
    const address = new URL(url)
    address.search = page
    const res = await safeFetch(platform, address.href, {
      method: 'PROPFIND',
      headers: { Authorization: authHeader, Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
      body: LIST_BODY,
    })
    if (res.status !== 207) {
      await cancelBody(res)
      if (res.status === 404 && !pages.size) return null
      throw mapHttpError(res.status, 'PROPFIND')
    }
    const xml = await safely(() => res.text())
    // An id has no character that XML or a URL would escape, so the names can be read as they are.
    for (const entry of xml.split(/<\/(?:[\w.-]+:)?response\s*>/)) {
      const id = /\/([0-9a-f]{64}\.\w+)\s*</.exec(entry)?.[1]
      const size = /getcontentlength[^>]*>\s*(\d+)/.exec(entry)?.[1]
      if (isImageId(id)) sizes.set(id, size ? Number(size) : undefined)
    }
    pages.add(page)
    page = /<[^>?]*(\?[^>]*)>\s*;[^,]*\brel="?next(?![\w-])/i.exec(res.headers.get('link') ?? '')?.[1]
  }
  return sizes
}

/** Uploads the stored image `id`. A file with that name can only have the same content, so it may be replaced. */
export async function davPutImage(platform: Platform, url: string, authHeader: string, id: string): Promise<void> {
  const headers = { Authorization: authHeader, 'Content-Type': imageType(id) }
  const res = await safely(() => platform.images.send(url, { method: 'PUT', headers, body: [{ image: id }] }))
  await cancelBody(res)
  if (res.status !== 200 && res.status !== 201 && res.status !== 204) throw mapHttpError(res.status, 'PUT')
}

/** Downloads the image `id`. It is not saved when the server does not have it (404) or its content does not match the id (200). */
export async function davGetImage(platform: Platform, url: string, authHeader: string, id: string): Promise<{ status: number; saved: boolean }> {
  const { status, saved } = await safely(
    () => platform.images.receive(id, url, { Authorization: authHeader }),
    '图片下载或保存失败，请检查网络和本机的存储空间',
  )
  if (status !== 200 && status !== 404) throw mapHttpError(status, 'GET')
  return { status, saved }
}

/** Succeeds when the file is already gone. */
export async function davDelete(platform: Platform, url: string, authHeader: string): Promise<void> {
  const res = await safeFetch(platform, url, { method: 'DELETE', headers: { Authorization: authHeader } })
  await cancelBody(res)
  if (!res.ok && res.status !== 404) throw mapHttpError(res.status, 'DELETE')
}
