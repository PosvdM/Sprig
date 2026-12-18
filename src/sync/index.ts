import type { Dav, Library, Platform } from '../contracts'
import { DavError, davGet, davPut, resolveDavConfig } from './dav'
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
 * Synchronize plaintext Library data and optional passphrase-encrypted API keys
 * with a WebDAV directory using conditional GET/PUT optimistic concurrency control.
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

    const putRes = await davPut(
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
