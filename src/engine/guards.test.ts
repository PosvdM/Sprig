// Starting from a stored library that cannot be read, service addresses with credentials, and keys
// bound to an earlier address. All keys and addresses are fake.
import { describe, expect, it } from 'vitest'
import type { Library, Platform, Provider } from '../contracts'
import { createEngine } from './index'
import { SafeError, apiRoot, checkUrl, originOf } from './net'
import { memoryImages } from '../platform/images'

const STORED_TEXT = '只在本机的旧聊天正文'
const RAW_ERROR = 'EIO raw-disk-detail private-store-detail'

function mock(opts: { library?: string | null; getError?: (name: string) => boolean } = {}) {
  const store = new Map<string, string>()
  if (opts.library != null) store.set('library', opts.library)
  const secrets = new Map<string, string>()
  const writes: string[] = []
  const fetched: string[] = []
  const platform: Platform = {
    images: memoryImages(),
    fetch: (async (input: unknown) => {
      fetched.push(String(input))
      throw new Error('unexpected fetch')
    }) as typeof fetch,
    get: async (name) => {
      if (opts.getError?.(name)) throw new Error(RAW_ERROR)
      return store.get(name) ?? null
    },
    set: async (name, value) => {
      writes.push(name)
      store.set(name, value)
    },
    getSecret: async (name) => secrets.get(name) ?? null,
    setSecret: async (name, value) => {
      writes.push(name)
      if (value === null) secrets.delete(name)
      else secrets.set(name, value)
    },
  }
  return { platform, store, secrets, writes, fetched }
}

const wait = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms))

describe('starting with the stored library', () => {
  it('starts with defaults when nothing has been stored yet', async () => {
    const m = mock({ library: null })
    const engine = await createEngine(m.platform)
    const s = engine.getSnapshot()
    expect(s.providers).toHaveLength(1)
    expect(s.assistants).toHaveLength(1)
    expect(s.error).toBeUndefined()
    // The first save writes a complete library.
    engine.renameTopic(s.topicId, '第一个话题')
    await wait(10)
    expect(Object.keys(JSON.parse(m.store.get('library')!)).sort()).toEqual(['assistants', 'messages', 'presets', 'providers', 'topics'])
  })

  it('loads valid older data, keeping unknown fields out and dropping malformed rows', async () => {
    const provider: Provider = { id: 'p-old', updated: 5, name: '旧服务', baseUrl: 'https://api.old.example.test/v1', models: [] }
    const raw = JSON.stringify({
      providers: [provider, { id: 7 }],
      messages: [{ id: 'm-old', updated: 3, topicId: 't', parentId: null, role: 'user', text: STORED_TEXT, status: 'done', mode: 'chat' }],
      extra: { ignored: true },
    })
    const m = mock({ library: raw })
    const engine = await createEngine(m.platform)
    const s = engine.getSnapshot()
    expect(s.providers.map((p) => p.id)).toEqual(['p-old'])
    expect(s.messages.map((x) => x.text)).toEqual([STORED_TEXT])
  })

  it('also starts when only the view selection cannot be read', async () => {
    const m = mock({ library: null, getError: (name) => name === 'ui' })
    const engine = await createEngine(m.platform)
    expect(engine.getSnapshot().assistantId).toBeTruthy()
  })

  it('refuses to start, writing nothing, when the library cannot be read', async () => {
    const m = mock({ library: JSON.stringify({ messages: [] }), getError: (name) => name === 'library' })
    const failure = await createEngine(m.platform).then(() => null, (e: unknown) => e)
    expect(failure).toBeInstanceOf(Error)
    const text = (failure as Error).message
    expect(text).toMatch(/聊天记录/)
    expect(text).not.toContain('EIO')
    expect(text).not.toContain('private')
    await wait(10)
    expect(m.writes).toEqual([])
  })

  it.each([
    ['an empty string', ''],
    ['a blank string', '  \n\t'],
    ['broken JSON', `{"messages":[{"text":"${STORED_TEXT}"`],
    ['a JSON array', JSON.stringify([{ text: STORED_TEXT }])],
    ['a JSON string', JSON.stringify(STORED_TEXT)],
    ['JSON null', 'null'],
    ['an object without library fields', JSON.stringify({ notes: STORED_TEXT })],
    ['a library field that is not an array', JSON.stringify({ providers: [], messages: { text: STORED_TEXT } })],
  ])('refuses to start on %s and keeps the stored text', async (_name, raw) => {
    const m = mock({ library: raw })
    const failure = await createEngine(m.platform).then(() => null, (e: unknown) => e)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toMatch(/聊天记录/)
    expect((failure as Error).message).not.toContain(STORED_TEXT)
    await wait(10)
    expect(m.writes).toEqual([])
    expect(m.store.get('library')).toBe(raw)
  })
})

describe('service addresses with a user name or password', () => {
  const bad = ['https://user:pass@api.example.test/v1', 'https://user@api.example.test/v1', 'http://u:p@127.0.0.1:9/v1']

  it('are refused by checkUrl, apiRoot and originOf with a message that does not repeat the address', () => {
    for (const url of bad) {
      for (const fn of [checkUrl, apiRoot, originOf]) {
        let thrown: unknown
        try {
          fn(url)
        } catch (e) {
          thrown = e
        }
        expect(thrown).toBeInstanceOf(SafeError)
        expect((thrown as Error).message).toBe('服务地址中不能包含用户名或密码')
      }
    }
    expect(apiRoot('https://api.example.test')).toBe('https://api.example.test/v1')
  })

  it('stop setKey, model listing and chat before anything is stored or sent', async () => {
    const m = mock()
    const engine = await createEngine(m.platform)
    const provider = { ...engine.getSnapshot().providers[0], baseUrl: bad[0] }
    engine.saveProvider(provider)
    await wait(10)
    m.writes.length = 0
    await expect(engine.setKey(provider.id, 'sk-fake-credential-url')).rejects.toThrow('服务地址中不能包含用户名或密码')
    expect(m.secrets.size).toBe(0)
    expect(m.writes.filter((n) => n.startsWith('api:') || n.startsWith('origin:'))).toEqual([])
    expect(await engine.hasKey(provider.id)).toBe(false)

    // A key stored before the address changed is not sent either.
    m.secrets.set(`api:${provider.id}`, 'sk-fake-earlier')
    m.store.set(`origin:${provider.id}`, 'https://api.example.test')
    await expect(engine.fetchModels(provider.id)).rejects.toThrow('服务地址中不能包含用户名或密码')
    const assistant = engine.getSnapshot().assistants[0]
    engine.saveAssistant({ ...assistant, providerId: provider.id, model: 'fake-model' })
    await engine.send('你好')
    const reply = engine.getSnapshot().messages.find((x) => x.role === 'assistant')
    expect(reply?.status).toBe('error')
    expect(reply?.error).toBe('服务地址中不能包含用户名或密码')
    expect(m.fetched).toEqual([])
  })
})

describe('a key bound to an earlier address', () => {
  const A = 'https://api.a.example.test/v1'
  const B = 'https://api.b.example.test/v1'

  /** A library change applied by sync moves `p1` to B; the local key stays bound to A. */
  async function moved() {
    const m = mock()
    const engine = await createEngine(m.platform)
    const p1: Provider = { id: 'p1', updated: 1, name: '服务一', baseUrl: A, models: [] }
    const p2: Provider = { id: 'p2', updated: 1, name: '服务二', baseUrl: A, models: [] }
    engine.saveProvider(p1)
    engine.saveProvider(p2)
    await engine.setKey('p1', 'sk-fake-old-a')
    await engine.setKey('p2', 'sk-fake-other')
    const incoming: Library = { providers: [{ ...p1, baseUrl: B, updated: Date.now() + 60_000 }], assistants: [], presets: [], topics: [], messages: [] }
    await engine.applyLibrary(incoming)
    return { m, engine }
  }

  it('is reported as stored but not usable, and is never sent to the new address', async () => {
    const { m, engine } = await moved()
    expect(engine.getSnapshot().providers.find((p) => p.id === 'p1')?.baseUrl).toBe(B)
    expect(await engine.hasKey('p1')).toBe(false)
    expect(await engine.hasStoredKey!('p1')).toBe(true)
    expect(await engine.hasKey('p2')).toBe(true)
    await expect(engine.fetchModels('p1')).rejects.toThrow('服务地址已变更，请重新填写 API Key')
    expect(m.fetched).toEqual([])
  })

  it('can be cleared without touching other providers, and a new key then works', async () => {
    const { m, engine } = await moved()
    const before = engine.getSnapshot().keyRevision ?? 0
    await engine.setKey('p1', '')
    expect(await engine.hasStoredKey!('p1')).toBe(false)
    expect(m.secrets.has('api:p1')).toBe(false)
    expect(m.store.get('origin:p1')).toBe('')
    expect(m.secrets.get('api:p2')).toBe('sk-fake-other')
    expect(await engine.hasKey('p2')).toBe(true)
    expect(engine.getSnapshot().keyRevision).toBe(before + 1)

    await engine.setKey('p1', 'sk-fake-new-b')
    expect(await engine.hasKey('p1')).toBe(true)
    expect(m.store.get('origin:p1')).toBe('https://api.b.example.test')
  })

  it('reports no stored key for a provider without one', async () => {
    const m = mock()
    const engine = await createEngine(m.platform)
    expect(await engine.hasStoredKey!(engine.getSnapshot().providers[0].id)).toBe(false)
    expect(await engine.hasStoredKey!('missing')).toBe(false)
  })
})

describe('errorSeq', () => {
  it('increases for every raised error, even with the same text, and not for a successful operation', async () => {
    const engine = await createEngine(mock({ library: null }).platform)
    engine.chooseTopic('missing')
    const first = engine.getSnapshot()
    expect(first.error).toBe('话题不存在')
    engine.renameTopic(first.topicId, '改名成功')
    expect(engine.getSnapshot().errorSeq).toBe(first.errorSeq)
    engine.chooseTopic('missing')
    expect(engine.getSnapshot().error).toBe(first.error)
    expect(engine.getSnapshot().errorSeq).toBe(first.errorSeq! + 1)
  })
})
