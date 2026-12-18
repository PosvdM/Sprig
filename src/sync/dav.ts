import type { Dav, Platform } from '../contracts'
import { SYNC_FOLDER_NAME, isSyncFolderUrl } from './folder'

export const LIBRARY_FILE_NAME = 'library.v1.json'
export const SECRETS_FILE_NAME = 'secrets.v1.json'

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
  authHeader: string
  passphrase: string | null
}

export function encodeBase64Bytes(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize)
    binary += String.fromCharCode(...chunk)
  }
  return btoa(binary)
}

export function decodeBase64Bytes(base64: string): Uint8Array {
  if (typeof base64 !== 'string' || base64.length === 0 || base64.length % 4 !== 0) {
    throw new Error('Invalid base64 input')
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new Error('Invalid base64 characters')
  }
  const binary = atob(base64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i)
  }
  return out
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
    authHeader: buildBasicAuthHeader(config.username, config.password),
    passphrase,
  }
}

export type DavGetResult =
  | { exists: false; etag: null; lastModified: null; body: null }
  | { exists: true; etag: string | null; lastModified: string | null; body: string }

const REDIRECT_HINT = '为避免把密码发往其他地址已拒绝。请改填服务器实际使用的地址（常见原因：缺少 WebDAV 路径前缀、应使用 HTTPS 或另一个域名）'

function mapHttpError(status: number, operation: 'GET' | 'PUT' | 'MKCOL'): DavError {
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
        ? `没有权限在所填目录中创建 ${SYNC_FOLDER_NAME} 文件夹（HTTP 403），请检查账号权限，或在服务器上手动创建该文件夹`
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
  if (operation === 'MKCOL' && status === 507) {
    return new DavError(
      'HTTP_ERROR',
      `WebDAV 存储空间不足，无法创建 ${SYNC_FOLDER_NAME} 文件夹（HTTP 507）`,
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
  if (status === 405) {
    return new DavError(
      'HTTP_ERROR',
      '远端服务不支持所需的 WebDAV 方法（HTTP 405）',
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

async function safeFetch(
  platform: Platform,
  url: string,
  init: RequestInit,
): Promise<Response> {
  try {
    return await platform.fetch(url, {
      ...init,
      redirect: 'error',
    })
  } catch (err) {
    // Map explicit redirect rejections from platform fetch wrappers without forwarding raw details.
    if (err instanceof Error && err.message.includes('重定向')) {
      throw new DavError('REDIRECT_BLOCKED', `WebDAV 返回了重定向，${REDIRECT_HINT}`)
    }
    // Do not forward raw fetch errors, which may contain URLs or credentials.
    throw new DavError(
      'NETWORK_ERROR',
      'WebDAV 网络请求失败（网络断开、服务不可达或触发禁止的重定向）',
    )
  }
}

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
 * Creates the sync folder itself with one MKCOL request. Only a directory whose last path segment
 * is `sprig` is accepted, so sync never creates the parent directory the user entered or any level
 * above it; a missing parent fails with `MISSING_FOLDER` (HTTP 409).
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
  if (!isSyncFolderUrl(url) || !url.endsWith('/')) {
    throw new DavError('INVALID_CONFIG', `只能自动创建 ${SYNC_FOLDER_NAME} 文件夹`)
  }
  const res = await safeFetch(platform, url, {
    method: 'MKCOL',
    headers: { Authorization: authHeader },
  })
  await cancelBody(res)
  if (res.status === 201 || res.status === 200 || res.status === 204) return 'created'
  if (res.status === 405) return 'exists'
  throw mapHttpError(res.status, 'MKCOL')
}
