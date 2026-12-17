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
import { syncSecrets } from './secrets'

export { mergeLibraries } from './merge'
export {
  getKeySyncStatus,
  KEY_SYNC_STATUS_KEY,
  type KeySyncState,
  type KeySyncStatus,
} from './secrets'
export { DavError } from './dav'
export { LibraryFormatError } from './schema'
export { SecretsFormatError, WrongPassphraseError } from './crypto'

const MAX_CONFLICT_RETRIES = 4

/**
 * Synchronize plaintext Library data and optional passphrase-encrypted API keys
 * with a WebDAV directory using conditional GET/PUT optimistic concurrency control.
 */
export async function syncDav(
  platform: Platform,
  config: Dav,
  library: Library,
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

  // Sync optional encrypted API keys against the merged library.
  // Empty or wrong passphrase must still succeed for plaintext library sync.
  await syncSecrets(
    platform,
    resolved.secretsUrl,
    resolved.authHeader,
    resolved.passphrase,
    mergedUploaded,
  )

  return restoreLocalActiveState(mergedUploaded, pendingMessages, activeTopicLeaves)
}
