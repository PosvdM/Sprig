import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Engine, Library, Platform, Snapshot } from '../contracts'
import { checkAddress, pickLibrary } from './library'
import { SYNC_PASSPHRASE, SYNC_PASSWORD, SYNC_SETTINGS, SyncController, type SyncFn } from './sync'

function memory(): Platform & { values: Map<string, string>; secrets: Map<string, string> } {
  const values = new Map<string, string>()
  const secrets = new Map<string, string>()
  return {
    values, secrets,
    fetch: (async () => { throw new Error('offline') }) as typeof fetch,
    get: async n => values.get(n) ?? null,
    set: async (n, v) => { values.set(n, v) },
    getSecret: async n => secrets.get(n) ?? null,
    setSecret: async (n, v) => { if (v === null) secrets.delete(n); else secrets.set(n, v) },
  }
}

// Minimal engine double: only the members SyncController touches behave.
function fakeEngine() {
  let snap: Snapshot = { providers: [], assistants: [], presets: [], topics: [], messages: [], assistantId: 'a', topicId: 't', busy: false, error: 'local' }
  const fns = new Set<() => void>()
  const set = (patch: Partial<Snapshot>) => { snap = { ...snap, ...patch }; fns.forEach(f => f()) }
  const applied: Library[] = []
  const engine = {
    getSnapshot: () => snap,
    subscribe: (f: () => void) => { fns.add(f); return () => { fns.delete(f) } },
    applyLibrary: vi.fn(async (l: Library) => {
      if (snap.busy) throw new Error('busy')
      applied.push(l)
      // Simulates the engine stamping rows on merge, which must not schedule another sync.
      set({ ...l, providers: l.providers.map(p => ({ ...p, updated: p.updated + 1 })) })
    }),
  } as unknown as Engine
  return { engine, set, applied, snap: () => snap }
}

const provider = (id: string, updated = 1) => ({ id, updated, name: id, baseUrl: 'https://x.test/v1', models: [] })

async function setup(opts: { auto?: boolean; run?: SyncFn } = {}) {
  const platform = memory()
  platform.values.set(SYNC_SETTINGS, JSON.stringify({ url: 'https://dav.test/sprig/', username: 'u', auto: opts.auto ?? true }))
  platform.secrets.set(SYNC_PASSWORD, 'pw')
  const e = fakeEngine()
  const run = vi.fn(opts.run ?? (async (_p, _c, l) => l))
  const ctl = new SyncController(platform, e.engine, run, { configDelay: 100, idleDelay: 50, errorPause: 1000 })
  return { platform, ...e, run, ctl }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('SyncController', () => {
  it('syncs on start when auto is on and sends only the five Library fields', async () => {
    const t = await setup()
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).toHaveBeenCalledTimes(1)
    const [, config, library] = t.run.mock.calls[0]
    expect(Object.keys(library).sort()).toEqual(['assistants', 'messages', 'presets', 'providers', 'topics'])
    expect(config).toEqual({ url: 'https://dav.test/sprig/', username: 'u', password: 'pw' })
    expect(t.ctl.getStatus().state).toBe('ok')
    t.ctl.dispose()
  })

  it('does not sync automatically when auto is off', async () => {
    const t = await setup({ auto: false })
    await t.ctl.start()
    t.set({ providers: [provider('p')] })
    await vi.advanceTimersByTimeAsync(5000)
    expect(t.run).not.toHaveBeenCalled()
    await t.ctl.sync()
    expect(t.run).toHaveBeenCalledTimes(1)
    t.ctl.dispose()
  })

  it('debounces configuration edits and does not loop on applyLibrary changes', async () => {
    const t = await setup()
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    t.run.mockClear()
    t.set({ providers: [provider('p', 1)] })
    await vi.advanceTimersByTimeAsync(50)
    t.set({ providers: [provider('p', 2)] })
    await vi.advanceTimersByTimeAsync(100)
    expect(t.run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10000)
    expect(t.run).toHaveBeenCalledTimes(1)
    t.ctl.dispose()
  })

  it('ignores message-only changes but syncs after generation finishes', async () => {
    const t = await setup()
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    t.run.mockClear()
    t.set({ busy: true })
    t.set({ topics: [{ id: 't', updated: 2, assistantId: 'a', title: 'x', leafId: null }] })
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.run).not.toHaveBeenCalled()
    t.set({ busy: false })
    await vi.advanceTimersByTimeAsync(50)
    expect(t.run).toHaveBeenCalledTimes(1)
    t.ctl.dispose()
  })

  it('waits for an idle engine before a manual sync', async () => {
    const t = await setup({ auto: false })
    await t.ctl.start()
    t.set({ busy: true })
    await t.ctl.sync()
    expect(t.run).not.toHaveBeenCalled()
    expect(t.ctl.getStatus().waiting).toBe(true)
    t.set({ busy: false })
    await vi.advanceTimersByTimeAsync(50)
    expect(t.run).toHaveBeenCalledTimes(1)
    t.ctl.dispose()
  })

  it('collapses overlapping requests into one follow-up run', async () => {
    let release!: () => void
    const t = await setup({ auto: false, run: (_p, _c, l) => new Promise(r => { release = () => r(l) }) })
    await t.ctl.start()
    const first = t.ctl.sync()
    await vi.advanceTimersByTimeAsync(0)
    void t.ctl.sync(); void t.ctl.sync()
    expect(t.run).toHaveBeenCalledTimes(1)
    release(); await first
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).toHaveBeenCalledTimes(2)
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).toHaveBeenCalledTimes(2)
    t.ctl.dispose()
  })

  it('reports errors and pauses automatic triggers, while manual sync still runs', async () => {
    const t = await setup({ run: async () => { throw new Error('401 未授权') } })
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.ctl.getStatus()).toMatchObject({ state: 'error', error: '401 未授权' })
    t.set({ providers: [provider('p')] })
    await vi.advanceTimersByTimeAsync(500)
    expect(t.run).toHaveBeenCalledTimes(1)
    await t.ctl.sync()
    expect(t.run).toHaveBeenCalledTimes(2)
    t.ctl.dispose()
  })

  it('retries after generation when the engine turns busy during upload', async () => {
    const t = await setup({ auto: false })
    await t.ctl.start()
    t.run.mockImplementationOnce(async (_p: Platform, _c: unknown, l: Library) => { t.set({ busy: true }); return l })
    await t.ctl.sync()
    expect(t.ctl.getStatus().state).not.toBe('error')
    t.set({ busy: false })
    await vi.advanceTimersByTimeAsync(50)
    expect(t.run).toHaveBeenCalledTimes(2)
    expect(t.applied).toHaveLength(1)
    t.ctl.dispose()
  })

  it('stores passwords as secrets and settings without them', async () => {
    const t = await setup({ auto: false })
    await t.ctl.start()
    await t.ctl.save({ url: ' https://dav.test/x/ ', username: 'me', auto: true }, 'pw2', 'phrase')
    expect(JSON.parse(t.platform.values.get(SYNC_SETTINGS)!)).toEqual({ url: 'https://dav.test/x/', username: 'me', auto: true })
    expect(t.platform.secrets.get(SYNC_PASSWORD)).toBe('pw2')
    expect(t.platform.secrets.get(SYNC_PASSPHRASE)).toBe('phrase')
    await t.ctl.save({ url: 'https://dav.test/x/', username: 'me', auto: true }, undefined, null)
    expect(t.platform.secrets.get(SYNC_PASSWORD)).toBe('pw2')
    expect(t.platform.secrets.has(SYNC_PASSPHRASE)).toBe(false)
    await expect(t.ctl.save({ url: 'http://dav.test/', username: '', auto: false })).rejects.toThrow()
    t.ctl.dispose()
  })

  it('disabled controller never syncs', async () => {
    const t = await setup()
    const ctl = new SyncController(t.platform, t.engine, t.run, { disabled: true })
    await ctl.start()
    await ctl.sync()
    await vi.advanceTimersByTimeAsync(5000)
    expect(t.run).not.toHaveBeenCalled()
    expect(ctl.getStatus().state).toBe('off')
  })
})

describe('library helpers', () => {
  it('pickLibrary drops snapshot-only fields', () => {
    const s = fakeEngine().snap()
    expect(Object.keys(pickLibrary(s)).sort()).toEqual(['assistants', 'messages', 'presets', 'providers', 'topics'])
  })
  it('checkAddress allows HTTPS and loopback HTTP only', () => {
    expect(checkAddress('https://a.test/v1')).toBeNull()
    expect(checkAddress('http://127.0.0.1:8080/v1')).toBeNull()
    expect(checkAddress('http://localhost/v1')).toBeNull()
    expect(checkAddress('http://[::1]:1/')).not.toBeNull()
    expect(checkAddress('http://127.0.0.2/')).not.toBeNull()
    expect(checkAddress('http://a.test/')).not.toBeNull()
    expect(checkAddress('https://u:p@a.test/')).not.toBeNull()
    expect(checkAddress('ftp://a.test/')).not.toBeNull()
    expect(checkAddress('nope')).not.toBeNull()
  })
})
