import type { Dav, Engine, Library, Platform, Snapshot } from '../contracts'
import type { KeySyncState } from '../sync'
import { checkAddress, pickLibrary } from './library'

export type SyncSettings = { url: string; username: string; auto: boolean }
export type SyncStatus = { state: 'off' | 'syncing' | 'ok' | 'error'; error?: string; at?: number; waiting?: boolean }
export type SyncFn = (platform: Platform, config: Dav, library: Library) => Promise<Library>
export type SyncOptions = { configDelay: number; idleDelay: number; errorPause: number; disabled: boolean }

// Storage names. Address and user name are plain device-local settings; the WebDAV password
// and the optional sync passphrase are platform secrets. None of them enter the Library.
export const SYNC_SETTINGS = 'sync:settings'
export const SYNC_PASSWORD = 'sync:password'
export const SYNC_PASSPHRASE = 'sync:passphrase'

const defaults: SyncOptions = { configDelay: 3000, idleDelay: 1500, errorPause: 60000, disabled: false }

// Fingerprint of the configuration rows. Message traffic is covered by the
// "generation finished" trigger, so messages and topics are left out.
export function configSignature(s: Library) {
  const part = (rows: { id: string; updated: number; deleted?: boolean }[]) =>
    rows.map(r => `${r.id}:${r.updated}:${r.deleted ? 1 : 0}`).sort().join(',')
  return [part(s.providers), part(s.assistants), part(s.presets)].join('|')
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
 * - Changes made by `applyLibrary` itself do not count as configuration edits, so a sync
 *   never schedules another sync.
 * - After an error, automatic triggers pause for `errorPause` ms; manual sync still runs.
 */
export class SyncController {
  private status: SyncStatus = { state: 'off' }
  private settings: SyncSettings = { url: '', username: '', auto: false }
  private listeners = new Set<() => void>()
  private options: SyncOptions
  private running = false
  private again = false
  private waitIdle = false
  private applying = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private signature = ''
  private busy = false
  private pausedUntil = 0
  private disposed = false
  private cleanups: (() => void)[] = []

  constructor(private platform: Platform, private engine: Engine, private run: SyncFn, options: Partial<SyncOptions> = {}) {
    this.options = { ...defaults, ...options }
  }

  getStatus = () => this.status
  getSettings = () => this.settings
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }

  get disabled() { return this.options.disabled }
  configured() { return !this.options.disabled && !!this.settings.url }

  private publish(next: SyncStatus) {
    this.status = next
    this.listeners.forEach(fn => fn())
  }

  private idleStatus(): SyncStatus {
    if (!this.configured()) return { state: 'off' }
    return this.status.state === 'syncing' || this.status.state === 'off' ? { state: 'ok', at: this.status.at } : this.status
  }

  async start() {
    if (this.options.disabled) return
    try {
      const raw = JSON.parse((await this.platform.get(SYNC_SETTINGS)) ?? 'null') as Partial<SyncSettings> | null
      if (raw) this.settings = { url: String(raw.url ?? ''), username: String(raw.username ?? ''), auto: !!raw.auto }
    } catch { /* unreadable settings: treat as not configured */ }
    if (this.disposed) return
    const snapshot = this.engine.getSnapshot()
    this.signature = configSignature(snapshot)
    this.busy = snapshot.busy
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
    this.cleanups.forEach(fn => fn())
    this.cleanups = []
  }

  /** Result of the API Key part of the last sync, stored by the sync module on this device. */
  async keyStatus(): Promise<KeySyncState> {
    if (this.options.disabled) return 'idle'
    const { getKeySyncStatus } = await import('../sync')
    return (await getKeySyncStatus(this.platform)).state
  }

  async hasSecret(name: typeof SYNC_PASSWORD | typeof SYNC_PASSPHRASE) {
    return !!(await this.platform.getSecret(name))
  }

  /** `password` / `passphrase`: undefined keeps the stored value, '' or null clears it. */
  async save(next: SyncSettings, password?: string | null, passphrase?: string | null) {
    if (this.options.disabled) throw new Error('演示模式不支持同步')
    const settings = { url: next.url.trim(), username: next.username.trim(), auto: next.auto }
    if (settings.url) {
      const problem = checkAddress(settings.url)
      if (problem) throw new Error(problem)
    }
    if (password !== undefined) await this.platform.setSecret(SYNC_PASSWORD, password || null)
    if (passphrase !== undefined) await this.platform.setSecret(SYNC_PASSPHRASE, passphrase || null)
    await this.platform.set(SYNC_SETTINGS, JSON.stringify(settings))
    this.settings = settings
    this.pausedUntil = 0
    this.publish(settings.url ? (this.status.state === 'off' ? { state: 'ok' } : this.status) : { state: 'off' })
  }

  private onEngine = () => {
    const snapshot: Snapshot = this.engine.getSnapshot()
    if (this.busy && !snapshot.busy) {
      if (this.waitIdle) {
        this.waitIdle = false
        this.later(this.options.idleDelay, true)
      } else {
        this.schedule(this.options.idleDelay)
      }
    }
    this.busy = snapshot.busy
    const signature = configSignature(snapshot)
    if (signature !== this.signature) {
      this.signature = signature
      if (!this.applying) this.schedule(this.options.configDelay)
    }
  }

  private onVisible = () => {
    if (document.visibilityState === 'visible') this.schedule(0)
  }

  /** Automatic trigger: only when auto sync is on and not paused after an error. */
  private schedule(delay: number) {
    if (!this.settings.auto || !this.configured() || this.disposed) return
    if (Date.now() < this.pausedUntil) return
    this.later(delay, false)
  }

  private later(delay: number, manual: boolean) {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => { void this.sync(manual) }, delay)
  }

  /** Runs a sync now. Manual calls ignore the error pause. */
  async sync(manual = true): Promise<void> {
    if (!this.configured() || this.disposed) return
    if (!manual && Date.now() < this.pausedUntil) return
    if (this.running) { this.again = true; return }
    if (this.engine.getSnapshot().busy) {
      this.waitIdle = true
      this.publish({ ...this.idleStatus(), waiting: true })
      return
    }
    this.running = true
    const previous = this.status
    this.publish({ state: 'syncing', at: previous.at })
    try {
      const password = (await this.platform.getSecret(SYNC_PASSWORD)) ?? ''
      const passphrase = await this.platform.getSecret(SYNC_PASSPHRASE)
      const config: Dav = { url: this.settings.url, username: this.settings.username, password, ...(passphrase ? { passphrase } : {}) }
      const merged = await this.run(this.platform, config, pickLibrary(this.engine.getSnapshot()))
      if (this.disposed) return
      this.applying = true
      try {
        await this.engine.applyLibrary(pickLibrary(merged))
      } finally {
        this.applying = false
      }
      this.signature = configSignature(this.engine.getSnapshot())
      this.pausedUntil = 0
      this.publish({ state: 'ok', at: Date.now() })
    } catch (error) {
      if (this.disposed) return
      if (this.engine.getSnapshot().busy) {
        // Generation started during the upload; retry once it finishes.
        this.waitIdle = true
        this.publish({ ...previous, state: previous.state === 'error' ? 'error' : 'ok', waiting: true })
      } else {
        this.pausedUntil = Date.now() + this.options.errorPause
        this.publish({ state: 'error', error: describe(error), at: Date.now() })
      }
    } finally {
      this.running = false
      if (this.again && !this.disposed) {
        this.again = false
        if (this.status.state !== 'error') this.later(0, true)
      }
    }
  }
}
