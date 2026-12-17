import type { Library, Platform, Provider } from '../contracts'
import {
  computeSecretDigest,
  decryptSecretsEnvelope,
  encryptSecretsPayload,
  randomSaltBase64,
  SECRETS_DOCUMENT_VERSION,
  SecretsFormatError,
  WrongPassphraseError,
  type SecretEntry,
} from './crypto'
import { DavError, davGet, davPut, validateSafeOrigin } from './dav'

export const KEY_SYNC_STATUS_KEY = 'sync:keyStatus'
const KEY_SYNC_META_KEY = 'sync:keyMeta'
const MAX_CONFLICT_RETRIES = 4

export type KeySyncState = 'idle' | 'skipped' | 'ok' | 'wrong_passphrase' | 'error'

export interface KeySyncStatus {
  state: KeySyncState
  updated: number
  message: string
  importedCount?: number
  uploadedCount?: number
  skippedOriginMismatch?: string[]
}

interface StoredKeyMeta {
  providerId: string
  origin: string
  salt: string
  hash: string
  updated: number
}

function secretKeyName(providerId: string): string {
  return `api:${providerId}`
}

function originKeyName(providerId: string): string {
  return `origin:${providerId}`
}

function compositeKey(providerId: string, origin: string): string {
  return `${providerId}\0${origin}`
}

function sortEntries(entries: SecretEntry[]): SecretEntry[] {
  return [...entries].sort((a, b) => {
    const ka = compositeKey(a.providerId, a.origin)
    const kb = compositeKey(b.providerId, b.origin)
    return ka < kb ? -1 : ka > kb ? 1 : 0
  })
}

function entriesEqual(a: SecretEntry[], b: SecretEntry[]): boolean {
  const sa = sortEntries(a)
  const sb = sortEntries(b)
  if (sa.length !== sb.length) return false
  for (let i = 0; i < sa.length; i++) {
    if (
      sa[i].providerId !== sb[i].providerId ||
      sa[i].origin !== sb[i].origin ||
      sa[i].apiKey !== sb[i].apiKey ||
      sa[i].updated !== sb[i].updated
    ) {
      return false
    }
  }
  return true
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

async function writeKeySyncStatus(platform: Platform, status: KeySyncStatus): Promise<void> {
  await platform.set(KEY_SYNC_STATUS_KEY, JSON.stringify(status))
}

export async function getKeySyncStatus(platform: Platform): Promise<KeySyncStatus> {
  const raw = await platform.get(KEY_SYNC_STATUS_KEY)
  if (!raw) {
    return { state: 'idle', updated: 0, message: '' }
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainRecord(parsed)) {
      return { state: 'idle', updated: 0, message: '' }
    }
    const state = parsed.state
    if (
      state !== 'idle' &&
      state !== 'skipped' &&
      state !== 'ok' &&
      state !== 'wrong_passphrase' &&
      state !== 'error'
    ) {
      return { state: 'idle', updated: 0, message: '' }
    }
    const status: KeySyncStatus = {
      state,
      updated: typeof parsed.updated === 'number' && Number.isFinite(parsed.updated) ? parsed.updated : 0,
      message: typeof parsed.message === 'string' ? parsed.message : '',
    }
    if (typeof parsed.importedCount === 'number' && Number.isFinite(parsed.importedCount)) {
      status.importedCount = parsed.importedCount
    }
    if (typeof parsed.uploadedCount === 'number' && Number.isFinite(parsed.uploadedCount)) {
      status.uploadedCount = parsed.uploadedCount
    }
    if (
      Array.isArray(parsed.skippedOriginMismatch) &&
      parsed.skippedOriginMismatch.every((id) => typeof id === 'string')
    ) {
      status.skippedOriginMismatch = [...parsed.skippedOriginMismatch]
    }
    return status
  } catch {
    return { state: 'idle', updated: 0, message: '' }
  }
}

async function readKeyMeta(platform: Platform): Promise<Map<string, StoredKeyMeta>> {
  const map = new Map<string, StoredKeyMeta>()
  const raw = await platform.get(KEY_SYNC_META_KEY)
  if (!raw) return map
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return map
    for (const item of parsed) {
      if (
        isPlainRecord(item) &&
        typeof item.providerId === 'string' &&
        item.providerId.length > 0 &&
        typeof item.origin === 'string' &&
        typeof item.salt === 'string' &&
        typeof item.hash === 'string' &&
        typeof item.updated === 'number' &&
        Number.isFinite(item.updated)
      ) {
        map.set(item.providerId, {
          providerId: item.providerId,
          origin: item.origin,
          salt: item.salt,
          hash: item.hash,
          updated: item.updated,
        })
      }
    }
  } catch {
    return map
  }
  return map
}

async function writeKeyMeta(platform: Platform, map: Map<string, StoredKeyMeta>): Promise<void> {
  const list = Array.from(map.values()).sort((a, b) =>
    a.providerId < b.providerId ? -1 : a.providerId > b.providerId ? 1 : 0,
  )
  await platform.set(KEY_SYNC_META_KEY, JSON.stringify(list))
}

async function matchesMeta(
  meta: StoredKeyMeta | undefined,
  providerId: string,
  origin: string,
  apiKey: string,
): Promise<boolean> {
  if (!meta || meta.origin !== origin) return false
  const digest = await computeSecretDigest(meta.salt, providerId, origin, apiKey)
  return digest === meta.hash
}

function buildActiveProviderMap(library: Library): Map<string, { provider: Provider; origin: string }> {
  const active = new Map<string, { provider: Provider; origin: string }>()
  for (const provider of library.providers) {
    if (provider.deleted === true) continue
    const origin = validateSafeOrigin(provider.baseUrl)
    if (!origin) continue
    active.set(provider.id, { provider, origin })
  }
  return active
}

export async function syncSecrets(
  platform: Platform,
  secretsUrl: string,
  authHeader: string,
  passphrase: string | null,
  mergedLibrary: Library,
): Promise<void> {
  if (!passphrase) {
    await writeKeySyncStatus(platform, {
      state: 'skipped',
      updated: Date.now(),
      message: '未配置同步口令，已跳过 API Key 加密同步',
    })
    return
  }

  const activeProviders = buildActiveProviderMap(mergedLibrary)
  const existingMeta = await readKeyMeta(platform)

  for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
    let remoteRes
    try {
      remoteRes = await davGet(platform, secretsUrl, authHeader)
    } catch (err) {
      await writeKeySyncStatus(platform, {
        state: 'error',
        updated: Date.now(),
        message: err instanceof Error ? err.message : '读取远端加密密钥文件失败',
      })
      throw err
    }

    let remoteEntries: SecretEntry[] = []
    if (remoteRes.exists) {
      try {
        const decrypted = await decryptSecretsEnvelope(remoteRes.body, passphrase)
        remoteEntries = decrypted.entries
      } catch (err) {
        if (err instanceof WrongPassphraseError) {
          // Wrong passphrase must not throw, overwrite remote ciphertext, or modify local keys.
          await writeKeySyncStatus(platform, {
            state: 'wrong_passphrase',
            updated: Date.now(),
            message: '同步口令错误，无法解密远端 API Key；已保留远端密文与本机 Key',
          })
          return
        }
        const message =
          err instanceof SecretsFormatError ? err.message : '远端加密密钥文件校验失败'
        await writeKeySyncStatus(platform, {
          state: 'error',
          updated: Date.now(),
          message,
        })
        throw err
      }
    }

    const remoteByComposite = new Map<string, SecretEntry>()
    const remoteOriginsByProvider = new Map<string, Set<string>>()
    for (const entry of remoteEntries) {
      const ck = compositeKey(entry.providerId, entry.origin)
      const prev = remoteByComposite.get(ck)
      if (!prev || entry.updated > prev.updated) {
        remoteByComposite.set(ck, entry)
      }
      let origins = remoteOriginsByProvider.get(entry.providerId)
      if (!origins) {
        origins = new Set<string>()
        remoteOriginsByProvider.set(entry.providerId, origins)
      }
      origins.add(entry.origin)
    }

    const mergedByComposite = new Map<string, SecretEntry>(remoteByComposite)
    const pendingImports: Array<{ providerId: string; origin: string; apiKey: string; updated: number }> = []
    const syncedEntriesForMeta: Array<{ providerId: string; origin: string; apiKey: string; updated: number }> = []
    const skippedOriginMismatch = new Set<string>()
    let uploadedCount = 0

    // Track non-deleted providers with unsafe or invalid baseUrls that hold local or remote keys.
    for (const provider of mergedLibrary.providers) {
      if (provider.deleted === true || activeProviders.has(provider.id)) continue
      const localKey = await platform.getSecret(secretKeyName(provider.id))
      if ((localKey && localKey.length > 0) || remoteOriginsByProvider.has(provider.id)) {
        skippedOriginMismatch.add(provider.id)
      }
    }

    for (const [providerId, { provider, origin }] of activeProviders.entries()) {
      const localKey = await platform.getSecret(secretKeyName(providerId))
      const rawBoundOrigin = await platform.get(originKeyName(providerId))
      const boundOrigin = rawBoundOrigin ? validateSafeOrigin(rawBoundOrigin) : null
      const ck = compositeKey(providerId, origin)
      const remoteEntry = remoteByComposite.get(ck)
      const meta = existingMeta.get(providerId)

      const remoteOrigins = remoteOriginsByProvider.get(providerId)
      const hasOnlyOtherRemoteOrigins =
        !remoteEntry &&
        remoteOrigins !== undefined &&
        Array.from(remoteOrigins).some((rOrigin) => rOrigin !== origin)
      if (hasOnlyOtherRemoteOrigins) {
        skippedOriginMismatch.add(providerId)
      }

      if (localKey && localKey.length > 0) {
        if (boundOrigin !== origin) {
          // If the local key was previously synced for the old origin (not hand-entered locally)
          // and remote has a verified entry for the new origin, update cleanly.
          if (
            boundOrigin &&
            remoteEntry &&
            (await matchesMeta(meta, providerId, boundOrigin, localKey)) &&
            remoteEntry.updated >= (meta?.updated ?? 0)
          ) {
            pendingImports.push({
              providerId,
              origin,
              apiKey: remoteEntry.apiKey,
              updated: remoteEntry.updated,
            })
            syncedEntriesForMeta.push({
              providerId,
              origin,
              apiKey: remoteEntry.apiKey,
              updated: remoteEntry.updated,
            })
          } else {
            // Local key is bound to a different origin (or unbound); never upload or rebind it.
            skippedOriginMismatch.add(providerId)
          }
          continue
        }

        // Local key exists and matches the provider's current validated origin.
        if (!remoteEntry) {
          const entry: SecretEntry = {
            providerId,
            origin,
            apiKey: localKey,
            updated: Math.max(Date.now(), provider.updated),
          }
          mergedByComposite.set(ck, entry)
          syncedEntriesForMeta.push(entry)
          uploadedCount += 1
        } else if (remoteEntry.apiKey === localKey) {
          syncedEntriesForMeta.push(remoteEntry)
        } else {
          const localUnchanged = await matchesMeta(meta, providerId, origin, localKey)
          if (localUnchanged && remoteEntry.updated > (meta?.updated ?? 0)) {
            pendingImports.push({
              providerId,
              origin,
              apiKey: remoteEntry.apiKey,
              updated: remoteEntry.updated,
            })
            syncedEntriesForMeta.push(remoteEntry)
          } else {
            const entry: SecretEntry = {
              providerId,
              origin,
              apiKey: localKey,
              updated: Math.max(Date.now(), remoteEntry.updated + 1, provider.updated),
            }
            mergedByComposite.set(ck, entry)
            syncedEntriesForMeta.push(entry)
            uploadedCount += 1
          }
        }
      } else if (remoteEntry) {
        // New device or empty local slot: import only because providerId + origin matched strictly.
        pendingImports.push({
          providerId,
          origin,
          apiKey: remoteEntry.apiKey,
          updated: remoteEntry.updated,
        })
        syncedEntriesForMeta.push(remoteEntry)
      }
    }

    const mergedEntries = sortEntries(Array.from(mergedByComposite.values()))
    const needsPut =
      mergedEntries.length > 0 && (!remoteRes.exists || !entriesEqual(remoteEntries, mergedEntries))

    if (needsPut) {
      const envelope = await encryptSecretsPayload(
        {
          version: SECRETS_DOCUMENT_VERSION,
          entries: mergedEntries,
        },
        passphrase,
      )
      let putResult
      try {
        putResult = await davPut(
          platform,
          secretsUrl,
          authHeader,
          JSON.stringify(envelope),
          {
            remoteExisted: remoteRes.exists,
            etag: remoteRes.etag,
            lastModified: remoteRes.lastModified,
          },
        )
      } catch (err) {
        await writeKeySyncStatus(platform, {
          state: 'error',
          updated: Date.now(),
          message: err instanceof Error ? err.message : '上传远端加密密钥文件失败',
        })
        throw err
      }

      if (!putResult.ok) {
        // 412 concurrent modification: retry loop to re-GET, re-decrypt, and re-merge.
        continue
      }
    }

    // Apply local imports only after remote write succeeded (or was unnecessary).
    for (const item of pendingImports) {
      await platform.set(originKeyName(item.providerId), item.origin)
      await platform.setSecret(secretKeyName(item.providerId), item.apiKey)
    }

    const nextMeta = new Map<string, StoredKeyMeta>(existingMeta)
    for (const synced of syncedEntriesForMeta) {
      const salt = randomSaltBase64()
      const hash = await computeSecretDigest(salt, synced.providerId, synced.origin, synced.apiKey)
      nextMeta.set(synced.providerId, {
        providerId: synced.providerId,
        origin: synced.origin,
        salt,
        hash,
        updated: synced.updated,
      })
    }
    await writeKeyMeta(platform, nextMeta)

    const mismatchList = Array.from(skippedOriginMismatch).sort()
    const status: KeySyncStatus = {
      state: 'ok',
      updated: Date.now(),
      message:
        mismatchList.length > 0
          ? 'API Key 已同步；部分 Provider 地址与签发源不匹配，已跳过其 Key'
          : 'API Key 已加密同步',
      importedCount: pendingImports.length,
      uploadedCount,
    }
    if (mismatchList.length > 0) {
      status.skippedOriginMismatch = mismatchList
    }
    await writeKeySyncStatus(platform, status)
    return
  }

  const conflictErr = new DavError('CONFLICT', '加密密钥文件并发写入冲突过多，请稍后重试', 412)
  await writeKeySyncStatus(platform, {
    state: 'error',
    updated: Date.now(),
    message: conflictErr.message,
  })
  throw conflictErr
}
