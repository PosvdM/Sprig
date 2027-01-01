// When a reply counts as complete, what a failed connection does to it, and how a reply that broke off is replayed.
import { describe, expect, it, vi } from 'vitest'
import type { Library, Message, Platform, Snapshot } from '../contracts'
import { mergeLibraries } from '../sync/merge'
import { messageFinishedAt, parseRemoteLibraryDocument, serializeLibraryDocument } from '../sync/schema'
import { MAX_WRITES, RECONNECT_MS, createEngine, traceComplete, writtenTrace } from './index'
import { memoryImages } from '../platform/images'

type Call = { url: string; init: RequestInit; body: any }
type Responder = (call: Call) => Response | Promise<Response>

const enc = new TextEncoder()
const settle = () => new Promise((r) => setTimeout(r, 0))
const until = async (check: () => boolean) => {
  for (let i = 0; i < 500 && !check(); i++) await new Promise((r) => setTimeout(r, 2))
  expect(check()).toBe(true)
}

function mock(store = new Map<string, string>(), secrets = new Map<string, string>()) {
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

const ev = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
const usageEv = (prompt: number, cached: number) => `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: prompt, prompt_tokens_details: { cached_tokens: cached } } })}\n\n`
const DONE = 'data: [DONE]\n\n'
/** A streamed body that sends each chunk on its own read and then closes; without `[DONE]` it is a dropped connection. */
function stream(chunks: string[]): Response {
  let i = 0
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < chunks.length) c.enqueue(enc.encode(chunks[i++]))
      else c.close()
    },
  })
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
}
/** Sends the chunks, then waits until `release` is called or the request is stopped. */
function held(call: Call, chunks: string[]) {
  let release!: (more?: string[]) => void
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const chunk of chunks) c.enqueue(enc.encode(chunk))
      call.init.signal!.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')))
      release = (more = []) => {
        for (const chunk of more) c.enqueue(enc.encode(chunk))
        c.close()
      }
    },
  })
  return { response: new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }), release }
}
const text = (s: string, ...usage: string[]) => stream([ev({ content: s }), ev({}, 'stop'), ...usage, DONE])
const callEv = (name: string, args: string, id: string) => ev({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: args } }] })
const tool = (name: string, args: object, id: string, ...usage: string[]) => stream([callEv(name, JSON.stringify(args), id), ev({}, 'tool_calls'), ...usage, DONE])
const read = (id = 'r', ...usage: string[]) => tool('read_document', {}, id, ...usage)
const write = (body: string, id = 'w', ...usage: string[]) => tool('write_document', { text: body }, id, ...usage)
const refused = (): Response => {
  throw new TypeError('网络请求失败')
}

async function setup(m = mock()) {
  const engine = await createEngine(m.platform)
  const s = engine.getSnapshot()
  engine.saveProvider({ ...s.providers[0], baseUrl: 'https://api.example.com' })
  engine.saveAssistant({ ...s.assistants[0], model: 'm1' })
  await engine.setKey(s.providers[0].id, 'sk-secret-123')
  return { ...m, engine, assistantId: s.assistants[0].id }
}
type Ctx = Awaited<ReturnType<typeof setup>>
const snap = (ctx: Ctx) => ctx.engine.getSnapshot()
const setMode = (ctx: Ctx, mode: 'chat' | 'gemini') => ctx.engine.saveAssistant({ ...snap(ctx).assistants.find((a) => a.id === ctx.assistantId)!, mode })
const path = (ctx: Ctx): Message[] => {
  const s = snap(ctx)
  const out: Message[] = []
  let cur = s.messages.find((m) => m.id === s.topics.find((t) => t.id === s.topicId)!.leafId)
  while (cur) {
    out.unshift(cur)
    cur = s.messages.find((m) => m.id === cur!.parentId)
  }
  return out
}
const last = (ctx: Ctx) => path(ctx).at(-1)!
const stored = (ctx: Ctx) => JSON.parse(ctx.store.get('library')!) as Library
const storedReply = (ctx: Ctx) => stored(ctx).messages.find((m) => m.id === last(ctx).id)!
const sent = (call: Call) => call.body.messages as any[]
const reopen = async (ctx: Ctx): Promise<Ctx> => {
  const m = mock(new Map(ctx.store), ctx.secrets)
  return { ...m, engine: await createEngine(m.platform), assistantId: ctx.assistantId }
}
/** Records each distinct `generation.stage` a view sees from now on. */
const stagesOf = (ctx: Ctx) => {
  const seen: (string | undefined)[] = []
  ctx.engine.subscribe(() => {
    const { generation } = snap(ctx)
    if (generation && (!seen.length || seen.at(-1) !== generation.stage)) seen.push(generation.stage)
  })
  return seen
}
/** Runs `action` without really waiting before a request is sent again. */
const hurry = async (action: () => Promise<unknown>) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let running = true
  try {
    const done = action().finally(() => (running = false))
    while (running) {
      await new Promise((r) => setImmediate(r))
      await vi.advanceTimersByTimeAsync(RECONNECT_MS)
    }
    await done
  } finally {
    vi.useRealTimers()
  }
}

describe('finishedAt', () => {
  it('is the time the text was complete, and absent until then', async () => {
    const ctx = await setup()
    const seen: Message[] = []
    ctx.engine.subscribe(() => {
      const m = snap(ctx).messages.find((x) => x.role === 'assistant')
      if (m) seen.push(m)
    })
    let reply!: ReturnType<typeof held>
    ctx.replies.push((call) => (reply = held(call, [ev({ content: '一' })])).response)
    const sending = ctx.engine.send('Q')
    await until(() => last(ctx).text === '一')
    await new Promise((r) => setTimeout(r, 20))
    const before = Date.now()
    reply.release([ev({ content: '二' }), ev({}, 'stop'), DONE])
    await sending
    const [q, a] = path(ctx)
    expect(a).toMatchObject({ status: 'done', text: '一二' })
    expect(a.finishedAt).toBeGreaterThanOrEqual(before)
    expect(a.finishedAt).toBeLessThanOrEqual(Date.now())
    expect(a.finishedAt).toBeGreaterThan(a.sentAt!)
    expect('finishedAt' in q).toBe(false)
    expect(seen.filter((m) => m.status === 'pending' && m.text !== '一二').every((m) => !('finishedAt' in m))).toBe(true)
    expect(storedReply(ctx).finishedAt).toBe(a.finishedAt)
  })

  it('is recorded on failed, stopped and unsent replies', async () => {
    const ctx = await setup()
    ctx.replies.push(() => new Response('{}', { status: 500 }))
    await ctx.engine.send('失败')
    expect(last(ctx)).toMatchObject({ status: 'error', finishedAt: expect.any(Number) })

    ctx.replies.push((call) => held(call, [ev({ content: '半' })]).response)
    const sending = ctx.engine.send('停止')
    await until(() => last(ctx).text === '半')
    ctx.engine.cancel()
    await sending
    expect(last(ctx)).toMatchObject({ status: 'cancelled', finishedAt: expect.any(Number) })

    ctx.engine.saveAssistant({ ...snap(ctx).assistants[0], model: '' })
    await ctx.engine.send('没有模型')
    expect(last(ctx)).toMatchObject({ status: 'error', finishedAt: last(ctx).sentAt })
  })

  it('is the last save of a reply interrupted by closing the app', async () => {
    const ctx = await setup()
    ctx.replies.push((call) => held(call, [ev({ content: '半' })]).response)
    const sending = ctx.engine.send('Q')
    await until(() => last(ctx).text === '半')
    const saved = storedReply(ctx)
    expect(saved.status).toBe('pending')
    const again = await reopen(ctx)
    expect(last(again)).toMatchObject({ status: 'error', finishedAt: saved.updated })
    ctx.engine.cancel()
    await sending
  })

  it('is the save time of an edited copy, and is kept by a fork', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('A'))
    await ctx.engine.send('Q')
    const original = last(ctx)
    ctx.engine.forkTopic(original.id)
    expect(last(ctx)).toMatchObject({ text: 'A', finishedAt: original.finishedAt })
    expect('finishedAt' in path(ctx)[0]).toBe(false)
    await ctx.engine.edit(last(ctx).id, '改')
    const copy = last(ctx)
    expect(copy.text).toBe('改')
    expect(copy.finishedAt).toBe(copy.sentAt)
    expect(copy.finishedAt).toBeGreaterThanOrEqual(original.finishedAt!)
    // Replies of older versions have no such time; a fork must not show its own time instead.
    const { finishedAt: _gone, ...old } = original
    ctx.store.set('library', JSON.stringify({ ...stored(ctx), messages: stored(ctx).messages.map((m) => (m.id === old.id ? old : m)) }))
    const again = await reopen(ctx)
    again.engine.forkTopic(old.id)
    expect(last(again).finishedAt).toBe(old.updated)
  })

  it('is dropped when it is invalid or on a message that cannot have it', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('A'))
    await ctx.engine.send('Q')
    const [q, a] = path(ctx)
    for (const bad of [{ ...a, finishedAt: -1 }, { ...a, finishedAt: 1e300 }, { ...a, finishedAt: '1' as any }, { ...q, finishedAt: 5 }]) {
      const lib = { ...stored(ctx), messages: [bad] }
      expect('finishedAt' in parseRemoteLibraryDocument(serializeLibraryDocument(lib)).messages[0]).toBe(false)
      ctx.store.set('library', JSON.stringify(lib))
      expect('finishedAt' in snap(await reopen(ctx)).messages[0]).toBe(false)
    }
    expect(messageFinishedAt({ ...a, status: 'pending' })).toBeUndefined()
    const good = parseRemoteLibraryDocument(serializeLibraryDocument({ ...stored(ctx), messages: [q, a] }))
    expect(good.messages.find((m) => m.id === a.id)!.finishedAt).toBe(a.finishedAt)
  })

  it('is kept when a version without the field syncs the same row', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('A'))
    await ctx.engine.send('Q')
    const local = snap(ctx)
    const legacy: Library = { ...local, messages: local.messages.map(({ finishedAt: _f, ...m }) => m) }
    for (const merged of [mergeLibraries(legacy, local), mergeLibraries(local, legacy)]) expect(merged.messages.find((m) => m.role === 'assistant')!.finishedAt).toBe(last(ctx).finishedAt)
  })
})

describe('a connection that fails before any text', () => {
  it('is tried once more, and only the answered request counts for the cache use', async () => {
    for (const broken of [refused, () => stream([ev({ role: 'assistant', content: '' })]), () => stream([])]) {
      const ctx = await setup()
      const stages = stagesOf(ctx)
      ctx.replies.push(broken, () => text('好', usageEv(100, 60)))
      await hurry(() => ctx.engine.send('Q'))
      expect(last(ctx)).toMatchObject({ status: 'done', text: '好', cacheUsage: { promptTokens: 100, cachedTokens: 60 } })
      expect(last(ctx).error).toBeUndefined()
      expect(ctx.calls).toHaveLength(2)
      expect(ctx.calls[1].body).toEqual(ctx.calls[0].body)
      expect(stages).toEqual([undefined, 'reconnecting', undefined])
    }
  })

  it('waits before it tries again', async () => {
    const ctx = await setup()
    ctx.replies.push(refused, () => text('好'))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const sending = ctx.engine.send('Q')
      const idle = async () => {
        for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
      }
      await idle()
      await vi.advanceTimersByTimeAsync(RECONNECT_MS - 1)
      await idle()
      expect(ctx.calls).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      await sending
      expect(ctx.calls).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('is reported when the second try fails too', async () => {
    for (const [second, message] of [[refused, '无法连接服务，请检查网络后重试'], [() => stream([]), '连接中断，请重试']] as const) {
      const ctx = await setup()
      ctx.replies.push(refused, second, () => text('不应再发'))
      await hurry(() => ctx.engine.send('Q'))
      expect(last(ctx)).toMatchObject({ status: 'error', error: message, text: '' })
      expect(ctx.calls).toHaveLength(2)
      expect(snap(ctx).busy).toBe(false)
      expect(snap(ctx).generation).toBeUndefined()
    }
  })

  it('is not tried again once text was shown, or when the service answered with an error', async () => {
    const cases: [Responder, string, string][] = [
      [() => stream([ev({ content: '一半' })]), '连接中断，已保留收到的内容', '一半'],
      [() => new Response('{}', { status: 502 }), '请求失败（HTTP 502，服务端错误）', ''],
      [() => stream([`data: ${JSON.stringify({ error: { message: 'x' } })}\n\n`]), '服务端在回复过程中报错', ''],
    ]
    for (const [responder, error, body] of cases) {
      const ctx = await setup()
      ctx.replies.push(responder, () => text('不应再发'))
      await ctx.engine.send('Q')
      expect(last(ctx)).toMatchObject({ status: 'error', error, text: body })
      expect(ctx.calls).toHaveLength(1)
    }
  })

  it('counts blank text as no text, which is neither shown nor kept', async () => {
    for (const mode of ['chat', 'gemini'] as const) {
      const ctx = await setup()
      setMode(ctx, mode)
      const blank = () => stream([ev({ reasoning_content: '想' }), mode === 'chat' ? ev({ content: ' \n' }) : callEv('write_document', '{"text":"\\n', 'w')])
      const texts = new Set<string>()
      ctx.engine.subscribe(() => texts.add(last(ctx).text))
      if (mode === 'gemini') ctx.replies.push(() => read())
      ctx.replies.push(blank)
      const sending = ctx.engine.send('Q')
      await until(() => snap(ctx).generation?.stage === 'reconnecting')
      ctx.engine.cancel()
      await sending
      expect(last(ctx)).toMatchObject({ status: 'cancelled', text: '' })

      if (mode === 'gemini') ctx.replies.push(() => read('r2'))
      ctx.replies.push(blank, () => (mode === 'chat' ? text('\n好') : write('\n好', 'w2')))
      if (mode === 'gemini') ctx.replies.push(() => text('OK'))
      await hurry(() => ctx.engine.send('Q'))
      expect(last(ctx)).toMatchObject({ status: 'done', text: '\n好' })
      expect([...texts].filter((t) => t && !t.trim())).toEqual([])
    }
  })

  it('can be stopped while waiting to try again', async () => {
    const ctx = await setup()
    ctx.replies.push(refused, () => text('不应再发'))
    const sending = ctx.engine.send('Q')
    await until(() => snap(ctx).generation?.stage === 'reconnecting')
    ctx.engine.cancel()
    await sending
    expect(last(ctx)).toMatchObject({ status: 'cancelled', text: '' })
    expect(ctx.calls).toHaveLength(1)
    expect(snap(ctx).busy).toBe(false)
  })

  it('is tried again in every request of a Gemini turn that added no text yet, once each', async () => {
    const ctx = await setup()
    setMode(ctx, 'gemini')
    // The arguments of the lost call had begun, but none of the text was there yet; they start over.
    const lost = () => stream([callEv('write_document', '{"te', 'lost')])
    ctx.replies.push(refused, () => read(), lost, () => write('一', 'w1'), refused, () => write('二', 'w2'), () => stream([ev({ content: 'O' })]), () => text('OK'))
    await hurry(() => ctx.engine.send('写'))
    expect(last(ctx)).toMatchObject({ status: 'done', text: '一\n\n二' })
    expect(last(ctx).error).toBeUndefined()
    expect(traceComplete(last(ctx).trace)).toBe(true)
    expect(JSON.stringify(last(ctx).trace)).not.toContain('lost')
    // The lost requests were the 1st, 3rd, 5th and 7th.
    for (const n of [0, 2, 4, 6]) expect(sent(ctx.calls[n + 1]), `request ${n}`).toEqual(sent(ctx.calls[n]))

    ctx.replies.push(() => read('r3'), refused, refused, () => write('不应再发'))
    await hurry(() => ctx.engine.send('再写'))
    expect(last(ctx)).toMatchObject({ status: 'error', error: '无法连接服务，请检查网络后重试', text: '' })
    expect(ctx.replies).toHaveLength(1)
  })

  it('is not tried again once the request added to the text of a Gemini reply', async () => {
    const ctx = await setup()
    setMode(ctx, 'gemini')
    ctx.replies.push(() => read(), () => write('一', 'w1'), () => stream([callEv('write_document', '{"text":"二', 'w2')]), () => write('不应再发'))
    await ctx.engine.send('写')
    expect(last(ctx)).toMatchObject({ status: 'error', error: '连接中断，已保留收到的内容', text: '一\n\n二' })
    expect(ctx.replies).toHaveLength(1)
  })
})

describe('the thinking stage', () => {
  it('lasts from the first reasoning until text arrives and is never stored', async () => {
    for (const field of ['reasoning_content', 'reasoning']) {
      const ctx = await setup()
      const stages = stagesOf(ctx)
      ctx.replies.push(() => stream([ev({ role: 'assistant', content: '' }), ev({ [field]: '先想想' }), ev({ [field]: '再想想' }), ev({ content: '答' }), ev({}, 'stop'), DONE]))
      await ctx.engine.send('Q')
      expect(stages).toEqual([undefined, 'thinking', undefined])
      expect(last(ctx).text).toBe('答')
      expect(ctx.store.get('library')).not.toMatch(/想想|thinking/)
    }
  })

  it('stays between the steps of a Gemini turn', async () => {
    const ctx = await setup()
    setMode(ctx, 'gemini')
    const stages = stagesOf(ctx)
    ctx.replies.push(
      () => stream([ev({ reasoning_content: '读' }), callEv('read_document', '{}', 'r'), ev({}, 'tool_calls'), DONE]),
      () => stream([ev({ reasoning_content: '写' }), callEv('write_document', '{"text":"正文"}', 'w'), ev({}, 'tool_calls'), DONE]),
      () => stream([ev({ reasoning_content: '完' }), ev({ content: 'OK' }), ev({}, 'stop'), DONE]),
    )
    await ctx.engine.send('Q')
    expect(last(ctx).status).toBe('done')
    expect(stages).toEqual([undefined, 'thinking', undefined, 'read', 'thinking', undefined, 'more', 'thinking', 'more'])
  })

  it('gives way to waiting for more once a Gemini reply has text', async () => {
    const ctx = await setup()
    setMode(ctx, 'gemini')
    const stages = stagesOf(ctx)
    const second = () => stream([ev({ role: 'assistant' }), ev({ reasoning_content: '想' }), callEv('write_document', '{"text":"二"}', 'w2'), ev({}, 'tool_calls'), DONE])
    ctx.replies.push(() => read(), () => write('一', 'w1'), refused, second, () => text('OK'))
    await hurry(() => ctx.engine.send('写'))
    expect(last(ctx)).toMatchObject({ status: 'done', text: '一\n\n二' })
    expect(stages).toEqual([undefined, 'read', undefined, 'more', 'reconnecting', 'more', 'thinking', undefined, 'more'])
  })

  it('ends when the model starts to answer, before any text can be shown', async () => {
    const ctx = await setup()
    setMode(ctx, 'gemini')
    let reading!: ReturnType<typeof held>
    let writing!: ReturnType<typeof held>
    ctx.replies.push(
      (call) => (reading = held(call, [ev({ reasoning_content: '读' })])).response,
      (call) => (writing = held(call, [ev({ reasoning_content: '写' }), callEv('write_document', '{"te', 'w')])).response,
      () => text('OK'),
    )
    const stage = () => snap(ctx).generation?.stage
    const sending = ctx.engine.send('写')
    await until(() => stage() === 'thinking')
    const startedAt = snap(ctx).generation!.startedAt
    reading.release([callEv('read_document', '{}', 'r'), ev({}, 'tool_calls'), DONE])
    // The thinking of the finished request is not shown for the next one.
    await until(() => ctx.calls.length === 2 && stage() === 'read')
    await settle()
    expect(stage()).toBe('read')
    expect(snap(ctx).generation!.startedAt).toBe(startedAt)
    writing.release([ev({ tool_calls: [{ index: 0, function: { arguments: 'xt":"正文"}' } }] }), ev({}, 'tool_calls'), DONE])
    await sending
    expect(last(ctx)).toMatchObject({ status: 'done', text: '正文' })
  })

  it('returns to the stage before the connection failed', async () => {
    const ctx = await setup()
    setMode(ctx, 'gemini')
    const stages = stagesOf(ctx)
    const lost = () => stream([ev({ reasoning_content: '想' })])
    ctx.replies.push(lost, () => read(), lost, () => write('一', 'w1'), lost, () => text('OK'))
    await hurry(() => ctx.engine.send('写'))
    expect(last(ctx)).toMatchObject({ status: 'done', text: '一' })
    expect(stages).toEqual([
      undefined, 'thinking', 'reconnecting', undefined,
      'read', 'thinking', 'reconnecting', 'read', undefined,
      'more', 'thinking', 'reconnecting', 'more',
    ])
  })
})

describe('a Gemini reply is complete when the model confirms it', () => {
  const setupGemini = async () => {
    const ctx = await setup()
    setMode(ctx, 'gemini')
    return ctx
  }
  /** The texts of the write_document calls in the trace of a reply. */
  const writesOf = (m: Message) =>
    (m.trace as any[]).flatMap((step) => step.tool_calls ?? []).filter((c) => c.function.name === 'write_document').map((c) => JSON.parse(c.function.arguments).text)
  /** Checks that the next turn repeats `request`, the last one sent after a write, and then the end of that turn. */
  const expectReplayed = async (ctx: Ctx, request: Call, closing = 'OK') => {
    const next = ctx.calls.length
    ctx.replies.push(() => read('rn'), () => write('续', 'wn'), () => text('OK'))
    await ctx.engine.send('续写')
    expect(sent(ctx.calls[next])).toEqual([...sent(request), { role: 'assistant', content: closing }, { role: 'user', content: '请处理本轮文档。' }])
  }

  it('shows each text as it is written, stores it with its trace, and is done with the closing reply', async () => {
    const ctx = await setupGemini()
    const open: ReturnType<typeof held>[] = []
    const hold = (...chunks: string[]): Responder => (call) => {
      open.push(held(call, chunks))
      return open.at(-1)!.response
    }
    ctx.replies.push(() => read('r', usageEv(1000, 100)), () => write('第一段', 'w1', usageEv(1000, 200)), hold(callEv('write_document', '{"text":"第二', 'w2')), hold())
    const running = ctx.engine.send('写')
    await until(() => last(ctx).text === '第一段\n\n第二')
    expect(last(ctx).status).toBe('pending')
    expect(storedReply(ctx)).toMatchObject({ status: 'pending', text: '第一段' })
    expect(writesOf(storedReply(ctx))).toEqual(['第一段'])
    // The app may be closed now: the text is kept.
    expect(last(await reopen(ctx))).toMatchObject({ status: 'error', text: '第一段' })

    open[0].release([ev({ tool_calls: [{ index: 0, function: { arguments: '段"}' } }] }), ev({}, 'tool_calls'), usageEv(1000, 300), DONE])
    await until(() => open.length === 2)
    expect(last(ctx)).toMatchObject({ status: 'pending', text: '第一段\n\n第二段' })
    expect(writesOf(storedReply(ctx))).toEqual(['第一段', '第二段'])
    expect(snap(ctx).busy).toBe(true)
    await new Promise((r) => setTimeout(r, 10))
    const closing = Date.now()
    open[1].release([ev({ content: 'OK' }), ev({}, 'stop'), usageEv(1000, 400), DONE])
    await running
    expect(snap(ctx).busy).toBe(false)
    expect(last(ctx)).toMatchObject({ status: 'done', text: '第一段\n\n第二段', cacheUsage: { promptTokens: 4000, cachedTokens: 1000 } })
    expect(last(ctx).finishedAt).toBeLessThan(closing)
    expect(storedReply(ctx)).toEqual(last(ctx))

    for (let i = 1; i < ctx.calls.length; i++) expect(sent(ctx.calls[i]).slice(0, sent(ctx.calls[i - 1]).length)).toEqual(sent(ctx.calls[i - 1]))
    await expectReplayed(ctx, ctx.calls[3])
  })

  it('is done with a closing reply that has the expected text, and is replayed with that text alone', async () => {
    for (const closing of ['OK。', '全部写完了。\nOK']) {
      const ctx = await setupGemini()
      ctx.replies.push(() => read(), () => write('正文'), () => text(closing))
      await ctx.engine.send('写')
      expect(last(ctx)).toMatchObject({ status: 'done', text: '正文' })
      expect(last(ctx).error).toBeUndefined()
      await expectReplayed(ctx, ctx.calls[2])
    }
  })

  it('keeps the closing reply as the model wrote it when it matches', async () => {
    const ctx = await setupGemini()
    ctx.replies.push(() => read(), () => write('正文'), () => text('OK\n'))
    await ctx.engine.send('写')
    await expectReplayed(ctx, ctx.calls[2], 'OK\n')
  })

  it('is an error with its text kept when the turn breaks off after a write, and is replayed as finished', async () => {
    const outcomes: [string, Responder[], string][] = [
      ['an HTTP error', [() => new Response('{}', { status: 500 })], '请求失败（HTTP 500，服务端错误）'],
      ['two refused connections', [refused, refused], '连接中断，已保留收到的内容'],
      ['two dropped connections', [() => stream([ev({ content: 'O' })]), () => stream([ev({ content: 'O' })])], '连接中断，已保留收到的内容'],
      ['a second read', [() => read('r9')], '模型调用工具的顺序不对'],
      ['a write without text', [() => write(' ', 'w9')], 'write_document 的 text 参数缺失或为空'],
      ['a refusal', [() => text('抱歉，我不能继续。')], '模型没有确认写完，正文可能不完整'],
      ['an empty reply', [() => text('')], '模型没有确认写完，正文可能不完整'],
      ['the output limit', [() => stream([ev({}, 'length'), DONE])], '达到输出上限，没有写完'],
      ['the content filter', [() => stream([ev({ content: '抱歉' }, 'content_filter'), DONE])], '内容被服务商拦截，没有写完'],
    ]
    for (const [name, responders, error] of outcomes) {
      const ctx = await setupGemini()
      ctx.replies.push(() => read(), () => write('正文'), ...responders)
      await hurry(() => ctx.engine.send('写'))
      expect(last(ctx), name).toMatchObject({ status: 'error', text: '正文', error, finishedAt: expect.any(Number) })
      expect(snap(ctx).busy, name).toBe(false)
      await expectReplayed(ctx, ctx.calls[2])
    }
  })

  it('says why when the service cut a response short', async () => {
    const cut = (args: string, reason: string) => () => stream([callEv('write_document', args, 'wc'), ev({}, reason), DONE])
    const cases: [string, Responder[], string, string][] = [
      ['the second write', [() => write('一', 'w1'), cut('{"text":"二二', 'length')], '一\n\n二二', '达到输出上限，没有写完'],
      ['the first write', [cut('{"text":"一', 'content_filter')], '一', '内容被服务商拦截，没有写完'],
      ['a response without a write', [() => stream([ev({ content: '' }, 'length'), DONE])], '', '达到输出上限，没有写完'],
    ]
    for (const [name, responders, body, error] of cases) {
      const ctx = await setupGemini()
      ctx.replies.push(() => read(), ...responders)
      await ctx.engine.send('写')
      expect(last(ctx), name).toMatchObject({ status: 'error', text: body, error })
      if (!body) continue
      // The part that was cut short is replayed as written, after everything that was sent before.
      const next = ctx.calls.length
      ctx.replies.push(() => read('rn'), () => write('续', 'wn'), () => text('OK'))
      await ctx.engine.send('续写')
      expect(sent(ctx.calls[next]).slice(0, sent(ctx.calls[next - 1]).length), name).toEqual(sent(ctx.calls[next - 1]))
      expect(traceComplete(sent(ctx.calls[next]).slice(1, -1)), name).toBe(true)
    }
    // A whole write counts even when the response was cut right after it.
    const ctx = await setupGemini()
    ctx.replies.push(() => read(), cut('{"text":"一"}', 'length'), () => text('OK'))
    await ctx.engine.send('写')
    expect(last(ctx)).toMatchObject({ status: 'done', text: '一' })
  })

  it('keeps its text when it is stopped after a write', async () => {
    const ctx = await setupGemini()
    ctx.replies.push(() => read(), () => write('正文'), (call) => held(call, [ev({ content: 'O' })]).response)
    const running = ctx.engine.send('写')
    await until(() => ctx.calls.length === 3)
    ctx.engine.cancel()
    await running
    expect(last(ctx)).toMatchObject({ status: 'cancelled', text: '正文' })
    expect(snap(ctx).busy).toBe(false)
    expect(storedReply(ctx)).toEqual(last(ctx))
    await expectReplayed(ctx, ctx.calls[2])
  })

  it('repeats every write as the model sent it, also after the turn broke off', async () => {
    for (const [args, beside] of [['{"text":"正文"}', ''], ['{"text": "正文"}', ''], ['{"text":"\\u6b63\\u6587"}', ''], ['{"text":"正文"}', '我来写']]) {
      const ctx = await setupGemini()
      const first = () => stream([ev({ content: beside }), callEv('write_document', args, 'w'), ev({}, 'tool_calls'), DONE])
      ctx.replies.push(() => read(), first, () => write('后半', 'w9'), () => new Response('{}', { status: 500 }))
      await ctx.engine.send('写')
      expect(last(ctx)).toMatchObject({ status: 'error', text: '正文\n\n后半' })
      expect(sent(ctx.calls[3]).slice(0, sent(ctx.calls[2]).length)).toEqual(sent(ctx.calls[2]))
      await expectReplayed(ctx, ctx.calls[3])
    }
  })

  it('takes several writes from one response', async () => {
    const ctx = await setupGemini()
    const pair = ev({ tool_calls: ['一', '二'].map((t, i) => ({ index: i, id: `w${i}`, type: 'function', function: { name: 'write_document', arguments: JSON.stringify({ text: t }) } })) })
    ctx.replies.push(() => read(), () => stream([pair, ev({}, 'tool_calls'), DONE]), () => write('三', 'w3'), () => text('OK'))
    await ctx.engine.send('写')
    expect(last(ctx)).toMatchObject({ status: 'done', text: '一\n\n二\n\n三' })
    expect(writesOf(last(ctx))).toEqual(['一', '二', '三'])
    expect(sent(ctx.calls[2]).slice(-2)).toEqual([0, 1].map((i) => ({ role: 'tool', tool_call_id: `w${i}`, content: JSON.stringify({ saved: true, characters: 1 }) })))
    await expectReplayed(ctx, ctx.calls[3])
  })

  it('tells the writes of one response apart when the service numbers them badly', async () => {
    const call = (index: number | undefined, id: string | number | undefined, t: string) => ({ index, id, type: 'function', function: { name: 'write_document', arguments: JSON.stringify({ text: t }) } })
    const together = (...calls: object[]) => [ev({ tool_calls: calls })]
    const apart = (...calls: object[]) => calls.map((c) => ev({ tool_calls: [c] }))
    const responses: [string, string[]][] = [
      ['one id for all', together(call(0, 'call_0', '一'), call(1, 'call_0', '二'), call(2, 'call_0', '三'))],
      ['no ids', together(call(0, undefined, '一'), call(1, '', '二'), call(2, undefined, '三'))],
      ['index 0 for all', apart(call(0, 'a', '一'), call(0, 'b', '二'), call(0, 'c', '三'))],
      ['index 0 and one id for all', together(call(0, 'call_0', '一'), call(0, 'call_0', '二'), call(0, 'call_0', '三'))],
      ['numeric ids', together(call(0, 1, '一'), call(1, 2, '二'), call(2, 3, '三'))],
      ['index 0 and no ids', together(call(0, undefined, '一'), call(0, undefined, '二'), call(0, undefined, '三'))],
      ['no index', apart(call(undefined, 'a', '一'), call(undefined, 'b', '二'), call(undefined, 'c', '三'))],
      ['an index that starts at 1', together(call(1, 'a', '一'), call(2, 'b', '二'), call(3, 'c', '三'))],
    ]
    for (const [name, chunks] of responses) {
      const ctx = await setupGemini()
      ctx.replies.push(() => read('call_0'), () => stream([...chunks, ev({}, 'tool_calls'), DONE]), () => write('四', 'call_0'), () => text('OK'))
      await ctx.engine.send('写')
      expect(last(ctx), name).toMatchObject({ status: 'done', text: '一\n\n二\n\n三\n\n四' })
      expect(writesOf(last(ctx)), name).toEqual(['一', '二', '三', '四'])
      expect(traceComplete(last(ctx).trace), name).toBe(true)
      await expectReplayed(ctx, ctx.calls[3])
    }
  })

  it('starts a new paragraph with each write and keeps its indentation', async () => {
    const ctx = await setupGemini()
    ctx.replies.push(() => read(), () => write('　　一。\n', 'w1'), () => write('\n \n　　二。', 'w2'), () => write('三。\n四。', 'w3'), () => text('OK'))
    await ctx.engine.send('写')
    expect(last(ctx).text).toBe('　　一。\n\n　　二。\n\n三。\n四。')
  })

  it('stops a model that never ends its turn', async () => {
    const ctx = await setupGemini()
    ctx.replies.push(() => read(), ...Array.from({ length: MAX_WRITES + 1 }, (_, i) => () => write(`${i}`, `w${i}`)))
    await ctx.engine.send('写')
    expect(last(ctx)).toMatchObject({ status: 'error', error: `已写 ${MAX_WRITES} 段仍未写完，停止继续写入` })
    expect(last(ctx).text.split('\n\n')).toHaveLength(MAX_WRITES)
    expect(ctx.calls).toHaveLength(MAX_WRITES + 1)
  })
})

describe('replies that broke off in later requests', () => {
  it('sends the kept text of a chat reply, and skips a turn without text', async () => {
    const ctx = await setup()
    ctx.replies.push(() => stream([ev({ content: '断在一半' })]))
    await ctx.engine.send('一')
    ctx.replies.push((call) => held(call, [ev({ content: '停在一半' })]).response)
    const sending = ctx.engine.send('二')
    await until(() => last(ctx).text === '停在一半')
    ctx.engine.cancel()
    await sending
    ctx.replies.push(() => new Response('{}', { status: 500 }))
    await ctx.engine.send('三')
    ctx.replies.push(() => stream([ev({ content: ' \n' })]), () => stream([ev({ content: ' \n' })]))
    await hurry(() => ctx.engine.send('四'))
    ctx.replies.push(() => text('好'))
    await ctx.engine.send('五')
    expect(sent(ctx.calls.at(-1)!)).toEqual([
      { role: 'user', content: '一' },
      { role: 'assistant', content: '断在一半' },
      { role: 'user', content: '二' },
      { role: 'assistant', content: '停在一半' },
      { role: 'user', content: '五' },
    ])
  })

  it('replays a Gemini reply as a confirmed write, unchanged in every later request', async () => {
    const ctx = await setup()
    setMode(ctx, 'gemini')
    ctx.engine.savePreset({ ...snap(ctx).presets[0], documentPrefix: '前置' })
    ctx.replies.push(() => read(), () => stream([callEv('write_document', '{"text":"写到', 'w'), ev({ tool_calls: [{ index: 0, function: { arguments: '一半' } }] })]))
    await ctx.engine.send('一')
    expect(last(ctx)).toMatchObject({ status: 'error', error: '连接中断，已保留收到的内容', text: '写到一半' })
    for (const n of [2, 3]) {
      ctx.replies.push(() => read(`r${n}`), () => write(`第${n}篇`, `w${n}`), () => text('OK'))
      await ctx.engine.send(`第${n}轮`)
    }
    const replayed = [
      { role: 'user', content: '请处理本轮文档。' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'r', type: 'function', function: { name: 'read_document', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'r', content: JSON.stringify({ document_prefix: '前置', request: '一' }) },
      { role: 'assistant', content: null, tool_calls: [{ id: 'w', type: 'function', function: { name: 'write_document', arguments: JSON.stringify({ text: '写到一半' }) } }] },
      { role: 'tool', tool_call_id: 'w', content: JSON.stringify({ saved: true, characters: 4 }) },
      { role: 'assistant', content: 'OK' },
    ]
    for (const call of ctx.calls.slice(2)) expect(sent(call).slice(1, 7)).toEqual(replayed)
    for (let i = 3; i < ctx.calls.length; i++) expect(sent(ctx.calls[i]).slice(0, sent(ctx.calls[i - 1]).length)).toEqual(sent(ctx.calls[i - 1]))

    // Chat mode sends the texts alone.
    setMode(ctx, 'chat')
    ctx.replies.push(() => text('好'))
    await ctx.engine.send('聊')
    expect(sent(ctx.calls.at(-1)!).slice(0, 2)).toEqual([{ role: 'user', content: '一' }, { role: 'assistant', content: '写到一半' }])
  })

  it('replays a reply of an older version that only missed the closing reply', async () => {
    const ctx = await setup()
    setMode(ctx, 'gemini')
    ctx.replies.push(() => read(), () => write('正文'), () => text('OK'))
    await ctx.engine.send('一')
    const lib = stored(ctx)
    lib.messages = lib.messages.map(({ finishedAt: _f, ...m }) => (m.role === 'assistant' ? { ...m, status: 'error', error: '无法连接服务', trace: m.trace!.slice(0, 5) } : m))
    ctx.store.set('library', JSON.stringify(lib))
    const again = await reopen(ctx)
    expect(last(again).status).toBe('error')
    again.replies.push(() => read('r2'), () => write('续', 'w2'), () => text('OK'))
    await again.engine.send('二')
    expect(sent(again.calls[0])).toEqual([...sent(ctx.calls[2]), { role: 'assistant', content: 'OK' }, { role: 'user', content: '请处理本轮文档。' }])
  })

  it('counts a reply interrupted by closing the app when some of its text was saved', async () => {
    const ctx = await setup()
    ctx.replies.push((call) => held(call, [ev({ content: '收到一半' })]).response)
    const sending = ctx.engine.send('一')
    await until(() => last(ctx).text === '收到一半')
    ctx.engine.renameTopic(snap(ctx).topicId, '保存一次')
    await settle()
    expect(storedReply(ctx)).toMatchObject({ status: 'pending', text: '收到一半' })
    const again = await reopen(ctx)
    again.replies.push(() => text('好'))
    await again.engine.send('二')
    expect(sent(again.calls[0]).map((m) => m.content)).toEqual(['一', '收到一半', '二'])
    ctx.engine.cancel()
    await sending
  })
})

describe('writtenTrace', () => {
  const opening = [
    { role: 'user', content: 'i' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'read_document', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call_0', content: '{"request":"x"}' },
  ]
  const ids = (trace: any[]) => trace.map((s) => s.tool_calls?.[0]?.id ?? s.tool_call_id).filter(Boolean)

  it('keeps the id of a write call the model had begun, else derives one that differs from the read call', () => {
    const begun = writtenTrace([...opening, { role: 'assistant', content: null, tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'write_document', arguments: '{"te' } }] }], '文', 'OK')!
    expect(ids(begun)).toEqual(['call_0', 'call_0', 'call_0', 'call_0'])
    const fresh = writtenTrace(opening, '文', '好')!
    expect(ids(fresh)).toEqual(['call_0', 'call_0', 'call_0_write', 'call_0_write'])
    expect(fresh.at(-1)).toEqual({ role: 'assistant', content: '好' })
    for (const trace of [begun, fresh]) {
      expect(traceComplete(trace)).toBe(true)
      expect(trace.slice(0, 3)).toEqual(opening)
    }
    expect(writtenTrace(opening, '文', '好')).toEqual(fresh)
  })

  it('keeps the confirmed writes the text still starts with, and writes the rest at once', () => {
    const step = (id: string, t: string) => [
      { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'write_document', arguments: JSON.stringify({ text: t }) } }] },
      { role: 'tool', tool_call_id: id, content: JSON.stringify({ saved: true, characters: t.length }) },
    ]
    const closing = { role: 'assistant', content: 'OK' }
    const trace = [...opening, ...step('w1', '一'), ...step('w2', '二'), closing]
    const cases: [string, string, unknown[]][] = [
      ['unchanged', '一\n\n二', [...step('w1', '一'), ...step('w2', '二')]],
      ['a paragraph added', '一\n\n二\n\n三', [...step('w1', '一'), ...step('w2', '二'), ...step('call_0_write3', '三')]],
      ['the last paragraph changed', '一\n\n贰', [...step('w1', '一'), ...step('w2', '贰')]],
      ['the last paragraph removed', '一', step('w1', '一')],
      ['the first paragraph changed', '壹\n\n二', step('w1', '壹\n\n二')],
      ['the first paragraph continued', '一一\n\n二', step('w1', '一一\n\n二')],
    ]
    for (const [name, body, steps] of cases) expect(writtenTrace(trace, body, 'OK'), name).toEqual([...opening, ...steps, closing])
    // A trace that names its calls badly is not trusted beyond the read_document result.
    const [call, receipt] = step('w1', '一') as any[]
    const named = (id: unknown) => [{ ...call, tool_calls: [{ ...call.tool_calls[0], id }] }, { ...receipt, tool_call_id: id }]
    const twice = [{ ...call, tool_calls: [call.tool_calls[0], call.tool_calls[0]] }, receipt, receipt]
    for (const steps of [named(undefined), named(undefined).slice(0, 1), named(''), named(1), twice, [{ ...call, role: 'user' }, receipt]]) {
      const made = writtenTrace([...opening, ...steps, closing], '一', 'OK')
      expect(traceComplete(made)).toBe(true)
      expect(made).toHaveLength(opening.length + 3)
    }
    // A write that was not confirmed is made again.
    const unsaved = [...opening, ...step('w1', '一'), step('w2', '二')[0], { role: 'tool', tool_call_id: 'w2', content: '{"saved":false}' }]
    expect(writtenTrace(unsaved, '一\n\n二', 'OK')).toEqual(trace)
  })

  it('needs a read_document result', () => {
    for (const trace of [undefined, null, 'x', [], [null], opening.slice(0, 2), [opening[0], { role: 'assistant', content: '拒绝' }]]) expect(writtenTrace(trace, '文', 'OK')).toBeUndefined()
  })
})

// `Snapshot` is what views read; the stage must stay out of the stored library.
it('keeps the stage out of the stored library', async () => {
  const ctx = await setup()
  ctx.replies.push(refused, () => text('好'))
  await hurry(() => ctx.engine.send('Q'))
  const state: Snapshot = snap(ctx)
  expect(state.generation).toBeUndefined()
  expect(ctx.store.get('library')).not.toMatch(/reconnecting|generation/)
})
