// Missing sync folder: syncDav, SyncController, engine and browser platform against a loopback
// WebDAV server that keeps real collections. PUT into a missing collection fails (409 or 404),
// MKCOL creates one level only and answers 405 on an existing resource, as RFC 4918 describes.
// Every account and password is fake; nothing leaves 127.0.0.1.
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { Dav, Engine, Platform, Provider } from '../contracts'
import { pickLibrary } from '../app/library'
import { SyncController, SYNC_PASSWORD, SYNC_SETTINGS, syncInputFromSaved, syncUrlFromInput } from '../app/sync'
import { createEngine } from '../engine'
import { createBrowserPlatform } from '../platform/browser'
import { guardedFetch } from '../platform/net'
import { DavError, syncDav } from './index'

const USER = 'folder-user'
const PASSWORD = 'FAKE-DAV-PASS-FOLDER'
const AUTH = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`

type Entry = { kind: 'dir' } | { kind: 'file'; body: string; etag: string }
type Logged = { method: string; path: string; status: number; auth: string | undefined; ifNoneMatch?: string; ifMatch?: string }
/** Runs before the default handling; returns a status to answer with, or undefined to continue. */
type Hook = (method: string, path: string) => Promise<number | undefined> | number | undefined

async function listen(handler: http.RequestListener) {
  const server = http.createServer(handler)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()) }),
  }
}

function parentOf(path: string) {
  const trimmed = path.endsWith('/') ? path.slice(0, -1) : path
  return trimmed.slice(0, trimmed.lastIndexOf('/') + 1)
}

async function startDav(trap: string) {
  const tree = new Map<string, Entry>([['/', { kind: 'dir' }]])
  const log: Logged[] = []
  let seq = 0
  let hook: Hook | null = null
  let missingPutStatus = 409
  const server = await listen((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => void (async () => {
      const method = req.method ?? 'GET'
      const path = (req.url ?? '/').split('?')[0]
      const reply = (status: number, headers: Record<string, string> = {}, body = '') => {
        log.push({
          method, path, status, auth: req.headers.authorization,
          ifNoneMatch: req.headers['if-none-match'] as string | undefined,
          ifMatch: req.headers['if-match'] as string | undefined,
        })
        res.writeHead(status, headers)
        res.end(body)
      }
      if (req.headers.authorization !== AUTH) return reply(401, { 'WWW-Authenticate': 'Basic realm="t"' })
      const forced = hook ? await hook(method, path) : undefined
      if (forced !== undefined) {
        return reply(forced, forced >= 300 && forced < 400 ? { Location: `${trap}${path}` } : {})
      }
      const entry = tree.get(path)
      if (method === 'GET') {
        if (entry?.kind !== 'file') return reply(404)
        return reply(200, { 'Content-Type': 'application/json', ETag: entry.etag }, entry.body)
      }
      if (method === 'PUT') {
        if (tree.get(parentOf(path))?.kind !== 'dir') return reply(missingPutStatus)
        const ifMatch = req.headers['if-match']
        if ((req.headers['if-none-match'] === '*' && entry) || (typeof ifMatch === 'string' && (entry?.kind !== 'file' || entry.etag !== ifMatch))) return reply(412)
        const etag = `"f${++seq}"`
        tree.set(path, { kind: 'file', body: Buffer.concat(chunks).toString('utf8'), etag })
        return reply(entry ? 204 : 201, { ETag: etag })
      }
      if (method === 'MKCOL') {
        if (chunks.length) return reply(415)
        if (tree.has(path) || tree.has(path.replace(/\/$/, ''))) return reply(405)
        if (tree.get(parentOf(path))?.kind !== 'dir') return reply(409)
        tree.set(path, { kind: 'dir' })
        return reply(201)
      }
      return reply(405)
    })())
  })
  return {
    ...server,
    tree,
    log,
    setHook(fn: Hook | null) { hook = fn },
    setMissingPutStatus(status: number) { missingPutStatus = status },
    mkdir(path: string) { tree.set(path, { kind: 'dir' }) },
    reset() {
      tree.clear()
      tree.set('/', { kind: 'dir' })
      log.length = 0
      hook = null
      missingPutStatus = 409
    },
  }
}

async function startTrap() {
  const hits: { method: string; auth?: string }[] = []
  const server = await listen((req, res) => {
    hits.push({ method: req.method ?? '', auth: req.headers.authorization })
    res.writeHead(200)
    res.end('trapped')
  })
  return { ...server, hits }
}

type Client = { platform: Platform; engine: Engine }

async function client(name: string): Promise<Client> {
  const platform = createBrowserPlatform(null)
  const engine = await createEngine(platform)
  const provider: Provider = { id: `p_${name}`, updated: Date.now(), name: `服务 ${name}`, baseUrl: 'https://api.example.com/v1', models: [] }
  engine.saveProvider(provider)
  return { platform, engine }
}

async function syncOnce(c: Client, url: string) {
  const dav: Dav = { url, username: USER, password: PASSWORD }
  const merged = await syncDav(c.platform, dav, pickLibrary(c.engine.getSnapshot()))
  await c.engine.applyLibrary(pickLibrary(merged))
  return merged
}

async function failure(p: Promise<unknown>): Promise<DavError> {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(DavError)
    return e as DavError
  }
  throw new Error('expected the sync to fail')
}

const providerIds = (body: string) => (JSON.parse(body) as { library: { providers: { id: string }[] } }).library.providers.map(p => p.id).sort()

describe('sync folder creation against a loopback WebDAV server', () => {
  let dav: Awaited<ReturnType<typeof startDav>>
  let trap: Awaited<ReturnType<typeof startTrap>>
  beforeAll(async () => {
    trap = await startTrap()
    dav = await startDav(trap.base)
  })
  afterEach(() => { dav.reset(); trap.hits.length = 0 })
  afterAll(async () => { await Promise.all([dav.close(), trap.close()]) })

  const mkcols = () => dav.log.filter(r => r.method === 'MKCOL')
  const puts = () => dav.log.filter(r => r.method === 'PUT')

  it.each([409, 404])('creates only the sprig/ folder when PUT answers %i, then retries the conditional PUT', async status => {
    dav.mkdir('/dav/')
    dav.setMissingPutStatus(status)
    const a = await client('a')
    await syncOnce(a, `${dav.base}/dav/sprig/`)

    expect(dav.log.map(r => `${r.method} ${r.path} ${r.status}`)).toEqual([
      'GET /dav/sprig/library.v1.json 404',
      `PUT /dav/sprig/library.v1.json ${status}`,
      'MKCOL /dav/sprig/ 201',
      'GET /dav/sprig/library.v1.json 404',
      'PUT /dav/sprig/library.v1.json 201',
    ])
    expect(puts().every(r => r.ifNoneMatch === '*')).toBe(true)
    expect(dav.log.every(r => r.auth === AUTH)).toBe(true)
    expect(dav.tree.get('/dav/sprig/')).toEqual({ kind: 'dir' })

    // The folder exists now: the next sync sends no MKCOL.
    dav.log.length = 0
    await syncOnce(a, `${dav.base}/dav/sprig/`)
    expect(mkcols()).toEqual([])
  })

  it('never creates the parent directory: a missing parent fails with a readable error', async () => {
    const a = await client('a')
    const err = await failure(syncOnce(a, `${dav.base}/missing/sprig/`))
    expect(err.code).toBe('MISSING_FOLDER')
    expect(err.message).toContain('所填目录在服务器上不存在')
    expect(err.message).not.toContain(PASSWORD)
    expect(mkcols().map(r => r.path)).toEqual(['/missing/sprig/'])
    expect([...dav.tree.keys()]).toEqual(['/'])
  })

  it('never creates a directory with another name saved by an older version', async () => {
    const a = await client('a')
    const err = await failure(syncOnce(a, `${dav.base}/my-notes/`))
    expect(err.code).toBe('MISSING_FOLDER')
    expect(err.message).toContain('只自动创建名为 sprig 的文件夹')
    expect(mkcols()).toEqual([])
    expect([...dav.tree.keys()]).toEqual(['/'])
  })

  it('lets two devices create the folder at the same time and keeps both libraries', async () => {
    dav.mkdir('/dav/')
    // Hold both MKCOL requests until each device has sent one, so they really race.
    let arrived = 0
    let release!: () => void
    const both = new Promise<void>(r => { release = r })
    dav.setHook(async method => {
      if (method !== 'MKCOL') return undefined
      if (++arrived === 2) release()
      await both
      return undefined
    })
    const [a, b] = await Promise.all([client('a'), client('b')])
    await Promise.all([syncOnce(a, `${dav.base}/dav/sprig/`), syncOnce(b, `${dav.base}/dav/sprig/`)])

    expect(mkcols().map(r => r.status).sort()).toEqual([201, 405])
    // No write was unconditional: every PUT carried If-None-Match or If-Match.
    expect(puts().every(r => r.ifNoneMatch === '*' || !!r.ifMatch)).toBe(true)
    const file = dav.tree.get('/dav/sprig/library.v1.json')
    expect(file?.kind).toBe('file')
    expect(providerIds((file as { body: string }).body)).toEqual(expect.arrayContaining(['p_a', 'p_b']))
  })

  it('merges a library another device uploaded between MKCOL and the retried PUT', async () => {
    dav.mkdir('/dav/')
    const b = await client('b')
    let once = false
    dav.setHook(async (method, path) => {
      if (method !== 'MKCOL' || once) return undefined
      once = true
      // Another device creates the folder and uploads first; this MKCOL then finds it existing.
      dav.mkdir(path)
      await syncOnce(b, `${dav.base}/dav/sprig/`)
      return undefined
    })
    const a = await client('a')
    const merged = await syncOnce(a, `${dav.base}/dav/sprig/`)

    expect(mkcols().map(r => r.status)).toEqual([405])
    const lastPut = puts().at(-1)!
    expect(lastPut.ifMatch).toBeTruthy()
    expect(lastPut.status).toBe(204)
    expect(merged.providers.map(p => p.id)).toEqual(expect.arrayContaining(['p_a', 'p_b']))
    const file = dav.tree.get('/dav/sprig/library.v1.json') as { body: string }
    expect(providerIds(file.body)).toEqual(expect.arrayContaining(['p_a', 'p_b']))
  })

  it('reports a forbidden MKCOL after one more conditional PUT', async () => {
    dav.mkdir('/dav/')
    dav.setHook(method => (method === 'MKCOL' ? 403 : undefined))
    const a = await client('a')
    const err = await failure(syncOnce(a, `${dav.base}/dav/sprig/`))
    expect(err.status).toBe(403)
    expect(err.message).toContain('没有权限在所填目录中创建 sprig 文件夹')
    expect(mkcols()).toHaveLength(1)
    expect(puts()).toHaveLength(2)
    expect(puts().every(r => r.ifNoneMatch === '*')).toBe(true)
  })

  it('continues when MKCOL is forbidden but the folder already exists', async () => {
    dav.mkdir('/dav/')
    dav.setHook((method, path) => {
      if (method !== 'MKCOL') return undefined
      dav.mkdir(path)
      return 403
    })
    const a = await client('a')
    await syncOnce(a, `${dav.base}/dav/sprig/`)
    expect(dav.tree.get('/dav/sprig/library.v1.json')?.kind).toBe('file')
  })

  it('refuses a redirected MKCOL without following it or sending the password elsewhere', async () => {
    dav.mkdir('/dav/')
    dav.setHook(method => (method === 'MKCOL' ? 307 : undefined))
    // Browser platform: fetch itself rejects the redirect.
    const a = await client('a')
    const browserErr = await failure(syncOnce(a, `${dav.base}/dav/sprig/`))
    expect(browserErr.code).toBe('NETWORK_ERROR')
    expect(mkcols()).toHaveLength(1)
    expect(puts()).toHaveLength(1)

    // Native platform: the HTTP plugin runs with maxRedirections 0 and hands the 3xx response to guardedFetch.
    dav.log.length = 0
    const native: Platform = {
      ...a.platform,
      fetch: guardedFetch((input, init) => fetch(input, { ...init, redirect: 'manual' })),
    }
    const nativeErr = await failure(syncDav(native, { url: `${dav.base}/dav/sprig/`, username: USER, password: PASSWORD }, pickLibrary(a.engine.getSnapshot())))
    expect(nativeErr.code).toBe('REDIRECT_BLOCKED')
    expect(nativeErr.message).toContain('为避免把密码发往其他地址已拒绝')
    expect(mkcols()).toHaveLength(1)
    expect(puts()).toHaveLength(1)
    expect(trap.hits).toEqual([])
  })

  it('sends no MKCOL with a wrong password', async () => {
    dav.mkdir('/dav/')
    const a = await client('a')
    const err = await failure(syncDav(a.platform, { url: `${dav.base}/dav/sprig/`, username: USER, password: 'WRONG' }, pickLibrary(a.engine.getSnapshot())))
    expect(err.code).toBe('AUTH_FAILED')
    expect(err.message).toContain('请检查用户名和密码')
    expect(mkcols()).toEqual([])
  })

  it('sends no MKCOL to an existing folder with data', async () => {
    dav.mkdir('/dav/')
    dav.mkdir('/dav/sprig/')
    const [a, b] = await Promise.all([client('a'), client('b')])
    await syncOnce(a, `${dav.base}/dav/sprig/`)
    await syncOnce(b, `${dav.base}/dav/sprig/`)
    expect(mkcols()).toEqual([])
    expect(b.engine.getSnapshot().providers.map(p => p.id)).toEqual(expect.arrayContaining(['p_a', 'p_b']))
  })
})

describe('saved settings through SyncController against the folder-aware server', () => {
  let dav: Awaited<ReturnType<typeof startDav>>
  let trap: Awaited<ReturnType<typeof startTrap>>
  beforeAll(async () => {
    trap = await startTrap()
    dav = await startDav(trap.base)
  })
  afterEach(() => { dav.reset() })
  afterAll(async () => { await Promise.all([dav.close(), trap.close()]) })

  /** A device whose settings and bound password were saved earlier, as a previous version stored them. */
  async function savedDevice(url: string, name: string) {
    const c = await client(name)
    const target = JSON.stringify([new URL(url).origin, USER])
    await c.platform.set(SYNC_SETTINGS, JSON.stringify({ url, username: USER, auto: false }))
    await c.platform.setSecret(SYNC_PASSWORD, JSON.stringify({ kind: 'sprig.sync-secret', target, value: PASSWORD }))
    const ctl = new SyncController(c.platform, c.engine, syncDav, { configDelay: 20, idleDelay: 20, errorPause: 1000 })
    await ctl.ready()
    return { ...c, ctl }
  }

  /** Saves the form the way the settings page does: the typed address maps to the directory to store. */
  async function saveForm(d: Awaited<ReturnType<typeof savedDevice>>, typed: string) {
    const saved = d.ctl.getSettings()
    await d.ctl.save({ ...saved, url: syncUrlFromInput(typed, saved.url) })
  }

  it('keeps a saved .../sprig/ folder, its data and its password when the shown parent is saved again', async () => {
    dav.mkdir('/dav/')
    dav.mkdir('/dav/sprig/')
    const first = await savedDevice(`${dav.base}/dav/sprig/`, 'first')
    await first.ctl.sync(true)
    expect(first.ctl.getStatus().state).toBe('ok')

    const d = await savedDevice(`${dav.base}/dav/sprig/`, 'second')
    expect(syncInputFromSaved(d.ctl.getSettings().url)).toBe(`${dav.base}/dav/`)
    await saveForm(d, syncInputFromSaved(d.ctl.getSettings().url))
    expect(d.ctl.getSettings().url).toBe(`${dav.base}/dav/sprig/`)
    expect((await d.ctl.credentials()).password).toBe(true)
    await d.ctl.sync(true)
    expect(d.ctl.getStatus().state).toBe('ok')
    expect(d.engine.getSnapshot().providers.map(p => p.id)).toEqual(expect.arrayContaining(['p_first', 'p_second']))
    expect(dav.log.filter(r => r.method === 'MKCOL')).toEqual([])
  })

  it('keeps an older custom directory and its data while the address stays the same', async () => {
    dav.mkdir('/my-notes/')
    const first = await savedDevice(`${dav.base}/my-notes`, 'first')
    await first.ctl.sync(true)
    expect(first.ctl.getStatus().state).toBe('ok')

    const d = await savedDevice(`${dav.base}/my-notes`, 'second')
    const shown = syncInputFromSaved(d.ctl.getSettings().url)
    expect(shown).toBe(`${dav.base}/my-notes`)
    // Saved unchanged and with a trailing slash added: still the same directory, password kept.
    await saveForm(d, shown)
    await saveForm(d, `${shown}/`)
    expect(d.ctl.getSettings().url).toBe(`${dav.base}/my-notes`)
    expect((await d.ctl.credentials()).password).toBe(true)
    await d.ctl.sync(true)
    expect(d.ctl.getStatus().state).toBe('ok')
    expect(d.engine.getSnapshot().providers.map(p => p.id)).toEqual(expect.arrayContaining(['p_first', 'p_second']))
    expect(dav.log.some(r => r.path.startsWith('/my-notes/sprig'))).toBe(false)
    expect(dav.log.filter(r => r.method === 'MKCOL')).toEqual([])
  })

  it('moves to the sprig/ folder of a newly entered parent, keeps the password on the same server and creates the folder', async () => {
    dav.mkdir('/my-notes/')
    dav.mkdir('/shared/')
    const d = await savedDevice(`${dav.base}/my-notes/`, 'mover')
    await saveForm(d, `${dav.base}/shared`)
    expect(d.ctl.getSettings().url).toBe(`${dav.base}/shared/sprig/`)
    expect((await d.ctl.credentials()).password).toBe(true)
    await d.ctl.sync(true)
    expect(d.ctl.getStatus().state).toBe('ok')
    expect(dav.log.filter(r => r.method === 'MKCOL').map(r => `${r.path} ${r.status}`)).toEqual(['/shared/sprig/ 201'])
    expect(dav.tree.get('/shared/sprig/library.v1.json')?.kind).toBe('file')
    expect(dav.tree.has('/my-notes/library.v1.json')).toBe(false)
  })

  it('shows a readable error when the entered parent does not exist', async () => {
    const d = await savedDevice(`${dav.base}/nowhere/sprig/`, 'lost')
    await d.ctl.sync(true)
    const status = d.ctl.getStatus()
    expect(status.state).toBe('error')
    expect(status.error).toContain('所填目录在服务器上不存在')
    expect(dav.log.filter(r => r.method === 'MKCOL').map(r => r.path)).toEqual(['/nowhere/sprig/'])
  })
})
