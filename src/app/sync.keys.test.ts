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
})
