// 保存中段与并发同步竞态回归：验证 saveNow 挂起在 SYNC_SETTINGS 或密码写入期间，
// 新同步（含旧任务 stale 触发、手动同步、自动触发及连续排队保存）必须等待保存完整结束。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Engine, Library, Platform, Snapshot } from '../contracts'
import { getKeySyncStatus, KEY_SYNC_STATUS_KEY } from '../sync'
import { SYNC_PASSPHRASE, SYNC_PASSWORD, SYNC_SETTINGS, SyncController, syncTarget, type KeyFns, type SyncFn } from './sync'
import { memoryImages } from '../platform/images'

function memory(): Platform & { values: Map<string, string>; secrets: Map<string, string> } {
  const values = new Map<string, string>()
  const secrets = new Map<string, string>()
  return {
    values,
    secrets,
    images: memoryImages(),
    fetch: (async () => { throw new Error('offline') }) as typeof fetch,
    get: async n => values.get(n) ?? null,
    set: async (n, v) => { values.set(n, v) },
    getSecret: async n => secrets.get(n) ?? null,
    setSecret: async (n, v) => { if (v === null) secrets.delete(n); else secrets.set(n, v) },
  }
}

function fakeEngine() {
  let snap: Snapshot = { providers: [], assistants: [], presets: [], topics: [], messages: [], assistantId: 'a', topicId: 't', busy: false, error: '' }
  const fns = new Set<() => void>()
  const set = (patch: Partial<Snapshot>) => { snap = { ...snap, ...patch }; fns.forEach(f => f()) }
  const applied: Library[] = []
  const engine = {
    getSnapshot: () => snap,
    subscribe: (f: () => void) => { fns.add(f); return () => { fns.delete(f) } },
    applyLibrary: vi.fn(async (l: Library) => {
      if (snap.busy) throw new Error('busy')
      applied.push(l)
      set({ ...l })
    }),
  } as unknown as Engine
  return { engine, set, applied, snap: () => snap }
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const bound = (value: string, settings = { url: 'https://dav.test/a/', username: 'u' }) =>
  JSON.stringify({ kind: 'sprig.sync-secret', target: syncTarget(settings), value })

const provider = (id: string, name = id, updated = 1) => ({ id, updated, name, baseUrl: 'https://x.test/v1', models: [] })

async function setup(opts: { auto?: boolean; run?: SyncFn } = {}) {
  const platform = memory()
  platform.values.set(SYNC_SETTINGS, JSON.stringify({ url: 'https://dav.test/a/', username: 'u', auto: opts.auto ?? true }))
  platform.secrets.set(SYNC_PASSWORD, bound('pw-old'))
  platform.secrets.set(SYNC_PASSPHRASE, bound('phrase-old'))
  const e = fakeEngine()
  const run = vi.fn<SyncFn>(opts.run ?? (async (_p, _c, l) => l))
  const keys: KeyFns = {
    status: vi.fn<KeyFns['status']>(p => getKeySyncStatus(p)),
    suspend: vi.fn<KeyFns['suspend']>(async () => undefined),
  }
  const ctl = new SyncController(platform, e.engine, run, { configDelay: 100, idleDelay: 50, errorPause: 1000, keys })
  return { platform, ...e, run, ctl, keys }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('SyncController save window serialization', () => {
  it('holds a follow-up sync from a stale /a/ run until /a/ -> /b/ SYNC_SETTINGS write finishes', async () => {
    const oldRunGate = deferred<Library>()
    let call = 0
    const t = await setup({
      auto: true,
      run: async (p, config, library) => {
        call++
        if (call === 1) return oldRunGate.promise
        if (config.url.endsWith('/a/')) {
          await p.set(KEY_SYNC_STATUS_KEY, JSON.stringify({ state: 'conflict', updated: Date.now(), message: '', conflicts: ['p_old'] }))
          return { ...library, providers: [provider('p_old', '旧目录污染', 9)] }
        }
        return library
      },
    })
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).toHaveBeenCalledTimes(1)
    expect(t.run.mock.calls[0][1].url).toBe('https://dav.test/a/')

    // Hold platform.set(SYNC_SETTINGS) after saveNow has already bumped epoch.
    const setHit = deferred()
    const setGate = deferred()
    const baseSet = t.platform.set
    t.platform.set = async (name, value) => {
      if (name === SYNC_SETTINGS) {
        setHit.resolve()
        await setGate.promise
      }
      return baseSet(name, value)
    }

    const saving = t.ctl.save({ url: 'https://dav.test/b/', username: 'u', auto: true })
    await setHit.promise

    // The old /a/ run finishes while saveNow is mid-flight; its stale finally must not launch another /a/ run.
    oldRunGate.resolve({ providers: [provider('p_stale', '旧任务返回', 8)], assistants: [], presets: [], topics: [], messages: [] })
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).toHaveBeenCalledTimes(1)
    expect(t.applied).toHaveLength(0)

    // Release saveNow; the follow-up sync must target /b/ only and never pull /a/ data or key status.
    t.platform.set = baseSet
    setGate.resolve()
    await saving
    await vi.advanceTimersByTimeAsync(200)

    expect(t.run).toHaveBeenCalledTimes(2)
    expect(t.run.mock.calls[1][1]).toEqual({ url: 'https://dav.test/b/', username: 'u', password: 'pw-old', passphrase: 'phrase-old' })
    expect(t.applied.some(l => l.providers.some(p => p.id === 'p_old' || p.id === 'p_stale'))).toBe(false)
    expect(await t.ctl.keyStatus()).toBeNull()
    t.ctl.dispose()
  })

  it('waits for both password and passphrase writes to finish before running a manual sync triggered mid-save', async () => {
    const t = await setup({ auto: false })
    await t.ctl.start()

    const secretHit = deferred()
    const secretGate = deferred()
    const baseSetSecret = t.platform.setSecret
    t.platform.setSecret = async (name, value) => {
      if (name === SYNC_PASSPHRASE) {
        secretHit.resolve()
        await secretGate.promise
      }
      return baseSetSecret(name, value)
    }

    const saving = t.ctl.save({ url: 'https://dav.test/a/', username: 'u', auto: false }, 'pw-new', 'phrase-new')
    await secretHit.promise

    // Password is already updated to pw-new while passphrase is still phrase-old; manual sync must wait.
    const manualSync = t.ctl.sync(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).not.toHaveBeenCalled()

    t.platform.setSecret = baseSetSecret
    secretGate.resolve()
    await Promise.all([saving, manualSync])

    expect(t.run).toHaveBeenCalledTimes(1)
    expect(t.run.mock.calls[0][1]).toEqual({ url: 'https://dav.test/a/', username: 'u', password: 'pw-new', passphrase: 'phrase-new' })
    t.ctl.dispose()
  })

  it('waits for secret writes when moving to a new target so sync never sends an empty password mid-save', async () => {
    const t = await setup({ auto: false })
    await t.ctl.start()

    const secretHit = deferred()
    const secretGate = deferred()
    const baseSetSecret = t.platform.setSecret
    t.platform.setSecret = async (name, value) => {
      if (name === SYNC_PASSWORD) {
        secretHit.resolve()
        await secretGate.promise
      }
      return baseSetSecret(name, value)
    }

    const saving = t.ctl.save({ url: 'https://other.test/sprig/', username: 'u', auto: false }, 'pw-other', 'phrase-other')
    await secretHit.promise

    const manualSync = t.ctl.sync(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).not.toHaveBeenCalled()

    t.platform.setSecret = baseSetSecret
    secretGate.resolve()
    await Promise.all([saving, manualSync])

    expect(t.run).toHaveBeenCalledTimes(1)
    expect(t.run.mock.calls[0][1]).toEqual({ url: 'https://other.test/sprig/', username: 'u', password: 'pw-other', passphrase: 'phrase-other' })
    t.ctl.dispose()
  })

  it('waits across a second queued save and re-checks configured/auto/disposed before syncing', async () => {
    const t = await setup({ auto: true })
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    t.run.mockClear()

    const firstHit = deferred()
    const firstGate = deferred()
    const baseSet = t.platform.set
    let heldOnce = false
    t.platform.set = async (name, value) => {
      if (name === SYNC_SETTINGS && !heldOnce) {
        heldOnce = true
        firstHit.resolve()
        await firstGate.promise
      }
      return baseSet(name, value)
    }

    // Queue save1 (/b/, auto: true), trigger sync during save1, then queue save2 (/c/, auto: true).
    const save1 = t.ctl.save({ url: 'https://dav.test/b/', username: 'u', auto: true })
    await firstHit.promise
    const waitingSync = t.ctl.sync(true)
    const save2 = t.ctl.save({ url: 'https://dav.test/c/', username: 'u', auto: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).not.toHaveBeenCalled()

    t.platform.set = baseSet
    firstGate.resolve()
    await Promise.all([save1, save2, waitingSync])

    expect(t.run).toHaveBeenCalledTimes(1)
    expect(t.run.mock.calls[0][1].url).toBe('https://dav.test/c/')
    await vi.advanceTimersByTimeAsync(500)
    // Manual sync already ran on /c/; save's trailing configDelay should not duplicate when nothing changed, or at most sync /c/ only.
    expect(t.run.mock.calls.every(c => c[1].url === 'https://dav.test/c/')).toBe(true)
    t.ctl.dispose()
  })

  it('aborts a queued sync if a second queued save turns sync off or auto off, or if disposed mid-save', async () => {
    for (const mode of ['sync-off', 'auto-off', 'dispose'] as const) {
      const t = await setup({ auto: true })
      await t.ctl.start()
      await vi.advanceTimersByTimeAsync(0)
      t.run.mockClear()

      const hit = deferred()
      const gate = deferred()
      const baseSet = t.platform.set
      let held = false
      t.platform.set = async (name, value) => {
        if (name === SYNC_SETTINGS && !held) {
          held = true
          hit.resolve()
          await gate.promise
        }
        return baseSet(name, value)
      }

      const save1 = t.ctl.save({ url: 'https://dav.test/b/', username: 'u', auto: true })
      await hit.promise
      const pendingSync = t.ctl.sync(mode === 'auto-off' ? false : true)
      const save2 = mode === 'sync-off'
        ? t.ctl.save({ url: '', username: 'u', auto: false })
        : mode === 'auto-off'
          ? t.ctl.save({ url: 'https://dav.test/b/', username: 'u', auto: false })
          : Promise.resolve()
      if (mode === 'dispose') t.ctl.dispose()

      t.platform.set = baseSet
      gate.resolve()
      await Promise.all([save1, save2, pendingSync])
      await vi.advanceTimersByTimeAsync(500)
      expect(t.run).not.toHaveBeenCalled()
      t.ctl.dispose()
    }
  })

  it('recovers cleanly when a held save fails so a waiting manual sync still runs against the unchanged settings', async () => {
    const t = await setup({ auto: false })
    await t.ctl.start()

    const hit = deferred()
    const gate = deferred()
    const baseSet = t.platform.set
    t.platform.set = async (name, value) => {
      if (name === SYNC_SETTINGS) {
        hit.resolve()
        await gate.promise
        throw new Error('disk full')
      }
      return baseSet(name, value)
    }

    const saving = t.ctl.save({ url: 'https://dav.test/b/', username: 'u', auto: false })
    await hit.promise
    const manualSync = t.ctl.sync(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).not.toHaveBeenCalled()

    t.platform.set = baseSet
    gate.resolve()
    await expect(saving).rejects.toThrow('disk full')
    await manualSync

    expect(t.run).toHaveBeenCalledTimes(1)
    expect(t.run.mock.calls[0][1]).toEqual({ url: 'https://dav.test/a/', username: 'u', password: 'pw-old', passphrase: 'phrase-old' })
    t.ctl.dispose()
  })

  it('does not block save on a slow in-flight network request of the previous directory', async () => {
    const oldNetwork = deferred<Library>()
    const t = await setup({
      auto: false,
      run: () => oldNetwork.promise,
    })
    await t.ctl.start()
    const oldRun = t.ctl.sync(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).toHaveBeenCalledTimes(1)

    // save() must complete promptly without waiting for oldNetwork to settle.
    await t.ctl.save({ url: 'https://dav.test/b/', username: 'u', auto: false })
    expect(t.ctl.getSettings().url).toBe('https://dav.test/b/')

    oldNetwork.resolve({ providers: [provider('p_late')], assistants: [], presets: [], topics: [], messages: [] })
    await oldRun
    expect(t.applied).toHaveLength(0)
    t.ctl.dispose()
  })

  it('merges automatic and manual triggers arriving mid-save into a single manual run after save completes', async () => {
    const t = await setup({ auto: true })
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    t.run.mockClear()

    const hit = deferred()
    const gate = deferred()
    const baseSet = t.platform.set
    t.platform.set = async (name, value) => {
      if (name === SYNC_SETTINGS) {
        hit.resolve()
        await gate.promise
      }
      return baseSet(name, value)
    }

    // Saving turns auto off; both an auto trigger and a manual trigger arrive mid-save.
    const saving = t.ctl.save({ url: 'https://dav.test/b/', username: 'u', auto: false })
    await hit.promise
    const autoSync = t.ctl.sync(false)
    const manualSync = t.ctl.sync(true)
    const autoSync2 = t.ctl.sync(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).not.toHaveBeenCalled()

    t.platform.set = baseSet
    gate.resolve()
    await Promise.all([saving, autoSync, manualSync, autoSync2])
    await vi.advanceTimersByTimeAsync(500)

    expect(t.run).toHaveBeenCalledTimes(1)
    expect(t.run.mock.calls[0][1].url).toBe('https://dav.test/b/')
    t.ctl.dispose()
  })

  it('holds an automatic edit triggered mid-save until save finishes and syncs the new directory only', async () => {
    const t = await setup({ auto: true })
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    t.run.mockClear()

    const hit = deferred()
    const gate = deferred()
    const baseSet = t.platform.set
    t.platform.set = async (name, value) => {
      if (name === SYNC_SETTINGS) {
        hit.resolve()
        await gate.promise
      }
      return baseSet(name, value)
    }

    const saving = t.ctl.save({ url: 'https://dav.test/b/', username: 'u', auto: true })
    await hit.promise
    t.set({ providers: [provider('p_mid', '保存期间编辑', 5)] })
    // Even after configDelay (100ms) elapses during save, no request may go to /a/.
    await vi.advanceTimersByTimeAsync(200)
    expect(t.run).not.toHaveBeenCalled()

    t.platform.set = baseSet
    gate.resolve()
    await saving
    await vi.advanceTimersByTimeAsync(200)

    expect(t.run).toHaveBeenCalledTimes(1)
    expect(t.run.mock.calls[0][1].url).toBe('https://dav.test/b/')
    expect(t.run.mock.calls[0][2].providers.some(p => p.id === 'p_mid')).toBe(true)
    t.ctl.dispose()
  })

  it('re-checks the error pause when an automatic sync wakes after a failed save', async () => {
    const t = await setup({
      auto: true,
      run: async () => { throw new Error('401 未授权') },
    })
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).toHaveBeenCalledTimes(1)
    expect(t.ctl.getStatus().state).toBe('error')

    const hit = deferred()
    const gate = deferred()
    const baseSet = t.platform.set
    t.platform.set = async (name, value) => {
      if (name === SYNC_SETTINGS) {
        hit.resolve()
        await gate.promise
        throw new Error('disk full')
      }
      return baseSet(name, value)
    }

    const saving = t.ctl.save({ url: 'https://dav.test/b/', username: 'u', auto: true })
    await hit.promise
    const autoSync = t.ctl.sync(false)

    t.platform.set = baseSet
    gate.resolve()
    await expect(saving).rejects.toThrow('disk full')
    await autoSync
    // Still inside the 1000ms error pause with no new local edits, so auto sync must not fire.
    expect(t.run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5000)
    expect(t.run).toHaveBeenCalledTimes(1)
    t.ctl.dispose()
  })
})
