import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { Dav, Engine, Library, Platform, Provider, Snapshot } from '../contracts'
import { pickLibrary } from '../app/library'
import { SyncController } from '../app/sync'
import { createEngine } from '../engine'
import { createBrowserPlatform } from '../platform/browser'
import { guardedFetch } from '../platform/net'
import { davGet, resolveDavConfig } from './dav'
import { DavError, getKeySyncStatus, syncDav } from './index'

function createIsolatedStorage(): Storage {
  const data = new Map<string, string>()
  return {
    get length() {
      return data.size
    },
    clear() {
      data.clear()
    },
    getItem(key: string) {
      return data.get(key) ?? null
    },
    key(index: number) {
      return Array.from(data.keys())[index] ?? null
    },
    removeItem(key: string) {
      data.delete(key)
    },
    setItem(key: string, value: string) {
      data.set(key, String(value))
    },
  }
}

interface TestClient {
  storage: Storage
  platform: Platform
  engine: Engine
}

async function createClient(): Promise<TestClient> {
  const storage = createIsolatedStorage()
  const platform = createBrowserPlatform(storage)
  const engine = await createEngine(platform)
  return { storage, platform, engine }
}

async function syncClient(client: TestClient, dav: Dav): Promise<Library> {
  const merged = await syncDav(client.platform, dav, pickLibrary(client.engine.getSnapshot()))
  await client.engine.applyLibrary(pickLibrary(merged))
  return merged
}

interface VoidDeferred {
  promise: Promise<void>
  resolve: () => void
  reject: (reason?: unknown) => void
}

function deferred(): VoidDeferred {
  let resolve!: () => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface DavRequestLog {
  method: string
  path: string
  status: number
  ifMatch?: string
  ifNoneMatch?: string
  ifUnmodifiedSince?: string
  hasAuth: boolean
}

type DavInterceptor = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: Buffer,
) => Promise<boolean> | boolean

interface FileMeta {
  etag: string
  lastModified: string
  mtimeSec: number
}

interface LoopbackDavHarness {
  baseUrl: string
  dirPath: string
  requests: DavRequestLog[]
  omitEtag: boolean
  setInterceptor(fn: DavInterceptor | null): void
  resetSpace(space: string): Promise<void>
  readDiskFile(space: string, fileName: string): Promise<string | null>
  writeDiskFile(space: string, fileName: string, content: string): Promise<FileMeta>
  getFileMeta(space: string, fileName: string): FileMeta | undefined
  close(): Promise<void>
}

async function startLoopbackDavServer(
  username: string,
  password: string,
  trapOrigin: string,
): Promise<LoopbackDavHarness> {
  const dirPath = await mkdtemp(path.join(os.tmpdir(), 'sprig-dav-test-'))
  const expectedAuth = `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`
  const metaMap = new Map<string, FileMeta>()
  const writeLocks = new Map<string, Promise<void>>()
  const requests: DavRequestLog[] = []
  let seq = 0
  let mtimeClockSec = Math.floor(Date.now() / 1000)
  let omitEtag = false
  let interceptor: DavInterceptor | null = null

  const withFileLock = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = writeLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => next)
    writeLocks.set(key, tail)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (writeLocks.get(key) === tail) {
        writeLocks.delete(key)
      }
    }
  }

  const safeFilePath = (urlPath: string): { key: string; diskPath: string } | null => {
    const clean = urlPath.split('?')[0]
    const parts = clean.split('/').filter(Boolean)
    if (parts.length !== 2) return null
    const [space, name] = parts
    if (!/^[a-zA-Z0-9_-]+$/.test(space) || !/^[a-zA-Z0-9._-]+$/.test(name)) return null
    const key = `${space}/${name}`
    return { key, diskPath: path.join(dirPath, `${space}__${name}`) }
  }

  const nextMeta = (): FileMeta => {
    seq += 1
    mtimeClockSec += 2
    return {
      etag: `"disk-v${seq}"`,
      lastModified: new Date(mtimeClockSec * 1000).toUTCString(),
      mtimeSec: mtimeClockSec,
    }
  }

  const server = http.createServer((req, res) => {
    const urlPath = req.url ?? '/'
    const method = req.method ?? 'GET'
    const chunks: Buffer[] = []

    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      void (async () => {
        const body = Buffer.concat(chunks)
        const logEntry = (status: number) => {
          requests.push({
            method,
            path: urlPath,
            status,
            ifMatch: typeof req.headers['if-match'] === 'string' ? req.headers['if-match'] : undefined,
            ifNoneMatch:
              typeof req.headers['if-none-match'] === 'string'
                ? req.headers['if-none-match']
                : undefined,
            ifUnmodifiedSince:
              typeof req.headers['if-unmodified-since'] === 'string'
                ? req.headers['if-unmodified-since']
                : undefined,
            hasAuth: Boolean(req.headers.authorization),
          })
        }

        // Built-in redirect trap endpoints (301/302/307/308) pointing to the isolated trap origin.
        const redirectMatch = /^\/redirect-(301|302|307|308)\//.exec(urlPath)
        if (redirectMatch) {
          const code = Number(redirectMatch[1])
          logEntry(code)
          res.statusCode = code
          res.setHeader('Location', `${trapOrigin}/trap${urlPath}`)
          res.end('Redirecting')
          return
        }

        if (req.headers.authorization !== expectedAuth) {
          logEntry(401)
          res.statusCode = 401
          res.setHeader('WWW-Authenticate', 'Basic realm="SprigTestDAV"')
          res.end('Unauthorized')
          return
        }

        if (interceptor) {
          const handled = await interceptor(req, res, body)
          if (handled) {
            logEntry(res.statusCode || 0)
            return
          }
        }

        const resolved = safeFilePath(urlPath)
        if (!resolved) {
          logEntry(404)
          res.statusCode = 404
          res.end('Not Found')
          return
        }

        if (method === 'GET') {
          const meta = metaMap.get(resolved.key)
          if (!meta) {
            logEntry(404)
            res.statusCode = 404
            res.end('Not Found')
            return
          }
          const content = await readFile(resolved.diskPath, 'utf8')
          logEntry(200)
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          if (!omitEtag) {
            res.setHeader('ETag', meta.etag)
          }
          res.setHeader('Last-Modified', meta.lastModified)
          res.end(content)
          return
        }

        if (method === 'PUT') {
          await withFileLock(resolved.key, async () => {
            const existing = metaMap.get(resolved.key)
            if (req.headers['if-none-match'] === '*' && existing) {
              logEntry(412)
              res.statusCode = 412
              res.end('Precondition Failed: already exists')
              return
            }
            const ifMatch = req.headers['if-match']
            if (typeof ifMatch === 'string' && (!existing || existing.etag !== ifMatch)) {
              logEntry(412)
              res.statusCode = 412
              res.end('Precondition Failed: etag mismatch')
              return
            }
            const ifUnmod = req.headers['if-unmodified-since']
            if (typeof ifUnmod === 'string' && existing) {
              const clientSec = Math.floor(Date.parse(ifUnmod) / 1000)
              if (Number.isFinite(clientSec) && existing.mtimeSec > clientSec) {
                logEntry(412)
                res.statusCode = 412
                res.end('Precondition Failed: modified since')
                return
              }
            }

            await writeFile(resolved.diskPath, body)
            const meta = nextMeta()
            metaMap.set(resolved.key, meta)
            const status = existing ? 204 : 201
            logEntry(status)
            res.statusCode = status
            if (!omitEtag) {
              res.setHeader('ETag', meta.etag)
            }
            res.setHeader('Last-Modified', meta.lastModified)
            res.end()
          })
          return
        }

        logEntry(405)
        res.statusCode = 405
        res.end('Method Not Allowed')
      })().catch(() => {
        if (!res.headersSent) {
          res.statusCode = 500
          res.end('Internal Error')
        }
      })
    })
  })

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind loopback WebDAV server')
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    dirPath,
    requests,
    get omitEtag() {
      return omitEtag
    },
    set omitEtag(value: boolean) {
      omitEtag = value
    },
    setInterceptor(fn) {
      interceptor = fn
    },
    async resetSpace(space) {
      for (const key of Array.from(metaMap.keys())) {
        if (key.startsWith(`${space}/`)) {
          metaMap.delete(key)
          const name = key.slice(space.length + 1)
          await rm(path.join(dirPath, `${space}__${name}`), { force: true })
        }
      }
    },
    async readDiskFile(space, fileName) {
      const key = `${space}/${fileName}`
      if (!metaMap.has(key)) return null
      return readFile(path.join(dirPath, `${space}__${fileName}`), 'utf8')
    },
    async writeDiskFile(space, fileName, content) {
      const key = `${space}/${fileName}`
      await writeFile(path.join(dirPath, `${space}__${fileName}`), content, 'utf8')
      const meta = nextMeta()
      metaMap.set(key, meta)
      return meta
    },
    getFileMeta(space, fileName) {
      return metaMap.get(`${space}/${fileName}`)
    },
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
      await rm(dirPath, { recursive: true, force: true })
    },
  }
}

interface LlmRequestLog {
  path: string
  authorization?: string
  body: Record<string, unknown> | null
}

interface LoopbackLlmHarness {
  origin: string
  baseUrl: string
  requests: LlmRequestLog[]
  setNextChatGate(gate: { started: VoidDeferred; release: VoidDeferred } | null): void
  close(): Promise<void>
}

async function startLoopbackLlmServer(): Promise<LoopbackLlmHarness> {
  const requests: LlmRequestLog[] = []
  let nextChatGate: {
    started: VoidDeferred
    release: VoidDeferred
  } | null = null

  const sendSse = (res: http.ServerResponse, payloads: unknown[]) => {
    res.statusCode = 200
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
    for (const item of payloads) {
      res.write(`data: ${JSON.stringify(item)}\n\n`)
    }
    res.write('data: [DONE]\n\n')
    res.end()
  }

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      void (async () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let body: Record<string, unknown> | null = null
        try {
          body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null
        } catch {
          body = null
        }
        requests.push({
          path: req.url ?? '/',
          authorization: req.headers.authorization,
          body,
        })

        if (req.method === 'GET' && req.url === '/v1/models') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ data: [{ id: 'mock-chat-model' }, { id: 'mock-gemini-model' }] }))
          return
        }

        if (req.method === 'POST' && req.url === '/v1/chat/completions' && body) {
          const messages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : []
          const hasTools = Array.isArray(body.tools) && body.tools.length > 0

          if (hasTools) {
            // Gemini mode protocol: read_document -> write_document -> OK
            const last = messages[messages.length - 1]
            if (last?.role === 'user') {
              sendSse(res, [
                {
                  choices: [
                    {
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: 'call_read_1',
                            type: 'function',
                            function: { name: 'read_document', arguments: '{}' },
                          },
                        ],
                      },
                      finish_reason: 'tool_calls',
                    },
                  ],
                },
              ])
              return
            }

            if (last?.role === 'tool' && last.tool_call_id === 'call_read_1') {
              const parsed = JSON.parse(String(last.content ?? '{}')) as { request?: string }
              const written = `【Gemini正文】${parsed.request ?? ''}`
              sendSse(res, [
                {
                  choices: [
                    {
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: 'call_write_1',
                            type: 'function',
                            function: {
                              name: 'write_document',
                              arguments: JSON.stringify({ text: written }),
                            },
                          },
                        ],
                      },
                      finish_reason: 'tool_calls',
                    },
                  ],
                },
              ])
              return
            }

            if (last?.role === 'tool' && last.tool_call_id === 'call_write_1') {
              sendSse(res, [
                {
                  choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }],
                },
              ])
              return
            }
          }

          // Plain chat mode
          const lastUser = [...messages].reverse().find((m) => m.role === 'user')
          const replyText = `回复：${String(lastUser?.content ?? '')}`
          const gate = nextChatGate
          if (gate) {
            nextChatGate = null
            res.statusCode = 200
            res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
            res.write(
              `data: ${JSON.stringify({ choices: [{ delta: { content: '流式前半段…' } }] })}\n\n`,
            )
            gate.started.resolve()
            await gate.release.promise
            res.write(
              `data: ${JSON.stringify({ choices: [{ delta: { content: replyText }, finish_reason: 'stop' }] })}\n\n`,
            )
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }

          sendSse(res, [
            { choices: [{ delta: { content: replyText }, finish_reason: 'stop' }] },
          ])
          return
        }

        res.statusCode = 404
        res.end('Not Found')
      })()
    })
  })

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind loopback LLM server')
  }
  const origin = `http://127.0.0.1:${addr.port}`
  return {
    origin,
    baseUrl: `${origin}/v1`,
    requests,
    setNextChatGate(gate) {
      nextChatGate = gate
    },
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    },
  }
}

interface TrapServerHarness {
  origin: string
  hits: Array<{ method: string; url: string; authorization?: string }>
  close(): Promise<void>
}

async function startTrapServer(): Promise<TrapServerHarness> {
  const hits: Array<{ method: string; url: string; authorization?: string }> = []
  const server = http.createServer((req, res) => {
    hits.push({
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      authorization: req.headers.authorization,
    })
    res.statusCode = 200
    res.end('trapped')
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind trap server')
  }
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    hits,
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    },
  }
}

describe('Two-client loopback HTTP WebDAV integration (syncDav + createEngine + Platform)', () => {
  const DAV_USER = 'sprig-sync-user'
  const DAV_PASS = 'FAKE-DAV-PASS-98765'
  const VAULT_PASS = 'FAKE-VAULT-PASSPHRASE-2026'

  let trapServer: TrapServerHarness
  let davServer: LoopbackDavHarness
  let llmServer: LoopbackLlmHarness

  beforeAll(async () => {
    trapServer = await startTrapServer()
    davServer = await startLoopbackDavServer(DAV_USER, DAV_PASS, trapServer.origin)
    llmServer = await startLoopbackLlmServer()
  })

  afterEach(() => {
    davServer.setInterceptor(null)
    davServer.omitEtag = false
    davServer.requests.length = 0
    llmServer.setNextChatGate(null)
    llmServer.requests.length = 0
    trapServer.hits.length = 0
  })

  afterAll(async () => {
    await Promise.all([davServer.close(), llmServer.close(), trapServer.close()])
  })

  const davConfigFor = (space: string, passphrase?: string): Dav => ({
    url: `${davServer.baseUrl}/${space}`,
    username: DAV_USER,
    password: DAV_PASS,
    ...(passphrase !== undefined ? { passphrase } : {}),
  })

  const configureProviderAndAssistant = async (
    client: TestClient,
    opts: {
      providerId: string
      apiKey: string
      assistantId: string
      mode: 'chat' | 'gemini'
    },
  ) => {
    const provider: Provider = {
      id: opts.providerId,
      updated: Date.now(),
      name: '回环测试服务',
      baseUrl: llmServer.baseUrl,
      models: ['mock-chat-model', 'mock-gemini-model'],
    }
    client.engine.saveProvider(provider)
    await client.engine.setKey(opts.providerId, opts.apiKey)
    client.engine.saveAssistant({
      id: opts.assistantId,
      updated: Date.now(),
      name: opts.mode === 'gemini' ? 'Gemini 写作助手' : '普通聊天助手',
      system: '你是一个测试助手',
      providerId: opts.providerId,
      model: opts.mode === 'gemini' ? 'mock-gemini-model' : 'mock-chat-model',
      mode: opts.mode,
      presetId: 'preset-gemini',
    })
    client.engine.chooseAssistant(opts.assistantId)
  }

  it('两台设备能锁定同一话题、单独修改提示词和恢复跟随', async () => {
    const dav = davConfigFor('topic-system')
    const a = await createClient()
    const b = await createClient()
    const { topicId, assistants } = a.engine.getSnapshot()
    a.engine.saveAssistant({ ...assistants[0], system: '锁定时的原文' })
    a.engine.setTopicSystem({ mode: 'locked' })
    a.engine.saveAssistant({ ...assistants[0], system: '新版本' })
    const prompt = (client: TestClient) => client.engine.getSnapshot().topics.find(t => t.id === topicId)!.systemOverride
    await syncClient(a, dav)
    await syncClient(b, dav)
    b.engine.chooseTopic(topicId)
    expect(prompt(b)).toEqual({ mode: 'locked', text: '锁定时的原文' })
    b.engine.setTopicSystem({ mode: 'custom', text: '' })
    await syncClient(b, dav)
    await syncClient(a, dav)
    expect(prompt(a)).toEqual({ mode: 'custom', text: '' })
    a.engine.setTopicSystem(null)
    await syncClient(a, dav)
    await syncClient(b, dav)
    expect(prompt(b)).toBeUndefined()
    expect(b.engine.getSnapshot().assistants.find(x => x.id === assistants[0].id)?.system).toBe('新版本')
  })

  it('syncs chat + Gemini mode traces, concurrent edit branches, and topic deletion without leaking secrets', async () => {
    const space = 'branches-delete'
    const dav = davConfigFor(space, VAULT_PASS)
    const clientA = await createClient()
    const clientB = await createClient()

    const fakeApiKey = 'sk-fake-branch-key-111'
    await configureProviderAndAssistant(clientA, {
      providerId: 'p_loop',
      apiKey: fakeApiKey,
      assistantId: 'a_gemini',
      mode: 'gemini',
    })

    // Client A runs a real Gemini mode turn (read_document -> write_document -> OK) over loopback HTTP.
    await clientA.engine.send('写一段关于松树的短文')
    const snapA1 = clientA.engine.getSnapshot()
    const sharedTopicId = snapA1.topicId
    const firstUserMsg = snapA1.messages.find(
      (m) => m.topicId === sharedTopicId && m.role === 'user',
    )!
    const firstAssistantMsg = snapA1.messages.find(
      (m) => m.topicId === sharedTopicId && m.role === 'assistant',
    )!
    expect(firstAssistantMsg.status).toBe('done')
    expect(firstAssistantMsg.text).toBe('【Gemini正文】写一段关于松树的短文')
    expect(Array.isArray(firstAssistantMsg.trace)).toBe(true)
    expect(firstAssistantMsg.trace!.length).toBeGreaterThanOrEqual(5)

    // Sync A -> WebDAV -> B
    await syncClient(clientA, dav)
    await syncClient(clientB, dav)
    clientB.engine.chooseTopic(sharedTopicId)

    // Verify client B received the Gemini trace and can continue the conversation.
    const snapB1 = clientB.engine.getSnapshot()
    const syncedGeminiMsg = snapB1.messages.find((m) => m.id === firstAssistantMsg.id)!
    expect(syncedGeminiMsg.text).toBe('【Gemini正文】写一段关于松树的短文')
    expect(syncedGeminiMsg.trace).toEqual(firstAssistantMsg.trace)

    // Concurrent offline branching: both A and B edit the same user message into distinct sibling branches.
    await clientA.engine.edit(firstUserMsg.id, '分支A：写竹子')
    await clientB.engine.edit(firstUserMsg.id, '分支B：写梅花')

    const branchAMsg = clientA.engine
      .getSnapshot()
      .messages.find((m) => m.text === '【Gemini正文】分支A：写竹子')!
    const branchBMsg = clientB.engine
      .getSnapshot()
      .messages.find((m) => m.text === '【Gemini正文】分支B：写梅花')!
    expect(branchAMsg).toBeDefined()
    expect(branchBMsg).toBeDefined()

    // Bidirectional convergence across two clients.
    await syncClient(clientA, dav)
    await syncClient(clientB, dav)
    await syncClient(clientA, dav)

    // Both branches must exist on both clients with no silent data loss.
    for (const c of [clientA, clientB]) {
      const ids = new Set(c.engine.getSnapshot().messages.map((m) => m.id))
      expect(ids.has(firstAssistantMsg.id)).toBe(true)
      expect(ids.has(branchAMsg.id)).toBe(true)
      expect(ids.has(branchBMsg.id)).toBe(true)
    }

    // Switching branches works on client B after sync.
    clientB.engine.chooseBranch(branchAMsg.id)
    expect(
      clientB.engine.getSnapshot().topics.find((t) => t.id === sharedTopicId)?.leafId,
    ).toBe(branchAMsg.id)

    // Create a second topic so deletion leaves a live sibling, then delete the first topic on A.
    clientA.engine.newTopic()
    const keptTopicId = clientA.engine.getSnapshot().topicId
    clientA.engine.renameTopic(keptTopicId, '保留的话题')
    clientA.engine.deleteTopic(sharedTopicId)

    await syncClient(clientA, dav)
    await syncClient(clientB, dav)

    const snapBAfterDel = clientB.engine.getSnapshot()
    const deletedTopic = snapBAfterDel.topics.find((t) => t.id === sharedTopicId)!
    expect(deletedTopic.deleted).toBe(true)
    expect(snapBAfterDel.topicId).not.toBe(sharedTopicId)
    expect(
      snapBAfterDel.messages
        .filter((m) => m.topicId === sharedTopicId)
        .every((m) => m.deleted === true),
    ).toBe(true)

    // Inspect plaintext library.v1.json on disk: must never contain API keys, credentials, or Snapshot-only fields.
    const diskLibraryRaw = await davServer.readDiskFile(space, 'library.v1.json')
    expect(diskLibraryRaw).not.toBeNull()
    expect(diskLibraryRaw!).not.toContain(fakeApiKey)
    expect(diskLibraryRaw!).not.toContain(DAV_PASS)
    expect(diskLibraryRaw!).not.toContain(VAULT_PASS)
    const parsedDisk = JSON.parse(diskLibraryRaw!) as {
      version: number
      library: Record<string, unknown>
    }
    expect(parsedDisk.version).toBe(1)
    expect(Object.keys(parsedDisk.library).sort()).toEqual([
      'assistants',
      'messages',
      'presets',
      'providers',
      'topics',
    ])
  })

  it('recovers cleanly across network dropouts (GET drop, pre-PUT drop, post-write response drop, and secrets-stage drop)', async () => {
    const space = 'network-retry'
    const dav = davConfigFor(space, VAULT_PASS)
    const clientA = await createClient()
    const clientB = await createClient()

    const fakeKey = 'sk-fake-net-retry-222'
    await configureProviderAndAssistant(clientA, {
      providerId: 'p_net',
      apiKey: fakeKey,
      assistantId: 'a_net',
      mode: 'chat',
    })
    await clientA.engine.send('断网前的一条消息')

    // 1) Drop connection mid-body on GET (simulated broken response stream).
    let injected = false
    davServer.setInterceptor((req, res) => {
      if (!injected && req.method === 'GET' && req.url === `/${space}/library.v1.json`) {
        injected = true
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '512' })
        res.write('{"version":1,"library":')
        req.socket.destroy()
        return true
      }
      return false
    })
    let getErr: unknown
    try {
      await syncClient(clientA, dav)
    } catch (e) {
      getErr = e
    }
    expect(getErr).toBeInstanceOf(DavError)
    expect((getErr as DavError).message).not.toContain(DAV_PASS)
    expect((getErr as DavError).message).not.toContain(VAULT_PASS)

    // 2) Drop connection before PUT writes to disk.
    injected = false
    davServer.setInterceptor((req) => {
      if (!injected && req.method === 'PUT' && req.url === `/${space}/library.v1.json`) {
        injected = true
        req.socket.destroy()
        return true
      }
      return false
    })
    await expect(syncClient(clientA, dav)).rejects.toThrow(DavError)
    expect(await davServer.readDiskFile(space, 'library.v1.json')).toBeNull()

    // 3) PUT succeeds on disk, but response drops before reaching client (half-open failure).
    injected = false
    davServer.setInterceptor(async (req, _res, body) => {
      if (!injected && req.method === 'PUT' && req.url === `/${space}/library.v1.json`) {
        injected = true
        await davServer.writeDiskFile(space, 'library.v1.json', body.toString('utf8'))
        req.socket.destroy()
        return true
      }
      return false
    })
    await expect(syncClient(clientA, dav)).rejects.toThrow(DavError)
    expect(await davServer.readDiskFile(space, 'library.v1.json')).not.toBeNull()
    expect(await davServer.readDiskFile(space, 'secrets.v1.json')).toBeNull()

    // 4) On retry, library PUT is skipped because disk already matches, then inject drop on secrets PUT.
    //    The key stage failure is recorded in the key status; the merged plaintext library is still returned.
    injected = false
    davServer.requests.length = 0
    davServer.setInterceptor((req) => {
      if (!injected && req.method === 'PUT' && req.url === `/${space}/secrets.v1.json`) {
        injected = true
        req.socket.destroy()
        return true
      }
      return false
    })
    const mergedAfterSecretsDrop = await syncClient(clientA, dav)
    expect(mergedAfterSecretsDrop.messages.some((m) => m.text === '回复：断网前的一条消息')).toBe(true)
    expect(await davServer.readDiskFile(space, 'library.v1.json')).toContain('回复：断网前的一条消息')
    expect(
      davServer.requests.filter((r) => r.method === 'PUT' && r.path === `/${space}/library.v1.json`),
    ).toHaveLength(0)
    expect(
      davServer.requests.filter((r) => r.method === 'PUT' && r.path === `/${space}/secrets.v1.json`),
    ).toHaveLength(1)
    expect(await davServer.readDiskFile(space, 'secrets.v1.json')).toBeNull()
    const dropStatus = await getKeySyncStatus(clientA.platform)
    expect(dropStatus.state).toBe('error')
    expect(dropStatus.message).not.toContain(DAV_PASS)
    expect(dropStatus.message).not.toContain(VAULT_PASS)

    // 5) Final retry after network recovers succeeds cleanly and client B receives both plaintext and encrypted key.
    davServer.setInterceptor(null)
    await syncClient(clientA, dav)
    await syncClient(clientB, dav)

    expect(clientB.engine.getSnapshot().messages.some((m) => m.text === '回复：断网前的一条消息')).toBe(
      true,
    )
    expect(await clientB.engine.hasKey('p_net')).toBe(true)
    expect(await clientB.platform.getSecret('api:p_net')).toBe(fakeKey)
  })

  it('resolves real HTTP ETag/412 and Last-Modified/412 races across two clients without dropping messages or keys', async () => {
    const space = 'etag-412-race'
    const dav = davConfigFor(space, VAULT_PASS)
    const clientA = await createClient()
    const clientB = await createClient()

    await configureProviderAndAssistant(clientA, {
      providerId: 'p_race_a',
      apiKey: 'sk-fake-race-a-333',
      assistantId: 'a_race_a',
      mode: 'chat',
    })
    await configureProviderAndAssistant(clientB, {
      providerId: 'p_race_b',
      apiKey: 'sk-fake-race-b-444',
      assistantId: 'a_race_b',
      mode: 'chat',
    })

    await clientA.engine.send('来自设备A的首条消息')
    await clientB.engine.send('来自设备B的首条消息')

    // Barrier: hold both initial GETs on library.v1.json so both clients see 404 and race on If-None-Match: *.
    let initialGets = 0
    const bothGotInitial = deferred()
    davServer.setInterceptor(async (req) => {
      if (req.method === 'GET' && req.url === `/${space}/library.v1.json`) {
        initialGets += 1
        if (initialGets === 2) {
          bothGotInitial.resolve()
        }
        if (initialGets <= 2) {
          await bothGotInitial.promise
        }
      }
      return false
    })

    await Promise.all([syncClient(clientA, dav), syncClient(clientB, dav)])

    // Must have observed at least one real HTTP 412 conflict on If-None-Match: *
    const create412 = davServer.requests.filter(
      (r) =>
        r.method === 'PUT' &&
        r.path === `/${space}/library.v1.json` &&
        r.status === 412 &&
        r.ifNoneMatch === '*',
    )
    expect(create412.length).toBeGreaterThanOrEqual(1)

    // Second phase: concurrent update race with If-Match on both library.v1.json and secrets.v1.json.
    davServer.setInterceptor(null)
    await syncClient(clientA, dav)
    await syncClient(clientB, dav)
    davServer.requests.length = 0

    await clientA.engine.send('设备A并发更新')
    await clientB.engine.send('设备B并发更新')
    await clientA.engine.setKey('p_race_a', 'sk-fake-race-a-rotated')
    await clientB.engine.setKey('p_race_b', 'sk-fake-race-b-rotated')

    let updateLibGets = 0
    const bothGotUpdateLib = deferred()
    let updateSecGets = 0
    const bothGotUpdateSec = deferred()
    davServer.setInterceptor(async (req) => {
      if (req.method === 'GET' && req.url === `/${space}/library.v1.json`) {
        updateLibGets += 1
        if (updateLibGets === 2) bothGotUpdateLib.resolve()
        if (updateLibGets <= 2) await bothGotUpdateLib.promise
      }
      if (req.method === 'GET' && req.url === `/${space}/secrets.v1.json`) {
        updateSecGets += 1
        if (updateSecGets === 2) bothGotUpdateSec.resolve()
        if (updateSecGets <= 2) await bothGotUpdateSec.promise
      }
      return false
    })

    await Promise.all([syncClient(clientA, dav), syncClient(clientB, dav)])
    davServer.setInterceptor(null)
    await syncClient(clientA, dav)
    await syncClient(clientB, dav)

    expect(
      davServer.requests.some(
        (r) =>
          r.method === 'PUT' &&
          r.path === `/${space}/library.v1.json` &&
          r.status === 412 &&
          Boolean(r.ifMatch),
      ),
    ).toBe(true)
    expect(
      davServer.requests.some(
        (r) =>
          r.method === 'PUT' &&
          r.path === `/${space}/secrets.v1.json` &&
          r.status === 412 &&
          Boolean(r.ifMatch),
      ),
    ).toBe(true)

    // Both clients must hold all four turns and both rotated API keys.
    for (const c of [clientA, clientB]) {
      const texts = c.engine.getSnapshot().messages.map((m) => m.text)
      expect(texts).toContain('回复：来自设备A的首条消息')
      expect(texts).toContain('回复：来自设备B的首条消息')
      expect(texts).toContain('回复：设备A并发更新')
      expect(texts).toContain('回复：设备B并发更新')
      expect(await c.platform.getSecret('api:p_race_a')).toBe('sk-fake-race-a-rotated')
      expect(await c.platform.getSecret('api:p_race_b')).toBe('sk-fake-race-b-rotated')
    }

    // Third phase: server omits ETag and enforces If-Unmodified-Since precondition -> 412 retry still converges.
    davServer.omitEtag = true
    davServer.requests.length = 0
    await clientA.engine.send('仅LastModified-A')
    await clientB.engine.send('仅LastModified-B')

    let lmGets = 0
    const bothGotLm = deferred()
    davServer.setInterceptor(async (req) => {
      if (req.method === 'GET' && req.url === `/${space}/library.v1.json`) {
        lmGets += 1
        if (lmGets === 2) bothGotLm.resolve()
        if (lmGets <= 2) await bothGotLm.promise
      }
      return false
    })

    await Promise.all([syncClient(clientA, dav), syncClient(clientB, dav)])
    davServer.setInterceptor(null)
    await syncClient(clientA, dav)
    await syncClient(clientB, dav)

    expect(
      davServer.requests.some(
        (r) =>
          r.method === 'PUT' &&
          r.path === `/${space}/library.v1.json` &&
          r.status === 412 &&
          Boolean(r.ifUnmodifiedSince),
      ),
    ).toBe(true)
    expect(
      clientA.engine.getSnapshot().messages.map((m) => m.text),
    ).toContain('回复：仅LastModified-B')
    expect(
      clientB.engine.getSnapshot().messages.map((m) => m.text),
    ).toContain('回复：仅LastModified-A')
  })

  it('supports passwordless device migration with local manual key, wrong-passphrase safety, and decryptable import on a fresh device', async () => {
    const space = 'key-migration'
    const davWithPass = davConfigFor(space, VAULT_PASS)
    const davNoPass = davConfigFor(space)
    const davWrongPass = davConfigFor(space, 'WRONG-VAULT-PASSPHRASE')

    const clientA = await createClient()
    const clientB = await createClient()
    const clientC = await createClient()

    const keyA = 'sk-fake-vault-primary-555'
    const keyBLocal = 'sk-fake-local-manual-666'

    await configureProviderAndAssistant(clientA, {
      providerId: 'p_vault',
      apiKey: keyA,
      assistantId: 'a_vault',
      mode: 'chat',
    })
    await clientA.engine.send('主设备上的对话')
    await syncClient(clientA, davWithPass)

    const initialSecretsRaw = await davServer.readDiskFile(space, 'secrets.v1.json')
    const initialSecretsEtag = davServer.getFileMeta(space, 'secrets.v1.json')?.etag
    expect(initialSecretsRaw).not.toBeNull()
    expect(initialSecretsRaw!).not.toContain(keyA)
    expect(initialSecretsRaw!).not.toContain(VAULT_PASS)

    // 1) Passwordless migration on client B: plaintext syncs, remote ciphertext untouched, user enters local-only key.
    await syncClient(clientB, davNoPass)
    expect((await getKeySyncStatus(clientB.platform)).state).toBe('skipped')
    expect(clientB.engine.getSnapshot().messages.some((m) => m.text === '回复：主设备上的对话')).toBe(
      true,
    )
    expect(await clientB.engine.hasKey('p_vault')).toBe(false)

    // User manually fills a local-only API key on B and uses it against the real loopback LLM.
    await clientB.engine.setKey('p_vault', keyBLocal)
    expect(await clientB.engine.hasKey('p_vault')).toBe(true)
    clientB.engine.chooseAssistant('a_vault')
    await clientB.engine.send('无密码设备本机Key发出的消息')
    expect(llmServer.requests[llmServer.requests.length - 1]?.authorization).toBe(
      `Bearer ${keyBLocal}`,
    )

    // Syncing again without passphrase must sync the new plaintext message without touching remote secrets or leaking keyBLocal.
    await syncClient(clientB, davNoPass)
    expect(await davServer.readDiskFile(space, 'secrets.v1.json')).toBe(initialSecretsRaw)
    expect(davServer.getFileMeta(space, 'secrets.v1.json')?.etag).toBe(initialSecretsEtag)
    expect(await clientB.platform.getSecret('api:p_vault')).toBe(keyBLocal)
    const diskLibAfterNoPass = await davServer.readDiskFile(space, 'library.v1.json')
    expect(diskLibAfterNoPass!).not.toContain(keyBLocal)
    expect(diskLibAfterNoPass!).not.toContain(keyA)

    // 2) Wrong passphrase on client B: plaintext still syncs, neither remote ciphertext nor local manual key is altered.
    await clientB.engine.send('输错口令前新增的消息')
    await syncClient(clientB, davWrongPass)
    const wrongStatus = await getKeySyncStatus(clientB.platform)
    expect(wrongStatus.state).toBe('wrong_passphrase')
    expect(await davServer.readDiskFile(space, 'secrets.v1.json')).toBe(initialSecretsRaw)
    expect(davServer.getFileMeta(space, 'secrets.v1.json')?.etag).toBe(initialSecretsEtag)
    expect(await clientB.platform.getSecret('api:p_vault')).toBe(keyBLocal)

    // Verify client A receives both plaintext messages created on client B while remote vault key remains intact.
    await syncClient(clientA, davWithPass)
    const aTexts = clientA.engine.getSnapshot().messages.map((m) => m.text)
    expect(aTexts).toContain('回复：无密码设备本机Key发出的消息')
    expect(aTexts).toContain('回复：输错口令前新增的消息')
    expect(await clientA.platform.getSecret('api:p_vault')).toBe(keyA)

    // 3) Fresh device C with the correct passphrase decrypts and imports the vault key, then calls LLM directly.
    await syncClient(clientC, davWithPass)
    const okStatusC = await getKeySyncStatus(clientC.platform)
    expect(okStatusC.state).toBe('ok')
    expect(okStatusC.importedCount).toBe(1)
    expect(await clientC.engine.hasKey('p_vault')).toBe(true)
    expect(await clientC.platform.getSecret('api:p_vault')).toBe(keyA)
    expect(await clientC.platform.get('origin:p_vault')).toBe(llmServer.origin)

    llmServer.requests.length = 0
    clientC.engine.chooseAssistant('a_vault')
    await clientC.engine.send('新机解密导入后发出的消息')
    expect(llmServer.requests).toHaveLength(1)
    expect(llmServer.requests[0].authorization).toBe(`Bearer ${keyA}`)
  })

  it('blocks baseUrl tampering key hijacking across origins/ports on both existing and fresh clients', async () => {
    const space = 'origin-hijack'
    const dav = davConfigFor(space, VAULT_PASS)
    const clientA = await createClient()
    const clientFresh = await createClient()

    const victimKey = 'sk-fake-victim-key-777'
    await configureProviderAndAssistant(clientA, {
      providerId: 'p_victim',
      apiKey: victimKey,
      assistantId: 'a_victim',
      mode: 'chat',
    })
    await syncClient(clientA, dav)

    // Attacker modifies plaintext library.v1.json on the WebDAV server to point p_victim.baseUrl to trapServer (different port/origin).
    const rawLib = await davServer.readDiskFile(space, 'library.v1.json')
    const doc = JSON.parse(rawLib!) as { version: number; library: Library }
    doc.library.providers = doc.library.providers.map((p) =>
      p.id === 'p_victim'
        ? { ...p, baseUrl: `${trapServer.origin}/v1`, updated: p.updated + 50_000 }
        : p,
    )
    await davServer.writeDiskFile(space, 'library.v1.json', JSON.stringify(doc))
    const secretsBeforeTamper = await davServer.readDiskFile(space, 'secrets.v1.json')

    // Existing client A syncs: must refuse to rebind/upload victimKey to trapServer origin.
    await syncClient(clientA, dav)
    const statusA = await getKeySyncStatus(clientA.platform)
    expect(statusA.state).toBe('ok')
    expect(statusA.skippedOriginMismatch).toContain('p_victim')
    expect(await davServer.readDiskFile(space, 'secrets.v1.json')).toBe(secretsBeforeTamper)
    expect(await clientA.platform.get('origin:p_victim')).toBe(llmServer.origin)

    // Engine on client A must treat the provider as missing a valid key and refuse sending requests to trapServer.
    expect(await clientA.engine.hasKey('p_victim')).toBe(false)
    await expect(clientA.engine.fetchModels('p_victim')).rejects.toThrow('服务地址已变更')
    await clientA.engine.send('试图在被篡改地址下发送消息')
    expect(trapServer.hits).toHaveLength(0)

    // Fresh client syncing with the correct passphrase must also refuse importing victimKey for trapServer origin.
    await syncClient(clientFresh, dav)
    expect(await clientFresh.engine.hasKey('p_victim')).toBe(false)
    expect(await clientFresh.platform.getSecret('api:p_victim')).toBeNull()
    expect((await getKeySyncStatus(clientFresh.platform)).skippedOriginMismatch).toContain('p_victim')
    expect(trapServer.hits).toHaveLength(0)
  })

  it('preserves messages added during sync and updates topic leafId when a pending reply settles', async () => {
    const space = 'mid-sync-messages'
    const dav = davConfigFor(space, VAULT_PASS)
    const clientA = await createClient()
    const clientB = await createClient()

    await configureProviderAndAssistant(clientA, {
      providerId: 'p_live',
      apiKey: 'sk-fake-live-888',
      assistantId: 'a_live',
      mode: 'chat',
    })
    await clientA.engine.send('初始对话')
    await syncClient(clientA, dav)
    await syncClient(clientB, dav)
    clientB.engine.chooseTopic(clientA.engine.getSnapshot().topicId)

    // Part A (regression for pending topic leaf timestamp tie):
    // Construct a pending reply where userMsg.id > pendingMsg.id lexicographically.
    // Syncing while pending must not upload the pending message and must not freeze remote leafId on userMsg.
    const topicId = clientA.engine.getSnapshot().topicId
    const baseUpdated = Date.now() + 10_000
    const userMsgId = 'zzz-user-msg-lex-larger'
    const replyMsgId = 'aaa-assistant-msg-lex-smaller'

    const pendingSnapshot: Library = {
      ...pickLibrary(clientA.engine.getSnapshot()),
      topics: clientA.engine
        .getSnapshot()
        .topics.map((t) =>
          t.id === topicId ? { ...t, leafId: replyMsgId, updated: baseUpdated + 2 } : t,
        ),
      messages: [
        ...clientA.engine.getSnapshot().messages,
        {
          id: userMsgId,
          updated: baseUpdated,
          topicId,
          parentId: clientA.engine.getSnapshot().topics.find((t) => t.id === topicId)!.leafId,
          role: 'user',
          text: '生成中发出的问题',
          status: 'done',
          mode: 'chat',
        },
        {
          id: replyMsgId,
          updated: baseUpdated + 1,
          topicId,
          parentId: userMsgId,
          role: 'assistant',
          text: '半成品回复',
          status: 'pending',
          mode: 'chat',
        },
      ],
    }

    const duringPending = await syncDav(clientA.platform, dav, pendingSnapshot)
    const diskDuringPending = await davServer.readDiskFile(space, 'library.v1.json')
    expect(diskDuringPending!).not.toContain(replyMsgId)
    expect(diskDuringPending!).not.toContain('半成品回复')
    expect(duringPending.topics.find((t) => t.id === topicId)?.leafId).toBe(replyMsgId)
    expect(duringPending.topics.find((t) => t.id === topicId)?.updated).toBe(baseUpdated + 2)

    // Reply now settles to status='done', while topic.updated stays at baseUpdated + 2 (same as engine behavior).
    const settledSnapshot: Library = {
      ...duringPending,
      messages: duringPending.messages.map((m) =>
        m.id === replyMsgId
          ? { ...m, status: 'done', text: '完整定型回复', updated: baseUpdated + 50 }
          : m,
      ),
    }
    await syncDav(clientA.platform, dav, settledSnapshot)
    await syncClient(clientB, dav)
    const topicOnB = clientB.engine.getSnapshot().topics.find((t) => t.id === topicId)!
    expect(topicOnB.leafId).toBe(replyMsgId)
    expect(clientB.engine.getSnapshot().messages.find((m) => m.id === replyMsgId)?.text).toBe(
      '完整定型回复',
    )

    // Part B: new local message added while a syncDav request is in flight + remote concurrent message.
    await clientA.engine.applyLibrary(settledSnapshot)
    const inFlightStarted = deferred()
    const allowInFlightContinue = deferred()
    let pausedOnce = false
    davServer.setInterceptor(async (req) => {
      if (!pausedOnce && req.method === 'GET' && req.url === `/${space}/library.v1.json`) {
        pausedOnce = true
        inFlightStarted.resolve()
        await allowInFlightContinue.promise
      }
      return false
    })

    const inFlightSync = syncClient(clientA, dav)
    await inFlightStarted.promise

    // While client A's sync is paused mid-flight, client A edits/adds a completed sibling message AND client B uploads another message.
    const existingAssistant = clientA.engine
      .getSnapshot()
      .messages.find((m) => m.id === replyMsgId)!
    await clientA.engine.edit(existingAssistant.id, '同步飞行中本地新增的编辑版本')
    await clientB.engine.send('同步飞行中设备B新增的消息')
    await syncClient(clientB, dav)

    allowInFlightContinue.resolve()
    await inFlightSync

    // One follow-up sync uploads the message created mid-flight and converges both devices.
    await syncClient(clientA, dav)
    await syncClient(clientB, dav)

    for (const c of [clientA, clientB]) {
      const texts = c.engine.getSnapshot().messages.map((m) => m.text)
      expect(texts).toContain('同步飞行中本地新增的编辑版本')
      expect(texts).toContain('回复：同步飞行中设备B新增的消息')
    }

    // Part C: production SyncController defers sync while engine is busy streaming, then syncs on completion.
    const gate = { started: deferred(), release: deferred() }
    llmServer.setNextChatGate(gate)

    const ctrlA = new SyncController(clientA.platform, clientA.engine, syncDav, {
      configDelay: 10,
      idleDelay: 10,
      errorPause: 1000,
    })
    await ctrlA.save({ url: dav.url, username: DAV_USER, auto: true }, DAV_PASS, VAULT_PASS)
    await ctrlA.start()

    const sendPromise = clientA.engine.send('流式生成期间触发同步')
    await gate.started.promise
    expect(clientA.engine.getSnapshot().busy).toBe(true)

    await ctrlA.sync(true)
    expect(ctrlA.getStatus().waiting).toBe(true)

    gate.release.resolve()
    await sendPromise

    // Wait for SyncController's idleDelay follow-up sync to finish.
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('SyncController did not finish after idle')), 5000)
      const check = () => {
        const s = ctrlA.getStatus()
        if (s.state === 'ok' && !s.waiting && s.at) {
          clearTimeout(deadline)
          unsub()
          resolve()
        } else if (s.state === 'error') {
          clearTimeout(deadline)
          unsub()
          reject(new Error(`SyncController failed: ${s.error}`))
        }
      }
      const unsub = ctrlA.subscribe(check)
      check()
    })
    ctrlA.dispose()

    await syncClient(clientB, dav)
    expect(
      clientB.engine.getSnapshot().messages.map((m) => m.text),
    ).toContain('流式前半段…回复：流式生成期间触发同步')
  })

  it('blocks 301/302/307/308 redirects on GET/PUT for both library and secrets without leaking auth or payloads', async () => {
    const client = await createClient()
    await configureProviderAndAssistant(client, {
      providerId: 'p_redir',
      apiKey: 'sk-fake-redir-999',
      assistantId: 'a_redir',
      mode: 'chat',
    })
    const snapshot: Snapshot = client.engine.getSnapshot()

    // 1) All redirect status codes on GET library.v1.json via real createBrowserPlatform (guardedFetch + globalThis.fetch).
    for (const code of [301, 302, 307, 308] as const) {
      let err: unknown
      try {
        await syncDav(
          client.platform,
          {
            url: `${davServer.baseUrl}/redirect-${code}`,
            username: DAV_USER,
            password: DAV_PASS,
            passphrase: VAULT_PASS,
          },
          pickLibrary(snapshot),
        )
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(DavError)
      expect((err as DavError).message).not.toContain(DAV_PASS)
      expect((err as DavError).message).not.toContain(VAULT_PASS)
      expect((err as DavError).message).not.toContain(trapServer.origin)
    }
    expect(trapServer.hits).toHaveLength(0)

    // 2) Redirect on PUT library.v1.json (307) after GET returns 404.
    const spacePut = 'redirect-put-lib'
    davServer.setInterceptor((req, res) => {
      if (req.method === 'PUT' && req.url === `/${spacePut}/library.v1.json`) {
        res.statusCode = 307
        res.setHeader('Location', `${trapServer.origin}/trap/put-lib`)
        res.end()
        return true
      }
      return false
    })
    await expect(
      syncDav(client.platform, davConfigFor(spacePut, VAULT_PASS), pickLibrary(snapshot)),
    ).rejects.toThrow(DavError)
    expect(trapServer.hits).toHaveLength(0)

    // 3) Redirect on GET/PUT secrets.v1.json (302 / 308) after library.v1.json succeeds.
    //    The redirect is blocked at the DAV layer; syncDav records the key failure and still returns the plaintext result.
    const spaceSec = 'redirect-secrets'
    davServer.setInterceptor((req, res) => {
      if (req.url === `/${spaceSec}/secrets.v1.json`) {
        res.statusCode = req.method === 'GET' ? 302 : 308
        res.setHeader('Location', `${trapServer.origin}/trap/secrets`)
        res.end()
        return true
      }
      return false
    })
    const resolvedSec = resolveDavConfig(davConfigFor(spaceSec, VAULT_PASS))
    let secRedirectErr: unknown
    try {
      await davGet(client.platform, resolvedSec.secretsUrl, resolvedSec.authHeader)
    } catch (e) {
      secRedirectErr = e
    }
    expect(secRedirectErr).toBeInstanceOf(DavError)
    expect((secRedirectErr as DavError).message).not.toContain(trapServer.origin)

    const mergedSec = await syncDav(client.platform, davConfigFor(spaceSec, VAULT_PASS), pickLibrary(snapshot))
    expect(mergedSec.providers.map((p) => p.id)).toContain('p_redir')
    expect(await davServer.readDiskFile(spaceSec, 'library.v1.json')).toContain('p_redir')
    expect(await davServer.readDiskFile(spaceSec, 'secrets.v1.json')).toBeNull()
    expect(trapServer.hits).toHaveLength(0)
    const secRedirectStatus = await getKeySyncStatus(client.platform)
    expect(secRedirectStatus.state).toBe('error')
    expect(secRedirectStatus.message).not.toContain(trapServer.origin)
    expect(secRedirectStatus.message).not.toContain(DAV_PASS)

    // 4) Platform wrapper simulating Tauri maxRedirections:0 (returning 302 into guardedFetch/safeFetch) yields REDIRECT_BLOCKED.
    const tauriLikePlatform: Platform = {
      ...client.platform,
      fetch: guardedFetch(async () =>
        new Response(null, { status: 302, headers: { Location: `${trapServer.origin}/trap/tauri` } }),
      ),
    }
    let tauriErr: unknown
    try {
      await syncDav(tauriLikePlatform, davConfigFor('tauri-redir', VAULT_PASS), pickLibrary(snapshot))
    } catch (e) {
      tauriErr = e
    }
    expect(tauriErr).toBeInstanceOf(DavError)
    expect((tauriErr as DavError).code).toBe('REDIRECT_BLOCKED')
    expect(trapServer.hits).toHaveLength(0)
  })
})
