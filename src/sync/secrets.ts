import type { Library, Platform } from '../contracts'
import { encodeBase64Bytes } from '../base64'
import { withKeyAccess } from '../keyAccess'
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
import { davGet, davPut, validateSafeOrigin } from './dav'

export const KEY_SYNC_STATUS_KEY = 'sync:keyStatus'
const KEY_SYNC_META_KEY = 'sync:keyMeta'
const KEY_SYNC_META_VERSION = 2
const MAX_CONFLICT_RETRIES = 4

/**
 * 上次 API Key 同步的结果。
 * `conflict`：至少一个服务商的本机 Key 与云端 Key 不同，且无法判断哪一方是新的；双方都保留未动。
 */
export type KeySyncState = 'idle' | 'skipped' | 'ok' | 'conflict' | 'wrong_passphrase' | 'error'

const KEY_SYNC_STATES: readonly KeySyncState[] = [
  'idle',
  'skipped',
  'ok',
  'conflict',
  'wrong_passphrase',
  'error',
]

export interface KeySyncStatus {
  state: KeySyncState
  updated: number
  message: string
  importedCount?: number
  uploadedCount?: number
  skippedOriginMismatch?: string[]
  /** 本机 Key 与云端 Key 冲突、双方都保留的服务商 ID，按字典序排列。 */
  conflicts?: string[]
}

/**
 * 同步基线：本设备上次与某个 WebDAV 目标确认一致的 Key 摘要。
 * 只存加盐摘要，不存 Key 本身。
 *
 * `suspended`：基线建立后，本机曾在没有同步密码或密码错误的情况下同步（或应用层报告同步密码被清空、更换）。
 * 这期间本机填写的 Key 可能只是临时的，因此本机 Key 与基线不同时不再当作单边轮换上传，
 * 只在本机 Key 与基线相同（可安全导入云端更新）或与云端相同时重新建立基线并清除标记。
 */
interface StoredKeyMeta {
  providerId: string
  origin: string
  salt: string
  hash: string
  updated: number
  suspended?: true
}

/** 本机某个服务商的 Key 槽位：`api:<id>` 和 `origin:<id>` 的原始值。 */
interface LocalSlot {
  key: string | null
  rawOrigin: string | null
}

/**
 * 对一个服务商的处理结果。`entry` 是同步后双方一致的条目，`expected` 是规划时读到的本机槽位。
 * - `upload`：上传本机 Key；
 * - `synced`：双方已经一致；
 * - `import`：把远端 Key 写入本机并绑定 origin。
 */
interface PlannedAction {
  kind: 'upload' | 'synced' | 'import'
  entry: SecretEntry
  expected: LocalSlot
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

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

async function writeKeySyncStatus(platform: Platform, status: KeySyncStatus): Promise<void> {
  await platform.set(KEY_SYNC_STATUS_KEY, JSON.stringify(status))
}

/**
 * 返回 false 时，发起本次同步的 WebDAV 目标已不是当前目标（例如用户在同步期间换了地址或账号）。
 * 本次同步之后不再写入本机 Key、基线和同步状态，也不再写远端密钥文件。
 * 检查在密钥锁内进行，所以检查通过后开始的本机写入会在锁内写完，应用层在锁内切换目标即可保证先后顺序。
 */
export type IsCurrent = () => boolean

function stillCurrent(current: IsCurrent | undefined): boolean {
  return !current || current()
}

/** 记录失败状态；记录本身失败时忽略，避免影响普通数据同步的结果。调用方需持有密钥锁。 */
async function reportKeyErrorLocked(platform: Platform, message: string): Promise<void> {
  try {
    await writeKeySyncStatus(platform, { state: 'error', updated: Date.now(), message })
  } catch {
    // The status is informational only.
  }
}

/** 在密钥锁内记录失败状态；目标已切换时不记录。 */
async function reportKeyError(platform: Platform, message: string, current: IsCurrent | undefined): Promise<void> {
  try {
    await withKeyAccess(platform, async () => {
      if (stillCurrent(current)) await reportKeyErrorLocked(platform, message)
    })
  } catch {
    // The status is informational only.
  }
}

function idleStatus(): KeySyncStatus {
  return { state: 'idle', updated: 0, message: '' }
}

function parseIdList(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((id) => typeof id === 'string')) return null
  return [...(value as string[])]
}

export function parseKeySyncStatus(raw: string | null): KeySyncStatus {
  if (!raw) return idleStatus()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return idleStatus()
  }
  if (!isPlainRecord(parsed)) return idleStatus()
  const state = parsed.state
  if (typeof state !== 'string' || !(KEY_SYNC_STATES as readonly string[]).includes(state)) {
    return idleStatus()
  }
  const status: KeySyncStatus = {
    state: state as KeySyncState,
    updated: typeof parsed.updated === 'number' && Number.isFinite(parsed.updated) ? parsed.updated : 0,
    message: typeof parsed.message === 'string' ? parsed.message : '',
  }
  if (typeof parsed.importedCount === 'number' && Number.isFinite(parsed.importedCount)) {
    status.importedCount = parsed.importedCount
  }
  if (typeof parsed.uploadedCount === 'number' && Number.isFinite(parsed.uploadedCount)) {
    status.uploadedCount = parsed.uploadedCount
  }
  const skipped = parseIdList(parsed.skippedOriginMismatch)
  if (skipped) status.skippedOriginMismatch = skipped
  const conflicts = parseIdList(parsed.conflicts)
  if (conflicts) status.conflicts = conflicts
  return status
}

export async function getKeySyncStatus(platform: Platform): Promise<KeySyncStatus> {
  return parseKeySyncStatus(await platform.get(KEY_SYNC_STATUS_KEY))
}

function parseMetaList(value: unknown): Map<string, StoredKeyMeta> {
  const map = new Map<string, StoredKeyMeta>()
  if (!Array.isArray(value)) return map
  for (const item of value) {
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
      const meta: StoredKeyMeta = {
        providerId: item.providerId,
        origin: item.origin,
        salt: item.salt,
        hash: item.hash,
        updated: item.updated,
      }
      if (item.suspended === true) meta.suspended = true
      map.set(item.providerId, meta)
    }
  }
  return map
}

/**
 * 读取全部基线，按 WebDAV 目标分组。
 * 没有目标标识的数组格式无法确定属于哪个 WebDAV 目标，按没有基线处理。
 */
async function readAllKeyMeta(platform: Platform): Promise<Map<string, Map<string, StoredKeyMeta>>> {
  const scopes = new Map<string, Map<string, StoredKeyMeta>>()
  const raw = await platform.get(KEY_SYNC_META_KEY)
  if (!raw) return scopes
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return scopes
  }
  if (!isPlainRecord(parsed) || parsed.version !== KEY_SYNC_META_VERSION || !isPlainRecord(parsed.scopes)) {
    return scopes
  }
  for (const [scope, list] of Object.entries(parsed.scopes)) {
    scopes.set(scope, parseMetaList(list))
  }
  return scopes
}

async function writeAllKeyMeta(
  platform: Platform,
  scopes: Map<string, Map<string, StoredKeyMeta>>,
): Promise<void> {
  const out: Record<string, StoredKeyMeta[]> = {}
  for (const [scope, map] of scopes) {
    out[scope] = Array.from(map.values()).sort((a, b) =>
      a.providerId < b.providerId ? -1 : a.providerId > b.providerId ? 1 : 0,
    )
  }
  await platform.set(KEY_SYNC_META_KEY, JSON.stringify({ version: KEY_SYNC_META_VERSION, scopes: out }))
}

/**
 * 给全部 WebDAV 目标的全部基线加上 `suspended` 标记，见 `StoredKeyMeta`。
 * 本机 Key 不区分目标，在一个目标上跳过同步期间填写的临时 Key 同样不能上传到其他目标，因此不只标记当前目标。
 *
 * 同步模块在没有同步密码或密码错误时自动调用。应用层在保存设置时清空或更换了同步密码，
 * 应在保存后调用一次：这样即使期间没有运行过同步，之后填写的 Key 也不会被当作单边轮换上传。
 * 不能在 `withKeyAccess` 的操作内调用。
 */
export async function suspendKeyBaselines(platform: Platform): Promise<void> {
  await withKeyAccess(platform, () => suspendAllLocked(platform))
}

/** `suspendKeyBaselines` 的锁内部分。 */
async function suspendAllLocked(platform: Platform): Promise<void> {
  const all = await readAllKeyMeta(platform)
  let changed = false
  for (const map of all.values()) {
    for (const [providerId, meta] of map) {
      if (meta.suspended) continue
      map.set(providerId, { ...meta, suspended: true })
      changed = true
    }
  }
  if (changed) await writeAllKeyMeta(platform, all)
}

/**
 * WebDAV 目标标识：密钥文件地址和用户名的 SHA-256 摘要。
 * 基线按目标隔离，换到另一个 WebDAV 目录或账号时不沿用原目标的基线。
 */
export async function computeKeyScope(secretsUrl: string, username: string): Promise<string> {
  const data = new TextEncoder().encode(`sprig-key-scope\0${secretsUrl}\0${username}`)
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data)
  return encodeBase64Bytes(new Uint8Array(digest))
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

async function buildMeta(entry: SecretEntry): Promise<StoredKeyMeta> {
  const salt = randomSaltBase64()
  return {
    providerId: entry.providerId,
    origin: entry.origin,
    salt,
    hash: await computeSecretDigest(salt, entry.providerId, entry.origin, entry.apiKey),
    updated: entry.updated,
  }
}

function sameSlot(a: LocalSlot, b: LocalSlot): boolean {
  return a.key === b.key && a.rawOrigin === b.rawOrigin
}

async function readSlot(platform: Platform, providerId: string): Promise<LocalSlot> {
  const key = await platform.getSecret(secretKeyName(providerId))
  const rawOrigin = await platform.get(originKeyName(providerId))
  return { key: key && key.length > 0 ? key : null, rawOrigin }
}

/**
 * 写入导入的 Key。原绑定的 origin 与目标不同时先解除绑定，再写 Key，最后绑定目标 origin；
 * 中途失败时本机 Key 不会绑定到不属于它的 origin。
 */
async function writeImportedKey(platform: Platform, current: LocalSlot, entry: SecretEntry): Promise<void> {
  if (current.rawOrigin !== entry.origin) {
    await platform.set(originKeyName(entry.providerId), '')
  }
  await platform.setSecret(secretKeyName(entry.providerId), entry.apiKey)
  if (current.rawOrigin !== entry.origin) {
    await platform.set(originKeyName(entry.providerId), entry.origin)
  }
}

interface LocalSnapshot {
  slots: Map<string, LocalSlot>
  meta: Map<string, StoredKeyMeta>
}

/**
 * 加密同步 API Key。普通数据已经同步完成，这里的任何失败只记录到 `sync:keyStatus`，不抛出。
 *
 * 判断以本设备与同一 WebDAV 目标上次确认一致的基线为准，不比较时间戳：
 * - 只有一方相对基线有变化时，采用变化的一方；基线带 `suspended` 标记时，本机一方的变化不上传，记为冲突；
 * - 双方都有变化，或没有基线而双方不同，记为冲突，本机和云端都不改动。
 *
 * 同步密码为空或错误时，给全部基线加上 `suspended` 标记，见 `suspendKeyBaselines`。
 *
 * `current` 见 `IsCurrent`。目标已切换时返回 null，本机和远端都不再写入。
 */
export async function syncSecrets(
  platform: Platform,
  secretsUrl: string,
  authHeader: string,
  passphrase: string | null,
  mergedLibrary: Library,
  scope: string,
  current?: IsCurrent,
): Promise<KeySyncStatus | null> {
  if (!passphrase) {
    const status: KeySyncStatus = {
      state: 'skipped',
      updated: Date.now(),
      message: '未配置同步口令，已跳过 API Key 加密同步',
    }
    try {
      return await withKeyAccess(platform, async () => {
        if (!stillCurrent(current)) return null
        try {
          await suspendAllLocked(platform)
        } catch (err) {
          const message = errorMessage(err, '保存 API Key 同步记录失败')
          await reportKeyErrorLocked(platform, message)
          return { state: 'error', updated: Date.now(), message }
        }
        try {
          await writeKeySyncStatus(platform, status)
        } catch {
          // The status is informational only.
        }
        return status
      })
    } catch (err) {
      return { state: 'error', updated: Date.now(), message: errorMessage(err, '保存 API Key 同步记录失败') }
    }
  }
  try {
    return await runSecretsSync(platform, secretsUrl, authHeader, passphrase, mergedLibrary, scope, current)
  } catch (err) {
    const message = errorMessage(err, 'API Key 同步失败')
    await reportKeyError(platform, message, current)
    return { state: 'error', updated: Date.now(), message }
  }
}

async function runSecretsSync(
  platform: Platform,
  secretsUrl: string,
  authHeader: string,
  passphrase: string,
  mergedLibrary: Library,
  scope: string,
  current: IsCurrent | undefined,
): Promise<KeySyncStatus | null> {
  const liveProviders = mergedLibrary.providers.filter((p) => p.deleted !== true)
  const activeOrigins = new Map<string, string>()
  for (const provider of liveProviders) {
    const origin = validateSafeOrigin(provider.baseUrl)
    if (origin) activeOrigins.set(provider.id, origin)
  }

  for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
    // 1. 在锁内读取本机状态；网络请求期间不持锁。
    const local: LocalSnapshot = await withKeyAccess(platform, async () => {
      const slots = new Map<string, LocalSlot>()
      for (const provider of liveProviders) {
        slots.set(provider.id, await readSlot(platform, provider.id))
      }
      const meta = (await readAllKeyMeta(platform)).get(scope) ?? new Map<string, StoredKeyMeta>()
      return { slots, meta }
    })

    // 2. 读取并解密远端文件。
    if (!stillCurrent(current)) return null
    const remoteRes = await davGet(platform, secretsUrl, authHeader)
    let remoteEntries: SecretEntry[] = []
    if (remoteRes.exists) {
      try {
        remoteEntries = (await decryptSecretsEnvelope(remoteRes.body, passphrase)).entries
      } catch (err) {
        if (err instanceof WrongPassphraseError) {
          // 口令错误时不覆盖远端密文，也不改动本机 Key；之后本机 Key 的变化需要重新确认。
          return await withKeyAccess(platform, async () => {
            if (!stillCurrent(current)) return null
            await suspendAllLocked(platform)
            const status: KeySyncStatus = {
              state: 'wrong_passphrase',
              updated: Date.now(),
              message: '同步口令错误，无法解密远端 API Key；已保留远端密文与本机 Key',
            }
            await writeKeySyncStatus(platform, status)
            return status
          })
        }
        if (err instanceof SecretsFormatError) throw err
        throw new SecretsFormatError('远端加密密钥文件校验失败')
      }
    }

    const remoteByComposite = new Map<string, SecretEntry>()
    const remoteOriginsByProvider = new Map<string, Set<string>>()
    for (const entry of remoteEntries) {
      const ck = compositeKey(entry.providerId, entry.origin)
      const prev = remoteByComposite.get(ck)
      // Duplicate composite entries are not produced by this client; keep one deterministically.
      if (!prev || entry.updated > prev.updated) remoteByComposite.set(ck, entry)
      let origins = remoteOriginsByProvider.get(entry.providerId)
      if (!origins) {
        origins = new Set<string>()
        remoteOriginsByProvider.set(entry.providerId, origins)
      }
      origins.add(entry.origin)
    }

    // 3. 逐个服务商规划。
    const mergedByComposite = new Map<string, SecretEntry>(remoteByComposite)
    const actions: PlannedAction[] = []
    const conflicts = new Set<string>()
    const skippedOriginMismatch = new Set<string>()

    for (const provider of liveProviders) {
      const providerId = provider.id
      const slot = local.slots.get(providerId) ?? { key: null, rawOrigin: null }
      const origin = activeOrigins.get(providerId)
      if (!origin) {
        // 地址不安全或无效的服务商：有 Key 时只记录跳过，不上传也不导入。
        if (slot.key || remoteOriginsByProvider.has(providerId)) skippedOriginMismatch.add(providerId)
        continue
      }

      const remoteEntry = remoteByComposite.get(compositeKey(providerId, origin))
      const meta = local.meta.get(providerId)

      if (!slot.key) {
        // 本机没有 Key：只导入 providerId 与 origin 都严格匹配的远端条目。
        if (remoteEntry) {
          actions.push({ kind: 'import', entry: remoteEntry, expected: slot })
        } else if (remoteOriginsByProvider.has(providerId)) {
          // 远端只有该服务商其他 origin 的 Key，不导入。
          skippedOriginMismatch.add(providerId)
        }
        continue
      }

      const localKey = slot.key
      let boundOrigin = slot.rawOrigin ? validateSafeOrigin(slot.rawOrigin) : null
      if (!slot.rawOrigin && meta && (await matchesMeta(meta, providerId, meta.origin, localKey))) {
        // 导入中途失败会留下没有绑定的 Key。Key 正是本目标上次同步的值时，按基线的 origin 继续处理。
        boundOrigin = meta.origin
      }

      if (boundOrigin !== origin) {
        if (remoteEntry && remoteEntry.apiKey === localKey) {
          // 本机 Key 与远端该 origin 的条目相同，可以绑定到该 origin。
          actions.push({ kind: 'import', entry: remoteEntry, expected: slot })
        } else if (
          remoteEntry &&
          boundOrigin &&
          (await matchesMeta(meta, providerId, boundOrigin, localKey))
        ) {
          // 本机 Key 是旧 origin 上同步过的值且未改动，服务商已迁移到新 origin：采用远端新 origin 的 Key。
          actions.push({ kind: 'import', entry: remoteEntry, expected: slot })
        } else {
          // 本机 Key 绑定在别的 origin 或没有绑定：不上传，也不改绑。
          skippedOriginMismatch.add(providerId)
        }
        continue
      }

      if (!remoteEntry) {
        const entry: SecretEntry = {
          providerId,
          origin,
          apiKey: localKey,
          updated: Math.max(Date.now(), provider.updated),
        }
        mergedByComposite.set(compositeKey(providerId, origin), entry)
        actions.push({ kind: 'upload', entry, expected: slot })
        continue
      }

      if (remoteEntry.apiKey === localKey) {
        actions.push({ kind: 'synced', entry: remoteEntry, expected: slot })
        continue
      }

      const hasBase = meta !== undefined && meta.origin === origin
      const localChanged = !(await matchesMeta(meta, providerId, origin, localKey))
      const remoteChanged = !(await matchesMeta(meta, providerId, origin, remoteEntry.apiKey))
      if (hasBase && !localChanged && remoteChanged) {
        actions.push({ kind: 'import', entry: remoteEntry, expected: slot })
      } else if (hasBase && localChanged && !remoteChanged && !meta.suspended) {
        const entry: SecretEntry = {
          providerId,
          origin,
          apiKey: localKey,
          updated: Math.max(Date.now(), remoteEntry.updated + 1, provider.updated),
        }
        mergedByComposite.set(compositeKey(providerId, origin), entry)
        actions.push({ kind: 'upload', entry, expected: slot })
      } else {
        conflicts.add(providerId)
      }
    }

    // 4. 需要时上传合并后的密文；412 时重新读取远端和本机状态再合并。
    const mergedEntries = sortEntries(Array.from(mergedByComposite.values()))
    const needsPut =
      mergedEntries.length > 0 && (!remoteRes.exists || !entriesEqual(remoteEntries, mergedEntries))
    if (needsPut) {
      if (!stillCurrent(current)) return null
      const envelope = await encryptSecretsPayload(
        { version: SECRETS_DOCUMENT_VERSION, entries: mergedEntries },
        passphrase,
      )
      const putResult = await davPut(platform, secretsUrl, authHeader, JSON.stringify(envelope), {
        remoteExisted: remoteRes.exists,
        etag: remoteRes.etag,
        lastModified: remoteRes.lastModified,
      })
      if (!putResult.ok) continue
    }

    // 5. 远端写入成功（或无需写入）后，在锁内应用到本机、更新基线并记录状态。
    //    目标已切换时一项都不写：远端 Key 不导入本机，基线和状态也不变。
    return await withKeyAccess(platform, async () => {
      if (!stillCurrent(current)) return null
      const applied = await applyActions(platform, scope, local.meta, actions)

      const mismatchList = Array.from(skippedOriginMismatch).sort()
      const conflictList = Array.from(conflicts).sort()
      let message: string
      if (applied.error) {
        message = applied.error
      } else if (conflictList.length > 0) {
        message = '部分 API Key 与云端不一致，已保留本机和云端的 Key'
      } else if (mismatchList.length > 0) {
        message = 'API Key 已同步；部分 Provider 地址与签发源不匹配，已跳过其 Key'
      } else {
        message = 'API Key 已加密同步'
      }
      const status: KeySyncStatus = {
        state: applied.error ? 'error' : conflictList.length > 0 ? 'conflict' : 'ok',
        updated: Date.now(),
        message,
        importedCount: applied.imported,
        uploadedCount: actions.filter((a) => a.kind === 'upload').length,
      }
      if (mismatchList.length > 0) status.skippedOriginMismatch = mismatchList
      if (conflictList.length > 0) status.conflicts = conflictList
      await writeKeySyncStatus(platform, status)
      return status
    })
  }

  throw new Error('加密密钥文件并发写入冲突过多，请稍后重试')
}

/**
 * 在锁内执行：导入前核对本机槽位仍是读取时的值，不一致时跳过该服务商，留到下次同步处理。
 * 基线只在对应的本机写入完成后更新；中途失败时保留已完成部分的基线并返回错误。
 */
async function applyActions(
  platform: Platform,
  scope: string,
  baseMeta: Map<string, StoredKeyMeta>,
  actions: PlannedAction[],
): Promise<{ imported: number; error?: string }> {
  const allMeta = await readAllKeyMeta(platform)
  const currentMeta = allMeta.get(scope) ?? new Map<string, StoredKeyMeta>()
  const nextMeta = new Map(currentMeta)
  let imported = 0
  let error: string | undefined
  let metaChanged = false

  for (const action of actions) {
    const providerId = action.entry.providerId
    // 基线在本次同步期间被另一次同步改过时，不用本次的结果覆盖。
    const before = baseMeta.get(providerId)
    const now = currentMeta.get(providerId)
    if (before?.hash !== now?.hash || before?.origin !== now?.origin || before?.suspended !== now?.suspended) continue
    try {
      if (action.kind === 'import') {
        const current = await readSlot(platform, providerId)
        if (!sameSlot(current, action.expected)) continue
        await writeImportedKey(platform, current, action.entry)
        imported += 1
      } else if (action.expected.rawOrigin !== action.entry.origin) {
        // 本机 Key 就是该条目的值，但绑定丢失或写法不同：本机未改动时重新绑定。
        const current = await readSlot(platform, providerId)
        if (!sameSlot(current, action.expected)) continue
        await platform.set(originKeyName(providerId), action.entry.origin)
      }
      nextMeta.set(providerId, await buildMeta(action.entry))
      metaChanged = true
    } catch (err) {
      error = errorMessage(err, '写入本机 API Key 失败')
      break
    }
  }

  if (metaChanged) {
    allMeta.set(scope, nextMeta)
    try {
      await writeAllKeyMeta(platform, allMeta)
    } catch (err) {
      error ??= errorMessage(err, '保存 API Key 同步记录失败')
    }
  }
  return { imported, error }
}
