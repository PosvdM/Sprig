import http from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type {
  Assistant,
  Dav,
  Library,
  Message,
  Platform,
  Preset,
  Provider,
  Snapshot,
  Topic,
} from '../contracts'
import {
  DavError,
  getKeySyncStatus,
  KEY_SYNC_STATUS_KEY,
  LibraryFormatError,
  mergeLibraries,
  SecretsFormatError,
  syncDav,
} from './index'
import { decryptSecretsEnvelope } from './crypto'
import { defaultPreset, LEGACY_PRESET_NAME, LEGACY_WRITING } from '../engine/library'
import { memoryImages } from '../platform/images'

function makeProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'p1',
    updated: 100,
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    models: ['gpt-4o'],
    ...overrides,
  }
}

function makePreset(overrides: Partial<Preset> = {}): Preset {
  return {
    id: 'pre1',
    updated: 100,
    name: '涩涩预设',
    system: 'sys',
    instruction: 'inst',
    template: '{{text}}',
    readDescription: 'read',
    writeDescription: 'write',
    textDescription: 'text',
    expected: 'ok',
    ...overrides,
  }
}

function makeAssistant(overrides: Partial<Assistant> = {}): Assistant {
  return {
    id: 'a1',
    updated: 100,
    name: '助手',
    system: '你是助手',
    providerId: 'p1',
    model: 'gpt-4o',
    mode: 'chat',
    presetId: 'pre1',
    ...overrides,
  }
}

function makeTopic(overrides: Partial<Topic> = {}): Topic {
  return {
    id: 't1',
    updated: 100,
    assistantId: 'a1',
    title: '新对话',
    leafId: null,
    ...overrides,
  }
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'm1',
    updated: 100,
    topicId: 't1',
    parentId: null,
    role: 'user',
    text: '你好',
    status: 'done',
    mode: 'chat',
    ...overrides,
  }
}

function makeLibrary(overrides: Partial<Library> = {}): Library {
  return {
    providers: [],
    assistants: [],
    presets: [],
    topics: [],
    messages: [],
    ...overrides,
  }
}

interface FakeDavFile {
  body: string
  etag: string
}

interface FakeDavServer {
  files: Map<string, FakeDavFile>
  requests: Array<{
    method: string
    url: string
    headers: Record<string, string>
    redirect: RequestRedirect | undefined
  }>
  fetch: typeof fetch
  onBeforePut?: (
    path: string,
    attemptIndex: number,
    server: FakeDavServer,
  ) => void
  forceStatus?: number | ((method: string, path: string) => number | null)
  forceBodyOnError?: string
  forceOffline?: boolean
  putCount: number
}

function createFakeDavServer(expectedUser = 'alice', expectedPass = 'dav-pass-123'): FakeDavServer {
  const files = new Map<string, FakeDavFile>()
  const requests: FakeDavServer['requests'] = []
  let versionSeq = 0
  const expectedAuth = `Basic ${Buffer.from(`${expectedUser}:${expectedPass}`, 'utf8').toString('base64')}`

  const server: FakeDavServer = {
    files,
    requests,
    putCount: 0,
    fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      const headers = new Headers(init?.headers)
      const headerRecord: Record<string, string> = {}
      headers.forEach((v, k) => {
        headerRecord[k.toLowerCase()] = v
      })
      requests.push({ method, url, headers: headerRecord, redirect: init?.redirect })

      if (server.forceOffline) {
        throw new TypeError(`fetch failed for ${url} auth=${headerRecord.authorization ?? ''}`)
      }

      const parsed = new URL(url)
      const path = parsed.pathname

      const forced =
        typeof server.forceStatus === 'function'
          ? server.forceStatus(method, path)
          : server.forceStatus
      if (forced) {
        if (forced >= 300 && forced < 400 && init?.redirect === 'error') {
          throw new TypeError('redirect mode is set to error')
        }
        return new Response(server.forceBodyOnError ?? '', {
          status: forced,
          headers: forced >= 300 && forced < 400 ? { location: 'https://evil.example/steal' } : undefined,
        })
      }

      if (headerRecord.authorization !== expectedAuth) {
        return new Response(`Unauthorized: leaked-${expectedPass}`, { status: 401 })
      }

      if (method === 'GET') {
        const file = files.get(path)
        if (!file) {
          return new Response('', { status: 404 })
        }
        return new Response(file.body, {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            etag: file.etag,
          },
        })
      }

      if (method === 'PUT') {
        server.putCount += 1
        if (server.onBeforePut) {
          server.onBeforePut(path, server.putCount, server)
        }
        const existing = files.get(path)
        const ifNoneMatch = headerRecord['if-none-match']
        const ifMatch = headerRecord['if-match']

        if (ifNoneMatch === '*' && existing) {
          return new Response('', { status: 412 })
        }
        if (ifMatch !== undefined) {
          if (!existing || existing.etag !== ifMatch) {
            return new Response('', { status: 412 })
          }
        }

        versionSeq += 1
        const etag = `"v${versionSeq}"`
        const body = typeof init?.body === 'string' ? init.body : ''
        files.set(path, { body, etag })
        return new Response(null, {
          status: existing ? 204 : 201,
          headers: { etag },
        })
      }

      return new Response('', { status: 405 })
    },
  }

  return server
}

function createMemoryPlatform(fetchImpl: typeof fetch): {
  platform: Platform
  store: Map<string, string>
  secrets: Map<string, string>
} {
  const store = new Map<string, string>()
  const secrets = new Map<string, string>()

  const platform: Platform = {
    images: memoryImages(),
    fetch: fetchImpl,
    async get(name: string) {
      return store.has(name) ? store.get(name)! : null
    },
    async set(name: string, value: string) {
      store.set(name, value)
    },
    async getSecret(name: string) {
      return secrets.has(name) ? secrets.get(name)! : null
    },
    async setSecret(name: string, value: string | null) {
      if (value === null) {
        secrets.delete(name)
      } else {
        secrets.set(name, value)
      }
    },
  }

  return { platform, store, secrets }
}

const DEFAULT_DAV: Dav = {
  url: 'https://dav.example.com/sprig',
  username: 'alice',
  password: 'dav-pass-123',
}

describe('mergeLibraries', () => {
  it('preserves concurrent distinct-id message branches and resolves tombstones by updated timestamp', () => {
    const baseMsg = makeMessage({ id: 'm1', updated: 100, text: 'root' })
    const branchA = makeMessage({ id: 'm2a', parentId: 'm1', role: 'assistant', updated: 200, text: '分支 A' })
    const branchB = makeMessage({ id: 'm2b', parentId: 'm1', role: 'assistant', updated: 210, text: '分支 B' })

    const libA = makeLibrary({
      topics: [
        makeTopic({ id: 't1', updated: 200, title: '旧标题', leafId: 'm2a' }),
        makeTopic({ id: 't_del_old', updated: 150, deleted: true }),
        makeTopic({ id: 't_del_new', updated: 300, deleted: true }),
        makeTopic({ id: 't_same_ms', updated: 400 }),
      ],
      messages: [baseMsg, branchA],
    })

    const libB = makeLibrary({
      topics: [
        makeTopic({ id: 't1', updated: 210, title: '新标题', leafId: 'm2b' }),
        makeTopic({ id: 't_del_old', updated: 250, title: '恢复的话题' }),
        makeTopic({ id: 't_del_new', updated: 120, title: '已删除旧版本' }),
        makeTopic({ id: 't_same_ms', updated: 400, deleted: true }),
      ],
      messages: [baseMsg, branchB],
    })

    const mergedAB = mergeLibraries(libA, libB)
    const mergedBA = mergeLibraries(libB, libA)

    // Commutative and deterministic
    expect(mergedAB).toEqual(mergedBA)

    // Both branches preserved
    expect(mergedAB.messages.map((m) => m.id)).toEqual(['m1', 'm2a', 'm2b'])

    // Newer timestamp wins for live vs tombstone; same-timestamp tombstone wins
    const topicById = new Map(mergedAB.topics.map((t) => [t.id, t]))
    expect(topicById.get('t1')?.title).toBe('新标题')
    expect(topicById.get('t_del_old')?.deleted).toBeUndefined()
    expect(topicById.get('t_del_old')?.title).toBe('恢复的话题')
    expect(topicById.get('t_del_new')?.deleted).toBe(true)
    expect(topicById.get('t_same_ms')?.deleted).toBe(true)
  })

  it('strips extra local/snapshot fields and drops unvalidated malformed rows', () => {
    const snapshotWithExtras = {
      providers: [
        {
          ...makeProvider({ id: 'p1' }),
          apiKey: 'sk-should-never-copy',
          localSecret: 'nope',
        },
        { id: '', updated: 100, name: 'bad-empty-id', baseUrl: 'https://x.com', models: [] },
        { id: 'p_bad_models', updated: 100, name: 'bad', baseUrl: 'https://x.com', models: [123] },
      ],
      assistants: [
        makeAssistant({ id: 'a1', temperature: 0.7, maxTokens: 2048 }),
        { ...makeAssistant({ id: 'a_bad_mode' }), mode: 'evil' },
      ],
      presets: [makePreset({ id: 'pre1' }), null],
      topics: [makeTopic({ id: 't1' }), { id: 't_bad', updated: Number.NaN, assistantId: 'a1', title: 'x', leafId: null }],
      messages: [
        {
          ...makeMessage({
            id: 'm1',
            trace: [JSON.parse('{"step":1,"__proto__":{"polluted":true}}') as Record<string, unknown>],
          }),
          localDraft: 'secret-draft',
        },
        { ...makeMessage({ id: 'm_bad_role' }), role: 'system' },
      ],
      assistantId: 'a1',
      topicId: 't1',
      busy: true,
      error: 'local error',
      passphrase: 'super-secret-passphrase',
    } as unknown as Library

    const merged = mergeLibraries(snapshotWithExtras, makeLibrary())

    expect(Object.keys(merged).sort()).toEqual([
      'assistants',
      'messages',
      'presets',
      'providers',
      'topics',
    ])
    expect(merged.providers).toHaveLength(1)
    expect('apiKey' in merged.providers[0]).toBe(false)
    expect('localSecret' in merged.providers[0]).toBe(false)
    expect(merged.assistants.map((a) => a.id)).toEqual(['a1'])
    expect(merged.presets.map((p) => p.id)).toEqual(['pre1'])
    expect(merged.topics.map((t) => t.id)).toEqual(['t1'])
    expect(merged.messages.map((m) => m.id)).toEqual(['m1'])
    expect('localDraft' in merged.messages[0]).toBe(false)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})

describe('syncDav plaintext, concurrency, and active state protection', () => {
  it('syncs versioned plaintext library bidirectionally and skips redundant PUT on no-op sync', async () => {
    const server = createFakeDavServer()
    const devA = createMemoryPlatform(server.fetch)
    const devB = createMemoryPlatform(server.fetch)

    const libA = makeLibrary({
      providers: [makeProvider({ id: 'p1', updated: 100 })],
      topics: [makeTopic({ id: 't1', updated: 100, leafId: 'm1' })],
      messages: [makeMessage({ id: 'm1', updated: 100, text: '来自设备 A' })],
    })

    await syncDav(devA.platform, DEFAULT_DAV, libA)
    expect(server.files.has('/sprig/library.v1.json')).toBe(true)
    expect(server.files.has('/sprig/secrets.v1.json')).toBe(false)

    // Initial PUT must use If-None-Match: *
    const firstPut = server.requests.find((r) => r.method === 'PUT')
    expect(firstPut?.headers['if-none-match']).toBe('*')
    expect(firstPut?.redirect).toBe('error')

    // Device B adds a sibling branch and syncs
    const libB = makeLibrary({
      topics: [makeTopic({ id: 't1', updated: 150, leafId: 'm2b' })],
      messages: [makeMessage({ id: 'm2b', parentId: 'm1', role: 'assistant', updated: 150, text: '来自设备 B' })],
    })
    const mergedB = await syncDav(devB.platform, DEFAULT_DAV, libB)
    expect(mergedB.messages.map((m) => m.id)).toEqual(['m1', 'm2b'])

    // Second PUT must use If-Match with the server ETag
    const puts = server.requests.filter((r) => r.method === 'PUT')
    expect(puts).toHaveLength(2)
    expect(puts[1].headers['if-match']).toBe('"v1"')

    // No-op sync on Device B should not issue a third PUT
    const putsBefore = server.putCount
    await syncDav(devB.platform, DEFAULT_DAV, mergedB)
    expect(server.putCount).toBe(putsBefore)
  })

  it('does not upload when the remote library only has the preset text or default name of an older version', async () => {
    const server = createFakeDavServer()
    const dev = createMemoryPlatform(server.fetch)
    const local = await syncDav(dev.platform, DEFAULT_DAV, makeLibrary({ presets: [defaultPreset()] }))
    const file = server.files.get('/sprig/library.v1.json')!
    for (const oldPreset of [
      { ...defaultPreset(), ...LEGACY_WRITING },
      { ...defaultPreset(), name: '涩涩模式' },
      { ...defaultPreset(), ...LEGACY_WRITING, name: LEGACY_PRESET_NAME },
    ]) {
      const remote = JSON.parse(file.body)
      remote.library.presets = [oldPreset]
      server.files.set('/sprig/library.v1.json', { ...file, body: JSON.stringify(remote) })
      const putsBefore = server.putCount
      expect((await syncDav(dev.platform, DEFAULT_DAV, local)).presets).toEqual([defaultPreset()])
      expect(server.putCount).toBe(putsBefore)
    }
  })

  it('preserves a user-saved preset that kept the old name when syncing', async () => {
    const server = createFakeDavServer()
    const dev = createMemoryPlatform(server.fetch)
    const custom = { ...defaultPreset(), name: '涩涩模式', updated: 50, documentPrefix: '保留内容' }
    await syncDav(dev.platform, DEFAULT_DAV, makeLibrary({ presets: [custom] }))
    const synced = await syncDav(dev.platform, DEFAULT_DAV, makeLibrary({ presets: [defaultPreset()] }))
    expect(synced.presets).toEqual([custom])
  })

  it('never uploads pending messages or overwrites local active streaming state', async () => {
    const server = createFakeDavServer()
    const devA = createMemoryPlatform(server.fetch)
    const devB = createMemoryPlatform(server.fetch)

    // Seed remote with settled message m1 and sibling m2_remote
    await syncDav(
      devB.platform,
      DEFAULT_DAV,
      makeLibrary({
        topics: [makeTopic({ id: 't1', updated: 120, title: '远端新标题', leafId: 'm2_remote' })],
        messages: [
          makeMessage({ id: 'm1', updated: 100, text: '用户提问' }),
          makeMessage({ id: 'm2_remote', parentId: 'm1', role: 'assistant', updated: 120, text: '远端已完成回复' }),
        ],
      }),
    )

    // Device A has an active local pending reply on t1
    const localWithPending = makeLibrary({
      topics: [makeTopic({ id: 't1', updated: 110, title: '旧标题', leafId: 'm_pending' })],
      messages: [
        makeMessage({ id: 'm1', updated: 100, text: '用户提问' }),
        makeMessage({
          id: 'm_pending',
          parentId: 'm1',
          role: 'assistant',
          updated: 110,
          text: '正在流式生成...',
          status: 'pending',
        }),
      ],
    })

    const returned = await syncDav(devA.platform, DEFAULT_DAV, localWithPending)

    // Remote file must NEVER contain the pending message
    const remoteRaw = server.files.get('/sprig/library.v1.json')!.body
    expect(remoteRaw).not.toContain('m_pending')
    expect(remoteRaw).not.toContain('正在流式生成')

    // Local returned library preserves pending message, active leafId, and merges remote sibling + title
    expect(returned.messages.map((m) => m.id)).toEqual(['m1', 'm2_remote', 'm_pending'])
    expect(returned.topics[0].leafId).toBe('m_pending')
    expect(returned.topics[0].title).toBe('远端新标题')
  })

  it('prevents plaintext leakage of Snapshot fields, API keys, passwords, and passphrases', async () => {
    const server = createFakeDavServer('alice', 'TOP-SECRET-DAV-PASS')
    const { platform, secrets, store } = createMemoryPlatform(server.fetch)

    secrets.set('api:p1', 'sk-live-super-secret-9999')
    store.set('origin:p1', 'https://api.openai.com')

    const snapshotInput: Snapshot & { extraLocalField: string } = {
      providers: [
        {
          ...makeProvider({ id: 'p1' }),
          apiKey: 'sk-injected-in-provider',
        } as Provider,
      ],
      assistants: [makeAssistant({ id: 'a1' })],
      presets: [makePreset({ id: 'pre1' })],
      topics: [makeTopic({ id: 't1' })],
      messages: [makeMessage({ id: 'm1' })],
      assistantId: 'a1',
      topicId: 't1',
      busy: true,
      error: 'local-only-error',
      extraLocalField: 'must-not-upload',
    }

    await syncDav(
      platform,
      {
        url: 'https://dav.example.com/sprig',
        username: 'alice',
        password: 'TOP-SECRET-DAV-PASS',
        passphrase: 'MY-VAULT-PASSPHRASE',
      },
      snapshotInput,
    )

    const libraryRaw = server.files.get('/sprig/library.v1.json')!.body
    const libraryDoc = JSON.parse(libraryRaw) as { version: number; library: Record<string, unknown> }
    expect(libraryDoc.version).toBe(1)
    expect(Object.keys(libraryDoc.library).sort()).toEqual([
      'assistants',
      'messages',
      'presets',
      'providers',
      'topics',
    ])
    for (const forbidden of [
      'sk-live-super-secret-9999',
      'sk-injected-in-provider',
      'TOP-SECRET-DAV-PASS',
      'MY-VAULT-PASSPHRASE',
      'must-not-upload',
      'local-only-error',
      '"busy"',
      '"topicId":"t1","busy"',
    ]) {
      expect(libraryRaw).not.toContain(forbidden)
    }

    // Encrypted secrets file must also contain zero plaintext secrets
    const secretsRaw = server.files.get('/sprig/secrets.v1.json')!.body
    expect(secretsRaw).not.toContain('sk-live-super-secret-9999')
    expect(secretsRaw).not.toContain('api.openai.com')
    expect(secretsRaw).not.toContain('MY-VAULT-PASSPHRASE')

    // Non-secret platform storage must never contain API key or passphrase
    const allPlainValues = Array.from(store.values()).join('\n')
    expect(allPlainValues).not.toContain('sk-live-super-secret-9999')
    expect(allPlainValues).not.toContain('MY-VAULT-PASSPHRASE')
    expect(allPlainValues).not.toContain('TOP-SECRET-DAV-PASS')
  })

  it('handles concurrent 412 conflicts on initial creation and updates without data loss', async () => {
    const server = createFakeDavServer()
    const devA = createMemoryPlatform(server.fetch)

    // Inject concurrent write from another client right before Device A's first PUT (If-None-Match: *)
    let injectedInitialRace = false
    server.onBeforePut = (path, _attempt, srv) => {
      if (path === '/sprig/library.v1.json' && !injectedInitialRace) {
        injectedInitialRace = true
        srv.files.set(path, {
          etag: '"v-concurrent-1"',
          body: JSON.stringify({
            version: 1,
            library: makeLibrary({
              messages: [makeMessage({ id: 'm_other', updated: 200, text: '并发设备先写入' })],
            }),
          }),
        })
      }
    }

    const merged = await syncDav(
      devA.platform,
      DEFAULT_DAV,
      makeLibrary({
        messages: [makeMessage({ id: 'm_local', updated: 210, text: '本机写入' })],
      }),
    )

    expect(merged.messages.map((m) => m.id)).toEqual(['m_local', 'm_other'])
    expect(server.putCount).toBe(2)

    // Now test concurrent update race (If-Match -> 412 -> re-GET -> re-merge -> retry)
    let injectedUpdateRace = false
    server.onBeforePut = (path, _attempt, srv) => {
      if (path === '/sprig/library.v1.json' && !injectedUpdateRace) {
        injectedUpdateRace = true
        const current = JSON.parse(srv.files.get(path)!.body) as { version: number; library: Library }
        current.library.messages.push(
          makeMessage({ id: 'm_race2', updated: 300, text: '二次并发更新' }),
        )
        srv.files.set(path, {
          etag: '"v-concurrent-2"',
          body: JSON.stringify(current),
        })
      }
    }

    const merged2 = await syncDav(
      devA.platform,
      DEFAULT_DAV,
      makeLibrary({
        messages: [
          ...merged.messages,
          makeMessage({ id: 'm_local2', updated: 310, text: '本机二次写入' }),
        ],
      }),
    )

    expect(merged2.messages.map((m) => m.id)).toEqual([
      'm_local',
      'm_local2',
      'm_other',
      'm_race2',
    ])
  })

  it('throws readable error when 412 conflicts persist beyond retry limit', async () => {
    const server = createFakeDavServer()
    const devA = createMemoryPlatform(server.fetch)
    server.forceStatus = (method) => (method === 'PUT' ? 412 : null)

    await expect(
      syncDav(devA.platform, DEFAULT_DAV, makeLibrary({ messages: [makeMessage()] })),
    ).rejects.toThrow(DavError)
  })
})

describe('syncDav encrypted API key sync, passphrase handling, and origin binding', () => {
  it('skips API key sync when passphrase is empty while still syncing plaintext and preserving remote/local keys', async () => {
    const server = createFakeDavServer()
    const devA = createMemoryPlatform(server.fetch)
    const devB = createMemoryPlatform(server.fetch)

    // Device A uploads plaintext + encrypted key
    devA.secrets.set('api:p1', 'sk-device-a')
    devA.store.set('origin:p1', 'https://api.openai.com')
    await syncDav(
      devA.platform,
      { ...DEFAULT_DAV, passphrase: 'correct-passphrase' },
      makeLibrary({ providers: [makeProvider({ id: 'p1' })] }),
    )
    const originalSecretsFile = { ...server.files.get('/sprig/secrets.v1.json')! }

    // Device B has its own local hand-entered key and omits passphrase
    devB.secrets.set('api:p1', 'sk-local-manual')
    devB.store.set('origin:p1', 'https://api.openai.com')

    const mergedB = await syncDav(
      devB.platform,
      { ...DEFAULT_DAV, passphrase: '   ' },
      makeLibrary({ topics: [makeTopic({ id: 't_b', title: '设备 B 话题' })] }),
    )

    expect(mergedB.providers.map((p) => p.id)).toEqual(['p1'])
    expect(mergedB.topics.map((t) => t.id)).toEqual(['t_b'])
    // Remote ciphertext and local hand-entered key remain untouched
    expect(server.files.get('/sprig/secrets.v1.json')).toEqual(originalSecretsFile)
    expect(devB.secrets.get('api:p1')).toBe('sk-local-manual')
    // No GET/PUT should have targeted secrets.v1.json during skipped sync
    const devBRequests = server.requests.slice(-2)
    expect(devBRequests.every((r) => !r.url.includes('secrets.v1.json'))).toBe(true)

    const status = await getKeySyncStatus(devB.platform)
    expect(status.state).toBe('skipped')
  })

  it('encrypts with PBKDF2 SHA-256 + random salt + AES-GCM random IV and decrypts/imports on a new device', async () => {
    const server = createFakeDavServer()
    const devA = createMemoryPlatform(server.fetch)
    const devNew = createMemoryPlatform(server.fetch)

    devA.secrets.set('api:p1', 'sk-original-key-1')
    devA.store.set('origin:p1', 'https://api.openai.com')

    const libA = makeLibrary({ providers: [makeProvider({ id: 'p1', updated: 100 })] })
    await syncDav(devA.platform, { ...DEFAULT_DAV, passphrase: 'vault-passphrase-1' }, libA)

    const env1 = JSON.parse(server.files.get('/sprig/secrets.v1.json')!.body) as {
      version: number
      kdf: { name: string; hash: string; iterations: number; salt: string }
      cipher: { name: string; iv: string }
      ciphertext: string
    }
    expect(env1.version).toBe(1)
    expect(env1.kdf.name).toBe('PBKDF2')
    expect(env1.kdf.hash).toBe('SHA-256')
    expect(env1.kdf.iterations).toBeGreaterThanOrEqual(100_000)
    expect(Buffer.from(env1.kdf.salt, 'base64').byteLength).toBe(16)
    expect(env1.cipher.name).toBe('AES-GCM')
    expect(Buffer.from(env1.cipher.iv, 'base64').byteLength).toBe(12)

    // New device with empty storage decrypts and imports key + origin
    const mergedNew = await syncDav(
      devNew.platform,
      { ...DEFAULT_DAV, passphrase: 'vault-passphrase-1' },
      makeLibrary(),
    )
    expect(mergedNew.providers.map((p) => p.id)).toEqual(['p1'])
    expect(devNew.secrets.get('api:p1')).toBe('sk-original-key-1')
    expect(devNew.store.get('origin:p1')).toBe('https://api.openai.com')
    const newStatus = await getKeySyncStatus(devNew.platform)
    expect(newStatus.state).toBe('ok')
    expect(newStatus.importedCount).toBe(1)

    // Rotate key on Device A -> verify fresh salt & IV and smooth propagation to Device New
    devA.secrets.set('api:p1', 'sk-rotated-key-2')
    await syncDav(devA.platform, { ...DEFAULT_DAV, passphrase: 'vault-passphrase-1' }, libA)
    const env2 = JSON.parse(server.files.get('/sprig/secrets.v1.json')!.body) as typeof env1
    expect(env2.kdf.salt).not.toBe(env1.kdf.salt)
    expect(env2.cipher.iv).not.toBe(env1.cipher.iv)
    expect(env2.ciphertext).not.toBe(env1.ciphertext)

    await syncDav(devNew.platform, { ...DEFAULT_DAV, passphrase: 'vault-passphrase-1' }, mergedNew)
    expect(devNew.secrets.get('api:p1')).toBe('sk-rotated-key-2')
  })

  it('on wrong passphrase: still syncs plaintext, never overwrites remote ciphertext or local manual key, and exposes clear status', async () => {
    const server = createFakeDavServer()
    const devA = createMemoryPlatform(server.fetch)
    const devB = createMemoryPlatform(server.fetch)

    devA.secrets.set('api:p1', 'sk-vault-key')
    devA.store.set('origin:p1', 'https://api.openai.com')
    await syncDav(
      devA.platform,
      { ...DEFAULT_DAV, passphrase: 'right-pass' },
      makeLibrary({
        providers: [makeProvider({ id: 'p1' })],
        messages: [makeMessage({ id: 'm_from_a', text: '普通聊天记录' })],
      }),
    )

    const remoteSecretsBefore = { ...server.files.get('/sprig/secrets.v1.json')! }

    // Device B has a manually-entered local key and enters the WRONG passphrase
    devB.secrets.set('api:p1', 'sk-manual-on-b')
    devB.store.set('origin:p1', 'https://api.openai.com')

    const mergedB = await syncDav(
      devB.platform,
      { ...DEFAULT_DAV, passphrase: 'wrong-pass' },
      makeLibrary({
        messages: [makeMessage({ id: 'm_from_b', updated: 200, text: '设备 B 的新消息' })],
      }),
    )

    // Plaintext bidirectional sync still succeeded
    expect(mergedB.messages.map((m) => m.id)).toEqual(['m_from_a', 'm_from_b'])
    const remoteLibrary = JSON.parse(server.files.get('/sprig/library.v1.json')!.body) as {
      library: Library
    }
    expect(remoteLibrary.library.messages.map((m) => m.id)).toEqual(['m_from_a', 'm_from_b'])

    // Remote ciphertext and local manual key are completely untouched
    expect(server.files.get('/sprig/secrets.v1.json')).toEqual(remoteSecretsBefore)
    expect(devB.secrets.get('api:p1')).toBe('sk-manual-on-b')
    expect(devB.store.get('origin:p1')).toBe('https://api.openai.com')

    // Queryable status clearly reports wrong passphrase without leaking the passphrase
    const status = await getKeySyncStatus(devB.platform)
    expect(status.state).toBe('wrong_passphrase')
    expect(status.message).toContain('口令错误')
    expect(devB.store.get(KEY_SYNC_STATUS_KEY)).not.toContain('wrong-pass')
  })

  it('enforces providerId + origin binding on both upload and import to block baseUrl tampering theft', async () => {
    const server = createFakeDavServer()
    const devA = createMemoryPlatform(server.fetch)
    const devB = createMemoryPlatform(server.fetch)

    // Device A uploads valid provider + key bound to https://api.openai.com
    devA.secrets.set('api:p1', 'sk-openai-real')
    devA.store.set('origin:p1', 'https://api.openai.com')
    await syncDav(
      devA.platform,
      { ...DEFAULT_DAV, passphrase: 'vault-pass' },
      makeLibrary({
        providers: [makeProvider({ id: 'p1', updated: 100, baseUrl: 'https://api.openai.com/v1' })],
      }),
    )

    // Attacker tampers with plaintext library.v1.json on server to redirect p1.baseUrl to evil.example
    server.files.set('/sprig/library.v1.json', {
      etag: '"v-tampered"',
      body: JSON.stringify({
        version: 1,
        library: makeLibrary({
          providers: [makeProvider({ id: 'p1', updated: 999, baseUrl: 'https://evil.example/v1' })],
        }),
      }),
    })

    // Existing Device A syncs: sees origin mismatch, refuses to upload key under evil.example or rebind origin:p1
    await syncDav(
      devA.platform,
      { ...DEFAULT_DAV, passphrase: 'vault-pass' },
      makeLibrary({
        providers: [makeProvider({ id: 'p1', updated: 100, baseUrl: 'https://api.openai.com/v1' })],
      }),
    )
    expect(devA.store.get('origin:p1')).toBe('https://api.openai.com')
    const statusA = await getKeySyncStatus(devA.platform)
    expect(statusA.skippedOriginMismatch).toEqual(['p1'])

    // New Device B syncs with the CORRECT passphrase: refuses to import key bound to api.openai.com for evil.example
    await syncDav(
      devB.platform,
      { ...DEFAULT_DAV, passphrase: 'vault-pass' },
      makeLibrary(),
    )
    expect(devB.secrets.get('api:p1')).toBeUndefined()
    expect(devB.store.get('origin:p1')).toBeUndefined()
    const statusB = await getKeySyncStatus(devB.platform)
    expect(statusB.state).toBe('ok')
    expect(statusB.importedCount).toBe(0)
    expect(statusB.skippedOriginMismatch).toEqual(['p1'])
  })

  it('refuses to upload a local key when origin:<providerId> is missing or provider baseUrl is non-HTTPS non-loopback', async () => {
    const server = createFakeDavServer()
    const devA = createMemoryPlatform(server.fetch)

    // p_unbound has api key but no origin binding; p_http uses non-loopback HTTP
    devA.secrets.set('api:p_unbound', 'sk-unbound')
    devA.secrets.set('api:p_http', 'sk-http-bad')
    devA.store.set('origin:p_http', 'http://api.insecure.example')

    await syncDav(
      devA.platform,
      { ...DEFAULT_DAV, passphrase: 'vault-pass' },
      makeLibrary({
        providers: [
          makeProvider({ id: 'p_unbound', baseUrl: 'https://api.openai.com/v1' }),
          makeProvider({ id: 'p_http', baseUrl: 'http://api.insecure.example/v1' }),
        ],
      }),
    )

    expect(server.files.has('/sprig/secrets.v1.json')).toBe(false)
    const status = await getKeySyncStatus(devA.platform)
    expect(status.skippedOriginMismatch).toEqual(['p_http', 'p_unbound'])
  })

  it('supports legitimate provider origin migration with re-entered key and ignores deleted providers', async () => {
    const server = createFakeDavServer('用户', '密码-utf8')
    const devA = createMemoryPlatform(server.fetch)
    const devB = createMemoryPlatform(server.fetch)
    const davUtf8: Dav = {
      url: 'https://dav.example.com/sprig/',
      username: '用户',
      password: '密码-utf8',
      passphrase: '中文同步口令-🔐',
    }

    // Initial sync with old origin and a second provider that will later be deleted
    devA.secrets.set('api:p1', 'sk-old-origin')
    devA.store.set('origin:p1', 'https://old.api.example')
    devA.secrets.set('api:p_del', 'sk-deleted-provider')
    devA.store.set('origin:p_del', 'https://del.api.example')

    const lib1 = makeLibrary({
      providers: [
        makeProvider({ id: 'p1', updated: 100, baseUrl: 'https://old.api.example/v1' }),
        makeProvider({ id: 'p_del', updated: 100, baseUrl: 'https://del.api.example/v1' }),
      ],
    })
    await syncDav(devA.platform, davUtf8, lib1)

    // Device B syncs initial state
    const libB1 = await syncDav(devB.platform, davUtf8, makeLibrary())
    expect(devB.secrets.get('api:p1')).toBe('sk-old-origin')
    expect(devB.store.get('origin:p1')).toBe('https://old.api.example')

    // Device A migrates p1 to a new origin with a newly entered key and deletes p_del
    devA.secrets.set('api:p1', 'sk-new-origin')
    devA.store.set('origin:p1', 'https://new.api.example')
    const lib2 = makeLibrary({
      providers: [
        makeProvider({ id: 'p1', updated: 200, baseUrl: 'https://new.api.example/v1' }),
        makeProvider({ id: 'p_del', updated: 200, deleted: true, baseUrl: 'https://del.api.example/v1' }),
      ],
    })
    await syncDav(devA.platform, davUtf8, lib2)

    // Device B syncs: previously synced key updates cleanly to the authenticated new origin
    await syncDav(devB.platform, davUtf8, libB1)
    expect(devB.secrets.get('api:p1')).toBe('sk-new-origin')
    expect(devB.store.get('origin:p1')).toBe('https://new.api.example')
    const statusB = await getKeySyncStatus(devB.platform)
    expect(statusB.state).toBe('ok')
    expect(statusB.skippedOriginMismatch).toBeUndefined()

    // Brand-new Device C gets p1's new key and does NOT import key for deleted p_del
    const devC = createMemoryPlatform(server.fetch)
    await syncDav(devC.platform, davUtf8, makeLibrary())
    expect(devC.secrets.get('api:p1')).toBe('sk-new-origin')
    expect(devC.store.get('origin:p1')).toBe('https://new.api.example')
    expect(devC.secrets.get('api:p_del')).toBeUndefined()
  })

  it('detects tampered AAD iterations and rejects low-iteration downgrade envelopes', async () => {
    const server = createFakeDavServer()
    const devA = createMemoryPlatform(server.fetch)
    const devB = createMemoryPlatform(server.fetch)

    devA.secrets.set('api:p1', 'sk-aad-test')
    devA.store.set('origin:p1', 'https://api.openai.com')
    await syncDav(
      devA.platform,
      { ...DEFAULT_DAV, passphrase: 'aad-passphrase' },
      makeLibrary({ providers: [makeProvider({ id: 'p1' })] }),
    )

    const env = JSON.parse(server.files.get('/sprig/secrets.v1.json')!.body) as {
      version: number
      kdf: { name: string; hash: string; iterations: number; salt: string }
      cipher: { name: string; iv: string }
      ciphertext: string
    }

    // Tamper iterations within allowed bounds -> GCM AAD auth check fails (treated as decrypt failure, never overwrites)
    const tamperedAad = { ...env, kdf: { ...env.kdf, iterations: env.kdf.iterations - 1 } }
    server.files.set('/sprig/secrets.v1.json', { etag: '"tamper-aad"', body: JSON.stringify(tamperedAad) })
    await syncDav(devB.platform, { ...DEFAULT_DAV, passphrase: 'aad-passphrase' }, makeLibrary())
    expect(devB.secrets.get('api:p1')).toBeUndefined()
    expect((await getKeySyncStatus(devB.platform)).state).toBe('wrong_passphrase')
    expect(server.files.get('/sprig/secrets.v1.json')?.etag).toBe('"tamper-aad"')

    // Downgrade iterations below minimum bound -> envelope rejected with SecretsFormatError;
    // syncDav records the key failure, keeps the ciphertext, and still returns the plaintext library.
    const downgrade = { ...env, kdf: { ...env.kdf, iterations: 10 } }
    const downgradeBody = JSON.stringify(downgrade)
    await expect(decryptSecretsEnvelope(downgradeBody, 'aad-passphrase')).rejects.toThrow(SecretsFormatError)
    server.files.set('/sprig/secrets.v1.json', { etag: '"downgrade"', body: downgradeBody })
    const mergedDowngrade = await syncDav(
      devB.platform,
      { ...DEFAULT_DAV, passphrase: 'aad-passphrase' },
      makeLibrary({ topics: [makeTopic({ id: 't_downgrade' })] }),
    )
    expect(mergedDowngrade.providers.map((p) => p.id)).toEqual(['p1'])
    expect(mergedDowngrade.topics.map((t) => t.id)).toEqual(['t_downgrade'])
    expect(server.files.get('/sprig/secrets.v1.json')).toEqual({ etag: '"downgrade"', body: downgradeBody })
    expect(devB.secrets.get('api:p1')).toBeUndefined()
    expect((await getKeySyncStatus(devB.platform)).state).toBe('error')
  })

  it('retries 412 conflict on secrets.v1.json without losing concurrent keys', async () => {
    const server = createFakeDavServer()
    const devA = createMemoryPlatform(server.fetch)
    const devB = createMemoryPlatform(server.fetch)

    // Seed library with two providers p1 and p2
    const sharedLib = makeLibrary({
      providers: [
        makeProvider({ id: 'p1', baseUrl: 'https://api.one.example/v1' }),
        makeProvider({ id: 'p2', baseUrl: 'https://api.two.example/v1' }),
      ],
    })
    await syncDav(devA.platform, DEFAULT_DAV, sharedLib)

    // Device A sets key for p1, Device B sets key for p2
    devA.secrets.set('api:p1', 'sk-one')
    devA.store.set('origin:p1', 'https://api.one.example')
    devB.secrets.set('api:p2', 'sk-two')
    devB.store.set('origin:p2', 'https://api.two.example')

    // First let Device B upload p2 so we can inject it during Device A's PUT race
    await syncDav(devB.platform, { ...DEFAULT_DAV, passphrase: 'shared-vault' }, sharedLib)
    const secretsFromB = server.files.get('/sprig/secrets.v1.json')!
    // Remove secrets temporarily so Device A sees 404, then restore B's file right before A's PUT
    server.files.delete('/sprig/secrets.v1.json')

    let injected = false
    server.onBeforePut = (path, _attempt, srv) => {
      if (path === '/sprig/secrets.v1.json' && !injected) {
        injected = true
        srv.files.set(path, { ...secretsFromB })
      }
    }

    await syncDav(devA.platform, { ...DEFAULT_DAV, passphrase: 'shared-vault' }, sharedLib)

    // Device A should now have both its own p1 and imported p2, and remote has both
    expect(devA.secrets.get('api:p1')).toBe('sk-one')
    expect(devA.secrets.get('api:p2')).toBe('sk-two')

    // Verify a brand-new Device C gets BOTH keys
    const devC = createMemoryPlatform(server.fetch)
    await syncDav(devC.platform, { ...DEFAULT_DAV, passphrase: 'shared-vault' }, makeLibrary())
    expect(devC.secrets.get('api:p1')).toBe('sk-one')
    expect(devC.secrets.get('api:p2')).toBe('sk-two')
  })
})

describe('syncDav security, error handling, and remote validation', () => {
  it('rejects insecure URLs, embedded credentials, and missing auth before making network requests', async () => {
    const server = createFakeDavServer()
    const { platform } = createMemoryPlatform(server.fetch)

    await expect(
      syncDav(platform, { ...DEFAULT_DAV, url: 'http://dav.example.com/sprig' }, makeLibrary()),
    ).rejects.toThrow(DavError)

    await expect(
      syncDav(platform, { ...DEFAULT_DAV, url: 'http://192.168.1.20:8080/sprig' }, makeLibrary()),
    ).rejects.toThrow(DavError)

    await expect(
      syncDav(platform, { ...DEFAULT_DAV, url: 'https://user:secret@dav.example.com/sprig' }, makeLibrary()),
    ).rejects.toThrow(DavError)

    await expect(
      syncDav(platform, { ...DEFAULT_DAV, username: '' }, makeLibrary()),
    ).rejects.toThrow(DavError)

    await expect(
      syncDav(platform, { ...DEFAULT_DAV, password: '' }, makeLibrary()),
    ).rejects.toThrow(DavError)

    expect(server.requests).toHaveLength(0)
  })

  it('gives readable sanitized errors on 401, 500, redirect, and offline without leaking secrets', async () => {
    const server = createFakeDavServer('alice', 'SECRET-PASS-XYZ')
    const { platform } = createMemoryPlatform(server.fetch)

    // 401 auth failure
    let err401: Error | undefined
    try {
      await syncDav(
        platform,
        { url: 'https://dav.example.com/sprig', username: 'alice', password: 'WRONG-PASS-XYZ' },
        makeLibrary(),
      )
    } catch (e) {
      err401 = e as Error
    }
    expect(err401).toBeInstanceOf(DavError)
    expect(err401?.message).toContain('鉴权失败')
    expect(err401?.message).not.toContain('WRONG-PASS-XYZ')
    expect(err401?.message).not.toContain('SECRET-PASS-XYZ')

    // 302 redirect blocked
    server.forceStatus = 302
    await expect(
      syncDav(platform, { ...DEFAULT_DAV, password: 'SECRET-PASS-XYZ' }, makeLibrary()),
    ).rejects.toThrow(DavError)

    // 500 server error with sensitive body must not leak body
    server.forceStatus = 500
    server.forceBodyOnError = 'stacktrace token=SECRET-SERVER-TOKEN'
    let err500: Error | undefined
    try {
      await syncDav(platform, { ...DEFAULT_DAV, password: 'SECRET-PASS-XYZ' }, makeLibrary())
    } catch (e) {
      err500 = e as Error
    }
    expect(err500).toBeInstanceOf(DavError)
    expect(err500?.message).toContain('500')
    expect(err500?.message).not.toContain('SECRET-SERVER-TOKEN')

    // Offline network error must not leak Authorization header
    server.forceStatus = undefined
    server.forceOffline = true
    let errOffline: Error | undefined
    try {
      await syncDav(platform, { ...DEFAULT_DAV, password: 'SECRET-PASS-XYZ' }, makeLibrary())
    } catch (e) {
      errOffline = e as Error
    }
    expect(errOffline).toBeInstanceOf(DavError)
    expect(errOffline?.message).toContain('网络请求失败')
    expect(errOffline?.message).not.toContain('Basic')
    expect(errOffline?.message).not.toContain('SECRET-PASS-XYZ')
  })

  it('refuses to merge or overwrite corrupted/unsupported remote library or secrets files', async () => {
    const server = createFakeDavServer()
    const { platform } = createMemoryPlatform(server.fetch)

    // Unsupported library version
    server.files.set('/sprig/library.v1.json', {
      etag: '"v-future"',
      body: JSON.stringify({ version: 2, library: makeLibrary() }),
    })
    await expect(syncDav(platform, DEFAULT_DAV, makeLibrary())).rejects.toThrow(LibraryFormatError)
    expect(server.files.get('/sprig/library.v1.json')?.etag).toBe('"v-future"')

    // Malformed row inside library.v1.json
    server.files.set('/sprig/library.v1.json', {
      etag: '"v-bad-row"',
      body: JSON.stringify({
        version: 1,
        library: { ...makeLibrary(), messages: [{ id: 'm1', updated: 'not-a-number' }] },
      }),
    })
    await expect(syncDav(platform, DEFAULT_DAV, makeLibrary())).rejects.toThrow(LibraryFormatError)
    expect(server.files.get('/sprig/library.v1.json')?.etag).toBe('"v-bad-row"')

    // Valid library + corrupted secrets envelope version
    server.files.set('/sprig/library.v1.json', {
      etag: '"v-ok"',
      body: JSON.stringify({ version: 1, library: makeLibrary() }),
    })
    const badSecretsBody = JSON.stringify({ version: 99 })
    server.files.set('/sprig/secrets.v1.json', { etag: '"s-bad"', body: badSecretsBody })
    await expect(decryptSecretsEnvelope(badSecretsBody, 'vault-pass')).rejects.toThrow(SecretsFormatError)
    // The corrupted secrets file is kept as is; the plaintext library still syncs and the key status reports the failure.
    const mergedWithBadSecrets = await syncDav(
      platform,
      { ...DEFAULT_DAV, passphrase: 'vault-pass' },
      makeLibrary({ messages: [makeMessage({ id: 'm_with_bad_secrets' })] }),
    )
    expect(mergedWithBadSecrets.messages.map((m) => m.id)).toEqual(['m_with_bad_secrets'])
    expect(server.files.get('/sprig/library.v1.json')?.body).toContain('m_with_bad_secrets')
    expect(server.files.get('/sprig/secrets.v1.json')).toEqual({ etag: '"s-bad"', body: badSecretsBody })
    expect((await getKeySyncStatus(platform)).state).toBe('error')
  })
})

describe('syncDav over real loopback HTTP (127.0.0.1)', () => {
  let httpServer: http.Server
  let baseUrl = ''
  const files = new Map<string, { body: string; etag: string }>()
  let seq = 0
  const expectedAuth = `Basic ${Buffer.from('loopuser:looppass', 'utf8').toString('base64')}`

  beforeAll(async () => {
    httpServer = http.createServer((req, res) => {
      const urlPath = req.url ?? '/'
      if (urlPath.startsWith('/redirect')) {
        res.statusCode = 302
        res.setHeader('Location', '/dav/library.v1.json')
        res.end()
        return
      }
      if (req.headers.authorization !== expectedAuth) {
        res.statusCode = 401
        res.end('Unauthorized')
        return
      }
      if (req.method === 'GET') {
        const entry = files.get(urlPath)
        if (!entry) {
          res.statusCode = 404
          res.end()
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.setHeader('ETag', entry.etag)
        res.end(entry.body)
        return
      }
      if (req.method === 'PUT') {
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          const existing = files.get(urlPath)
          if (req.headers['if-none-match'] === '*' && existing) {
            res.statusCode = 412
            res.end()
            return
          }
          if (req.headers['if-match'] && (!existing || existing.etag !== req.headers['if-match'])) {
            res.statusCode = 412
            res.end()
            return
          }
          seq += 1
          const etag = `"loop-${seq}"`
          files.set(urlPath, { body: Buffer.concat(chunks).toString('utf8'), etag })
          res.statusCode = existing ? 204 : 201
          res.setHeader('ETag', etag)
          res.end()
        })
        return
      }
      res.statusCode = 405
      res.end()
    })

    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = httpServer.address()
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind loopback test server')
    }
    baseUrl = `http://127.0.0.1:${addr.port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      httpServer.close((err) => (err ? reject(err) : resolve()))
    })
  })

  it('completes end-to-end encrypted sync and blocks redirects using real fetch over 127.0.0.1', async () => {
    const devA = createMemoryPlatform(globalThis.fetch)
    const devB = createMemoryPlatform(globalThis.fetch)

    devA.secrets.set('api:p1', 'sk-loopback-secret')
    devA.store.set('origin:p1', 'http://127.0.0.1:11434')

    const davConfig: Dav = {
      url: `${baseUrl}/dav`,
      username: 'loopuser',
      password: 'looppass',
      passphrase: 'loop-vault-passphrase',
    }

    await syncDav(
      devA.platform,
      davConfig,
      makeLibrary({
        providers: [makeProvider({ id: 'p1', baseUrl: 'http://127.0.0.1:11434/v1' })],
        messages: [makeMessage({ id: 'm_loop', text: '回环同步测试' })],
      }),
    )

    // New device imports both plaintext and encrypted loopback-origin API key
    const mergedB = await syncDav(devB.platform, davConfig, makeLibrary())
    expect(mergedB.messages.map((m) => m.id)).toEqual(['m_loop'])
    expect(devB.secrets.get('api:p1')).toBe('sk-loopback-secret')
    expect(devB.store.get('origin:p1')).toBe('http://127.0.0.1:11434')

    // Real fetch redirect:'error' rejects 302 redirect endpoint
    await expect(
      syncDav(devB.platform, { ...davConfig, url: `${baseUrl}/redirect` }, makeLibrary()),
    ).rejects.toThrow(DavError)
  })
})
