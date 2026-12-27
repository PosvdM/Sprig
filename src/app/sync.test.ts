import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Engine, Library, Message, Platform, Snapshot, Topic } from '../contracts'
import { withKeyAccess } from '../keyAccess'
import { DavError, getKeySyncStatus, KEY_SYNC_STATUS_KEY, type ImageSyncResult } from '../sync'
import { checkAddress, pickLibrary, providerNames } from './library'
import { SYNC_PASSPHRASE, SYNC_PASSWORD, SYNC_SETTINGS, SyncController, syncDirectory, syncTarget, type ImagesFn, type KeyFns, type SyncFn } from './sync'
import { memoryImages } from '../platform/images'

function memory(): Platform & { values: Map<string, string>; secrets: Map<string, string> } {
  const values = new Map<string, string>()
  const secrets = new Map<string, string>()
  return {
    values, secrets,
    images: memoryImages(),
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

/** A secret as the controller stores it for the target of `settings` (default: the target `setup` saves). */
const bound = (value: string, settings = { url: 'https://dav.test/sprig/', username: 'u' }) =>
  JSON.stringify({ kind: 'sprig.sync-secret', target: syncTarget(settings), value })

const provider = (id: string, updated = 1) => ({ id, updated, name: id, baseUrl: 'https://x.test/v1', models: [] })

async function setup(opts: { auto?: boolean; run?: SyncFn; images?: ImagesFn } = {}) {
  const platform = memory()
  platform.values.set(SYNC_SETTINGS, JSON.stringify({ url: 'https://dav.test/sprig/', username: 'u', auto: opts.auto ?? true }))
  platform.secrets.set(SYNC_PASSWORD, bound('pw'))
  const e = fakeEngine()
  const run = vi.fn(opts.run ?? (async (_p, _c, l) => l))
  // Records the passphrase stored when baselines are suspended, to check the call comes before any write.
  const suspendedWith: (string | null)[] = []
  const keys = {
    status: vi.fn<KeyFns['status']>(p => getKeySyncStatus(p)),
    suspend: vi.fn<KeyFns['suspend']>(async () => { suspendedWith.push(platform.secrets.get(SYNC_PASSPHRASE) ?? null) }),
  }
  const images = vi.fn<ImagesFn>(opts.images ?? (async () => ({ missing: [] })))
  const ctl = new SyncController(platform, e.engine, run, { configDelay: 100, idleDelay: 50, errorPause: 1000, imageDelay: 300, imageWait: 1800, keys, images })
  return { platform, ...e, run, ctl, keys, images, suspendedWith }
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

  it('stores passwords as secrets bound to the target and settings without them', async () => {
    const t = await setup({ auto: false })
    await t.ctl.start()
    await t.ctl.save({ url: ' https://dav.test/x/ ', username: 'me', auto: true }, 'pw2', 'phrase')
    expect(JSON.parse(t.platform.values.get(SYNC_SETTINGS)!)).toEqual({ url: 'https://dav.test/x/', username: 'me', auto: true })
    expect(t.platform.secrets.get(SYNC_PASSWORD)).toContain('pw2')
    expect(t.platform.secrets.get(SYNC_PASSWORD)).toContain('https://dav.test')
    expect(await t.ctl.credentials()).toEqual({ password: true, passphrase: true })
    await t.ctl.save({ url: 'https://dav.test/x/', username: 'me', auto: true }, undefined, null)
    expect(await t.ctl.credentials()).toEqual({ password: true, passphrase: false })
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

const A = { url: 'https://dav.test/sprig/', username: 'u', auto: true }
const topic = (id: string, updated = 1, extra: Partial<Topic> = {}) => ({ id, updated, assistantId: 'a', title: id, leafId: null, ...extra })
const message = (id: string, updated = 1, extra: Partial<Message> = {}): Message => ({ id, updated, topicId: 't', parentId: null, role: 'user', text: 'x', status: 'done', mode: 'chat', ...extra })

describe('sync secrets bound to the target', () => {
  it('clears the password and passphrase when the address origin changes without new ones', async () => {
    const t = await setup({ auto: false })
    t.platform.secrets.set(SYNC_PASSPHRASE, bound('phrase'))
    await t.ctl.start()
    expect(await t.ctl.credentials()).toEqual({ password: true, passphrase: true })
    await t.ctl.save({ ...A, url: 'https://other.test/sprig/', auto: false })
    expect(t.platform.secrets.size).toBe(0)
    await t.ctl.sync()
    expect(t.run.mock.calls[0][1]).toEqual({ url: 'https://other.test/sprig/', username: 'u', password: '' })
    t.ctl.dispose()
  })

  it('clears the secrets when the user name changes, and binds new ones to the new target', async () => {
    const t = await setup({ auto: false })
    await t.ctl.start()
    await t.ctl.save({ ...A, username: 'v', auto: false }, 'pv')
    expect(await t.ctl.credentials()).toEqual({ password: true, passphrase: false })
    await t.ctl.sync()
    expect(t.run.mock.calls[0][1]).toEqual({ url: A.url, username: 'v', password: 'pv' })
    t.ctl.dispose()
  })

  it('keeps the secrets for the same origin and user, such as another folder or the auto switch', async () => {
    const t = await setup({ auto: false })
    t.platform.secrets.set(SYNC_PASSPHRASE, bound('phrase'))
    await t.ctl.start()
    await t.ctl.save({ url: 'https://DAV.test:443/elsewhere/', username: ' u ', auto: true })
    await t.ctl.save({ url: 'https://dav.test/elsewhere/', username: 'u', auto: false })
    await t.ctl.sync()
    expect(t.run.mock.calls[0][1]).toEqual({ url: 'https://dav.test/elsewhere/', username: 'u', password: 'pw', passphrase: 'phrase' })
    t.ctl.dispose()
  })

  it('turning sync off clears both secrets and does not reuse them when sync is turned on again', async () => {
    const t = await setup({ auto: false })
    t.platform.secrets.set(SYNC_PASSPHRASE, bound('phrase'))
    await t.ctl.start()
    await t.ctl.save({ ...A, url: '' })
    expect(t.ctl.getStatus().state).toBe('off')
    expect(t.platform.secrets.size).toBe(0)
    await t.ctl.save({ ...A, auto: false })
    expect(await t.ctl.credentials()).toEqual({ password: false, passphrase: false })
    t.ctl.dispose()
  })

  it('on start removes secrets bound to another target or kept while sync is off', async () => {
    const t = await setup({ auto: false })
    await t.ctl.start()
    await t.ctl.save({ ...A, url: 'https://b.test/', auto: false }, 'pb')
    const boundToB = t.platform.secrets.get(SYNC_PASSWORD)!
    // A crash after the settings write, before the secrets: settings point to A, the password to B.
    t.platform.values.set(SYNC_SETTINGS, JSON.stringify({ ...A, auto: false }))
    t.platform.secrets.set(SYNC_PASSPHRASE, bound('phrase'))
    const again = new SyncController(t.platform, t.engine, t.run)
    await again.start()
    expect(t.platform.secrets.has(SYNC_PASSWORD)).toBe(false)
    expect(await again.credentials()).toEqual({ password: false, passphrase: true })
    again.dispose()

    t.platform.values.set(SYNC_SETTINGS, JSON.stringify({ ...A, url: '' }))
    t.platform.secrets.set(SYNC_PASSWORD, boundToB)
    const off = new SyncController(t.platform, t.engine, t.run)
    await off.start()
    expect(t.platform.secrets.size).toBe(0)
    off.dispose(); t.ctl.dispose()
  })

  it('a failed settings write changes nothing', async () => {
    const t = await setup({ auto: false })
    await t.ctl.start()
    t.platform.set = async () => { throw new Error('disk full') }
    await expect(t.ctl.save({ ...A, url: 'https://b.test/' }, 'pb')).rejects.toThrow('disk full')
    expect(t.ctl.getSettings().url).toBe(A.url)
    await t.ctl.sync()
    expect(t.run.mock.calls[0][1]).toMatchObject({ url: A.url, password: 'pw' })
    t.ctl.dispose()
  })

  it('a failed secret write keeps the new settings and never sends the old password to the new target', async () => {
    const t = await setup({ auto: false })
    await t.ctl.start()
    const setSecret = t.platform.setSecret
    t.platform.setSecret = async () => { throw new Error('keystore locked') }
    await expect(t.ctl.save({ ...A, url: 'https://b.test/', auto: false }, 'pb')).rejects.toThrow('WebDAV 密码没有保存')
    t.platform.setSecret = setSecret
    expect(t.ctl.getSettings().url).toBe('https://b.test/')
    await t.ctl.sync()
    expect(t.run.mock.calls[0][1]).toEqual({ url: 'https://b.test/', username: 'u', password: '' })
    t.ctl.dispose()
  })

  it('a sync started before a target change neither reads the new password nor applies its result', async () => {
    let release!: () => void
    const t = await setup({ auto: false, run: (_p, _c, l) => new Promise(r => { release = () => r(l) }) })
    await t.ctl.start()
    const first = t.ctl.sync()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).toHaveBeenCalledTimes(1)
    await t.ctl.save({ ...A, url: 'https://b.test/', auto: true }, 'pb')
    void t.ctl.sync()
    release(); await first
    expect(t.applied).toHaveLength(0)
    expect(t.ctl.getStatus().state).toBe('ok')
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).toHaveBeenCalledTimes(2)
    expect(t.run.mock.calls[1][1]).toEqual({ url: 'https://b.test/', username: 'u', password: 'pb' })
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.applied).toHaveLength(1)
    t.ctl.dispose()
  })

  it('a sync reading secrets while the target changes stops before contacting either server', async () => {
    const t = await setup({ auto: false })
    await t.ctl.start()
    const getSecret = t.platform.getSecret
    let open!: () => void
    const gate = new Promise<void>(r => { open = r })
    t.platform.getSecret = async n => { await gate; return getSecret(n) }
    const first = t.ctl.sync()
    t.platform.getSecret = getSecret
    await t.ctl.save({ ...A, url: 'https://b.test/', auto: false }, 'pb')
    open(); await first
    expect(t.run).not.toHaveBeenCalled()
    t.ctl.dispose()
  })

  it('a target change waits for a key write already running, and the run is stale for any write after it', async () => {
    const seen: boolean[] = []
    let finish!: () => void
    const t = await setup({
      auto: false,
      run: async (p, _c, l, options) => {
        // Stands in for syncSecrets: each local write checks `current` inside the key lock.
        await withKeyAccess(p, async () => { seen.push(options!.current!()); await new Promise<void>(r => { finish = r }) })
        await withKeyAccess(p, async () => { seen.push(options!.current!()) })
        return l
      },
    })
    await t.ctl.start()
    const first = t.ctl.sync()
    await vi.advanceTimersByTimeAsync(0)
    expect(seen).toEqual([true])
    let saved = false
    const save = t.ctl.save({ ...A, url: 'https://b.test/', auto: false }, 'pb').then(() => { saved = true })
    await vi.advanceTimersByTimeAsync(0)
    expect(saved).toBe(false)
    expect(t.ctl.getSettings().url).toBe(A.url)
    finish()
    await save; await first
    expect(seen).toEqual([true, false])
    expect(t.applied).toHaveLength(0)
    t.ctl.dispose()
  })

  it('turning sync off during a sync drops its result and reports off', async () => {
    let release!: () => void
    const t = await setup({ auto: false, run: (_p, _c, l) => new Promise(r => { release = () => r(l) }) })
    await t.ctl.start()
    const first = t.ctl.sync()
    await vi.advanceTimersByTimeAsync(0)
    await t.ctl.save({ ...A, url: '' })
    release(); await first
    expect(t.applied).toHaveLength(0)
    expect(t.ctl.getStatus().state).toBe('off')
    await vi.advanceTimersByTimeAsync(10000)
    expect(t.run).toHaveBeenCalledTimes(1)
    t.ctl.dispose()
  })

  it('turning auto sync off cancels a pending automatic sync', async () => {
    const t = await setup()
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    t.run.mockClear()
    t.set({ providers: [provider('p')] })
    await t.ctl.save({ ...A, auto: false })
    await vi.advanceTimersByTimeAsync(5000)
    expect(t.run).not.toHaveBeenCalled()
    t.ctl.dispose()
  })
})

describe('automatic sync triggers', () => {
  async function started() {
    const t = await setup()
    t.set({ topics: [topic('t'), topic('u')], messages: [message('m1'), message('m2', 1, { parentId: 'm1', role: 'assistant' })] })
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    t.run.mockClear()
    return t
  }

  it.each([
    ['deleting a topic', (s: Snapshot) => ({ topics: s.topics.map(x => x.id === 'u' ? { ...x, deleted: true, updated: 9 } : x) })],
    ['renaming a topic', (s: Snapshot) => ({ topics: s.topics.map(x => x.id === 't' ? { ...x, title: 'new', updated: 9 } : x) })],
    ['switching a branch', (s: Snapshot) => ({ topics: s.topics.map(x => x.id === 't' ? { ...x, leafId: 'm2', updated: 9 } : x) })],
    ['editing a reply', (s: Snapshot) => ({ messages: [...s.messages, message('m3', 9, { parentId: 'm1', role: 'assistant' })] })],
    ['deleting messages', (s: Snapshot) => ({ messages: s.messages.map(m => ({ ...m, deleted: true, updated: 9 })) })],
    ['changing an API Key', () => ({ keyRevision: 1 } as Partial<Snapshot>)],
  ])('syncs after %s', async (_name, change) => {
    const t = await started()
    t.set(change(t.snap()))
    await vi.advanceTimersByTimeAsync(99)
    expect(t.run).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(t.run).toHaveBeenCalledTimes(1)
    t.ctl.dispose()
  })

  it('choosing a topic or assistant alone does not sync', async () => {
    const t = await started()
    t.set({ topicId: 'u', assistantId: 'b' })
    await vi.advanceTimersByTimeAsync(5000)
    expect(t.run).not.toHaveBeenCalled()
    t.ctl.dispose()
  })

  it('does not read the messages while streaming and syncs once afterwards', async () => {
    const t = await started()
    t.set({ busy: true })
    const poisoned = new Proxy([] as Message[], { get(target, key) { if (key === 'length' || key === Symbol.iterator) throw new Error('messages read during streaming'); return Reflect.get(target, key) } })
    for (let i = 0; i < 200; i++) t.set({ messages: poisoned })
    t.set({ messages: [message('m1'), message('m2', 50, { parentId: 'm1', role: 'assistant' })] })
    await vi.advanceTimersByTimeAsync(5000)
    expect(t.run).not.toHaveBeenCalled()
    t.set({ busy: false })
    await vi.advanceTimersByTimeAsync(5000)
    expect(t.run).toHaveBeenCalledTimes(1)
    t.ctl.dispose()
  })

  it('a local edit made while applyLibrary saves is still synced', async () => {
    const t = await setup({ auto: true })
    let finish!: () => void
    const base = vi.mocked(t.engine.applyLibrary)
    const apply = base.getMockImplementation()!
    base.mockImplementation(async (l: Library) => { await apply(l); await new Promise<void>(r => { finish = r }) })
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).toHaveBeenCalledTimes(1)
    t.set({ topics: [topic('late', 5)] })
    finish()
    await vi.advanceTimersByTimeAsync(100)
    expect(t.run).toHaveBeenCalledTimes(2)
    finish()
    await vi.advanceTimersByTimeAsync(10000)
    expect(t.run).toHaveBeenCalledTimes(2)
    t.ctl.dispose()
  })
})

describe('sync results', () => {
  it('runs the library sync once when only the API Key part failed and shows the key error', async () => {
    const t = await setup({ auto: false })
    t.platform.secrets.set(SYNC_PASSPHRASE, bound('phrase'))
    t.run.mockImplementation(async (p: Platform, _c: unknown, l: Library) => {
      await p.set(KEY_SYNC_STATUS_KEY, JSON.stringify({ state: 'error', updated: Date.now(), message: 'bad secrets file' }))
      return l
    })
    await t.ctl.start()
    await t.ctl.sync()
    expect(t.run).toHaveBeenCalledTimes(1)
    expect(t.run.mock.calls[0][1]).toMatchObject({ passphrase: 'phrase' })
    expect(t.applied).toHaveLength(1)
    expect(t.ctl.getStatus().state).toBe('ok')
    expect((await t.ctl.keyStatus())?.state).toBe('error')
    t.ctl.dispose()
  })

  it('reports a library failure as the sync error without retrying or applying', async () => {
    const t = await setup({ auto: false, run: async () => { throw new Error('503') } })
    t.platform.secrets.set(SYNC_PASSPHRASE, bound('phrase'))
    t.platform.values.set(KEY_SYNC_STATUS_KEY, JSON.stringify({ state: 'ok', updated: 1, message: '' }))
    await t.ctl.start()
    await t.ctl.sync()
    expect(t.run).toHaveBeenCalledTimes(1)
    expect(t.applied).toHaveLength(0)
    expect(t.ctl.getStatus()).toMatchObject({ state: 'error', error: '503' })
    expect((await t.ctl.keyStatus())?.state).toBe('ok')
    t.ctl.dispose()
  })

  it('does not show the key status a stale run of the previous target wrote', async () => {
    let release!: () => void
    const t = await setup({ auto: false })
    t.run.mockImplementation((p: Platform, _c: unknown, l: Library) => new Promise(r => {
      release = () => { void p.set(KEY_SYNC_STATUS_KEY, JSON.stringify({ state: 'conflict', updated: Date.now(), message: '', conflicts: ['p'] })).then(() => r(l)) }
    }))
    await t.ctl.start()
    const first = t.ctl.sync()
    await vi.advanceTimersByTimeAsync(0)
    await t.ctl.save({ ...A, username: 'v', auto: false }, 'pv')
    release(); await first
    expect(await t.ctl.keyStatus()).toBeNull()
    expect(t.applied).toHaveLength(0)
    t.ctl.dispose()
  })
})

describe('suspending API Key baselines on passphrase changes', () => {
  async function withPassphrase() {
    const t = await setup({ auto: false })
    t.platform.secrets.set(SYNC_PASSPHRASE, bound('phrase'))
    await t.ctl.start()
    return t
  }

  it.each([
    ['clearing the passphrase', { passphrase: null }],
    ['replacing the passphrase', { passphrase: 'other' }],
    ['moving to another origin', { url: 'https://b.test/' }],
    ['changing the user name', { username: 'v' }],
    ['turning sync off', { url: '' }],
  ] as const)('suspends before writing anything when %s', async (_name, change) => {
    const t = await withPassphrase()
    const { passphrase, ...settings } = { passphrase: undefined, ...change } as { passphrase?: string | null; url?: string; username?: string }
    await t.ctl.save({ ...A, auto: false, ...settings }, undefined, passphrase)
    expect(t.keys.suspend).toHaveBeenCalledTimes(1)
    expect(t.suspendedWith[0]).toContain('phrase')
    t.ctl.dispose()
  })

  it.each([
    ['toggling auto sync', {}, undefined, undefined],
    ['saving the same passphrase again', {}, undefined, 'phrase'],
    ['changing only the WebDAV password', {}, 'pw2', undefined],
    ['moving to another folder on the same server', { url: 'https://dav.test/elsewhere/' }, undefined, undefined],
  ] as const)('keeps the baselines when %s', async (_name, settings, password, passphrase) => {
    const t = await withPassphrase()
    await t.ctl.save({ ...A, ...settings }, password, passphrase)
    expect(t.keys.suspend).not.toHaveBeenCalled()
    t.ctl.dispose()
  })

  it('suspends again when the passphrase returns, even with no sync in between', async () => {
    const t = await withPassphrase()
    await t.ctl.save({ ...A, auto: false }, undefined, null)
    await t.ctl.save({ ...A, auto: false }, undefined, 'phrase')
    expect(t.keys.suspend).toHaveBeenCalledTimes(2)
    expect(t.suspendedWith).toEqual([expect.stringContaining('phrase'), null])
    expect(t.run).not.toHaveBeenCalled()
    t.ctl.dispose()
  })

  it('a failed suspension saves nothing and reports the error', async () => {
    const t = await withPassphrase()
    const settings = t.platform.values.get(SYNC_SETTINGS)
    const secrets = new Map(t.platform.secrets)
    t.keys.suspend.mockRejectedValueOnce(new Error('disk full'))
    await expect(t.ctl.save({ ...A, url: 'https://b.test/', auto: false }, 'pb', null)).rejects.toThrow('同步设置没有保存')
    expect(t.platform.values.get(SYNC_SETTINGS)).toBe(settings)
    expect(t.platform.secrets).toEqual(secrets)
    expect(t.ctl.getSettings().url).toBe(A.url)
    expect(await t.ctl.credentials()).toEqual({ password: true, passphrase: true })
    t.ctl.dispose()
  })

  it('serializes quick saves, so each one sees the passphrase the previous one left', async () => {
    const t = await withPassphrase()
    let active = 0
    let overlap = false
    t.keys.suspend.mockImplementation(async () => {
      active++
      if (active > 1) overlap = true
      await new Promise(r => setTimeout(r, 10))
      active--
    })
    const saves = [
      t.ctl.save({ ...A, auto: false }, undefined, null),
      t.ctl.save({ ...A, auto: false }, undefined, 'phrase'),
      t.ctl.save({ ...A, auto: false }, undefined, 'phrase'),
    ]
    await vi.advanceTimersByTimeAsync(100)
    await Promise.all(saves)
    expect(overlap).toBe(false)
    expect(t.keys.suspend).toHaveBeenCalledTimes(2)
    expect(await t.ctl.credentials()).toEqual({ password: true, passphrase: true })
    t.ctl.dispose()
  })

  it('a passphrase change during a sync makes that sync stale; the next one uses the new passphrase', async () => {
    let release!: () => void
    const t = await setup({ auto: true, run: (_p, _c, l) => new Promise(r => { release = () => r(l) }) })
    t.platform.secrets.set(SYNC_PASSPHRASE, bound('phrase'))
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).toHaveBeenCalledTimes(1)
    await t.ctl.save(A, undefined, 'new phrase')
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.applied).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(100)
    expect(t.run).toHaveBeenCalledTimes(2)
    expect(t.run.mock.calls[1][1]).toMatchObject({ passphrase: 'new phrase' })
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.applied).toHaveLength(1)
    t.ctl.dispose()
  })
})

describe('secrets stored by older versions without a target', () => {
  // Older versions stored both secrets as plain values and kept them when the address changed,
  // so a plain value may belong to a server other than the saved one.
  async function legacy(opts: { password?: string; passphrase?: string; settings?: object } = {}) {
    const t = await setup({ auto: true })
    if (opts.settings) t.platform.values.set(SYNC_SETTINGS, JSON.stringify(opts.settings))
    t.platform.secrets.clear()
    if (opts.password !== undefined) t.platform.secrets.set(SYNC_PASSWORD, opts.password)
    if (opts.passphrase !== undefined) t.platform.secrets.set(SYNC_PASSPHRASE, opts.passphrase)
    t.platform.values.set('api:p', 'unrelated')
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    return t
  }

  it('keeps a plain password unused, never sends it and asks for it again', async () => {
    const t = await legacy({ password: 'old-pw', passphrase: 'old-phrase' })
    expect(t.platform.secrets.get(SYNC_PASSWORD)).toBe('old-pw')
    expect(t.platform.secrets.get(SYNC_PASSPHRASE)).toBe('old-phrase')
    expect(t.platform.values.get('api:p')).toBe('unrelated')
    expect(await t.ctl.credentials()).toEqual({ password: false, passphrase: false, legacyPassword: true, legacyPassphrase: true })
    expect(t.run).not.toHaveBeenCalled()
    expect(t.ctl.getStatus()).toMatchObject({ state: 'error', error: expect.stringContaining('重新填写密码') })
    await t.ctl.sync()
    expect(t.run).not.toHaveBeenCalled()
    // Saving other settings keeps both values unconfirmed and unused.
    await t.ctl.save({ ...A, auto: false })
    await t.ctl.sync()
    expect(t.run).not.toHaveBeenCalled()
    expect(t.platform.secrets.get(SYNC_PASSWORD)).toBe('old-pw')
    expect(t.keys.suspend).not.toHaveBeenCalled()
    t.ctl.dispose()
  })

  it('a new password replaces it and is the only one sent; the plain passphrase is never used', async () => {
    const t = await legacy({ password: 'old-pw', passphrase: 'old-phrase' })
    await t.ctl.save({ ...A, auto: false }, 'new-pw')
    await t.ctl.sync()
    expect(t.run).toHaveBeenCalledTimes(1)
    expect(t.run.mock.calls[0][1]).toEqual({ url: A.url, username: 'u', password: 'new-pw' })
    expect(JSON.stringify(t.run.mock.calls)).not.toContain('old-')
    expect(await t.ctl.credentials()).toEqual({ password: true, passphrase: false, legacyPassphrase: true })
    t.ctl.dispose()
  })

  it('clearing removes it, and entering the passphrase again suspends the key baselines', async () => {
    const t = await legacy({ password: 'old-pw', passphrase: 'old-phrase' })
    await t.ctl.save({ ...A, auto: false }, null, 'phrase')
    expect(t.keys.suspend).toHaveBeenCalledTimes(1)
    expect(await t.ctl.credentials()).toEqual({ password: false, passphrase: true })
    await t.ctl.sync()
    expect(t.run.mock.calls[0][1]).toEqual({ url: A.url, username: 'u', password: '', passphrase: 'phrase' })
    expect(t.platform.values.get('api:p')).toBe('unrelated')
    t.ctl.dispose()
  })

  it('a plain passphrase alone does not block the library sync, which skips the keys', async () => {
    const t = await legacy({ passphrase: 'old-phrase' })
    expect(t.run).toHaveBeenCalledTimes(1)
    expect(t.run.mock.calls[0][1]).toEqual({ url: A.url, username: 'u', password: '' })
    expect(await t.ctl.credentials()).toEqual({ password: false, passphrase: false, legacyPassphrase: true })
    t.ctl.dispose()
  })

  it('is kept while sync is off and dropped only when the user saves another target', async () => {
    const t = await legacy({ password: 'old-pw', settings: { ...A, url: '' } })
    expect(t.platform.secrets.get(SYNC_PASSWORD)).toBe('old-pw')
    await t.ctl.save({ ...A, auto: false })
    expect(t.platform.secrets.has(SYNC_PASSWORD)).toBe(false)
    await t.ctl.sync()
    expect(t.run.mock.calls[0][1]).toEqual({ url: A.url, username: 'u', password: '' })
    t.ctl.dispose()
  })

  it('an empty plain value is removed', async () => {
    const t = await legacy({ password: '' })
    expect(t.platform.secrets.has(SYNC_PASSWORD)).toBe(false)
    expect(t.run).toHaveBeenCalledTimes(1)
    t.ctl.dispose()
  })
})

describe('startup settings resilience', () => {
  it('keeps both saved secrets on a settings read failure, reports a safe error and recovers when readable again', async () => {
    const t = await setup({ auto: true })
    t.platform.secrets.set(SYNC_PASSPHRASE, bound('phrase'))
    const savedSecrets = new Map(t.platform.secrets)
    const savedSettings = t.platform.values.get(SYNC_SETTINGS)!
    const baseGet = t.platform.get
    let failRead = true
    t.platform.get = async n => {
      if (n === SYNC_SETTINGS && failRead) throw new Error('SQLITE_BUSY: /fake/private/sprig.db')
      return baseGet(n)
    }

    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(5000)
    expect(t.run).not.toHaveBeenCalled()
    expect(t.ctl.configured()).toBe(false)
    expect(t.platform.secrets).toEqual(savedSecrets)
    expect(t.ctl.getStatus().state).toBe('error')
    expect(t.ctl.getStatus().error).toContain('读取同步设置失败')
    expect(t.ctl.getStatus().error).not.toContain('SQLITE_BUSY')
    expect(t.ctl.getStatus().error).not.toContain('/fake/private')
    expect(await t.ctl.credentials()).toEqual({ password: false, passphrase: false })
    expect(await t.ctl.keyStatus()).toBeNull()

    // While still unreadable, saving refuses to overwrite settings or delete secrets.
    await expect(t.ctl.save({ url: '', username: '', auto: false })).rejects.toThrow('无法读取原有同步设置')
    expect(t.platform.values.get(SYNC_SETTINGS)).toBe(savedSettings)
    expect(t.platform.secrets).toEqual(savedSecrets)

    // Once storage recovers, ready()/credentials()/sync() restore the saved settings and secrets.
    failRead = false
    expect(await t.ctl.credentials()).toEqual({ password: true, passphrase: true })
    expect(t.ctl.getLoadState()).toBe('ok')
    expect(t.ctl.configured()).toBe(true)
    expect(t.ctl.getStatus().state).toBe('ok')
    await t.ctl.sync()
    expect(t.run).toHaveBeenCalledTimes(1)
    expect(t.run.mock.calls[0][1]).toEqual({ url: A.url, username: 'u', password: 'pw', passphrase: 'phrase' })
    t.ctl.dispose()
  })

  it('refuses a stale empty save after storage recovers until settings are explicitly re-read, then allows active turn-off', async () => {
    const t = await setup({ auto: false })
    t.platform.secrets.set(SYNC_PASSPHRASE, bound('phrase'))
    const savedSecrets = new Map(t.platform.secrets)
    const savedSettings = t.platform.values.get(SYNC_SETTINGS)!
    const baseGet = t.platform.get
    let failRead = true
    t.platform.get = async n => {
      if (n === SYNC_SETTINGS && failRead) throw new Error('EIO')
      return baseGet(n)
    }

    await t.ctl.start()
    expect(t.ctl.getLoadState()).toBe('read_error')

    // Storage recovers, but the controller has not successfully re-read settings yet.
    // Saving a stale empty form must still be rejected instead of silently recovering and clearing both secrets.
    failRead = false
    await expect(t.ctl.save({ url: '', username: '', auto: false })).rejects.toThrow('无法读取原有同步设置')
    expect(t.ctl.getLoadState()).toBe('read_error')
    expect(t.platform.values.get(SYNC_SETTINGS)).toBe(savedSettings)
    expect(t.platform.secrets).toEqual(savedSecrets)
    expect(t.keys.suspend).not.toHaveBeenCalled()

    // Even a save queued right before a concurrent ready() must not slip through after ready() recovers.
    const staleSave = t.ctl.save({ url: '', username: '', auto: false })
    const recovery = t.ctl.ready()
    await expect(staleSave).rejects.toThrow('无法读取原有同步设置')
    await recovery
    expect(t.ctl.getLoadState()).toBe('ok')
    expect(t.ctl.getSettings()).toEqual({ url: A.url, username: 'u', auto: false })
    expect(t.ctl.getStatus().state).toBe('ok')
    expect(t.platform.values.get(SYNC_SETTINGS)).toBe(savedSettings)
    expect(t.platform.secrets).toEqual(savedSecrets)
    expect(await t.ctl.credentials()).toEqual({ password: true, passphrase: true })

    // Once recovered and read, explicitly clearing the URL turns sync off and deletes both secrets.
    await t.ctl.save({ url: '', username: 'u', auto: false })
    expect(t.ctl.getLoadState()).toBe('off')
    expect(t.ctl.getStatus().state).toBe('off')
    expect(t.platform.secrets.size).toBe(0)
    t.ctl.dispose()
  })

  it('updates status when load transitions between read_error and corrupt', async () => {
    const t = await setup({ auto: false })
    t.platform.secrets.set(SYNC_PASSPHRASE, bound('phrase'))
    const savedSecrets = new Map(t.platform.secrets)
    const baseGet = t.platform.get
    let mode: 'throw' | 'corrupt' = 'throw'
    t.platform.get = async n => {
      if (n === SYNC_SETTINGS) {
        if (mode === 'throw') throw new Error('EIO')
        return '{corrupt'
      }
      return baseGet(n)
    }

    await t.ctl.start()
    expect(t.ctl.getLoadState()).toBe('read_error')
    expect(t.ctl.getStatus().error).toContain('读取同步设置失败')

    // Storage now returns corrupt JSON: retrying exposes corrupt status and lets the user reconfigure.
    mode = 'corrupt'
    await t.ctl.ready()
    expect(t.ctl.getLoadState()).toBe('corrupt')
    expect(t.ctl.getStatus().error).toContain('同步设置已损坏')
    expect(t.platform.secrets).toEqual(savedSecrets)

    // If storage throws again during a corrupt-recovery save, save is blocked and status switches back to read_error.
    mode = 'throw'
    await expect(t.ctl.save({ ...A, auto: false })).rejects.toThrow('无法读取原有同步设置')
    expect(t.ctl.getLoadState()).toBe('read_error')
    expect(t.ctl.getStatus().error).toContain('读取同步设置失败')
    expect(t.platform.secrets).toEqual(savedSecrets)
    t.ctl.dispose()
  })

  it.each([
    ['truncated JSON', '{"url":"https://dav.test/'],
    ['empty string', ''],
    ['null JSON', 'null'],
    ['array JSON', '[]'],
    ['non-string url', JSON.stringify({ url: 42, username: 'u', auto: true })],
    ['non-string username', JSON.stringify({ url: A.url, username: 1, auto: true })],
    ['non-boolean auto', JSON.stringify({ url: A.url, username: 'u', auto: 'yes' })],
    ['insecure http url', JSON.stringify({ url: 'http://evil.test/dav/', username: 'u', auto: true })],
    ['embedded credentials url', JSON.stringify({ url: 'https://user:secret@dav.test/dav/', username: 'u', auto: true })],
    ['malformed url', JSON.stringify({ url: 'not-a-url', username: 'u', auto: true })],
  ])('keeps saved secrets untouched when settings are corrupt (%s)', async (_label, raw) => {
    const t = await setup({ auto: true })
    t.platform.values.set(SYNC_SETTINGS, raw)
    t.platform.secrets.set(SYNC_PASSPHRASE, bound('phrase'))
    t.platform.values.set(KEY_SYNC_STATUS_KEY, JSON.stringify({ state: 'ok', updated: 1, message: '' }))
    const savedSecrets = new Map(t.platform.secrets)

    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(5000)
    expect(t.run).not.toHaveBeenCalled()
    expect(t.ctl.configured()).toBe(false)
    expect(t.platform.secrets).toEqual(savedSecrets)
    expect(t.ctl.getStatus().state).toBe('error')
    expect(t.ctl.getStatus().error).toContain('同步设置已损坏')
    expect(t.ctl.getStatus().error).not.toContain('secret')
    expect(t.ctl.getStatus().error).not.toContain('evil.test')
    expect(await t.ctl.credentials()).toEqual({ password: false, passphrase: false })
    expect(await t.ctl.keyStatus()).toBeNull()
    t.ctl.dispose()
  })

  it('recovers from corrupt settings: saving the same target keeps matching secrets, saving another target drops them', async () => {
    // Recovery path 1: re-entering the original target with blank password/passphrase restores both bound secrets.
    const t1 = await setup({ auto: false })
    t1.platform.values.set(SYNC_SETTINGS, '{corrupt')
    t1.platform.secrets.set(SYNC_PASSPHRASE, bound('phrase'))
    await t1.ctl.start()
    expect(t1.ctl.getStatus().state).toBe('error')
    await t1.ctl.save({ ...A, auto: false })
    expect(t1.ctl.getStatus().state).toBe('ok')
    expect(await t1.ctl.credentials()).toEqual({ password: true, passphrase: true })
    expect(t1.keys.suspend).toHaveBeenCalledTimes(1)
    await t1.ctl.sync()
    expect(t1.run).toHaveBeenCalledTimes(1)
    expect(t1.run.mock.calls[0][1]).toEqual({ url: A.url, username: 'u', password: 'pw', passphrase: 'phrase' })
    t1.ctl.dispose()

    // Recovery path 2: saving a different target clears the old bound secrets and never sends them there.
    const t2 = await setup({ auto: false })
    t2.platform.values.set(SYNC_SETTINGS, '{corrupt')
    t2.platform.secrets.set(SYNC_PASSPHRASE, bound('phrase'))
    await t2.ctl.start()
    await t2.ctl.save({ url: 'https://other.test/sprig/', username: 'u', auto: false })
    expect(t2.platform.secrets.size).toBe(0)
    expect(await t2.ctl.credentials()).toEqual({ password: false, passphrase: false })
    await t2.ctl.sync()
    expect(t2.run.mock.calls[0][1]).toEqual({ url: 'https://other.test/sprig/', username: 'u', password: '' })
    t2.ctl.dispose()

    // Recovery path 3: saving an empty URL turns sync off cleanly.
    const t3 = await setup({ auto: false })
    t3.platform.values.set(SYNC_SETTINGS, '{corrupt')
    t3.platform.secrets.set(SYNC_PASSPHRASE, bound('phrase'))
    await t3.ctl.start()
    await t3.ctl.save({ url: '', username: '', auto: false })
    expect(t3.ctl.getStatus().state).toBe('off')
    expect(t3.platform.secrets.size).toBe(0)
    t3.ctl.dispose()
  })

  it('distinguishes a fresh install from explicitly turned-off settings', async () => {
    // Fresh install (no SYNC_SETTINGS row): off with no error, does not delete secrets or send requests.
    const fresh = await setup({ auto: true })
    fresh.platform.values.delete(SYNC_SETTINGS)
    fresh.platform.secrets.set(SYNC_PASSPHRASE, bound('phrase'))
    const kept = new Map(fresh.platform.secrets)
    await fresh.ctl.start()
    await vi.advanceTimersByTimeAsync(5000)
    expect(fresh.ctl.getStatus().state).toBe('off')
    expect(fresh.run).not.toHaveBeenCalled()
    expect(fresh.platform.secrets).toEqual(kept)
    expect(await fresh.ctl.credentials()).toEqual({ password: false, passphrase: false })
    expect(await fresh.ctl.keyStatus()).toBeNull()
    fresh.ctl.dispose()

    // Explicitly turned off ({ url: '' }): off with no error, removes bound secrets and clears key status.
    const off = await setup({ auto: true })
    off.platform.values.set(SYNC_SETTINGS, JSON.stringify({ url: '', username: 'u', auto: false }))
    off.platform.secrets.set(SYNC_PASSPHRASE, bound('phrase'))
    off.platform.values.set(KEY_SYNC_STATUS_KEY, JSON.stringify({ state: 'ok', updated: 1, message: '' }))
    await off.ctl.start()
    expect(off.ctl.getStatus().state).toBe('off')
    expect(off.platform.secrets.size).toBe(0)
    expect(await off.ctl.keyStatus()).toBeNull()
    off.ctl.dispose()
  })
})

describe('error pause and deferred local edits', () => {
  it('coalesces local edits made during the error pause into one sync once the pause ends', async () => {
    let fail = true
    const t = await setup({
      run: async (_p, _c, l) => {
        if (fail) throw new Error('temporary network error')
        return l
      },
    })
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).toHaveBeenCalledTimes(1)
    expect(t.ctl.getStatus().state).toBe('error')

    // Multiple edits during the 1000ms error pause collapse into one follow-up sync at t=1000ms.
    fail = false
    await vi.advanceTimersByTimeAsync(200)
    t.set({ providers: [provider('p1', 2)] })
    await vi.advanceTimersByTimeAsync(300)
    t.set({ providers: [provider('p1', 3), provider('p2', 4)] })
    await vi.advanceTimersByTimeAsync(499)
    expect(t.run).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(t.run).toHaveBeenCalledTimes(2)
    expect(t.ctl.getStatus().state).toBe('ok')
    expect(t.applied).toHaveLength(1)

    // Applying the merge does not trigger another sync.
    await vi.advanceTimersByTimeAsync(10000)
    expect(t.run).toHaveBeenCalledTimes(2)
    t.ctl.dispose()
  })

  it('remembers local edits made while a failing sync is running and syncs once after the error pause', async () => {
    let rejectRun!: (err: Error) => void
    let call = 0
    const t = await setup({
      run: (_p, _c, l) => {
        call++
        if (call === 1) return new Promise<Library>((_res, rej) => { rejectRun = rej })
        return Promise.resolve(l)
      },
    })
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).toHaveBeenCalledTimes(1)

    // Edit during the in-flight attempt; let configDelay (100ms) expire so it queues behind the running attempt.
    t.set({ topics: [topic('during-run', 5)] })
    await vi.advanceTimersByTimeAsync(150)
    expect(t.run).toHaveBeenCalledTimes(1)

    // The in-flight attempt fails; the edit must not be lost and must run once after errorPause (1000ms).
    rejectRun(new Error('502'))
    await vi.advanceTimersByTimeAsync(0)
    expect(t.ctl.getStatus().state).toBe('error')
    await vi.advanceTimersByTimeAsync(999)
    expect(t.run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.run).toHaveBeenCalledTimes(2)
    expect(t.ctl.getStatus().state).toBe('ok')
    await vi.advanceTimersByTimeAsync(10000)
    expect(t.run).toHaveBeenCalledTimes(2)
    t.ctl.dispose()
  })

  it('also defers an in-flight local edit when the failing attempt finishes before configDelay elapses', async () => {
    let rejectRun!: (err: Error) => void
    let call = 0
    const t = await setup({
      run: (_p, _c, l) => {
        call++
        if (call === 1) return new Promise<Library>((_res, rej) => { rejectRun = rej })
        return Promise.resolve(l)
      },
    })
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    t.set({ topics: [topic('quick-edit', 5)] })
    // Fail at t=20ms, before configDelay (100ms) fires.
    await vi.advanceTimersByTimeAsync(20)
    rejectRun(new Error('503'))
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(999)
    expect(t.run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.run).toHaveBeenCalledTimes(2)
    expect(t.ctl.getStatus().state).toBe('ok')
    t.ctl.dispose()
  })

  it('does not retry a permanent error after the pause when there are no new local edits', async () => {
    const t = await setup({ run: async () => { throw new Error('401 未授权') } })
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).toHaveBeenCalledTimes(1)

    // No edits: advancing well past errorPause never retries.
    await vi.advanceTimersByTimeAsync(10000)
    expect(t.run).toHaveBeenCalledTimes(1)

    // An empty busy/idle toggle with no data change does not retry either.
    t.set({ busy: true })
    t.set({ busy: false })
    await vi.advanceTimersByTimeAsync(10000)
    expect(t.run).toHaveBeenCalledTimes(1)

    // One local edit triggers exactly one retry after the pause; if that also fails with no further edits, it stops.
    t.set({ providers: [provider('p', 2)] })
    await vi.advanceTimersByTimeAsync(100)
    expect(t.run).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(10000)
    expect(t.run).toHaveBeenCalledTimes(2)
    t.ctl.dispose()
  })

  it('waits until the engine is idle when a deferred pause-end sync falls during generation', async () => {
    let fail = true
    const t = await setup({ run: async (_p, _c, l) => { if (fail) throw new Error('503'); return l } })
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).toHaveBeenCalledTimes(1)

    fail = false
    await vi.advanceTimersByTimeAsync(200)
    t.set({ providers: [provider('p', 2)] })
    await vi.advanceTimersByTimeAsync(700)
    // Engine turns busy before the pause expires at t=1000ms.
    t.set({ busy: true })
    await vi.advanceTimersByTimeAsync(300)
    expect(t.run).toHaveBeenCalledTimes(1)

    // Once generation finishes, idleDelay (50ms) runs the single deferred sync.
    t.set({ busy: false })
    await vi.advanceTimersByTimeAsync(49)
    expect(t.run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(t.run).toHaveBeenCalledTimes(2)
    expect(t.ctl.getStatus().state).toBe('ok')
    await vi.advanceTimersByTimeAsync(5000)
    expect(t.run).toHaveBeenCalledTimes(2)
    t.ctl.dispose()
  })

  it('cancels deferred pause-end syncs when auto sync is turned off, sync is disabled, or controller is disposed', async () => {
    for (const action of ['auto-off', 'sync-off', 'dispose'] as const) {
      const t = await setup({ run: async () => { throw new Error('503') } })
      await t.ctl.start()
      await vi.advanceTimersByTimeAsync(0)
      expect(t.run).toHaveBeenCalledTimes(1)
      t.set({ providers: [provider('p', 2)] })
      await vi.advanceTimersByTimeAsync(200)
      if (action === 'auto-off') await t.ctl.save({ ...A, auto: false })
      else if (action === 'sync-off') await t.ctl.save({ ...A, url: '' })
      else t.ctl.dispose()
      await vi.advanceTimersByTimeAsync(10000)
      expect(t.run).toHaveBeenCalledTimes(1)
      t.ctl.dispose()
    }

    // Turning auto off while waiting for generation to finish after pause expiry also prevents requests.
    const busyOff = await setup({ run: async () => { throw new Error('503') } })
    await busyOff.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    busyOff.set({ providers: [provider('p', 2)] })
    busyOff.set({ busy: true })
    await vi.advanceTimersByTimeAsync(1200)
    await busyOff.ctl.save({ ...A, auto: false })
    busyOff.set({ busy: false })
    await vi.advanceTimersByTimeAsync(5000)
    expect(busyOff.run).toHaveBeenCalledTimes(1)
    busyOff.ctl.dispose()
  })

  it('does not run an extra deferred sync after a manual sync already succeeded during the pause', async () => {
    let fail = true
    const t = await setup({ run: async (_p, _c, l) => { if (fail) throw new Error('503'); return l } })
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).toHaveBeenCalledTimes(1)

    fail = false
    t.set({ providers: [provider('p', 2)] })
    await vi.advanceTimersByTimeAsync(300)
    await t.ctl.sync(true)
    expect(t.run).toHaveBeenCalledTimes(2)
    expect(t.ctl.getStatus().state).toBe('ok')
    await vi.advanceTimersByTimeAsync(10000)
    expect(t.run).toHaveBeenCalledTimes(2)
    t.ctl.dispose()
  })
})

describe('moving folders on the same origin and account', () => {
  it('normalizes trailing slash and host case when comparing WebDAV directories', async () => {
    expect(syncDirectory('https://DAV.TEST:443/a')).toBe('https://dav.test/a/')
    expect(syncDirectory('https://dav.test/a/')).toBe('https://dav.test/a/')
    expect(syncDirectory('https://dav.test/b/')).toBe('https://dav.test/b/')
    expect(syncDirectory('')).toBeNull()

    // Saving an equivalent normalized directory URL does not invalidate an in-flight sync or clear key status.
    let release!: () => void
    const t = await setup({
      auto: false,
      run: (_p, _c, l) => new Promise(r => { release = () => r(l) }),
    })
    t.platform.values.set(SYNC_SETTINGS, JSON.stringify({ url: 'https://dav.test/a/', username: 'u', auto: false }))
    t.platform.values.set(KEY_SYNC_STATUS_KEY, JSON.stringify({ state: 'ok', updated: 1, message: '' }))
    await t.ctl.start()
    const running = t.ctl.sync()
    await vi.advanceTimersByTimeAsync(0)
    await t.ctl.save({ url: 'https://DAV.TEST:443/a', username: 'u', auto: false })
    expect((await t.ctl.keyStatus())?.state).toBe('ok')
    release()
    await running
    expect(t.applied).toHaveLength(1)
    t.ctl.dispose()
  })

  it('keeps both secrets and baselines when moving /a/ to /b/, invalidates in-flight syncs and clears cached and restarted key status', async () => {
    let release!: () => void
    const seenCurrent: boolean[] = []
    const t = await setup({
      auto: false,
      run: (p, _c, l, options) => new Promise(r => {
        release = () => {
          void withKeyAccess(p, async () => {
            const ok = options!.current!()
            seenCurrent.push(ok)
            if (ok) await p.set(KEY_SYNC_STATUS_KEY, JSON.stringify({ state: 'conflict', updated: Date.now(), message: '', conflicts: ['p'] }))
          }).then(() => r(l))
        }
      }),
    })
    t.platform.values.set(SYNC_SETTINGS, JSON.stringify({ url: 'https://dav.test/a/', username: 'u', auto: false }))
    t.platform.secrets.set(SYNC_PASSPHRASE, bound('phrase'))
    t.platform.values.set(KEY_SYNC_STATUS_KEY, JSON.stringify({ state: 'conflict', updated: 1, message: '', conflicts: ['p'] }))
    await t.ctl.start()
    expect((await t.ctl.keyStatus())?.state).toBe('conflict')

    const oldRun = t.ctl.sync()
    await vi.advanceTimersByTimeAsync(0)
    await t.ctl.save({ url: 'https://dav.test/b/', username: 'u', auto: false })
    expect(t.keys.suspend).not.toHaveBeenCalled()
    expect(await t.ctl.credentials()).toEqual({ password: true, passphrase: true })
    expect(await t.ctl.keyStatus()).toBeNull()

    release()
    await oldRun
    expect(seenCurrent).toEqual([false])
    expect(t.applied).toHaveLength(0)
    expect(await t.ctl.keyStatus()).toBeNull()

    // Restarting on /b/ before syncing /b/ must not show /a/'s stored key status again.
    t.ctl.dispose()
    const restarted = new SyncController(t.platform, t.engine, t.run, { configDelay: 100, idleDelay: 50, errorPause: 1000, keys: t.keys })
    await restarted.start()
    expect(await restarted.keyStatus()).toBeNull()
    expect(await restarted.credentials()).toEqual({ password: true, passphrase: true })

    // Next sync uses /b/ with the preserved password and passphrase.
    const nextRun = restarted.sync()
    await vi.advanceTimersByTimeAsync(0)
    release()
    await nextRun
    expect(t.run.mock.calls[1][1]).toEqual({ url: 'https://dav.test/b/', username: 'u', password: 'pw', passphrase: 'phrase' })
    restarted.dispose()
  })

  it('does not trust stored key status when reading its scope fails or mismatches after a partial clear', async () => {
    const t = await setup({ auto: false })
    t.platform.values.set(SYNC_SETTINGS, JSON.stringify({ url: 'https://dav.test/a/', username: 'u', auto: false }))
    t.platform.values.set(KEY_SYNC_STATUS_KEY, JSON.stringify({ state: 'ok', updated: 1, message: '' }))
    await t.ctl.start()
    await t.ctl.sync()
    expect((await t.ctl.keyStatus())?.state).toBe('ok')

    // Simulate clearing KEY_SYNC_STATUS_KEY failing during folder switch while settings and scope update.
    const baseSet = t.platform.set
    t.platform.set = async (n, v) => {
      if (n === KEY_SYNC_STATUS_KEY) throw new Error('write failed')
      return baseSet(n, v)
    }
    await t.ctl.save({ url: 'https://dav.test/b/', username: 'u', auto: false })
    t.platform.set = baseSet
    t.ctl.dispose()

    const restarted = new SyncController(t.platform, t.engine, t.run, { keys: t.keys })
    await restarted.start()
    expect(await restarted.keyStatus()).toBeNull()
    restarted.dispose()

    // Reading the scope key throwing an error must not fall back to trusting a potentially stale status.
    const failing = new SyncController(t.platform, t.engine, t.run, { keys: t.keys })
    t.platform.values.set(KEY_SYNC_STATUS_KEY, JSON.stringify({ state: 'ok', updated: 2, message: '' }))
    const baseGet = t.platform.get
    t.platform.get = async n => {
      if (n === 'sync:keyStatusScope') throw new Error('io error')
      return baseGet(n)
    }
    await failing.start()
    expect(await failing.keyStatus()).toBeNull()
    t.platform.get = baseGet
    failing.dispose()
  })
})

describe('images', () => {
  it('follow once the library is applied', async () => {
    const t = await setup({ auto: false, run: async (_p, _c, l) => ({ ...l, messages: [message('m')] }) })
    await t.ctl.start()
    await t.ctl.sync()
    expect(t.images).toHaveBeenCalledTimes(1)
    const [, config, messages] = t.images.mock.calls[0]
    expect(config).toEqual({ url: A.url, username: 'u', password: 'pw' })
    expect(messages.map(m => m.id)).toEqual(['m'])
    expect(t.ctl.getStatus().state).toBe('ok')

    t.run.mockRejectedValueOnce(new Error('401 未授权'))
    await t.ctl.sync()
    expect(t.images).toHaveBeenCalledTimes(1)
    t.ctl.dispose()
  })

  it('show a failure without holding up the library', async () => {
    const t = await setup({ images: async () => { throw new Error('空间不足') } })
    const failed = { state: 'error', error: '对话已同步，图片没有同步完。空间不足' }
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.applied).toHaveLength(1)
    expect(t.ctl.getStatus()).toMatchObject(failed)

    t.set({ providers: [provider('p')] })
    await vi.advanceTimersByTimeAsync(100)
    expect(t.run).toHaveBeenCalledTimes(2)
    expect(t.images).toHaveBeenCalledTimes(1)
    expect(t.ctl.getStatus()).toMatchObject(failed)

    await vi.advanceTimersByTimeAsync(1000)
    t.set({ providers: [provider('p', 5)] })
    await vi.advanceTimersByTimeAsync(100)
    expect(t.images).toHaveBeenCalledTimes(2)

    t.images.mockResolvedValue({ missing: [] })
    await t.ctl.sync()
    expect(t.images).toHaveBeenCalledTimes(3)
    expect(t.ctl.getStatus().state).toBe('ok')
    t.ctl.dispose()
  })

  it('give way to a requested sync, which goes on with them', async () => {
    const current: boolean[] = []
    let next!: () => void
    const t = await setup({ auto: false, images: async (_p, _c, _m, options) => {
      await new Promise<void>(r => { next = r })
      current.push(options.current())
      return { missing: [] }
    } })
    await t.ctl.start()
    const first = t.ctl.sync()
    await vi.advanceTimersByTimeAsync(0)
    void t.ctl.sync()
    next(); await first
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).toHaveBeenCalledTimes(2)
    next()
    await vi.advanceTimersByTimeAsync(0)
    expect(current).toEqual([false, true])
    expect(t.ctl.getStatus().state).toBe('ok')
    t.ctl.dispose()
  })

  it('do not hold up a requested sync when they fail', async () => {
    let fail!: () => void
    const t = await setup({ auto: false, images: () => new Promise((_, reject) => { fail = () => reject(new Error('空间不足')) }) })
    await t.ctl.start()
    const first = t.ctl.sync()
    await vi.advanceTimersByTimeAsync(0)
    void t.ctl.sync()
    fail(); await first
    await vi.advanceTimersByTimeAsync(0)
    expect(t.run).toHaveBeenCalledTimes(2)
    expect(t.images).toHaveBeenCalledTimes(2)
    t.ctl.dispose()
  })

  it('follow what was uploaded, not what changed here since', async () => {
    const live = message('m')
    const gone = message('m', 2, { deleted: true })
    const t = await setup({ auto: false })
    t.set({ messages: [live] })
    // Deleted here while the sync was running, so merging its result keeps the deletion.
    vi.mocked(t.engine.applyLibrary).mockImplementationOnce(async () => t.set({ messages: [gone] }))
    await t.ctl.start()
    await t.ctl.sync()
    expect(t.images.mock.calls[0][2]).toEqual([live])
    await t.ctl.sync()
    expect(t.images.mock.calls[1][2]).toEqual([gone])
    t.ctl.dispose()
  })

  it('that are on neither side are looked for a few more times', async () => {
    const at: number[] = []
    const t = await setup({ images: async () => { at.push(Date.now() - began); return { missing: ['x'] } } })
    const began = Date.now()
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(60000)
    expect(at).toEqual([0, 300, 900, 2700])

    // Another one that is missing starts over; one that arrived is forgotten.
    t.images.mockResolvedValue({ missing: ['x', 'y'] })
    await t.ctl.sync()
    await vi.advanceTimersByTimeAsync(299)
    expect(t.run).toHaveBeenCalledTimes(5)
    t.images.mockResolvedValue({ missing: [] })
    await vi.advanceTimersByTimeAsync(60000)
    expect(t.run).toHaveBeenCalledTimes(6)
    t.ctl.dispose()
  })

  it('are still looked for later when a change made another sync run first', async () => {
    let finish!: (result: ImageSyncResult) => void
    const t = await setup({ images: () => new Promise(r => { finish = r }) })
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    t.set({ providers: [provider('p')] })
    finish({ missing: ['x'] })
    await vi.advanceTimersByTimeAsync(100)
    expect(t.run).toHaveBeenCalledTimes(2)
    finish({ missing: ['x'] })
    await vi.advanceTimersByTimeAsync(300)
    expect(t.run).toHaveBeenCalledTimes(3)
    t.ctl.dispose()
  })

  it('too large for the server are shown and hold up nothing', async () => {
    const at: number[] = []
    const tooLarge = new DavError('HTTP_ERROR', '太大', 413)
    const t = await setup({ images: async () => { at.push(Date.now() - began); return { missing: ['x'], tooLarge } } })
    const began = Date.now()
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.ctl.getStatus()).toMatchObject({ state: 'error', error: '对话已同步，图片没有同步完。太大' })
    t.set({ providers: [provider('p')] })
    await vi.advanceTimersByTimeAsync(60000)
    expect(at).toEqual([0, 100, 400, 1200, 3600])
    t.ctl.dispose()
  })

  it('left out during the pause follow once it ends', async () => {
    const at: number[] = []
    const failure = new DavError('HTTP_ERROR', '空间不足', 507)
    const t = await setup({ images: async () => { at.push(Date.now() - began); return { missing: [], failure } } })
    const began = Date.now()
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    t.set({ providers: [provider('p')] })
    await vi.advanceTimersByTimeAsync(60000)
    // The sync at 100 left them out, the one at 1000 did not: it needs no other after it failed.
    expect(at).toEqual([0, 1000])
    expect(t.run).toHaveBeenCalledTimes(3)
    t.ctl.dispose()
  })

  it('that are missing are still looked for after a failure', async () => {
    const at: number[] = []
    const failure = new DavError('HTTP_ERROR', '空间不足', 507)
    const answers = [() => ({ missing: ['x'] }), () => { throw failure }, () => ({ missing: ['x'], failure })]
    const t = await setup({ images: async () => { at.push(Date.now() - began); return (answers.shift() ?? (() => ({ missing: [] })))() } })
    const began = Date.now()
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(60000)
    expect(at).toEqual([0, 300, 1300, 3900])
    t.ctl.dispose()
  })

  it('that are missing are not looked for forever when the clock is set back', async () => {
    const t = await setup({ images: async () => ({ missing: ['x'] }) })
    await t.ctl.start()
    await vi.advanceTimersByTimeAsync(0)
    vi.setSystemTime(Date.now() - 3600_000)
    await vi.advanceTimersByTimeAsync(60000)
    expect(t.images).toHaveBeenCalledTimes(5)
    t.ctl.dispose()
  })

  it('stop when the target changes, and their failure is not shown for the new one', async () => {
    let fail!: () => void
    const t = await setup({ auto: false, images: () => new Promise((_, reject) => { fail = () => reject(new Error('连接中断')) }) })
    await t.ctl.start()
    const first = t.ctl.sync()
    await vi.advanceTimersByTimeAsync(0)
    const { current } = t.images.mock.calls[0][3]
    expect(current()).toBe(true)
    await t.ctl.save({ ...A, url: 'https://b.test/', auto: false }, 'pb')
    expect(current()).toBe(false)
    fail(); await first
    expect(t.ctl.getStatus()).toEqual({ state: 'ok' })
    t.ctl.dispose()
  })
})

describe('library helpers', () => {
  it('pickLibrary drops snapshot-only fields', () => {
    const s = fakeEngine().snap()
    expect(Object.keys(pickLibrary(s)).sort()).toEqual(['assistants', 'messages', 'presets', 'providers', 'topics'])
  })
  it('providerNames shows names of live providers only and never an id', () => {
    const rows = [{ ...provider('p1'), name: '甲' }, { ...provider('p2'), name: '乙', deleted: true }, { ...provider('p3'), name: '  ' }]
    expect(providerNames(['p1', 'p2', 'p3', 'p-unknown'], rows)).toEqual(['甲'])
    expect(providerNames(undefined, rows)).toEqual([])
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
