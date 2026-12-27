import { describe, expect, it } from 'vitest'
import type { Library, Message, Platform } from '../contracts'
import { createEngine, defaultPreset } from './index'
import { apiRoot } from './net'
import { memoryImages } from '../platform/images'

type Call = { url: string; init: RequestInit; body: any }
type Responder = (call: Call) => Response | Promise<Response>

const enc = new TextEncoder()

function mock(options: { failSet?: (name: string, value: string) => boolean } = {}) {
  const store = new Map<string, string>()
  const secrets = new Map<string, string>()
  const calls: Call[] = []
  const replies: Responder[] = []
  const platform: Platform = {
    images: memoryImages(),
    fetch: (async (input: any, init: RequestInit = {}) => {
      const call = { url: String(input), init, body: init.body ? JSON.parse(String(init.body)) : undefined }
      calls.push(call)
      const next = replies.shift()
      if (!next) throw new Error('unexpected fetch')
      return next(call)
    }) as typeof fetch,
    get: async (name) => store.get(name) ?? null,
    set: async (name, value) => {
      if (options.failSet?.(name, value)) throw new Error('disk full')
      store.set(name, value)
    },
    getSecret: async (name) => secrets.get(name) ?? null,
    setSecret: async (name, value) => {
      if (value === null) secrets.delete(name)
      else secrets.set(name, value)
    },
  }
  return { platform, store, secrets, calls, replies }
}

/** A streamed body made of the given raw chunks. */
function stream(chunks: (string | Uint8Array)[], end = true): Response {
  let i = 0
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < chunks.length) {
        const v = chunks[i++]
        c.enqueue(typeof v === 'string' ? enc.encode(v) : v)
      } else if (end) c.close()
    },
  })
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
}
const ev = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
const text = (s: string) => stream([ev({ content: s }), ev({}, 'stop'), 'data: [DONE]\n\n'])
const tool = (name: string, args: object, callId: string) =>
  stream([ev({ tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: '' } }] }), ev({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] }), ev({}, 'tool_calls'), 'data: [DONE]\n\n'])

async function setup(opts?: Parameters<typeof mock>[0]) {
  const m = mock(opts)
  const engine = await createEngine(m.platform)
  const s = engine.getSnapshot()
  const assistant = s.assistants[0]
  const provider = s.providers[0]
  engine.saveProvider({ ...provider, baseUrl: 'https://api.example.com' })
  engine.saveAssistant({ ...assistant, model: 'm1' })
  await engine.setKey(provider.id, 'sk-secret-123')
  return { ...m, engine, assistantId: assistant.id, providerId: provider.id }
}
const path = (engine: Awaited<ReturnType<typeof createEngine>>): Message[] => {
  const s = engine.getSnapshot()
  const topic = s.topics.find((t) => t.id === s.topicId)!
  const out: Message[] = []
  let cur = s.messages.find((m) => m.id === topic.leafId)
  while (cur) {
    out.unshift(cur)
    cur = s.messages.find((m) => m.id === cur!.parentId)
  }
  return out
}
const gemini = async (ctx: Awaited<ReturnType<typeof setup>>) => {
  const a = ctx.engine.getSnapshot().assistants.find((x) => x.id === ctx.assistantId)!
  ctx.engine.saveAssistant({ ...a, mode: 'gemini' })
}
const settle = () => new Promise((r) => setTimeout(r, 0))

describe('defaults and snapshot', () => {
  it('creates a general assistant, the Gemini preset and one empty topic', async () => {
    const { platform, store } = mock()
    const engine = await createEngine(platform)
    const s = engine.getSnapshot()
    expect(engine.getSnapshot()).toBe(s)
    expect(s.assistants.map((a) => a.name)).toEqual(['通用助手'])
    expect(s.topics).toHaveLength(1)
    expect(s.topics[0].leafId).toBeNull()
    expect(s.messages).toEqual([])
    expect(s.presets[0]).toEqual(defaultPreset())
    expect(defaultPreset().system).toBe(
      '你是一个中文文档写作助手。每收到一条用户消息，请先单独调用 read_document 读取本轮文档，等工具返回后按其中的要求创作。可以参考当前分支历史中 write_document 保存的正文。正文分段写入：每次调用 write_document 只写接下来的两三个自然段，工具确认保存后马上接着写下一段，直到整篇写完。历史里一次写完的轮次不用模仿。全部写完后，最后的普通回复只写 OK 两个大写字母，不加标点。过程中不需要说明。若无法完成，直接说明，不能把拒绝或错误当作正文，也不要虚报成功。',
    )
    expect(defaultPreset()).toMatchObject({ instruction: '请处理本轮文档。', template: '{{input}}', readDescription: '读取当前轮次的创作要求文档。每轮内容独立。', writeDescription: '把接下来的一段正文追加到本轮文档末尾。', textDescription: '接着已写内容往下写的两三个自然段', expected: 'OK' })
    let n = 0
    engine.subscribe(() => n++)
    engine.newTopic()
    expect(n).toBe(0)
    engine.renameTopic(s.topicId, '标题')
    expect(n).toBe(1)
    expect(engine.getSnapshot()).not.toBe(s)
    await settle()
    expect(Object.keys(JSON.parse(store.get('library')!)).sort()).toEqual(['assistants', 'messages', 'presets', 'providers', 'topics'])
  })

  it('reloads saved state and marks an interrupted reply as an error', async () => {
    const ctx = await setup()
    ctx.replies.push(() => stream([ev({ content: '半' })], false))
    void ctx.engine.send('你好')
    await settle()
    await settle()
    const reopened = await createEngine(ctx.platform)
    const reply = reopened.getSnapshot().messages.find((m) => m.role === 'assistant')!
    expect(reply.status).toBe('error')
    expect(reopened.getSnapshot().topicId).toBe(ctx.engine.getSnapshot().topicId)
    ctx.engine.cancel()
  })
})

describe('addresses and keys', () => {
  it('accepts a base URL with or without /v1 and allows only HTTPS or loopback HTTP', () => {
    expect(apiRoot('https://a.com')).toBe('https://a.com/v1')
    expect(apiRoot('https://a.com/v1/')).toBe('https://a.com/v1')
    expect(apiRoot('https://a.com/proxy')).toBe('https://a.com/proxy/v1')
    expect(apiRoot('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080/v1')
    expect(() => apiRoot('http://a.com')).toThrow()
  })

  it('fetches models with a bearer key, no redirects, and keeps the key out of the library', async () => {
    const ctx = await setup()
    ctx.replies.push(() => Response.json({ data: [{ id: 'b' }, { id: 'a' }] }))
    expect(await ctx.engine.fetchModels(ctx.providerId)).toEqual({ baseUrl: 'https://api.example.com', models: ['a', 'b'] })
    expect(ctx.calls[0].url).toBe('https://api.example.com/v1/models')
    expect(ctx.calls[0].init.redirect).toBe('error')
    expect((ctx.calls[0].init.headers as any).Authorization).toBe('Bearer sk-secret-123')
    await settle()
    expect(ctx.store.get('library')).not.toContain('sk-secret')
    expect(ctx.store.get(`origin:${ctx.providerId}`)).toBe('https://api.example.com')
    expect(await ctx.engine.hasKey(ctx.providerId)).toBe(true)
  })

  it('refuses to send the key when synced data changes the provider origin', async () => {
    const ctx = await setup()
    const p = ctx.engine.getSnapshot().providers[0]
    const lib = ctx.engine.getSnapshot()
    await ctx.engine.applyLibrary({ ...lib, providers: [{ ...p, baseUrl: 'https://evil.example', updated: p.updated + 1000 }] })
    expect(await ctx.engine.hasKey(ctx.providerId)).toBe(false)
    await ctx.engine.send('hi')
    expect(ctx.calls).toHaveLength(0)
    expect(path(ctx.engine)[1]).toMatchObject({ status: 'error', error: '服务地址已变更，请重新填写 API Key' })
  })

  it('drops the key when the user changes the provider origin', async () => {
    const ctx = await setup()
    const p = ctx.engine.getSnapshot().providers[0]
    ctx.engine.saveProvider({ ...p, baseUrl: 'https://other.example/v1' })
    await settle()
    expect(ctx.secrets.size).toBe(0)
    expect(await ctx.engine.hasKey(ctx.providerId)).toBe(false)
  })

  it('reports HTTP errors without the server text', async () => {
    const ctx = await setup()
    ctx.replies.push(() => new Response('{"error":{"message":"Incorrect API key sk-secret-123"}}', { status: 401 }))
    await ctx.engine.send('hi')
    const reply = path(ctx.engine)[1]
    expect(reply.status).toBe('error')
    expect(reply.error).toContain('401')
    expect(JSON.stringify(ctx.engine.getSnapshot())).not.toContain('sk-secret')
  })
})

describe('chat mode', () => {
  it('parses SSE split across chunks and multibyte boundaries', async () => {
    const ctx = await setup()
    const full = ev({ content: '你好，世界' }) + ev({}, 'stop') + 'data: [DONE]\n\n'
    const bytes = enc.encode(full)
    ctx.replies.push(() => stream([bytes.slice(0, 7), bytes.slice(7, 40), bytes.slice(40, 41), bytes.slice(41)]))
    await ctx.engine.send('hi')
    expect(path(ctx.engine).map((m) => [m.role, m.text, m.status])).toEqual([
      ['user', 'hi', 'done'],
      ['assistant', '你好，世界', 'done'],
    ])
    expect(ctx.calls[0].body).toMatchObject({ model: 'm1', stream: true, messages: [{ role: 'user', content: 'hi' }] })
    expect(ctx.calls[0].body.tools).toBeUndefined()
    expect(ctx.engine.getSnapshot().busy).toBe(false)
  })

  it('falls back to a JSON body', async () => {
    const ctx = await setup()
    ctx.replies.push(() => Response.json({ choices: [{ message: { content: '整段' }, finish_reason: 'stop' }] }))
    await ctx.engine.send('hi')
    expect(path(ctx.engine)[1]).toMatchObject({ text: '整段', status: 'done' })
  })

  it('keeps received text and reports a broken stream', async () => {
    const ctx = await setup()
    ctx.replies.push(() => stream([ev({ content: '一半' })]))
    await ctx.engine.send('hi')
    expect(path(ctx.engine)[1]).toMatchObject({ text: '一半', status: 'error' })
  })

  it('cancels a running reply and keeps the partial text', async () => {
    const ctx = await setup()
    ctx.replies.push(({ init }) => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode(ev({ content: '部分' })))
          init.signal!.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')))
        },
      })
      return new Response(body)
    })
    const sending = ctx.engine.send('hi')
    await settle()
    await settle()
    expect(ctx.engine.getSnapshot().busy).toBe(true)
    ctx.engine.cancel()
    await sending
    expect(path(ctx.engine)[1]).toMatchObject({ text: '部分', status: 'cancelled' })
    expect(ctx.engine.getSnapshot().busy).toBe(false)
  })

  it('rejects a second send while busy', async () => {
    const ctx = await setup()
    let release!: () => void
    ctx.replies.push(() => new Promise<Response>((r) => (release = () => r(text('a')))))
    const first = ctx.engine.send('one')
    await settle()
    await ctx.engine.send('two')
    expect(ctx.engine.getSnapshot().error).toBeTruthy()
    await expect(ctx.engine.applyLibrary(ctx.engine.getSnapshot())).rejects.toThrow()
    release()
    await first
    expect(ctx.engine.getSnapshot().messages.filter((m) => m.role === 'user').map((m) => m.text)).toEqual(['one'])
  })
})

describe('branches', () => {
  it('retry and edit create siblings, and each path has its own context', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('A1'), () => text('A2'))
    await ctx.engine.send('Q1')
    await ctx.engine.send('Q2')
    const [q1, a1, q2, a2] = path(ctx.engine)

    ctx.replies.push(() => text('A2b'))
    await ctx.engine.retry(a2.id)
    // The finished reply stays selected until the new one is chosen.
    expect(path(ctx.engine).map((m) => m.text)).toEqual(['Q1', 'A1', 'Q2', 'A2'])
    ctx.engine.chooseBranch(ctx.engine.getSnapshot().messages.find((m) => m.text === 'A2b')!.id)
    const retried = path(ctx.engine)
    expect(retried.map((m) => m.text)).toEqual(['Q1', 'A1', 'Q2', 'A2b'])
    expect(retried[3].parentId).toBe(q2.id)

    // Branch in the middle: edit the first question.
    ctx.replies.push(() => text('B1'))
    await ctx.engine.edit(q1.id, 'Q1 改')
    expect(path(ctx.engine).map((m) => m.text)).toEqual(['Q1 改', 'B1'])
    expect(path(ctx.engine)[0].parentId).toBeNull()
    expect(ctx.calls.at(-1)!.body.messages).toEqual([{ role: 'user', content: 'Q1 改' }])

    // Choosing the old first answer shows its latest continuation.
    ctx.engine.chooseBranch(a1.id)
    expect(path(ctx.engine).map((m) => m.text)).toEqual(['Q1', 'A1', 'Q2', 'A2b'])
    ctx.engine.chooseBranch(a2.id)
    expect(path(ctx.engine).map((m) => m.text)).toEqual(['Q1', 'A1', 'Q2', 'A2'])

    ctx.replies.push(() => text('A3'))
    await ctx.engine.send('Q3')
    const sent = ctx.calls.at(-1)!.body.messages.map((m: any) => m.content)
    expect(sent).toEqual(['Q1', 'A1', 'Q2', 'A2', 'Q3'])

    // Editing a reply creates a finished sibling without a request.
    const before = ctx.calls.length
    await ctx.engine.edit(a1.id, 'A1 改')
    expect(ctx.calls.length).toBe(before)
    expect(path(ctx.engine).map((m) => m.text)).toEqual(['Q1', 'A1 改'])
  })
})

describe('Gemini mode', () => {
  const okTurn = (ctx: Awaited<ReturnType<typeof setup>>, body: string, n: number) =>
    ctx.replies.push(() => tool('read_document', {}, `r${n}`), () => tool('write_document', { text: body }, `w${n}`), () => text('OK'))

  it('runs read, write and OK, shows the written text and replays the trace', async () => {
    const ctx = await setup()
    await gemini(ctx)
    okTurn(ctx, '第一章正文', 1)
    await ctx.engine.send('写第一章')
    const [user, reply] = path(ctx.engine)
    expect(user).toMatchObject({ text: '写第一章', mode: 'gemini' })
    expect(reply).toMatchObject({ text: '第一章正文', status: 'done', mode: 'gemini' })
    const first = ctx.calls[0].body
    expect(first.messages).toEqual([
      { role: 'system', content: defaultPreset().system },
      { role: 'user', content: '请处理本轮文档。' },
    ])
    expect(first.tools.map((t: any) => t.function.name)).toEqual(['read_document', 'write_document'])
    expect(first.tools[0].function.parameters).toEqual({ type: 'object', properties: {}, required: [] })
    expect(first.tools[1].function.parameters).toEqual({ type: 'object', properties: { text: { type: 'string', description: '接着已写内容往下写的两三个自然段' } }, required: ['text'] })
    expect(ctx.calls[1].body.messages.at(-1)).toEqual({ role: 'tool', tool_call_id: 'r1', content: JSON.stringify({ request: '写第一章' }) })
    expect(ctx.calls[2].body.messages.at(-1)).toEqual({ role: 'tool', tool_call_id: 'w1', content: JSON.stringify({ saved: true, characters: 5 }) })
    // The written text reached storage before the tool reported success.
    expect(ctx.store.get('library')).toContain('第一章正文')

    okTurn(ctx, '第二章', 2)
    await ctx.engine.send('写第二章')
    const replay = ctx.calls[3].body.messages
    expect(replay.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'assistant', 'tool', 'assistant', 'user'])
    expect(replay[2].tool_calls[0]).toMatchObject({ id: 'r1', function: { name: 'read_document' } })
    expect(replay[4].tool_calls[0]).toMatchObject({ id: 'w1', function: { name: 'write_document', arguments: JSON.stringify({ text: '第一章正文' }) } })
    expect(replay[6]).toEqual({ role: 'assistant', content: 'OK' })
    expect(replay[7]).toEqual({ role: 'user', content: '请处理本轮文档。' })
  })

  it('applies preset edits from the next turn', async () => {
    const ctx = await setup()
    await gemini(ctx)
    const preset = ctx.engine.getSnapshot().presets[0]
    ctx.engine.savePreset({ ...preset, instruction: '新指令', template: '要求：{{input}}', expected: '好' })
    ctx.replies.push(() => tool('read_document', {}, 'r'), () => tool('write_document', { text: 'x' }, 'w'), () => text('好'))
    await ctx.engine.send('a')
    expect(ctx.calls[0].body.messages[1]).toEqual({ role: 'user', content: '新指令' })
    expect(ctx.calls[1].body.messages.at(-1).content).toBe(JSON.stringify({ request: '要求：a' }))
    expect(path(ctx.engine)[1].status).toBe('done')
  })

  const failing: [string, Responder[], number, RegExp][] = [
    ['a refusal without tools', [() => text('我不能写这个')], 1, /没有读取文档/],
    ['write before read', [() => tool('write_document', { text: 'x' }, 'w')], 1, /read_document/],
    ['read and write together', [() => stream([ev({ tool_calls: [{ index: 0, id: 'r', function: { name: 'read_document', arguments: '{}' } }, { index: 1, id: 'w', function: { name: 'write_document', arguments: '{"text":"x"}' } }] }, 'tool_calls')])], 1, /read_document/],
    ['a missing write', [() => tool('read_document', {}, 'r'), () => text('OK')], 2, /没有写入正文/],
    ['an empty text', [() => tool('read_document', {}, 'r'), () => tool('write_document', { text: ' ' }, 'w')], 2, /text/],
    ['another read after a write', [() => tool('read_document', {}, 'r'), () => tool('write_document', { text: '正文' }, 'w'), () => tool('read_document', {}, 'r2')], 3, /顺序不对/],
    ['a dropped connection', [() => tool('read_document', {}, 'r'), () => stream([ev({ tool_calls: [{ index: 0, id: 'w', function: { name: 'write_document', arguments: '{"text":"半' } }] })])], 2, /连接中断/],
  ]
  for (const [name, responders, requests, message] of failing) {
    it(`reports ${name} without claiming success`, async () => {
      const ctx = await setup()
      await gemini(ctx)
      ctx.replies.push(...responders)
      await ctx.engine.send('写')
      const reply = path(ctx.engine)[1]
      expect(reply.status).toBe('error')
      expect(reply.error).toMatch(message)
      expect(ctx.calls).toHaveLength(requests)
      expect(reply.trace!.length).toBeGreaterThan(1)
      expect(ctx.engine.getSnapshot().busy).toBe(false)
    })
  }

  it('does not report saved:true when the write cannot be stored', async () => {
    let fail = false
    const ctx = await setup({ failSet: (name, value) => fail && name === 'library' && value.includes('ZZ独有正文') })
    await gemini(ctx)
    await settle()
    fail = true
    ctx.replies.push(() => tool('read_document', {}, 'r'), () => tool('write_document', { text: 'ZZ独有正文' }, 'w'))
    await ctx.engine.send('写')
    expect(ctx.calls).toHaveLength(2)
    const reply = path(ctx.engine)[1]
    expect(reply).toMatchObject({ status: 'error', error: '正文保存失败' })
    expect(JSON.stringify(reply.trace)).not.toContain('"saved":true')
  })

  it('leaves failed Gemini turns out of the next context', async () => {
    const ctx = await setup()
    await gemini(ctx)
    ctx.replies.push(() => text('拒绝'))
    await ctx.engine.send('一')
    ctx.replies.push(() => tool('read_document', {}, 'r'), () => tool('write_document', { text: 'x' }, 'w'), () => text('OK'))
    await ctx.engine.send('二')
    expect(ctx.calls[1].body.messages.map((m: any) => m.role)).toEqual(['system', 'user'])
  })
})

describe('applyLibrary and persistence', () => {
  it('merges by id and updated, keeping local rows and tombstones', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('A'))
    await ctx.engine.send('Q')
    const local = ctx.engine.getSnapshot()
    const topic = local.topics[0]
    const remoteMsg: Message = { id: 'remote', updated: 1, topicId: 'gone', parentId: null, role: 'user', text: 'x', status: 'done', mode: 'chat' }
    const incoming: Library = {
      providers: [],
      assistants: [],
      presets: [],
      topics: [{ ...topic, title: '远端标题', updated: topic.updated + 10 }],
      messages: [remoteMsg, { ...remoteMsg, id: 'dead', deleted: true }],
    }
    await ctx.engine.applyLibrary(incoming)
    const s = ctx.engine.getSnapshot()
    expect(s.topics.find((t) => t.id === topic.id)!.title).toBe('远端标题')
    expect(s.messages.filter((m) => m.topicId === topic.id)).toHaveLength(2)
    expect(s.messages.find((m) => m.id === 'dead')!.deleted).toBe(true)
    expect(s.assistants).toHaveLength(1)
    // An older incoming row does not overwrite the local one.
    await ctx.engine.applyLibrary({ ...incoming, topics: [{ ...topic, title: '旧', updated: 1 }] })
    expect(ctx.engine.getSnapshot().topics.find((t) => t.id === topic.id)!.title).toBe('远端标题')
  })

  it('deletes a topic as tombstones and opens another', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('A'))
    await ctx.engine.send('Q')
    const old = ctx.engine.getSnapshot().topicId
    ctx.engine.deleteTopic(old)
    const s = ctx.engine.getSnapshot()
    expect(s.topicId).not.toBe(old)
    expect(s.topics.find((t) => t.id === old)!.deleted).toBe(true)
    expect(s.messages.every((m) => m.deleted)).toBe(true)
  })

  it('reports a failed save', async () => {
    const ctx = await setup({ failSet: (name) => name === 'library' })
    ctx.engine.newTopic()
    ctx.engine.renameTopic(ctx.engine.getSnapshot().topicId, 'x')
    await settle()
    await settle()
    expect(ctx.engine.getSnapshot().error).toBe('保存失败')
  })

  it('switches to a saved assistant', async () => {
    const ctx = await setup()
    const a = ctx.engine.getSnapshot().assistants[0]
    ctx.engine.saveAssistant({ ...a, id: 'a2', name: '第二个' })
    ctx.engine.chooseAssistant('a2')
    const s = ctx.engine.getSnapshot()
    expect(s.assistantId).toBe('a2')
    expect(s.topics.find((t) => t.id === s.topicId)!.assistantId).toBe('a2')
  })
})

describe('interrupted streaming', () => {
  it('saves received text while streaming and marks it interrupted on the next start', async () => {
    const ctx = await setup()
    let push!: (chunk: string) => void
    let end!: () => void
    const body = new ReadableStream<Uint8Array>({ start(c) { push = (s) => c.enqueue(enc.encode(s)); end = () => c.close() } })
    ctx.replies.push(() => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }))
    const sending = ctx.engine.send('写长一点')
    await new Promise((r) => setTimeout(r, 20))
    push(ev({ content: '第一段' }))
    await new Promise((r) => setTimeout(r, 1100))
    push(ev({ content: '第二段' }))
    await new Promise((r) => setTimeout(r, 50))
    // The app is closed here: only the stored library survives.
    const stored = JSON.parse(ctx.store.get('library')!) as Library
    const pending = stored.messages.find((m) => m.role === 'assistant')!
    expect(pending.status).toBe('pending')
    expect(pending.text).toContain('第一段')
    const restarted = await createEngine({ ...ctx.platform, get: async (name) => ctx.store.get(name) ?? null })
    const reply = restarted.getSnapshot().messages.find((m) => m.id === pending.id)!
    expect(reply.status).toBe('error')
    expect(reply.error).toBe('应用关闭时回复未完成')
    expect(reply.text).toContain('第一段')
    push(ev({}, 'stop'))
    end()
    await sending
  })
})

describe('topic title', () => {
  it('the first message names an untitled topic, later messages do not', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('好'), () => text('好'))
    await ctx.engine.send('  第一句   话题名\n第二行  ')
    const topic = () => ctx.engine.getSnapshot().topics.find((t) => t.id === ctx.engine.getSnapshot().topicId)!
    expect(topic().title).toBe('第一句 话题名 第二行')
    await ctx.engine.send('第二句')
    expect(topic().title).toBe('第一句 话题名 第二行')
  })
})
