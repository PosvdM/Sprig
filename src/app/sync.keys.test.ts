// 同步设置与 API Key 同步的联调回归：真实的 SyncController、syncDav、引擎和浏览器平台，
// 经回环 HTTP 上的内存 WebDAV 服务同步。账号、密码和 Key 都是假数据。
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Engine, Platform, Provider } from '../contracts'
import { createEngine } from '../engine'
import { createBrowserPlatform } from '../platform/browser'
import { decryptSecretsEnvelope } from '../sync/crypto'
import { syncDav } from '../sync'
import { SyncController, type SyncSettings } from './sync'

const USERS: Record<string, string> = { 'user-one': 'FAKE-DAV-PASS-ONE', 'user-two': 'FAKE-DAV-PASS-TWO' }
const VAULT = 'FAKE-VAULT-PASSPHRASE-APP'
const PROVIDER_ID = 'p_app_keys'

type Server = {
  base: string
  files: Map<string, string>
  /** Resolves before a matching request is answered; used to delay one target. */
  hold: ((user: string, method: string, path: string) => Promise<void> | void) | null
  close(): Promise<void>
}

// Files are kept per user, so two accounts on one server are two separate targets.
async function startDav(): Promise<Server> {
  const files = new Map<string, string>()
  let seq = 0
  const etags = new Map<string, string>()
  const server: Server = { base: '', files, hold: null, close: async () => undefined }
  const http1 = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => void (async () => {
      const [scheme, encoded] = (req.headers.authorization ?? '').split(' ')
      const [user, pass] = scheme === 'Basic' ? Buffer.from(encoded ?? '', 'base64').toString('utf8').split(':') : []
      if (!user || USERS[user] !== pass) { res.writeHead(401); res.end(); return }
      const path = (req.url ?? '/').split('?')[0]
      const id = `${user}${path}`
      await server.hold?.(user, req.method ?? 'GET', path)
      const existing = files.get(id)
      if (req.method === 'GET') {
        if (existing === undefined) { res.writeHead(404); res.end(); return }
        res.writeHead(200, { 'Content-Type': 'application/json', ETag: etags.get(id)! }); res.end(existing); return
      }
      if (req.method === 'PUT') {
        const ifMatch = req.headers['if-match']
        if ((req.headers['if-none-match'] === '*' && existing !== undefined) || (typeof ifMatch === 'string' && etags.get(id) !== ifMatch)) { res.writeHead(412); res.end(); return }
        const etag = `"e${++seq}"`
        files.set(id, Buffer.concat(chunks).toString('utf8'))
        etags.set(id, etag)
        res.writeHead(existing === undefined ? 201 : 204, { ETag: etag }); res.end(); return
      }
      res.writeHead(405); res.end()
    })())
  })
  await new Promise<void>(r => http1.listen(0, '127.0.0.1', r))
  server.base = `http://127.0.0.1:${(http1.address() as AddressInfo).port}`
  server.close = () => new Promise<void>(r => http1.close(() => r()))
  return server
}

type Device = { platform: Platform; engine: Engine; ctl: SyncController }

async function device(): Promise<Device> {
  const platform = createBrowserPlatform(null)
  const engine = await createEngine(platform)
  const ctl = new SyncController(platform, engine, syncDav, { configDelay: 20, idleDelay: 20, errorPause: 1000 })
  await ctl.start()
  return { platform, engine, ctl }
}

function provider(name = '假服务'): Provider {
  return { id: PROVIDER_ID, updated: Date.now(), name, baseUrl: 'https://api.app-keys.example.test/v1', models: ['fake-model'] }
}

async function idle(ctl: SyncController) {
  for (let i = 0; i < 200 && ctl.getStatus().state === 'syncing'; i++) await new Promise(r => setTimeout(r, 10))
}

describe('settings → local key → sync', () => {
  let dav: Server
  let n = 0
  beforeAll(async () => { dav = await startDav() })
  afterAll(async () => { await dav.close() })

  const settings = (folder: string, user = 'user-one'): SyncSettings => ({ url: `${dav.base}/${folder}/`, username: user, auto: false })
  const secretsFile = (folder: string, user = 'user-one') => dav.files.get(`${user}/${folder}/secrets.v1.json`)
  const cloudKeys = async (folder: string) => (await decryptSecretsEnvelope(secretsFile(folder)!, VAULT)).entries.map(e => e.apiKey)
  const localKey = (d: Device) => d.platform.getSecret(`api:${PROVIDER_ID}`)

  /** Device A uploads `key`, device B imports it; both use `folder` with the vault passphrase. */
  async function pair(key: string) {
    const folder = `app-${++n}`
    const a = await device()
    const b = await device()
    a.engine.saveProvider(provider())
    await a.engine.setKey(PROVIDER_ID, key)
    for (const d of [a, b]) {
      await d.ctl.save(settings(folder), USERS['user-one'], VAULT)
      await d.ctl.sync()
      expect(d.ctl.getStatus().state).toBe('ok')
    }
    expect(await localKey(b)).toBe(key)
    expect((await b.ctl.keyStatus())?.state).toBe('ok')
    return { a, b, folder }
  }

  it('holds a temporary key entered between clearing and restoring the passphrase with no sync in between', async () => {
    const { b, folder } = await pair('sk-fake-official')
    const cloud = secretsFile(folder)
    await b.ctl.save(settings(folder), undefined, null)
    await b.engine.setKey(PROVIDER_ID, 'sk-fake-temporary')
    await b.ctl.save(settings(folder), undefined, VAULT)
    await b.ctl.sync()
    const status = await b.ctl.keyStatus()
    expect(b.ctl.getStatus().state).toBe('ok')
    expect(status?.state).toBe('conflict')
    expect(status?.conflicts).toEqual([PROVIDER_ID])
    expect(secretsFile(folder)).toBe(cloud)
    expect(await localKey(b)).toBe('sk-fake-temporary')

    // The documented way out: clear the local key and sync with the correct passphrase.
    await b.engine.setKey(PROVIDER_ID, '')
    await b.ctl.sync()
    expect((await b.ctl.keyStatus())?.state).toBe('ok')
    expect(await localKey(b)).toBe('sk-fake-official')
  })

  it('holds a temporary key entered while another account was the target', async () => {
    const { b, folder } = await pair('sk-fake-official-2')
    const cloud = secretsFile(folder)
    await b.ctl.save(settings(folder, 'user-two'))
    expect(await b.ctl.credentials()).toEqual({ password: false, passphrase: false })
    await b.engine.setKey(PROVIDER_ID, 'sk-fake-temporary-2')
    await b.ctl.save(settings(folder), USERS['user-one'], VAULT)
    await b.ctl.sync()
    expect((await b.ctl.keyStatus())?.state).toBe('conflict')
    expect(secretsFile(folder)).toBe(cloud)
  })

  it('still uploads a normal rotation after toggling auto sync or saving the same passphrase', async () => {
    const { a, b, folder } = await pair('sk-fake-before')
    await b.ctl.save({ ...settings(folder), auto: true })
    await b.ctl.save(settings(folder), undefined, VAULT)
    await b.engine.setKey(PROVIDER_ID, 'sk-fake-rotated')
    await b.ctl.sync()
    await idle(b.ctl)
    expect((await b.ctl.keyStatus())?.state).toBe('ok')
    expect(await cloudKeys(folder)).toEqual(['sk-fake-rotated'])
    await a.ctl.sync()
    expect(await localKey(a)).toBe('sk-fake-rotated')
    b.ctl.dispose()
  })

  it('a delayed sync of the old target is not applied and does not reach the new target', async () => {
    const folder = `app-${++n}`
    const a = await device()
    a.engine.saveProvider(provider('只在旧目标'))
    await a.ctl.save(settings(folder), USERS['user-one'])
    await a.ctl.sync()

    const b = await device()
    await b.ctl.save(settings(folder), USERS['user-one'])
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    dav.hold = (user, method) => (user === 'user-one' && method === 'GET' ? gate : undefined)
    const old = b.ctl.sync()
    await new Promise(r => setTimeout(r, 50))
    await b.ctl.save(settings(folder, 'user-two'), USERS['user-two'])
    const next = b.ctl.sync()
    release()
    dav.hold = null
    await old; await next
    // The follow-up for the new target runs once the stale run has finished.
    for (let i = 0; i < 200 && !dav.files.has(`user-two/${folder}/library.v1.json`); i++) await new Promise(r => setTimeout(r, 10))
    await idle(b.ctl)

    expect(b.ctl.getStatus().state).toBe('ok')
    expect(b.engine.getSnapshot().providers.some(p => p.name === '只在旧目标')).toBe(false)
    const library = dav.files.get(`user-two/${folder}/library.v1.json`)
    expect(library).toBeDefined()
    expect(library).not.toContain('只在旧目标')
    expect((await b.ctl.keyStatus())?.state).toBe('skipped')
  })

  it('syncs a non-streaming edit automatically, and applying a merge does not start another sync', async () => {
    const folder = `app-${++n}`
    const counted = async () => {
      const platform = createBrowserPlatform(null)
      const engine = await createEngine(platform)
      const runs: number[] = []
      const ctl = new SyncController(platform, engine, (...args) => { runs.push(Date.now()); return syncDav(...args) }, { configDelay: 20, idleDelay: 20, errorPause: 1000 })
      await ctl.start()
      await ctl.save({ ...settings(folder), auto: true }, USERS['user-one'])
      return { platform, engine, ctl, runs }
    }
    const settle = async (d: { ctl: SyncController }) => { await new Promise(r => setTimeout(r, 300)); await idle(d.ctl) }
    const a = await counted()
    const b = await counted()
    await settle(a); await settle(b)
    const [a0, b0] = [a.runs.length, b.runs.length]
    expect(a0).toBeGreaterThan(0)

    a.engine.saveProvider(provider('自动同步的修改'))
    await settle(a)
    expect(a.runs.length).toBe(a0 + 1)
    expect(dav.files.get(`user-one/${folder}/library.v1.json`)).toContain('自动同步的修改')

    await b.ctl.sync()
    expect(b.engine.getSnapshot().providers.some(p => p.name === '自动同步的修改')).toBe(true)
    await settle(b); await settle(a)
    expect(b.runs.length).toBe(b0 + 1)
    expect(a.runs.length).toBe(a0 + 1)
    a.ctl.dispose(); b.ctl.dispose()
  })

  it('a key sync of the old target delayed past a target change writes nothing on this device or the new target', async () => {
    const folder = `app-${++n}`
    const a = await device()
    a.engine.saveProvider(provider())
    await a.engine.setKey(PROVIDER_ID, 'sk-fake-old-target-only')
    await a.ctl.save(settings(folder), USERS['user-one'], VAULT)
    await a.ctl.sync()
    expect(secretsFile(folder)).toBeDefined()

    // B has the same provider without a key, so the old target's key would be imported and then uploaded to the new one.
    const b = await device()
    b.engine.saveProvider(provider())
    await b.ctl.save(settings(folder), USERS['user-one'], VAULT)
    let hit!: () => void
    const reached = new Promise<void>(r => { hit = r })
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    dav.hold = (user, method, path) => {
      if (user !== 'user-one' || method !== 'GET' || !path.endsWith('/secrets.v1.json')) return undefined
      hit()
      return gate
    }
    const old = b.ctl.sync()
    await reached
    await b.ctl.save(settings(folder, 'user-two'), USERS['user-two'], VAULT)
    const next = b.ctl.sync()

    // Records every key-related write the stale run might make once its GET returns.
    const writes: string[] = []
    const { set, setSecret } = b.platform
    b.platform.set = (name, value) => { writes.push(name); return set.call(b.platform, name, value) }
    b.platform.setSecret = (name, value) => { writes.push(name); return setSecret.call(b.platform, name, value) }
    release()
    dav.hold = null
    await old; await next
    b.platform.set = set
    b.platform.setSecret = setSecret
    expect(writes.filter(name => /^(api:|origin:|sync:key)/.test(name))).toEqual([])
    expect(await localKey(b)).toBeNull()
    expect(await b.platform.get('sync:keyMeta')).toBeNull()

    // The follow-up run for the new target finds nothing to upload.
    for (let i = 0; i < 200 && !dav.files.has(`user-two/${folder}/library.v1.json`); i++) await new Promise(r => setTimeout(r, 10))
    await idle(b.ctl)
    expect(b.ctl.getStatus().state).toBe('ok')
    expect(dav.files.has(`user-two/${folder}/secrets.v1.json`)).toBe(false)
    expect(dav.files.get(`user-two/${folder}/library.v1.json`)).not.toContain('sk-fake')
    expect(await localKey(b)).toBeNull()
    expect((await b.ctl.keyStatus())?.state).toBe('ok')
    expect((await b.ctl.keyStatus())?.importedCount).toBe(0)
    a.ctl.dispose(); b.ctl.dispose()
  })

  it('moving /a/ to /b/ on the same origin and account keeps secrets while invalidating a delayed library GET', async () => {
    const folderA = `app-${++n}-a`
    const folderB = `app-${++n}-b`
    const a = await device()
    a.engine.saveProvider(provider('只在旧目录'))
    await a.engine.setKey(PROVIDER_ID, 'sk-fake-old-folder-lib')
    await a.ctl.save(settings(folderA), USERS['user-one'], VAULT)
    await a.ctl.sync()

    const b = await device()
    await b.ctl.save(settings(folderA), USERS['user-one'], VAULT)
    let hit!: () => void
    const reached = new Promise<void>(r => { hit = r })
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    dav.hold = (user, method, path) => {
      if (user !== 'user-one' || method !== 'GET' || path !== `/${folderA}/library.v1.json`) return undefined
      hit()
      return gate
    }

    const old = b.ctl.sync()
    await reached
    // Move to /b/ on the same origin and user without re-entering password or passphrase.
    await b.ctl.save(settings(folderB))
    expect(await b.ctl.credentials()).toEqual({ password: true, passphrase: true })
    const next = b.ctl.sync()

    release()
    dav.hold = null
    await old; await next
    for (let i = 0; i < 200 && !dav.files.has(`user-one/${folderB}/library.v1.json`); i++) await new Promise(r => setTimeout(r, 10))
    await idle(b.ctl)

    expect(b.ctl.getStatus().state).toBe('ok')
    expect(b.engine.getSnapshot().providers.some(p => p.name === '只在旧目录')).toBe(false)
    expect(await localKey(b)).toBeNull()
    const libB = dav.files.get(`user-one/${folderB}/library.v1.json`)
    expect(libB).toBeDefined()
    expect(libB).not.toContain('只在旧目录')
    expect(libB).not.toContain('sk-fake')
    expect(dav.files.has(`user-one/${folderB}/secrets.v1.json`)).toBe(false)

    // Both preserved secrets remain functional on /b/.
    b.engine.saveProvider(provider('新目录服务'))
    await b.engine.setKey(PROVIDER_ID, 'sk-fake-new-folder-key')
    await b.ctl.sync()
    expect(await cloudKeys(folderB)).toEqual(['sk-fake-new-folder-key'])
    a.ctl.dispose(); b.ctl.dispose()
  })

  it('moving /a/ to /b/ on the same origin and account invalidates a delayed secrets GET without touching local state or /b/', async () => {
    const folderA = `app-${++n}-a`
    const folderB = `app-${++n}-b`
    const a = await device()
    a.engine.saveProvider(provider())
    await a.engine.setKey(PROVIDER_ID, 'sk-fake-old-folder-secret')
    await a.ctl.save(settings(folderA), USERS['user-one'], VAULT)
    await a.ctl.sync()
    expect(secretsFile(folderA)).toBeDefined()

    const b = await device()
    b.engine.saveProvider(provider())
    await b.ctl.save(settings(folderA), USERS['user-one'], VAULT)
    let hit!: () => void
    const reached = new Promise<void>(r => { hit = r })
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    dav.hold = (user, method, path) => {
      if (user !== 'user-one' || method !== 'GET' || path !== `/${folderA}/secrets.v1.json`) return undefined
      hit()
      return gate
    }

    const old = b.ctl.sync()
    await reached
    await b.ctl.save(settings(folderB))
    expect(await b.ctl.credentials()).toEqual({ password: true, passphrase: true })
    const next = b.ctl.sync()

    const writes: string[] = []
    const { set, setSecret } = b.platform
    b.platform.set = (name, value) => { writes.push(name); return set.call(b.platform, name, value) }
    b.platform.setSecret = (name, value) => { writes.push(name); return setSecret.call(b.platform, name, value) }
    release()
    dav.hold = null
    await old; await next
    b.platform.set = set
    b.platform.setSecret = setSecret

    expect(writes.filter(name => /^(api:|origin:|sync:key)/.test(name))).toEqual([])
    expect(await localKey(b)).toBeNull()
    expect(await b.platform.get('sync:keyMeta')).toBeNull()

    for (let i = 0; i < 200 && !dav.files.has(`user-one/${folderB}/library.v1.json`); i++) await new Promise(r => setTimeout(r, 10))
    await idle(b.ctl)
    expect(b.ctl.getStatus().state).toBe('ok')
    expect(dav.files.has(`user-one/${folderB}/secrets.v1.json`)).toBe(false)
    expect(dav.files.get(`user-one/${folderB}/library.v1.json`)).not.toContain('sk-fake')
    expect(await localKey(b)).toBeNull()
    expect((await b.ctl.keyStatus())?.state).toBe('ok')
    expect((await b.ctl.keyStatus())?.importedCount).toBe(0)
    a.ctl.dispose(); b.ctl.dispose()
  })

  it('restarting after moving /a/ to /b/ does not show /a/ key status again and keeps old baselines unsuspended', async () => {
    const folderA = `app-${++n}-a`
    const folderB = `app-${++n}-b`
    const a = await device()
    a.engine.saveProvider(provider())
    await a.engine.setKey(PROVIDER_ID, 'sk-fake-folder-a-key')
    await a.ctl.save(settings(folderA), USERS['user-one'], VAULT)
    await a.ctl.sync()

    const b = await device()
    b.engine.saveProvider(provider())
    await b.ctl.save(settings(folderA), USERS['user-one'], VAULT)
    await b.ctl.sync()
    expect((await b.ctl.keyStatus())?.state).toBe('ok')
    expect(await localKey(b)).toBe('sk-fake-folder-a-key')

    // Move to /b/ on the same origin and account without syncing /b/, then simulate a restart.
    await b.ctl.save(settings(folderB))
    expect(await b.ctl.keyStatus()).toBeNull()
    const metaRaw = await b.platform.get('sync:keyMeta')
    expect(metaRaw).toBeTruthy()
    expect(metaRaw).not.toContain('"suspended":true')

    b.ctl.dispose()
    const restarted = new SyncController(b.platform, b.engine, syncDav, { configDelay: 20, idleDelay: 20, errorPause: 1000 })
    await restarted.start()
    expect(await restarted.keyStatus()).toBeNull()
    expect(await restarted.credentials()).toEqual({ password: true, passphrase: true })
    restarted.dispose()
    a.ctl.dispose()
  })

  it('holds a real syncDav follow-up until /a/ -> /b/ SYNC_SETTINGS save finishes, preventing cross-folder merge and key leak', async () => {
    const folderA = `app-${++n}-a`
    const folderB = `app-${++n}-b`
    const a = await device()
    a.engine.saveProvider(provider('仅在A目录'))
    await a.engine.setKey(PROVIDER_ID, 'sk-fake-mid-save-folder-a')
    await a.ctl.save(settings(folderA), USERS['user-one'], VAULT)
    await a.ctl.sync()

    const b = await device()
    await b.ctl.save({ ...settings(folderA), auto: true }, USERS['user-one'], VAULT)
    let getHit!: () => void
    const getReached = new Promise<void>(r => { getHit = r })
    let getRelease!: () => void
    const getGate = new Promise<void>(r => { getRelease = r })
    dav.hold = (user, method, path) => {
      if (user !== 'user-one' || method !== 'GET' || path !== `/${folderA}/library.v1.json`) return undefined
      getHit()
      return getGate
    }

    const oldRun = b.ctl.sync(true)
    await getReached

    // Pause saveNow at SYNC_SETTINGS write after epoch has already been incremented.
    let saveHit!: () => void
    const saveReached = new Promise<void>(r => { saveHit = r })
    let saveRelease!: () => void
    const saveGate = new Promise<void>(r => { saveRelease = r })
    const baseSet = b.platform.set
    b.platform.set = async (name, value) => {
      if (name === 'sync:settings') {
        saveHit()
        await saveGate
      }
      return baseSet.call(b.platform, name, value)
    }

    const saving = b.ctl.save({ ...settings(folderB), auto: true })
    await saveReached

    // Let the stale /a/ run finish and also trigger a manual sync while saveNow is still suspended.
    getRelease()
    dav.hold = null
    await oldRun
    const midManual = b.ctl.sync(true)
    await new Promise(r => setTimeout(r, 30))
    expect(b.engine.getSnapshot().providers.some(p => p.name === '仅在A目录')).toBe(false)
    expect(await localKey(b)).toBeNull()

    b.platform.set = baseSet
    saveRelease()
    await Promise.all([saving, midManual])
    for (let i = 0; i < 200 && !dav.files.has(`user-one/${folderB}/library.v1.json`); i++) await new Promise(r => setTimeout(r, 10))
    await idle(b.ctl)

    expect(b.ctl.getStatus().state).toBe('ok')
    expect(b.engine.getSnapshot().providers.some(p => p.name === '仅在A目录')).toBe(false)
    expect(await localKey(b)).toBeNull()
    expect(dav.files.get(`user-one/${folderB}/library.v1.json`)).not.toContain('仅在A目录')
    expect(dav.files.has(`user-one/${folderB}/secrets.v1.json`)).toBe(false)
    expect((await b.ctl.keyStatus())?.state).toBe('ok')
    expect((await b.ctl.keyStatus())?.importedCount).toBe(0)
    a.ctl.dispose(); b.ctl.dispose()
  })
})
