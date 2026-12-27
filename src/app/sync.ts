import type { Dav, Engine, Library, Message, Platform, Row, Snapshot } from '../contracts'
import { withKeyAccess } from '../keyAccess'
import type { ImageSyncOptions, ImageSyncResult, KeySyncStatus, SyncRunOptions } from '../sync'
import { syncAddressInput, syncFolderUrl } from '../sync/folder'
import { checkAddress, originOf, pickLibrary } from './library'

export { syncAddressInput } from '../sync/folder'

export type SyncSettings = { url: string; username: string; auto: boolean }
export type SyncStatus = { state: 'off' | 'syncing' | 'ok' | 'error'; error?: string; at?: number; waiting?: boolean }
/** `options.current` turns false once the run's target is no longer the saved one; see `syncDav`. */
export type SyncFn = (platform: Platform, config: Dav, library: Library, options?: SyncRunOptions) => Promise<Library>
/** The parts of the sync module the controller uses besides `SyncFn`. */
export type KeyFns = {
  status(platform: Platform): Promise<KeySyncStatus>
  suspend(platform: Platform): Promise<void>
}
/** See `syncImages`. */
export type ImagesFn = (platform: Platform, config: Dav, messages: readonly Message[], options: ImageSyncOptions) => Promise<ImageSyncResult>
export type SyncOptions = { configDelay: number; idleDelay: number; errorPause: number; imageDelay: number; imageWait: number; disabled: boolean; keys: KeyFns; images: ImagesFn }
/**
 * Which of the two sync secrets this device holds for the saved sync target. `legacyPassword` and
 * `legacyPassphrase` mark a value stored by an older version without its target; such a value is
 * kept but never used until the user enters a new one or clears it.
 */
export type SyncCredentials = { password: boolean; passphrase: boolean; legacyPassword?: boolean; legacyPassphrase?: boolean }
export type SyncLoadState = 'unloaded' | 'fresh' | 'off' | 'ok' | 'read_error' | 'corrupt'

// Storage names. Address and user name are plain device-local settings; the WebDAV password
// and the optional sync passphrase are platform secrets. None of them enter the Library.
export const SYNC_SETTINGS = 'sync:settings'
export const SYNC_PASSWORD = 'sync:password'
export const SYNC_PASSPHRASE = 'sync:passphrase'
const SYNC_KEY_STATUS_SCOPE = 'sync:keyStatusScope'
type SecretName = typeof SYNC_PASSWORD | typeof SYNC_PASSPHRASE
const SECRET_NAMES: SecretName[] = [SYNC_PASSWORD, SYNC_PASSPHRASE]
// Loaded on first use, so the sync module stays out of the startup chunk.
const lazyKeys: KeyFns = {
  status: async platform => (await import('../sync')).getKeySyncStatus(platform),
  suspend: async platform => (await import('../sync')).suspendKeyBaselines(platform),
}
const lazyImages: ImagesFn = async (...args) => (await import('../sync')).syncImages(...args)

const defaults: SyncOptions = { configDelay: 3000, idleDelay: 1500, errorPause: 60000, imageDelay: 20000, imageWait: 180000, disabled: false, keys: lazyKeys, images: lazyImages }

/**
 * The server account the sync secrets belong to: WebDAV origin plus user name, or null when
 * sync is off. Secrets are stored together with this target and are only used for it, so a
 * password or passphrase saved for one server never reaches another one. The path is left
 * out: moving the sync folder on the same server and account keeps both secrets.
 */
export function syncTarget(settings: Pick<SyncSettings, 'url' | 'username'>): string | null {
  const url = settings.url.trim()
  const origin = url ? originOf(url) : null
  return origin ? JSON.stringify([origin, settings.username.trim()]) : null
}

/**
 * Normalized WebDAV directory URL (with a trailing slash on the path), or null when empty or
 * invalid. Matches `resolveDavConfig` so host case, default port and trailing slash differences
 * resolve to the same directory.
 */
export function syncDirectory(url: string): string | null {
  const trimmed = url.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (!parsed.pathname.endsWith('/')) parsed.pathname = `${parsed.pathname}/`
    return parsed.href
  } catch {
    return null
  }
}

/**
 * Problem with what the user typed in 「WebDAV 地址」, or null. Besides `checkAddress`, query strings
 * and fragments are refused here, because `resolveDavConfig` would refuse the directory at sync time.
 */
export function checkSyncAddress(input: string): string | null {
  const problem = checkAddress(input)
  if (problem) return problem
  const url = new URL(input.trim())
  return url.search || url.hash ? '地址中不能包含查询参数或 # 片段' : null
}

/**
 * The sync directory to save for the 「WebDAV 地址」 input; `saved` is the directory saved now.
 * - Empty input turns sync off and returns ''.
 * - Input naming the saved directory itself (with or without the trailing slash) keeps it. This
 *   covers the full address shown for a directory saved by an older version, so such a directory
 *   and its data stay in use until the user enters another address.
 * - Any other input is the parent directory and maps to its `sprig/` folder (see `syncFolderUrl`);
 *   an address already ending in `sprig` is used as is.
 * Input that cannot be parsed is returned trimmed, so the address check reports it.
 */
export function syncUrlFromInput(input: string, saved: string): string {
  const trimmed = input.trim()
  if (!trimmed) return ''
  const savedDir = syncDirectory(saved)
  if (savedDir && syncDirectory(trimmed) === savedDir) return saved.trim()
  return syncFolderUrl(trimmed) ?? trimmed
}

/** The 「WebDAV 地址」 text shown for saved settings; see `syncAddressInput`. */
export function syncInputFromSaved(saved: string): string {
  return syncAddressInput(saved).value
}

function syncLocation(settings: Pick<SyncSettings, 'url' | 'username'>): string | null {
  const dir = syncDirectory(settings.url)
  return dir ? JSON.stringify([dir, settings.username.trim()]) : null
}

const BOUND = 'sprig.sync-secret'
const LEGACY_PASSWORD_ERROR = '本机的 WebDAV 密码由旧版本保存，没有记录所属的服务器，为避免发往其他服务器暂不使用。请在「设置 → 同步」中重新填写密码，或勾选「清除」后保存。'
const SETTINGS_READ_ERROR = '读取同步设置失败，已暂停同步并保留本机密码。请重试或重启应用。'
const SETTINGS_CORRUPT_ERROR = '同步设置已损坏，已暂停同步并保留本机密码。请在「设置 → 同步」中重新填写并保存。'
const SETTINGS_SAVE_READ_ERROR = '无法读取原有同步设置，已保留本机密码且未保存修改，请重试读取后再保存'
type Bound = { target: string; value: string }

function parseStoredSettings(raw: string): { kind: 'ok' | 'off'; settings: SyncSettings } | { kind: 'corrupt' } {
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return { kind: 'corrupt' } }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'corrupt' }
  const proto = Object.getPrototypeOf(parsed)
  if (proto !== Object.prototype && proto !== null) return { kind: 'corrupt' }
  const obj = parsed as Record<string, unknown>
  if (typeof obj.url !== 'string') return { kind: 'corrupt' }
  if (obj.username !== undefined && typeof obj.username !== 'string') return { kind: 'corrupt' }
  if (obj.auto !== undefined && typeof obj.auto !== 'boolean') return { kind: 'corrupt' }
  const url = obj.url.trim()
  const username = (obj.username ?? '').trim()
  const auto = !!obj.auto
  if (!url) return { kind: 'off', settings: { url: '', username, auto } }
  if (checkAddress(url) || !syncTarget({ url, username }) || !syncDirectory(url)) return { kind: 'corrupt' }
  return { kind: 'ok', settings: { url, username, auto } }
}

function encodeBound(target: string, value: string) {
  return JSON.stringify({ kind: BOUND, target, value })
}

/** A stored value is either `{ kind, target, value }` or a plain string written before secrets were bound. */
function decodeBound(raw: string): Bound | { legacy: string } {
  try {
    const v = JSON.parse(raw) as { kind?: unknown; target?: unknown; value?: unknown }
    if (v && typeof v === 'object' && v.kind === BOUND && typeof v.target === 'string' && typeof v.value === 'string') return { target: v.target, value: v.value }
  } catch { /* plain value */ }
  return { legacy: raw }
}

// Order-independent fingerprint of id, updated and deleted. Arrays the engine did not replace keep their cached value.
const tableCache = new WeakMap<Row[], string>()
function tableSignature(rows: Row[]) {
  const cached = tableCache.get(rows)
  if (cached !== undefined) return cached
  let sum = 0
  let xor = 0
  for (const row of rows) {
    let h = 2166136261
    for (let i = 0; i < row.id.length; i++) h = Math.imul(h ^ row.id.charCodeAt(i), 16777619)
    h = Math.imul(h ^ (row.updated >>> 0), 16777619)
    h = Math.imul(h ^ Math.floor(row.updated / 4294967296), 16777619)
    h = Math.imul(h ^ (row.deleted ? 1 : 2), 16777619)
    sum = (sum + h) | 0
    xor ^= h
  }
  const value = `${rows.length}.${sum >>> 0}.${xor >>> 0}`
  tableCache.set(rows, value)
  return value
}

/**
 * Fingerprint of everything sync uploads: all five Library tables and the engine's API Key
 * revision. Only computed while the engine is idle, so streamed tokens cost nothing; message
 * text is never read.
 */
export function changeSignature(s: Snapshot) {
  return [s.providers, s.assistants, s.presets, s.topics, s.messages].map(tableSignature).join('|') + `|k${s.keyRevision ?? 0}`
}

function describe(error: unknown) {
  const text = error instanceof Error ? error.message : ''
  return (text || '同步失败').slice(0, 160)
}

/**
 * Runs WebDAV sync for one engine.
 *
 * - Only one sync runs at a time; requests arriving meanwhile collapse into one follow-up run.
 * - While the engine is generating, sync waits and runs once generation finishes, because
 *   `applyLibrary` rejects busy engines.
 * - The snapshot change caused by `applyLibrary` itself is not a local edit, so a sync never
 *   schedules another sync.
 * - After an error, automatic triggers pause for `errorPause` ms; manual sync still runs. Local
 *   edits arriving during a failed attempt or during the pause collapse into one automatic sync
 *   once the pause ends and the engine is idle.
 * - Images follow once the library is applied. Between two images a run gives way to a requested
 *   sync, which goes on with the rest. A failure is shown but does not pause the library: automatic
 *   runs only leave the images out for `errorPause` ms, and if one did, another follows after that.
 *   An image too large for the server is shown too, but does not pause anything. While an image is on
 *   neither side, the device that sent it may still be uploading it: sync runs again after `imageDelay`
 *   ms, then each time twice as long as the image has been missing, until that reaches `imageWait` ms.
 * - Changing the sync target (see `syncTarget`), the normalized WebDAV directory, a password, or
 *   turning sync off makes a running sync stale: it never reads the secrets saved afterwards, its
 *   library result is neither applied nor shown, and its API Key part stops writing on this device
 *   (see `save`).
 */
export class SyncController {
  private status: SyncStatus = { state: 'off' }
  private settings: SyncSettings = { url: '', username: '', auto: false }
  private listeners = new Set<() => void>()
  private options: SyncOptions
  private running = false
  private pending: 'none' | 'auto' | 'manual' = 'none'
  private dirty = false
  private waitIdle: 'none' | 'auto' | 'manual' = 'none'
  private applying = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private signature = ''
  private busy = false
  private pausedUntil = 0
  private disposed = false
  private started = false
  private epoch = 0
  private loadState: SyncLoadState = 'unloaded'
  private loading: Promise<void> | undefined
  // Key status of the last sync of the current folder; null after the folder or target changed, undefined until read.
  private key: KeySyncStatus | null | undefined
  private imageError: string | null = null
  private imagesPausedUntil = 0
  // An automatic run left the images out during the pause.
  private imagesLeftOut = false
  // The images that were on neither side in the last run that looked for them, and since when.
  private missing = new Map<string, number>()
  private saving: Promise<unknown> = Promise.resolve()
  private savingCount = 0
  private saveWait: Promise<void> | null = null
  private saveWaitManual = false
  private cleanups: (() => void)[] = []

  constructor(private platform: Platform, private engine: Engine, private run: SyncFn, options: Partial<SyncOptions> = {}) {
    this.options = { ...defaults, ...options }
  }

  getStatus = () => this.status
  getSettings = () => this.settings
  getLoadState = (): SyncLoadState => this.loadState
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }

  private loadError(): string | null {
    if (this.loadState === 'read_error') return SETTINGS_READ_ERROR
    if (this.loadState === 'corrupt') return SETTINGS_CORRUPT_ERROR
    return null
  }

  get disabled() { return this.options.disabled }
  configured() { return !this.options.disabled && !this.loadError() && !!this.settings.url }

  private publish(next: SyncStatus) {
    this.status = next
    this.listeners.forEach(fn => fn())
  }

  private idleStatus(): SyncStatus {
    const error = this.loadError()
    if (error) return { state: 'error', error }
    if (!this.configured()) return { state: 'off' }
    return this.status.state === 'syncing' || this.status.state === 'off' ? { state: 'ok', at: this.status.at } : this.status
  }

  /** Resolves once the stored settings are loaded; the settings page waits for it before showing the form. */
  ready(): Promise<void> {
    if (this.options.disabled) return Promise.resolve()
    return (this.loading ??= this.load())
  }

  /**
   * Loads the settings and repairs the stored secrets only when the settings are valid:
   * - A read failure or corrupt settings keep all stored secrets untouched and report a safe error,
   *   so transient storage faults never delete passwords or send credentials to a wrong server.
   * - A fresh install (no stored settings) leaves storage untouched and reports off.
   * - Explicitly turned-off settings (`url: ''`) and valid configured settings remove bound secrets
   *   that belong to another target, and empty legacy values; non-empty legacy values are kept
   *   unused until the user enters a new value or clears them (see `SyncCredentials`).
   */
  private async load() {
    const previousError = this.loadError()
    try {
      let rawText: string | null
      try {
        rawText = await this.platform.get(SYNC_SETTINGS)
      } catch {
        this.settings = { url: '', username: '', auto: false }
        this.loadState = 'read_error'
        return
      }
      if (rawText === null) {
        this.settings = { url: '', username: '', auto: false }
        this.loadState = 'fresh'
        this.key = null
        return
      }
      const parsed = parseStoredSettings(rawText)
      if (parsed.kind === 'corrupt') {
        this.settings = { url: '', username: '', auto: false }
        this.loadState = 'corrupt'
        return
      }
      this.settings = parsed.settings
      this.loadState = parsed.kind

      const target = syncTarget(this.settings)
      for (const name of SECRET_NAMES) {
        try {
          const raw = await this.platform.getSecret(name)
          if (raw === null) continue
          const stored = decodeBound(raw)
          if ('legacy' in stored) {
            if (!stored.legacy) await this.platform.setSecret(name, null)
          } else if (stored.target !== target) await this.platform.setSecret(name, null)
        } catch { /* left for the next start */ }
      }

      const loc = syncLocation(this.settings)
      if (!loc) {
        this.key = null
        await this.clearStoredKeyStatus()
      } else {
        try {
          const storedScope = await this.platform.get(SYNC_KEY_STATUS_SCOPE)
          if (storedScope !== null && storedScope !== loc) {
            this.key = null
            await this.clearStoredKeyStatus()
          }
        } catch {
          // Scope could not be checked; keyStatus() re-checks and refuses to trust an unverified status.
        }
      }
    } finally {
      const nextError = this.loadError()
      if (nextError) {
        this.loading = undefined
      }
      if (this.started && !this.disposed && previousError && this.status.state === 'error' && this.status.error === previousError) {
        if (!nextError) this.publish(this.configured() ? { state: 'ok', at: this.status.at } : { state: 'off' })
        else if (nextError !== previousError) this.publish(this.idleStatus())
      }
    }
  }

  private async clearStoredKeyStatus() {
    const key = await import('../sync').then(m => m.KEY_SYNC_STATUS_KEY, () => null)
    await withKeyAccess(this.platform, async () => {
      await this.platform.set(SYNC_KEY_STATUS_SCOPE, '').catch(() => undefined)
      if (key) await this.platform.set(key, '').catch(() => undefined)
    }).catch(() => undefined)
  }

  async start() {
    if (this.options.disabled || this.started) return
    this.started = true
    await this.ready()
    if (this.disposed) return
    const snapshot = this.engine.getSnapshot()
    this.busy = snapshot.busy
    if (!snapshot.busy) this.signature = changeSignature(snapshot)
    this.cleanups.push(this.engine.subscribe(this.onEngine))
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisible)
      this.cleanups.push(() => document.removeEventListener('visibilitychange', this.onVisible))
    }
    this.publish(this.idleStatus())
    this.schedule(0)
  }

  dispose() {
    this.disposed = true
    clearTimeout(this.timer)
    this.timer = undefined
    this.waitIdle = 'none'
    this.pending = 'none'
    this.dirty = false
    this.saveWaitManual = false
    this.cleanups.forEach(fn => fn())
    this.cleanups = []
  }

  /**
   * Result of the API Key part of the last sync of the saved directory, or null when there is none.
   * Before the first sync in this session it is the status the sync module stored for this directory.
   */
  async keyStatus(): Promise<KeySyncStatus | null> {
    if (this.options.disabled) return null
    await this.ready()
    if (this.loadError() || !this.configured()) return null
    if (this.key !== undefined) return this.key
    const loc = syncLocation(this.settings)
    let storedScope: string | null
    try {
      storedScope = await this.platform.get(SYNC_KEY_STATUS_SCOPE)
    } catch {
      return null
    }
    if (storedScope !== null && storedScope !== loc) return null
    const stored = await this.options.keys.status(this.platform)
    if (this.key !== undefined) return this.key
    return stored.state === 'idle' ? null : stored
  }

  /** Reads a secret only if it was saved for `target`. */
  private async readBound(name: SecretName, target: string | null): Promise<string | null> {
    const raw = await this.platform.getSecret(name)
    if (raw === null || !target) return null
    const stored = decodeBound(raw)
    // A plain value from an older version has no trusted target; see `load`.
    if ('legacy' in stored) return null
    return stored.target === target && stored.value ? stored.value : null
  }

  /** Whether the stored secret is a non-empty plain value from an older version. */
  private async isLegacy(name: SecretName): Promise<boolean> {
    const raw = await this.platform.getSecret(name)
    if (raw === null) return false
    const stored = decodeBound(raw)
    return 'legacy' in stored && !!stored.legacy
  }

  /** Which secrets are stored for the saved target. */
  async credentials(): Promise<SyncCredentials> {
    if (this.options.disabled) return { password: false, passphrase: false }
    await this.ready()
    if (this.loadError()) return { password: false, passphrase: false }
    const target = syncTarget(this.settings)
    const [password, passphrase] = await Promise.all(SECRET_NAMES.map(name => this.readBound(name, target).catch(() => null)))
    const [legacyPassword, legacyPassphrase] = await Promise.all(SECRET_NAMES.map(name => this.isLegacy(name).catch(() => false)))
    return {
      password: !!password,
      passphrase: !!passphrase,
      ...(legacyPassword ? { legacyPassword } : {}),
      ...(legacyPassphrase ? { legacyPassphrase } : {}),
    }
  }

  /**
   * Saves the settings. `password` / `passphrase`: a string replaces the stored value, '' or
   * null clears it, undefined keeps it only while the target (WebDAV origin and user name)
   * stays the same. Changing the target or turning sync off clears every secret not given
   * here, so the old password and passphrase never reach the new server. A kept plain value
   * from an older version stays unused.
   *
   * Moving to another directory on the same origin and account keeps both secrets and the
   * existing key baselines, while invalidating any in-flight sync and clearing the cached and
   * stored key status so responses from the old directory cannot affect the new one.
   *
   * A sync running for the previous credentials or directory becomes stale before anything is
   * saved. The switch happens under the API Key lock, so a key write that run already started
   * finishes first, and the run writes no API Key, baseline or key status afterwards.
   *
   * When the sync passphrase in effect changes (cleared, replaced, entered again, or cleared with
   * the target), the API Key sync baselines are suspended first, before anything is written: a key
   * typed in while no passphrase was in effect is then never uploaded as a one-sided rotation,
   * even if no sync runs before the passphrase returns. If suspending fails, nothing is saved.
   * Toggling auto sync or saving the same passphrase again leaves the baselines alone.
   *
   * The settings are written next. If a secret write then fails, the settings stay saved and
   * the error is thrown; the target check still keeps an old secret away from the new target.
   *
   * While the controller is in `read_error`, `save` refuses to run (even if storage has since
   * become readable) until settings are successfully read again via `ready()` or `credentials()`,
   * so an unread placeholder form can never overwrite saved settings or clear secrets.
   */
  save(next: SyncSettings, password?: string | null, passphrase?: string | null): Promise<void> {
    const blocked = this.loadState === 'read_error'
    this.savingCount++
    const run = this.saving.then(() => this.saveNow(next, password, passphrase, blocked))
    this.saving = run.then(
      () => { this.savingCount-- },
      () => { this.savingCount-- },
    )
    return run
  }

  private async waitForSaves(): Promise<void> {
    while (this.savingCount > 0) {
      await this.saving
    }
  }

  private async saveNow(next: SyncSettings, password?: string | null, passphrase?: string | null, blocked = false) {
    if (this.options.disabled) throw new Error('演示模式不支持同步')
    if (blocked || this.getLoadState() === 'read_error') throw new Error(SETTINGS_SAVE_READ_ERROR)
    await this.ready()
    if (this.getLoadState() === 'read_error') throw new Error(SETTINGS_SAVE_READ_ERROR)
    const wasCorrupt = this.getLoadState() === 'corrupt'
    const settings = { url: next.url.trim(), username: next.username.trim(), auto: next.auto }
    if (settings.url) {
      const problem = checkAddress(settings.url)
      if (problem) throw new Error(problem)
    }
    const before = syncTarget(this.settings)
    const target = syncTarget(settings)
    const moved = before !== target
    const urlChanged = syncDirectory(this.settings.url) !== syncDirectory(settings.url)

    let previous: string | null | undefined
    try { previous = await this.readBound(SYNC_PASSPHRASE, before) } catch { previous = undefined }
    const after = !target ? null : passphrase === undefined ? (moved ? null : previous) : passphrase || null
    // An unreadable stored passphrase counts as changed whenever this save could change it.
    const passphraseChanged = wasCorrupt
      ? passphrase !== undefined || (await this.platform.getSecret(SYNC_PASSPHRASE).catch(() => 'unknown')) !== null
      : previous === undefined
        ? moved || passphrase !== undefined
        : moved ? previous !== null || after !== null : after !== previous
    const credentialsChanged = moved || password !== undefined || passphrase !== undefined
    const invalidate = credentialsChanged || urlChanged || wasCorrupt
    if (invalidate) {
      // A running sync and pending triggers belong to the previous credentials or directory. The
      // epoch changes before the baselines are suspended, so a stale run cannot rebuild them afterwards.
      await withKeyAccess(this.platform, async () => { this.epoch++ })
      clearTimeout(this.timer)
      this.timer = undefined
      this.waitIdle = 'none'
      this.pending = 'none'
      this.dirty = false
      this.imageError = null
      this.imagesPausedUntil = 0
      this.imagesLeftOut = false
      this.missing.clear()
    }
    if (passphraseChanged) {
      try {
        await this.options.keys.suspend(this.platform)
      } catch {
        throw new Error('同步设置没有保存：无法更新 API Key 的同步记录，请重试')
      }
    }

    await this.platform.set(SYNC_SETTINGS, JSON.stringify(settings))
    this.settings = settings
    this.loadState = target ? 'ok' : 'off'
    this.loading = Promise.resolve()
    this.pausedUntil = 0
    if (!invalidate && !settings.auto) {
      clearTimeout(this.timer)
      this.timer = undefined
      if (this.pending === 'auto') this.pending = 'none'
      this.dirty = false
      if (this.waitIdle === 'auto') this.waitIdle = 'none'
    }
    if (moved || urlChanged || wasCorrupt) {
      this.key = null
      await this.clearStoredKeyStatus()
      this.publish(target ? { state: 'ok' } : { state: 'off' })
    } else {
      this.publish(target ? (this.status.state === 'off' ? { state: 'ok' } : this.status) : { state: 'off' })
    }

    const failed: string[] = []
    const values: [SecretName, string | null | undefined, string][] = [[SYNC_PASSWORD, password, 'WebDAV 密码'], [SYNC_PASSPHRASE, passphrase, '同步密码']]
    for (const [name, value, label] of values) {
      if (value === undefined && !moved && !wasCorrupt) continue
      if (value === undefined && wasCorrupt && target) {
        // Recovering from corrupt settings keeps a secret only when it is already bound to this target.
        try {
          const raw = await this.platform.getSecret(name)
          if (raw === null) continue
          const stored = decodeBound(raw)
          if (!('legacy' in stored) && stored.target === target && stored.value) continue
          await this.platform.setSecret(name, null)
        } catch { /* unreadable or leftover secret is never used for another target */ }
        continue
      }
      const stored = target && value ? encodeBound(target, value) : null
      try {
        await this.platform.setSecret(name, stored)
      } catch {
        // A leftover secret of the old target is never used and is removed on the next start.
        if (value !== undefined) failed.push(label)
      }
    }
    // Auto sync picks up the new settings; local edits whose trigger was dropped above are included.
    this.schedule(this.options.configDelay)
    if (failed.length) throw new Error(`同步设置已保存，但${failed.join('和')}没有保存，请重新填写`)
  }

  private onEngine = () => {
    const snapshot: Snapshot = this.engine.getSnapshot()
    const wasBusy = this.busy
    this.busy = snapshot.busy
    // Streaming emits a snapshot per received chunk; finishing generation triggers a sync anyway.
    if (snapshot.busy) return
    const signature = changeSignature(snapshot)
    const changed = signature !== this.signature
    this.signature = signature
    if (this.applying) {
      // `applyLibrary` emits once, synchronously, before it awaits storage: that emit is the merge.
      this.applying = false
      return
    }
    const autoReady = this.settings.auto && this.configured() && !this.disposed
    if (changed && autoReady) this.dirty = true
    if (wasBusy) {
      const waiting = this.waitIdle
      this.waitIdle = 'none'
      if (waiting === 'manual') this.later(this.options.idleDelay, true)
      else if (waiting === 'auto' || changed || this.dirty) this.schedule(this.options.idleDelay, this.dirty)
    } else if (changed) {
      this.schedule(this.options.configDelay, true)
    }
  }

  private onVisible = () => {
    if (document.visibilityState === 'visible') this.schedule(0, false)
  }

  /**
   * Automatic trigger: only when auto sync is on. During an error pause, only local edits
   * (`deferIfPaused`) are deferred until the pause ends; non-edit triggers do not retry a
   * permanent error.
   */
  private schedule(delay: number, deferIfPaused = false) {
    if (!this.settings.auto || !this.configured() || this.disposed) return
    const remaining = this.pausedUntil - Date.now()
    if (remaining > 0) {
      if (!deferIfPaused) return
      this.later(Math.max(delay, remaining), false)
      return
    }
    this.later(delay, false)
  }

  private later(delay: number, manual: boolean) {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.sync(manual)
    }, delay)
  }

  /**
   * Transfers the images of `messages`, the library that is now on the server. A message deleted here
   * meanwhile is still on the server, so its images stay until the next sync has uploaded the deletion.
   */
  private async syncImages(config: Dav, messages: Message[], manual: boolean, stale: () => boolean): Promise<void> {
    this.imagesLeftOut = !manual && Date.now() < this.imagesPausedUntil
    if (this.imagesLeftOut) return
    let missing: string[] | undefined
    let tooLarge: unknown
    let failure: unknown
    try {
      ({ missing, tooLarge, failure } = await this.options.images(this.platform, config, messages, {
        current: () => !stale() && this.pending === 'none',
        onArrived: () => this.engine.imagesArrived(),
        manual,
      }))
    } catch (e) {
      failure = e
    }
    if (stale()) return
    const now = Date.now()
    const error = failure ?? tooLarge
    this.imageError = error ? `对话已同步，图片没有同步完。${describe(error)}` : null
    this.imagesPausedUntil = failure ? now + this.options.errorPause : 0
    // The clock may have been set back since.
    if (missing) this.missing = new Map(missing.map(id => [id, Math.min(now, this.missing.get(id) ?? now)]))
  }

  /** In how many ms an automatic run should turn to the images again, undefined when there is no need. */
  private imagesDue(): number | undefined {
    const now = Date.now()
    const paused = Math.max(0, this.imagesPausedUntil - now)
    if (this.imagesLeftOut) return paused
    const waited = now - Math.max(...this.missing.values())
    return waited < this.options.imageWait ? Math.max(this.options.imageDelay, waited * 2, paused) : undefined
  }

  /** Runs a sync now. Manual calls ignore the error pause. */
  async sync(manual = true): Promise<void> {
    if (this.options.disabled || this.disposed) return
    if (this.savingCount > 0) {
      if (manual) this.saveWaitManual = true
      if (!this.saveWait) {
        this.saveWait = this.waitForSaves().then(() => {
          const runManual = this.saveWaitManual
          this.saveWait = null
          this.saveWaitManual = false
          return this.sync(runManual)
        })
      }
      return this.saveWait
    }
    if (this.loadError()) {
      await this.ready()
      if (this.options.disabled || this.disposed) return
      if (this.savingCount > 0) return this.sync(manual)
    }
    if (!this.configured()) return
    if (!manual) {
      if (!this.settings.auto) return
      const remaining = this.pausedUntil - Date.now()
      if (remaining > 0) {
        if (this.dirty) this.later(remaining, false)
        return
      }
    }
    if (this.running) {
      if (manual) this.pending = 'manual'
      else if (this.pending === 'none') this.pending = 'auto'
      return
    }
    if (this.engine.getSnapshot().busy) {
      if (manual) {
        this.waitIdle = 'manual'
        this.publish({ ...this.idleStatus(), waiting: true })
      } else if (this.waitIdle === 'none') {
        this.waitIdle = 'auto'
      }
      return
    }
    clearTimeout(this.timer)
    this.timer = undefined
    this.running = true
    this.dirty = false
    if (this.waitIdle === 'auto') this.waitIdle = 'none'
    const epoch = this.epoch
    const settings = this.settings
    const stale = () => this.disposed || epoch !== this.epoch
    const previous = this.status
    this.publish({ state: 'syncing', at: previous.at })
    try {
      const target = syncTarget(settings)
      const password = (await this.readBound(SYNC_PASSWORD, target)) ?? ''
      const passphrase = await this.readBound(SYNC_PASSPHRASE, target)
      // Without a password of its own the request would fail anyway; the user has to confirm the old one first.
      const legacy = !password && (await this.isLegacy(SYNC_PASSWORD))
      if (stale()) return
      if (legacy) throw new Error(LEGACY_PASSWORD_ERROR)
      const config: Dav = { url: settings.url, username: settings.username, password, ...(passphrase ? { passphrase } : {}) }
      // syncDav throws only for the library part; the API Key part reports through its key status.
      const merged = await this.run(this.platform, config, pickLibrary(this.engine.getSnapshot()), { current: () => !stale() })
      if (stale()) return
      this.applying = true
      try {
        await this.engine.applyLibrary(pickLibrary(merged))
      } finally {
        this.applying = false
      }
      if (stale()) return
      const key = await this.options.keys.status(this.platform).catch(() => null)
      if (stale()) return
      const loc = syncLocation(settings)
      if (loc) {
        await withKeyAccess(this.platform, async () => {
          if (!stale()) await this.platform.set(SYNC_KEY_STATUS_SCOPE, loc)
        }).catch(() => undefined)
      }
      if (stale()) return
      this.key = key && key.state !== 'idle' ? key : null
      this.pausedUntil = 0
      await this.syncImages(config, merged.messages, manual, stale)
      if (stale()) return
      this.publish({ ...(this.imageError ? { state: 'error', error: this.imageError } : { state: 'ok' }), at: Date.now() })
    } catch (error) {
      if (stale()) return
      if (this.engine.getSnapshot().busy) {
        // Generation started during the upload; retry once it finishes.
        this.waitIdle = manual ? 'manual' : 'auto'
        this.publish({ ...previous, state: previous.state === 'error' ? 'error' : 'ok', waiting: true })
      } else {
        this.pausedUntil = Date.now() + this.options.errorPause
        this.publish({ state: 'error', error: describe(error), at: Date.now() })
      }
    } finally {
      this.running = false
      if (stale() && !this.disposed) {
        // The target or directory changed, or sync was turned off meanwhile; save() already published the new state.
        if (this.status.state === 'syncing') this.publish(this.idleStatus())
        if (this.savingCount === 0 && this.settings.auto && this.configured() && this.pending === 'none') this.pending = 'auto'
      }
      if (!this.disposed) {
        const next = this.pending
        this.pending = 'none'
        // Images that failed do not hold up the next sync.
        const failed = this.status.state === 'error' && this.status.error !== this.imageError
        if (next === 'manual' && !failed) {
          this.later(0, true)
        } else if (failed) {
          if (this.dirty) this.schedule(0, true)
        } else if (next === 'auto' || this.dirty) {
          if (!this.engine.getSnapshot().busy) {
            this.schedule(next === 'auto' ? 0 : this.options.configDelay, false)
          } else if (this.waitIdle === 'none') {
            this.waitIdle = 'auto'
          }
        } else {
          const due = this.imagesDue()
          if (due !== undefined) this.schedule(due)
        }
      }
    }
  }
}
