import type { Dav, Library, Platform } from '../contracts'
import { DavError, davGet, davMkcol, davPut, resolveDavConfig, type DavPutResult } from './dav'
import { SYNC_FOLDER_NAME } from './folder'
import { mergeLibraries } from './merge'
import {
  canonicalJson,
  emptyLibrary,
  parseRemoteLibraryDocument,
  prepareUploadLibrary,
  restoreLocalActiveState,
  sanitizeLibraryLenient,
  serializeLibraryDocument,
} from './schema'
import { computeKeyScope, syncSecrets, type IsCurrent } from './secrets'

export { mergeLibraries } from './merge'
export {
  getKeySyncStatus,
  parseKeySyncStatus,
  suspendKeyBaselines,
  KEY_SYNC_STATUS_KEY,
  type KeySyncState,
  type IsCurrent,
  type KeySyncStatus,
} from './secrets'
export { DavError } from './dav'
export { syncImages, type ImageSyncOptions, type ImageSyncResult } from './images'
export { LibraryFormatError } from './schema'
export { SecretsFormatError, WrongPassphraseError } from './crypto'

const MAX_CONFLICT_RETRIES = 4

/**
 * `current`: returns false once the target of this run is no longer the saved sync target. From then
 * on the run writes nothing on this device (API Keys, key baselines, key status) and no secrets
 * file; see `IsCurrent`. The caller still has to discard the returned library.
 */
export type SyncRunOptions = { current?: IsCurrent }

/**
 * Whether a failed MKCOL may still be followed by one more GET and PUT: the folder can exist even
 * though this device could not create it (another device created it, or the server refuses MKCOL
 * on existing folders). Errors that would repeat on the next request end the sync at once.
 */
function retryAfterMkcol(error: DavError): boolean {
  if (error.code === 'MISSING_FOLDER' || error.code === 'REDIRECT_BLOCKED' || error.code === 'NETWORK_ERROR') return false
  return error.status !== 401
}

/**
 * Synchronize plaintext Library data and optional passphrase-encrypted API keys
 * with a WebDAV directory using conditional GET/PUT optimistic concurrency control.
 *
 * When the first write of `library.v1.json` fails because the directory is missing (PUT answers
 * 404 or 409 after GET found no file), and the directory is a `sprig/` folder, the folder is
 * created with one MKCOL (see `davMkcol`) and the sync starts over with a fresh GET. The retried
 * PUT keeps `If-None-Match: *`, so a file another device uploaded in the meantime is merged and
 * never overwritten. Directories with another name (saved by older versions) are never created.
 */
export async function syncDav(
  platform: Platform,
  config: Dav,
  library: Library,
  options: SyncRunOptions = {},
): Promise<Library> {
  const resolved = resolveDavConfig(config)
  const sanitizedLocal = sanitizeLibraryLenient(library)
  const { uploadable, pendingMessages, activeTopicLeaves } = prepareUploadLibrary(sanitizedLocal)

  let mergedUploaded: Library | null = null
  let folderTried = false
  let mkcolError: DavError | null = null

  for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
    const remoteRes = await davGet(platform, resolved.libraryUrl, resolved.authHeader)
    const remoteLibrary = remoteRes.exists
      ? parseRemoteLibraryDocument(remoteRes.body)
      : emptyLibrary()

    const candidateMerged = mergeLibraries(remoteLibrary, uploadable)
    const canonicalRemote = mergeLibraries(remoteLibrary, emptyLibrary())
    const needsPut =
      !remoteRes.exists ||
      canonicalJson(canonicalRemote) !== canonicalJson(candidateMerged)

    if (!needsPut) {
      mergedUploaded = candidateMerged
      break
    }

    let putRes: DavPutResult
    try {
      putRes = await davPut(
        platform,
        resolved.libraryUrl,
        resolved.authHeader,
        serializeLibraryDocument(candidateMerged),
        {
          remoteExisted: remoteRes.exists,
          etag: remoteRes.etag,
          lastModified: remoteRes.lastModified,
        },
      )
    } catch (err) {
      if (!(err instanceof DavError) || err.code !== 'MISSING_FOLDER' || remoteRes.exists) throw err
      if (!resolved.creatable) {
        throw new DavError(
          'MISSING_FOLDER',
          `同步目录在服务器上不存在（HTTP ${err.status}）。Sprig 只自动创建名为 ${SYNC_FOLDER_NAME} 的文件夹，请在服务器上创建该目录，或检查「WebDAV 地址」`,
          err.status,
        )
      }
      if (folderTried) throw mkcolError ?? err
      folderTried = true
      try {
        await davMkcol(platform, resolved.baseDirUrl, resolved.authHeader)
      } catch (mkErr) {
        if (!(mkErr instanceof DavError) || !retryAfterMkcol(mkErr)) throw mkErr
        mkcolError = mkErr
      }
      // Creating the folder is not a conflict retry; start over with a fresh GET.
      attempt--
      continue
    }

    if (putRes.ok) {
      mergedUploaded = candidateMerged
      break
    }
    // 412 conflict: loop to re-GET the latest remote file and re-merge.
  }

  if (!mergedUploaded) {
    throw new DavError('CONFLICT', '普通数据同步并发冲突过多，请稍后重试', 412)
  }

  // API Key 同步的结果只记录在 sync:keyStatus。口令为空或错误、密钥文件损坏、网络或 HTTP 错误以及
  // 412 重试耗尽时，已合并的普通数据照常返回，由调用方应用到本机。
  try {
    const scope = await computeKeyScope(resolved.secretsUrl, config.username)
    await syncSecrets(
      platform,
      resolved.secretsUrl,
      resolved.authHeader,
      resolved.passphrase,
      mergedUploaded,
      scope,
      options.current,
    )
  } catch {
    // syncSecrets records its own failures; nothing here may block the plaintext result.
  }

  return restoreLocalActiveState(mergedUploaded, pendingMessages, activeTopicLeaves)
}
