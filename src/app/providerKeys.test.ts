// A provider address changed on another device while this device keeps a key for the old address:
// real SyncController, syncDav, engine and browser platform against an in-memory WebDAV service
// and two OpenAI-compatible services, all on loopback ports chosen by the OS. Every account,
// password and key is fake.
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Engine, Platform, Provider } from '../contracts'
import { createEngine } from '../engine'
import { createBrowserPlatform } from '../platform/browser'
import { syncDav } from '../sync'
import { SyncController, type SyncSettings } from './sync'
import { providerKeyOrigin, resolveProviderKeyDraft } from './Settings'

const USER = 'user-keys'
const DAV_PASSWORD = 'FAKE-DAV-PASS-KEYS'
const VAULT = 'FAKE-VAULT-PASSPHRASE-KEYS'
const OLD_KEY = 'sk-fake-old-address'
const NEW_KEY = 'sk-fake-new-address'

type Closer = { base: string; close(): Promise<void> }

async function listen(handler: http.RequestListener): Promise<Closer> {
  const server = http.createServer(handler)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>(r => server.close(() => r())),
  }
}

async function startDav() {
  const files = new Map<string, { body: string; etag: string }>()
  let seq = 0
  const server = await listen((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const [scheme, encoded] = (req.headers.authorization ?? '').split(' ')
      const [user, pass] = scheme === 'Basic' ? Buffer.from(encoded ?? '', 'base64').toString('utf8').split(':') : []
      if (user !== USER || pass !== DAV_PASSWORD) { res.writeHead(401); res.end(); return }
      const path = (req.url ?? '/').split('?')[0]
      const existing = files.get(path)
      if (req.method === 'GET') {
        if (!existing) { res.writeHead(404); res.end(); return }
        res.writeHead(200, { 'Content-Type': 'application/json', ETag: existing.etag }); res.end(existing.body); return
      }
      if (req.method === 'PUT') {
        const ifMatch = req.headers['if-match']
        if ((req.headers['if-none-match'] === '*' && existing) || (typeof ifMatch === 'string' && existing?.etag !== ifMatch)) { res.writeHead(412); res.end(); return }
        const etag = `"e${++seq}"`
        files.set(path, { body: Buffer.concat(chunks).toString('utf8'), etag })
        res.writeHead(existing ? 204 : 201, { ETag: etag }); res.end(); return
      }
      res.writeHead(405); res.end()
    })
  })
  return { ...server, files }
}

/** An OpenAI-compatible model list that records the bearer key of every request. */
async function startModels() {
  const keys: string[] = []
  const server = await listen((req, res) => {
    keys.push((req.headers.authorization ?? '').replace(/^Bearer /, ''))
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'fake-model' }] }))
  })
  return { ...server, keys }
}

type Device = { platform: Platform; engine: Engine; ctl: SyncController }

async function device(): Promise<Device> {
  const platform = createBrowserPlatform(null)
  const engine = await createEngine(platform)
  const ctl = new SyncController(platform, engine, syncDav, { configDelay: 20, idleDelay: 20, errorPause: 1000 })
  await ctl.start()
  return { platform, engine, ctl }
}

describe('provider address changed on another device', () => {
  let dav: Awaited<ReturnType<typeof startDav>>
  let oldApi: Awaited<ReturnType<typeof startModels>>
  let newApi: Awaited<ReturnType<typeof startModels>>
  beforeAll(async () => { [dav, oldApi, newApi] = await Promise.all([startDav(), startModels(), startModels()]) })
  afterAll(async () => { await Promise.all([dav.close(), oldApi.close(), newApi.close()]) })

  it('keeps the old key away from the new address until it is cleared, then imports the new key', async () => {
    const settings: SyncSettings = { url: `${dav.base}/moved/`, username: USER, auto: false }
    const p1: Provider = { id: 'p_moved', updated: Date.now(), name: '迁移的服务', baseUrl: `${oldApi.base}/v1`, models: [] }
    const p2: Provider = { id: 'p_other', updated: Date.now(), name: '其他服务', baseUrl: `${oldApi.base}/v1`, models: [] }

    // Device B syncs without a passphrase and keeps keys for the old address of both providers.
    const b = await device()
    b.engine.saveProvider(p1)
    b.engine.saveProvider(p2)
    await b.engine.setKey(p1.id, OLD_KEY)
    await b.engine.setKey(p2.id, 'sk-fake-other-provider')
    await b.ctl.save(settings, DAV_PASSWORD)
    await b.ctl.sync()
    expect((await b.ctl.keyStatus())?.state).toBe('skipped')

    // Device A moves p1 to the new address and uploads a new key with the passphrase.
    const a = await device()
    await a.ctl.save(settings, DAV_PASSWORD, VAULT)
    await a.ctl.sync()
    const synced = a.engine.getSnapshot().providers.find(p => p.id === p1.id)!
    a.engine.saveProvider({ ...synced, baseUrl: `${newApi.base}/v1` })
    await a.engine.setKey(p1.id, NEW_KEY)
    await a.ctl.sync()
    expect((await a.ctl.keyStatus())?.state).toBe('ok')

    // B adds the passphrase and syncs: the old key is skipped, not sent and not replaced.
    await b.ctl.save(settings, undefined, VAULT)
    await b.ctl.sync()
    expect(b.ctl.getStatus().state).toBe('ok')
    expect(b.engine.getSnapshot().providers.find(p => p.id === p1.id)?.baseUrl).toBe(`${newApi.base}/v1`)
    const skipped = await b.ctl.keyStatus()
    expect(skipped?.state).toBe('ok')
    expect(skipped?.skippedOriginMismatch).toEqual([p1.id])
    expect(await b.platform.getSecret(`api:${p1.id}`)).toBe(OLD_KEY)
    expect(await b.engine.hasKey(p1.id)).toBe(false)
    expect(await b.engine.hasStoredKey!(p1.id)).toBe(true)
    await expect(b.engine.fetchModels(p1.id)).rejects.toThrow('服务地址已变更，请重新填写 API Key')
    expect(newApi.keys).toEqual([])

    // Clearing the stale key on B lets the next sync import the key A uploaded for the new address.
    await b.engine.setKey(p1.id, '')
    expect(await b.engine.hasStoredKey!(p1.id)).toBe(false)
    expect(await b.platform.getSecret(`api:${p2.id}`)).toBe('sk-fake-other-provider')
    await b.ctl.sync()
    const imported = await b.ctl.keyStatus()
    expect(imported?.state).toBe('ok')
    expect(imported?.skippedOriginMismatch).toBeUndefined()
    expect(await b.engine.hasKey(p1.id)).toBe(true)
    expect((await b.engine.fetchModels(p1.id)).models).toEqual(['fake-model'])
    expect(newApi.keys).toEqual([NEW_KEY])
    expect(oldApi.keys).not.toContain(NEW_KEY)
    expect(oldApi.keys).not.toContain(OLD_KEY)
    expect(await b.engine.hasKey(p2.id)).toBe(true)

    // The library on the server carries no key.
    for (const [path, file] of dav.files) if (!path.endsWith('secrets.v1.json')) expect(file.body).not.toMatch(/sk-fake/)
    a.ctl.dispose(); b.ctl.dispose()
  })
})

describe('providerKeyOrigin', () => {
  it('returns an origin only for valid HTTPS or loopback HTTP addresses without credentials', () => {
    expect(providerKeyOrigin('')).toBeNull()
    expect(providerKeyOrigin('https://')).toBeNull()
    expect(providerKeyOrigin('not-a-url')).toBeNull()
    expect(providerKeyOrigin('http://example.com/v1')).toBeNull()
    expect(providerKeyOrigin('https://user:pass@example.com/v1')).toBeNull()
    expect(providerKeyOrigin('https://api.example.com/v1')).toBe('https://api.example.com')
    expect(providerKeyOrigin('http://127.0.0.1:4001/v1')).toBe('http://127.0.0.1:4001')
    expect(providerKeyOrigin('http://localhost:8080/v1')).toBe('http://localhost:8080')
  })
})

describe('resolveProviderKeyDraft', () => {
  const A = 'http://127.0.0.1:4001'
  const B = 'http://127.0.0.1:4002'

  it('keeps unsaved Key on same-origin refreshes and isolates it across providers', () => {
    const draft = { providerId: 'p1', origin: A, value: 'sk-fake-a' }
    expect(resolveProviderKeyDraft(draft, { providerId: 'p1', draftOrigin: A, savedOrigin: A, isNew: false, dirty: false })).toEqual({
      value: 'sk-fake-a',
      mismatch: false,
    })
    expect(resolveProviderKeyDraft(draft, { providerId: 'p2', draftOrigin: A, savedOrigin: A, isNew: false, dirty: false })).toEqual({
      value: '',
      mismatch: false,
    })
  })

  it('rejects originless Key drafts on existing providers even after restoring A or syncing to B', () => {
    const originless = { providerId: 'p1', origin: null, value: 'sk-fake-originless' }
    // While the address is empty / invalid.
    expect(resolveProviderKeyDraft(originless, { providerId: 'p1', draftOrigin: null, savedOrigin: A, isNew: false, dirty: true })).toEqual({
      value: '',
      mismatch: true,
    })
    // After restoring address A (clean or dirty).
    expect(resolveProviderKeyDraft(originless, { providerId: 'p1', draftOrigin: A, savedOrigin: A, isNew: false, dirty: false })).toEqual({
      value: '',
      mismatch: true,
    })
    expect(resolveProviderKeyDraft(originless, { providerId: 'p1', draftOrigin: A, savedOrigin: A, isNew: false, dirty: true })).toEqual({
      value: '',
      mismatch: true,
    })
    // After background sync moves the provider to B (both clean save/saveKey and dirty save).
    expect(resolveProviderKeyDraft(originless, { providerId: 'p1', draftOrigin: B, savedOrigin: B, isNew: false, dirty: false })).toEqual({
      value: '',
      mismatch: true,
    })
    expect(resolveProviderKeyDraft(originless, { providerId: 'p1', draftOrigin: A, savedOrigin: B, isNew: false, dirty: false })).toEqual({
      value: '',
      mismatch: true,
    })
    // Entering a Key for A then clearing/invalidating the address also clears the Key.
    const forA = { providerId: 'p1', origin: A, value: 'sk-fake-a' }
    expect(resolveProviderKeyDraft(forA, { providerId: 'p1', draftOrigin: null, savedOrigin: A, isNew: false, dirty: true })).toEqual({
      value: '',
      mismatch: true,
    })
  })

  it('flags cross-origin changes on existing providers (both background sync and manual edit A -> B)', () => {
    const draft = { providerId: 'p1', origin: A, value: 'sk-fake-a' }
    // Background sync updated both saved and draft origin from A to B.
    expect(resolveProviderKeyDraft(draft, { providerId: 'p1', draftOrigin: B, savedOrigin: B, isNew: false, dirty: false })).toEqual({
      value: '',
      mismatch: true,
    })
    // Background sync already updated saved origin to B while form is clean (save / saveKey check).
    expect(resolveProviderKeyDraft(draft, { providerId: 'p1', draftOrigin: A, savedOrigin: B, isNew: false, dirty: false })).toEqual({
      value: '',
      mismatch: true,
    })
    // Existing provider A: user entered Key for A first, then manually changed address to B.
    expect(resolveProviderKeyDraft(draft, { providerId: 'p1', draftOrigin: B, savedOrigin: A, isNew: false, dirty: true })).toEqual({
      value: '',
      mismatch: true,
    })
    // Existing provider: user entered Key for B while dirty, then reverted address back to A.
    const forB = { providerId: 'p1', origin: B, value: 'sk-fake-b' }
    expect(resolveProviderKeyDraft(forB, { providerId: 'p1', draftOrigin: A, savedOrigin: A, isNew: false, dirty: false })).toEqual({
      value: '',
      mismatch: true,
    })
  })

  it('allows new providers (even Key entered before URL), user-edited URL followed by Key, and dirty draft priority', () => {
    // New provider: Key pasted before finishing baseUrl (null draftOrigin and then valid B).
    expect(resolveProviderKeyDraft(
      { providerId: 'p_new', origin: null, value: 'sk-fake-new' },
      { providerId: 'p_new', draftOrigin: null, savedOrigin: null, isNew: true, dirty: true },
    )).toEqual({ value: 'sk-fake-new', mismatch: false })
    expect(resolveProviderKeyDraft(
      { providerId: 'p_new', origin: null, value: 'sk-fake-new' },
      { providerId: 'p_new', draftOrigin: B, savedOrigin: null, isNew: true, dirty: true },
    )).toEqual({ value: 'sk-fake-new', mismatch: false })

    // New provider: Key pasted while URL was partially typed, then URL completed.
    expect(resolveProviderKeyDraft(
      { providerId: 'p_new', origin: A, value: 'sk-fake-new' },
      { providerId: 'p_new', draftOrigin: B, savedOrigin: null, isNew: true, dirty: true },
    )).toEqual({ value: 'sk-fake-new', mismatch: false })

    // Existing provider: user manually changed URL to B first, then typed Key for B.
    expect(resolveProviderKeyDraft(
      { providerId: 'p1', origin: B, value: 'sk-fake-b' },
      { providerId: 'p1', draftOrigin: B, savedOrigin: A, isNew: false, dirty: true },
    )).toEqual({ value: 'sk-fake-b', mismatch: false })

    // Existing provider: user edited name (dirty) while baseUrl stays A and entered Key for A;
    // saving will save baseUrl A (never B), so Key for A remains valid for the draft's origin,
    // while clean saveKey (dirty: false) still rejects binding to B.
    expect(resolveProviderKeyDraft(
      { providerId: 'p1', origin: A, value: 'sk-fake-a' },
      { providerId: 'p1', draftOrigin: A, savedOrigin: B, isNew: false, dirty: true },
    )).toEqual({ value: 'sk-fake-a', mismatch: false })
    expect(resolveProviderKeyDraft(
      { providerId: 'p1', origin: A, value: 'sk-fake-a' },
      { providerId: 'p1', draftOrigin: A, savedOrigin: B, isNew: false, dirty: false },
    )).toEqual({ value: '', mismatch: true })
  })
})
