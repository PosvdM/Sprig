// API Key 同步的独立回归：密钥锁、冲突判断、WebDAV 目标隔离、失败处理和地址白名单。
// 双设备场景使用回环 HTTP 上的内存 WebDAV 服务、真实引擎和浏览器平台，数据均为假数据。
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { Dav, Engine, Platform, Provider } from '../contracts'
import { pickLibrary } from '../app/library'
import { createEngine } from '../engine'
import { withKeyAccess } from '../keyAccess'
import { createBrowserPlatform } from '../platform/browser'
import { allowedUrl } from '../platform/net'
import { decryptSecretsEnvelope, encryptSecretsPayload, type SecretEntry } from './crypto'
import { DavError, isLoopbackHost, resolveDavConfig, validateSafeOrigin } from './dav'
import { getKeySyncStatus, KEY_SYNC_STATUS_KEY, syncDav } from './index'
import { computeKeyScope, parseKeySyncStatus, suspendKeyBaselines } from './secrets'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('withKeyAccess', () => {
  const fakePlatform = (): Platform => createBrowserPlatform(null)

  it('runs operations on one platform one at a time in call order', async () => {
    const platform = fakePlatform()
    const log: string[] = []
    const gate = deferred()
    const first = withKeyAccess(platform, async () => {
      log.push('first:start')
      await gate.promise
      log.push('first:end')
      return 1
    })
    const second = withKeyAccess(platform, async () => {
      log.push('second')
      return 2
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(log).toEqual(['first:start'])
    gate.resolve()
    expect(await Promise.all([first, second])).toEqual([1, 2])
    expect(log).toEqual(['first:start', 'first:end', 'second'])
  })

  it('keeps the queue moving after a failed or throwing operation', async () => {
    const platform = fakePlatform()
    const failing = withKeyAccess(platform, async () => {
      throw new Error('写入失败')
    })
    const throwing = withKeyAccess(platform, (() => {
      throw new Error('同步抛出')
    }) as () => Promise<never>)
    const after = withKeyAccess(platform, async () => 'ok')
    await expect(failing).rejects.toThrow('写入失败')
    await expect(throwing).rejects.toThrow('同步抛出')
    expect(await after).toBe('ok')
  })

  it('rejects a nested call made while the lock is being entered and does not lock other platforms', async () => {
    const platform = fakePlatform()
    const other = fakePlatform()
    const gate = deferred()
    let nested: Promise<unknown> | undefined
    const outer = withKeyAccess(platform, () => {
      nested = withKeyAccess(platform, async () => 'never').catch((e: unknown) => e)
      return gate.promise.then(() => 'outer')
    })
    await new Promise((r) => setTimeout(r, 0))
    const nestedError = await nested
    expect(nestedError).toBeInstanceOf(Error)
    expect((nestedError as Error).message).toContain('递归')
    // Another platform is independent of the held lock.
    expect(await withKeyAccess(other, async () => 'other')).toBe('other')
    gate.resolve()
    expect(await outer).toBe('outer')
  })
})

describe('KeySyncStatus serialization', () => {
  it('parses the conflict state with its provider list and drops malformed values', () => {
    const status = parseKeySyncStatus(
      JSON.stringify({ state: 'conflict', updated: 5, message: 'm', conflicts: ['p2', 'p1'], uploadedCount: 1 }),
    )
    expect(status).toEqual({ state: 'conflict', updated: 5, message: 'm', conflicts: ['p2', 'p1'], uploadedCount: 1 })
    expect(parseKeySyncStatus(JSON.stringify({ state: 'conflict', conflicts: [1] })).conflicts).toBeUndefined()
    expect(parseKeySyncStatus(JSON.stringify({ state: 'mystery' })).state).toBe('idle')
    expect(parseKeySyncStatus('not json').state).toBe('idle')
    expect(parseKeySyncStatus(null).state).toBe('idle')
  })
})

describe('origin whitelist matches src/platform/net.ts', () => {
  it('accepts and rejects the same URLs as allowedUrl', () => {
    const urls = [
      'https://api.example.test/v1',
      'http://127.0.0.1:8080/v1',
      'http://localhost:3000/v1',
      'http://127.0.0.2:8080/v1',
      'http://[::1]:8080/v1',
      'http://api.example.test/v1',
      'https://user:pass@api.example.test/v1',
      'ftp://api.example.test/',
      'not a url',
    ]
    for (const url of urls) {
      expect([url, validateSafeOrigin(url) !== null]).toEqual([url, allowedUrl(url)])
    }
    expect(isLoopbackHost('[::1]')).toBe(false)
    expect(isLoopbackHost('127.0.0.2')).toBe(false)
  })

  it('rejects WebDAV loopback addresses the platform layer would block', () => {
    for (const url of ['http://[::1]:8080/dav', 'http://127.0.0.2:8080/dav']) {
      expect(() => resolveDavConfig({ url, username: 'u', password: 'p' })).toThrow(DavError)
    }
    expect(resolveDavConfig({ url: 'http://127.0.0.1:8080/dav', username: 'u', password: 'p' }).baseDirUrl).toBe(
      'http://127.0.0.1:8080/dav/',
    )
  })
})

// ---------------------------------------------------------------------------
// Loopback WebDAV server with ETag preconditions and request hooks.

interface StoredFile {
  body: string
  etag: string
}

type Hook = (method: string, path: string) => Promise<number | null> | number | null

interface DavHarness {
  baseUrl: string
  files: Map<string, StoredFile>
  hook: Hook | null
  log: Array<{ method: string; path: string; status: number }>
  close(): Promise<void>
}

const DAV_USER = 'key-test-user'
const DAV_PASS = 'FAKE-DAV-PASS-KEYS'
const VAULT = 'FAKE-VAULT-PASSPHRASE-KEYS'

async function startDav(): Promise<DavHarness> {
  const files = new Map<string, StoredFile>()
  const log: DavHarness['log'] = []
  let seq = 0
  const expectedAuth = `Basic ${Buffer.from(`${DAV_USER}:${DAV_PASS}`, 'utf8').toString('base64')}`
  const harness = { files, log, hook: null as Hook | null } as DavHarness

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      void (async () => {
        const method = req.method ?? 'GET'
        const path = (req.url ?? '/').split('?')[0]
        const reply = (status: number, body = '', headers: Record<string, string> = {}) => {
          log.push({ method, path, status })
          res.writeHead(status, headers)
          res.end(body)
        }
        if (req.headers.authorization !== expectedAuth) return reply(401)
        const forced = harness.hook ? await harness.hook(method, path) : null
        if (forced) return reply(forced)
        const existing = files.get(path)
        if (method === 'GET') {
          if (!existing) return reply(404)
          return reply(200, existing.body, { 'Content-Type': 'application/json', ETag: existing.etag })
        }
        if (method === 'PUT') {
          const ifNoneMatch = req.headers['if-none-match']
          const ifMatch = req.headers['if-match']
          if (ifNoneMatch === '*' && existing) return reply(412)
          if (typeof ifMatch === 'string' && (!existing || existing.etag !== ifMatch)) return reply(412)
          seq += 1
          const etag = `"k${seq}"`
          files.set(path, { body: Buffer.concat(chunks).toString('utf8'), etag })
          return reply(existing ? 204 : 201, '', { ETag: etag })
        }
        return reply(405)
      })()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  harness.baseUrl = `http://127.0.0.1:${port}`
  harness.close = () => new Promise<void>((resolve) => server.close(() => resolve()))
  return harness
}

interface Device {
  platform: Platform
  engine: Engine
}

const PROVIDER_ID = 'p_keys'
const ORIGIN = 'https://api.keys.example.test'

async function newDevice(platform: Platform = createBrowserPlatform(null)): Promise<Device> {
  return { platform, engine: await createEngine(platform) }
}

function providerRow(baseUrl = `${ORIGIN}/v1`): Provider {
  return { id: PROVIDER_ID, updated: Date.now(), name: '假服务', baseUrl, models: ['fake-model'] }
}

async function sync(device: Device, dav: Dav) {
  const merged = await syncDav(device.platform, dav, pickLibrary(device.engine.getSnapshot()))
  await device.engine.applyLibrary(pickLibrary(merged))
  return merged
}

describe('API Key sync between two devices over loopback WebDAV', () => {
  let dav: DavHarness
  let spaceSeq = 0
  let space = ''

  beforeAll(async () => {
    dav = await startDav()
  })
  afterAll(async () => {
    await dav.close()
  })
  afterEach(() => {
    dav.hook = null
  })

  const config = (passphrase?: string, spaceName = space): Dav => ({
    url: `${dav.baseUrl}/${spaceName}`,
    username: DAV_USER,
    password: DAV_PASS,
    ...(passphrase !== undefined ? { passphrase } : {}),
  })
  const secretsPath = (spaceName = space) => `/${spaceName}/secrets.v1.json`
  const remoteFile = (spaceName = space) => {
    const file = dav.files.get(secretsPath(spaceName))
    return file ? { ...file } : undefined
  }
  const remoteEntries = async (spaceName = space): Promise<SecretEntry[]> => {
    const file = dav.files.get(secretsPath(spaceName))
    if (!file) return []
    return (await decryptSecretsEnvelope(file.body, VAULT)).entries
  }
  const writeRemoteEntries = async (entries: SecretEntry[], spaceName = space) => {
    const envelope = await encryptSecretsPayload({ version: 1, entries }, VAULT)
    const prev = dav.files.get(secretsPath(spaceName))
    dav.files.set(secretsPath(spaceName), { body: JSON.stringify(envelope), etag: `"manual-${Date.now()}-${prev?.etag ?? ''}"` })
  }
  const localKey = (device: Device) => device.platform.getSecret(`api:${PROVIDER_ID}`)

  const freshSpace = () => {
    spaceSeq += 1
    space = `keys-${spaceSeq}`
  }

  async function seededPair(key: string) {
    freshSpace()
    const a = await newDevice()
    const b = await newDevice()
    a.engine.saveProvider(providerRow())
    await a.engine.setKey(PROVIDER_ID, key)
    await sync(a, config(VAULT))
    await sync(b, config(VAULT))
    expect(await localKey(b)).toBe(key)
    return { a, b }
  }

  it('keeps both keys when a hand-entered key differs from the cloud key without a sync baseline', async () => {
    freshSpace()
    const a = await newDevice()
    const b = await newDevice()
    a.engine.saveProvider(providerRow())
    await a.engine.setKey(PROVIDER_ID, 'sk-fake-prod')
    await sync(a, config(VAULT))
    expect((await getKeySyncStatus(a.platform)).uploadedCount).toBe(1)
    const cloud = remoteFile()!

    // Device B syncs without a passphrase and enters its own key by hand.
    await sync(b, config())
    expect((await getKeySyncStatus(b.platform)).state).toBe('skipped')
    await b.engine.setKey(PROVIDER_ID, 'sk-fake-local')
    await sync(b, config())
    expect(remoteFile()).toEqual(cloud)

    // A wrong passphrase uploads nothing either.
    await sync(b, config('FAKE-WRONG-PASSPHRASE'))
    expect((await getKeySyncStatus(b.platform)).state).toBe('wrong_passphrase')
    expect(remoteFile()).toEqual(cloud)

    // The correct passphrase reports a conflict and changes neither side.
    await sync(b, config(VAULT))
    const conflict = await getKeySyncStatus(b.platform)
    expect(conflict.state).toBe('conflict')
    expect(conflict.conflicts).toEqual([PROVIDER_ID])
    expect(remoteFile()).toEqual(cloud)
    expect(await localKey(b)).toBe('sk-fake-local')
    expect(await b.engine.hasKey(PROVIDER_ID)).toBe(true)

    await sync(a, config(VAULT))
    expect(await localKey(a)).toBe('sk-fake-prod')
    expect((await getKeySyncStatus(a.platform)).state).toBe('ok')
    await sync(b, config(VAULT))
    expect((await getKeySyncStatus(b.platform)).state).toBe('conflict')
    expect(remoteFile()).toEqual(cloud)
    expect(dav.files.get(secretsPath())!.body).not.toContain('sk-fake-local')

    // Clearing the local key adopts the cloud key on the next sync.
    await b.engine.setKey(PROVIDER_ID, '')
    await sync(b, config(VAULT))
    const resolved = await getKeySyncStatus(b.platform)
    expect(resolved.state).toBe('ok')
    expect(resolved.importedCount).toBe(1)
    expect(await localKey(b)).toBe('sk-fake-prod')
    expect(await b.engine.hasKey(PROVIDER_ID)).toBe(true)
    expect(remoteFile()).toEqual(cloud)
  })

  for (const interruption of ['skipped', 'wrong_passphrase'] as const) {
    for (const order of ['key-after-interrupted-sync', 'key-before-interrupted-sync'] as const) {
      it(`does not upload a temporary key entered around a ${interruption} sync (${order})`, async () => {
        const { a, b } = await seededPair('sk-fake-official')
        const cloud = remoteFile()!
        const interrupted = interruption === 'skipped' ? config() : config('FAKE-WRONG-PASSPHRASE')

        if (order === 'key-before-interrupted-sync') await b.engine.setKey(PROVIDER_ID, 'sk-fake-temporary')
        await sync(b, interrupted)
        expect((await getKeySyncStatus(b.platform)).state).toBe(interruption)
        if (order === 'key-after-interrupted-sync') await b.engine.setKey(PROVIDER_ID, 'sk-fake-temporary')
        await sync(b, interrupted)
        expect(remoteFile()).toEqual(cloud)

        // The correct passphrase again: both sides are kept and the conflict is reported.
        await sync(b, config(VAULT))
        const status = await getKeySyncStatus(b.platform)
        expect(status.state).toBe('conflict')
        expect(status.conflicts).toEqual([PROVIDER_ID])
        expect(status.uploadedCount).toBe(0)
        expect(remoteFile()).toEqual(cloud)
        expect(await localKey(b)).toBe('sk-fake-temporary')

        // The conflict stays on later syncs with the correct passphrase.
        await sync(b, config(VAULT))
        expect((await getKeySyncStatus(b.platform)).state).toBe('conflict')
        expect(remoteFile()).toEqual(cloud)
        await sync(a, config(VAULT))
        expect(await localKey(a)).toBe('sk-fake-official')

        // Clearing the local key adopts the cloud key, and normal rotation works again afterwards.
        await b.engine.setKey(PROVIDER_ID, '')
        await sync(b, config(VAULT))
        expect(await localKey(b)).toBe('sk-fake-official')
        expect((await getKeySyncStatus(b.platform)).state).toBe('ok')
        await b.engine.setKey(PROVIDER_ID, 'sk-fake-rotated-after')
        await sync(b, config(VAULT))
        await sync(a, config(VAULT))
        expect(await localKey(a)).toBe('sk-fake-rotated-after')
      })
    }

    it(`imports a normal cloud update after a ${interruption} sync when the local key is unchanged`, async () => {
      const { a, b } = await seededPair('sk-fake-before')
      await sync(b, interruption === 'skipped' ? config() : config('FAKE-WRONG-PASSPHRASE'))
      await a.engine.setKey(PROVIDER_ID, 'sk-fake-cloud-update')
      await sync(a, config(VAULT))

      await sync(b, config(VAULT))
      const status = await getKeySyncStatus(b.platform)
      expect(status.state).toBe('ok')
      expect(status.importedCount).toBe(1)
      expect(await localKey(b)).toBe('sk-fake-cloud-update')

      // Once a correct sync has completed, a local rotation uploads again.
      await b.engine.setKey(PROVIDER_ID, 'sk-fake-b-rotation')
      await sync(b, config(VAULT))
      await sync(a, config(VAULT))
      expect(await localKey(a)).toBe('sk-fake-b-rotation')
    })
  }

  it('holds a key entered after the app reports a cleared passphrase even when no sync ran in between', async () => {
    const { b } = await seededPair('sk-fake-official-app')
    const cloud = remoteFile()!
    // The settings screen clears the passphrase and, without any sync, the user enters a temporary key.
    await suspendKeyBaselines(b.platform)
    await b.engine.setKey(PROVIDER_ID, 'sk-fake-temporary-app')
    await sync(b, config(VAULT))
    expect((await getKeySyncStatus(b.platform)).state).toBe('conflict')
    expect(remoteFile()).toEqual(cloud)
    expect(await localKey(b)).toBe('sk-fake-temporary-app')
  })

  it('does not upload a temporary key to another target after skipping key sync on one target', async () => {
    const { b } = await seededPair('sk-fake-official-x')
    const first = space
    const cloudFirst = remoteFile(first)!
    spaceSeq += 1
    const second = `keys-${spaceSeq}`
    await writeRemoteEntries([{ providerId: PROVIDER_ID, origin: ORIGIN, apiKey: 'sk-fake-official-x', updated: 1 }], second)
    await sync(b, config(VAULT, second))
    expect((await getKeySyncStatus(b.platform)).state).toBe('ok')
    const cloudSecond = remoteFile(second)!

    await sync(b, config(undefined, second))
    await b.engine.setKey(PROVIDER_ID, 'sk-fake-temporary-x')
    await sync(b, config(VAULT, first))
    expect((await getKeySyncStatus(b.platform)).state).toBe('conflict')
    expect(remoteFile(first)).toEqual(cloudFirst)
    await sync(b, config(VAULT, second))
    expect((await getKeySyncStatus(b.platform)).state).toBe('conflict')
    expect(remoteFile(second)).toEqual(cloudSecond)
  })

  it('propagates a one-sided rotation and reports a conflict when both devices rotate the same key', async () => {
    const { a, b } = await seededPair('sk-fake-k1')

    await a.engine.setKey(PROVIDER_ID, 'sk-fake-k2')
    await sync(a, config(VAULT))
    await sync(b, config(VAULT))
    expect(await localKey(b)).toBe('sk-fake-k2')
    expect((await getKeySyncStatus(b.platform)).importedCount).toBe(1)

    // Rotation from the other side works too.
    await b.engine.setKey(PROVIDER_ID, 'sk-fake-k3')
    await sync(b, config(VAULT))
    await sync(a, config(VAULT))
    expect(await localKey(a)).toBe('sk-fake-k3')

    // Both devices rotate before syncing: the first upload wins remotely, the second device keeps its key.
    await a.engine.setKey(PROVIDER_ID, 'sk-fake-a4')
    await b.engine.setKey(PROVIDER_ID, 'sk-fake-b4')
    await sync(a, config(VAULT))
    const afterA = remoteFile()!
    await sync(b, config(VAULT))
    const statusB = await getKeySyncStatus(b.platform)
    expect(statusB.state).toBe('conflict')
    expect(statusB.conflicts).toEqual([PROVIDER_ID])
    expect(await localKey(b)).toBe('sk-fake-b4')
    expect(remoteFile()).toEqual(afterA)
    expect((await remoteEntries()).find((e) => e.providerId === PROVIDER_ID)?.apiKey).toBe('sk-fake-a4')
    await sync(a, config(VAULT))
    expect(await localKey(a)).toBe('sk-fake-a4')
  })

  it('decides by the sync baseline and never by entry timestamps', async () => {
    const { b } = await seededPair('sk-fake-t1')

    // Same key with a far-future timestamp is not a change.
    await writeRemoteEntries([{ providerId: PROVIDER_ID, origin: ORIGIN, apiKey: 'sk-fake-t1', updated: 9e15 }])
    await sync(b, config(VAULT))
    let status = await getKeySyncStatus(b.platform)
    expect(status.state).toBe('ok')
    expect(status.importedCount).toBe(0)

    // A changed remote key with an old timestamp is still a one-sided change and is imported.
    await writeRemoteEntries([{ providerId: PROVIDER_ID, origin: ORIGIN, apiKey: 'sk-fake-t2', updated: 1 }])
    await sync(b, config(VAULT))
    status = await getKeySyncStatus(b.platform)
    expect(status.importedCount).toBe(1)
    expect(await localKey(b)).toBe('sk-fake-t2')

    // A local rotation is uploaded even when the remote entry carries a far-future timestamp.
    await writeRemoteEntries([{ providerId: PROVIDER_ID, origin: ORIGIN, apiKey: 'sk-fake-t2', updated: 9e15 }])
    await sync(b, config(VAULT))
    await b.engine.setKey(PROVIDER_ID, 'sk-fake-t3')
    await sync(b, config(VAULT))
    expect((await remoteEntries()).find((e) => e.providerId === PROVIDER_ID)?.apiKey).toBe('sk-fake-t3')
  })

  it('does not carry a sync baseline across WebDAV targets', async () => {
    const { a, b } = await seededPair('sk-fake-s1')
    const first = space
    spaceSeq += 1
    const second = `keys-${spaceSeq}`

    // Another WebDAV directory holds a different key for the same provider and origin.
    await writeRemoteEntries([{ providerId: PROVIDER_ID, origin: ORIGIN, apiKey: 'sk-fake-other', updated: 1 }], second)
    const secondFile = remoteFile(second)
    await sync(a, config(VAULT, second))
    const status = await getKeySyncStatus(a.platform)
    expect(status.state).toBe('conflict')
    expect(await localKey(a)).toBe('sk-fake-s1')
    expect(remoteFile(second)).toEqual(secondFile)

    // A different user name on the same directory is a different target as well.
    const firstSecretsUrl = resolveDavConfig(config(VAULT, first)).secretsUrl
    expect(await computeKeyScope(firstSecretsUrl, DAV_USER)).not.toBe(await computeKeyScope(firstSecretsUrl, `${DAV_USER}-2`))
    expect(await computeKeyScope(firstSecretsUrl, DAV_USER)).not.toBe(
      await computeKeyScope(resolveDavConfig(config(VAULT, second)).secretsUrl, DAV_USER),
    )

    // Back on the first target the baseline still applies: a remote rotation by B is imported.
    await b.engine.setKey(PROVIDER_ID, 'sk-fake-s2')
    await sync(b, config(VAULT, first))
    await sync(a, config(VAULT, first))
    expect(await localKey(a)).toBe('sk-fake-s2')
    expect((await getKeySyncStatus(a.platform)).state).toBe('ok')
  })

  it('does not overwrite a local key changed while the remote request is in flight', async () => {
    const { a, b } = await seededPair('sk-fake-r1')
    await b.engine.setKey(PROVIDER_ID, 'sk-fake-r2')
    await sync(b, config(VAULT))

    // While A waits for the secrets file, the user saves a new key on A under the key lock.
    dav.hook = async (method, path) => {
      if (method === 'GET' && path === secretsPath()) {
        dav.hook = null
        await withKeyAccess(a.platform, () => a.platform.setSecret(`api:${PROVIDER_ID}`, 'sk-fake-r3'))
      }
      return null
    }
    await sync(a, config(VAULT))
    expect(await localKey(a)).toBe('sk-fake-r3')
    expect((await getKeySyncStatus(a.platform)).importedCount).toBe(0)

    // Both sides changed relative to the baseline, so the next sync is a conflict that keeps both.
    const cloud = remoteFile()
    await sync(a, config(VAULT))
    expect((await getKeySyncStatus(a.platform)).state).toBe('conflict')
    expect(await localKey(a)).toBe('sk-fake-r3')
    expect(remoteFile()).toEqual(cloud)
  })

  it('never binds the old key to a new origin when writing an imported key fails, and recovers later', async () => {
    const { a, b: base } = await seededPair('sk-fake-old-origin')
    let failNextSecretWrite = false
    const flaky: Platform = {
      ...base.platform,
      async setSecret(name, value) {
        if (failNextSecretWrite) {
          failNextSecretWrite = false
          throw new Error('模拟的安全存储写入失败')
        }
        return base.platform.setSecret(name, value)
      },
    }
    const b: Device = { platform: flaky, engine: base.engine }

    // A moves the provider to a new origin and enters the key issued for it.
    const newOrigin = 'https://api2.keys.example.test'
    a.engine.saveProvider(providerRow(`${newOrigin}/v1`))
    await a.engine.setKey(PROVIDER_ID, 'sk-fake-new-origin')
    await sync(a, config(VAULT))

    failNextSecretWrite = true
    const merged = await sync(b, config(VAULT))
    expect(merged.providers.find((p) => p.id === PROVIDER_ID)?.baseUrl).toBe(`${newOrigin}/v1`)
    expect((await getKeySyncStatus(b.platform)).state).toBe('error')
    expect(await b.platform.getSecret(`api:${PROVIDER_ID}`)).toBe('sk-fake-old-origin')
    expect(await b.platform.get(`origin:${PROVIDER_ID}`)).not.toBe(newOrigin)
    expect(await b.engine.hasKey(PROVIDER_ID)).toBe(false)

    await sync(b, config(VAULT))
    expect((await getKeySyncStatus(b.platform)).state).toBe('ok')
    expect(await b.platform.getSecret(`api:${PROVIDER_ID}`)).toBe('sk-fake-new-origin')
    expect(await b.platform.get(`origin:${PROVIDER_ID}`)).toBe(newOrigin)
    expect(await b.engine.hasKey(PROVIDER_ID)).toBe(true)
  })

  it('returns the merged plaintext library and keeps the ciphertext on HTTP errors and exhausted 412 retries', async () => {
    const { a, b } = await seededPair('sk-fake-e1')
    const cloud = remoteFile()!
    await b.engine.setKey(PROVIDER_ID, 'sk-fake-e2')

    for (const forced of [500, 412]) {
      const extraName = `设备 A 新增服务 ${forced}`
      a.engine.saveProvider({ ...providerRow(`https://extra${forced}.example.test/v1`), id: `p_extra_${forced}`, name: extraName })
      await sync(a, config(VAULT))

      dav.hook = (method, path) => {
        if (path !== secretsPath()) return null
        if (forced === 500 && method === 'GET') return 500
        if (forced === 412 && method === 'PUT') return 412
        return null
      }
      const merged = await sync(b, config(VAULT))
      dav.hook = null
      expect(merged.providers.some((p) => p.name === extraName)).toBe(true)
      expect(b.engine.getSnapshot().providers.some((p) => p.name === extraName)).toBe(true)
      const status = await getKeySyncStatus(b.platform)
      expect(status.state).toBe('error')
      expect(await b.platform.get(KEY_SYNC_STATUS_KEY)).not.toContain(DAV_PASS)
      expect(remoteFile()).toEqual(cloud)
      expect(await localKey(b)).toBe('sk-fake-e2')
    }
    expect(dav.log.filter((r) => r.path === secretsPath() && r.method === 'PUT' && r.status === 412).length).toBe(4)

    // Once the server recovers, the pending rotation uploads normally.
    await sync(b, config(VAULT))
    expect((await getKeySyncStatus(b.platform)).state).toBe('ok')
    expect((await remoteEntries()).find((e) => e.providerId === PROVIDER_ID)?.apiKey).toBe('sk-fake-e2')
  })

  for (const outcome of ['import', 'wrong_passphrase', 'skipped'] as const) {
    it(`writes no key, baseline or status once the run's target is no longer current (${outcome})`, async () => {
      const { a, b } = await seededPair('sk-fake-current-1')
      await a.engine.setKey(PROVIDER_ID, 'sk-fake-current-2')
      await sync(a, config(VAULT))
      const cloud = remoteFile()!
      const before = {
        key: await localKey(b),
        meta: await b.platform.get('sync:keyMeta'),
        status: await b.platform.get(KEY_SYNC_STATUS_KEY),
      }
      // The target changes while the secrets file is being read; without a passphrase there is no read.
      let current = outcome !== 'skipped'
      dav.hook = (method, path) => {
        if (method === 'GET' && path === secretsPath()) current = false
        return null
      }
      const passphrase = outcome === 'import' ? VAULT : outcome === 'wrong_passphrase' ? 'FAKE-WRONG-PASSPHRASE' : undefined
      const merged = await syncDav(b.platform, config(passphrase), pickLibrary(b.engine.getSnapshot()), { current: () => current })
      expect(merged.providers.some((p) => p.id === PROVIDER_ID)).toBe(true)
      expect({
        key: await localKey(b),
        meta: await b.platform.get('sync:keyMeta'),
        status: await b.platform.get(KEY_SYNC_STATUS_KEY),
      }).toEqual(before)
      expect(remoteFile()).toEqual(cloud)
    })
  }

  it('keeps remote entries outside the address whitelist untouched instead of treating the file as corrupted', async () => {
    const { a } = await seededPair('sk-fake-w1')
    const stray: SecretEntry = { providerId: 'p_stray', origin: 'http://127.0.0.2:9', apiKey: 'sk-fake-stray', updated: 1 }
    await writeRemoteEntries([...(await remoteEntries()), stray])
    await a.engine.setKey(PROVIDER_ID, 'sk-fake-w2')
    await sync(a, config(VAULT))
    expect((await getKeySyncStatus(a.platform)).state).toBe('ok')
    const entries = await remoteEntries()
    expect(entries).toContainEqual(stray)
    expect(entries.find((e) => e.providerId === PROVIDER_ID)?.apiKey).toBe('sk-fake-w2')
  })
})
