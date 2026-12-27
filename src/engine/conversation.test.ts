// Document parts in requests, side-by-side replies, message deletion, sentAt and streamed documents.
import { describe, expect, it } from 'vitest'
import type { Library, Message, Platform } from '../contracts'
import { mergeLibraries } from '../sync/merge'
import { parseRemoteLibraryDocument, serializeLibraryDocument } from '../sync/schema'
import { createEngine, readResultIndex, storedRequest } from './index'
import { documentPreview } from './documentStream'
import { subtreeIds } from './messageTree'
import { memoryImages } from '../platform/images'

type Call = { url: string; init: RequestInit; body: any }
type Responder = (call: Call) => Response | Promise<Response>

const enc = new TextEncoder()
const settle = () => new Promise((r) => setTimeout(r, 0))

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

/** A streamed body that sends each chunk on its own read. */
function stream(chunks: string[], end = true): Response {
  let i = 0
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < chunks.length) c.enqueue(enc.encode(chunks[i++]))
      else if (end) c.close()
    },
  })
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
}
const ev = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
const text = (s: string) => stream([ev({ content: s }), ev({}, 'stop'), 'data: [DONE]\n\n'])
/** A tool call whose arguments arrive in the given pieces. */
const toolPieces = (name: string, pieces: string[], callId: string, end = true) =>
  stream(
    [
      ev({ tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: '' } }] }),
      ...pieces.map((p) => ev({ tool_calls: [{ index: 0, function: { arguments: p } }] })),
      ...(end ? [ev({}, 'tool_calls'), 'data: [DONE]\n\n'] : []),
    ],
    end,
  )
const tool = (name: string, args: object, callId: string) => toolPieces(name, [JSON.stringify(args)], callId)
/** A stream that sends the chunks, then waits and fails as an aborted fetch does when the request is stopped. */
const abortable = (call: Call, chunks: string[]) => {
  let i = 0
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      call.init.signal!.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')))
    },
    pull(c) {
      if (i < chunks.length) c.enqueue(enc.encode(chunks[i++]))
    },
  })
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
}
const until = async (check: () => boolean) => {
  for (let i = 0; i < 500 && !check(); i++) await new Promise((r) => setTimeout(r, 2))
  expect(check()).toBe(true)
}

const PREFIX = '前置：保持第一人称。'
const SETTING = '设定：你是灯塔看守人。'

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
const topic = (ctx: Ctx) => snap(ctx).topics.find((t) => t.id === snap(ctx).topicId)!
const msg = (ctx: Ctx, id: string) => snap(ctx).messages.find((m) => m.id === id)!
const path = (ctx: Ctx): Message[] => {
  const out: Message[] = []
  let cur = snap(ctx).messages.find((m) => m.id === topic(ctx).leafId && !m.deleted)
  while (cur) {
    out.unshift(cur)
    cur = snap(ctx).messages.find((m) => m.id === cur!.parentId && !m.deleted)
  }
  return out
}
const latestReply = (ctx: Ctx, userId: string) => snap(ctx).messages.filter((m) => m.parentId === userId && !m.deleted).at(-1)!
const assistantOf = (ctx: Ctx) => snap(ctx).assistants.find((a) => a.id === ctx.assistantId)!
const toGemini = (ctx: Ctx, system = SETTING, prefix: string | undefined = PREFIX) => {
  ctx.engine.saveAssistant({ ...assistantOf(ctx), mode: 'gemini', system })
  ctx.engine.savePreset({ ...snap(ctx).presets[0], documentPrefix: prefix })
}
const okTurn = (ctx: Ctx, body: string, read = 'r', write = 'w') =>
  ctx.replies.push(() => tool('read_document', {}, read), () => tool('write_document', { text: body }, write), () => text('OK'))
const wire = (c: Call) => JSON.stringify(c.body.messages)
/** The read_document results in a request, in order. */
const reads = (c: Call): string[] => {
  const out: string[] = []
  let names = new Map<string, string>()
  for (const m of c.body.messages) {
    if (m.role === 'assistant') names = new Map((m.tool_calls ?? []).map((t: any) => [t.id, t.function.name]))
    else if (m.role === 'tool' && names.get(m.tool_call_id) === 'read_document') out.push(m.content)
  }
  return out
}
const doc = (request: string, prefix = PREFIX, setting = SETTING) =>
  JSON.stringify({ ...(prefix ? { document_prefix: prefix } : {}), ...(setting ? { assistant_setting: setting } : {}), request })
const plain = (request: string) => JSON.stringify({ request })
/** Each request of a turn starts with the whole previous request, so earlier messages never change. */
const expectGrowing = (calls: Call[]) => {
  for (let i = 1; i < calls.length; i++) expect(calls[i].body.messages.slice(0, calls[i - 1].body.messages.length)).toEqual(calls[i - 1].body.messages)
}

describe('document parts across turns', () => {
  it('sends them in the first turn only and keeps every request prefix stable over three turns', async () => {
    const ctx = await setup()
    toGemini(ctx)
    for (const [i, input] of ['a', 'b', 'c'].entries()) {
      okTurn(ctx, `正文${i + 1}`, `r${i + 1}`, `w${i + 1}`)
      await ctx.engine.send(input)
    }
    const calls = ctx.calls
    expect(calls).toHaveLength(9)
    expectGrowing(calls)
    // Turn 1: only the second and third requests have its read result, and it carries the parts.
    expect(calls[0].body.messages).toEqual([
      { role: 'system', content: snap(ctx).presets[0].system },
      { role: 'user', content: snap(ctx).presets[0].instruction },
    ])
    expect(reads(calls[1])).toEqual([doc('a')])
    expect(reads(calls[2])).toEqual([doc('a')])
    // Turns 2 and 3 carry the parts in turn 1's result and send their own document alone.
    expect(reads(calls[3])).toEqual([doc('a')])
    expect(reads(calls[5])).toEqual([doc('a'), plain('b')])
    expect(reads(calls[8])).toEqual([doc('a'), plain('b'), plain('c')])
    for (const c of calls.slice(1)) {
      expect(wire(c).split(PREFIX.slice(0, 4))).toHaveLength(2)
      expect(wire(c).split('灯塔看守人')).toHaveLength(2)
    }
    expect(calls[8].body.messages.map((m: any) => m.role)).toEqual(['system', ...Array(3).fill(['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant']).flat().slice(0, 17)])
    // Traces, the stored library and the sync document hold the rendered input alone.
    const traces = path(ctx).filter((m) => m.role === 'assistant').map((m) => m.trace!)
    expect(traces.map((t) => t[readResultIndex(t)].content)).toEqual([plain('a'), plain('b'), plain('c')])
    await settle()
    const stored = ctx.store.get('library')!
    expect(stored.split(PREFIX)).toHaveLength(2) // the preset row
    expect(stored.split(SETTING)).toHaveLength(2) // the assistant row
    expect(stored).not.toContain('document_prefix')
    expect(stored).not.toContain('assistant_setting')
    const synced = serializeLibraryDocument(snap(ctx))
    expect(synced).not.toContain('document_prefix')
    expect(synced).not.toContain('assistant_setting')
  })

  it('maps results to their own calls when the provider reuses one call id everywhere', async () => {
    const ctx = await setup()
    toGemini(ctx)
    for (const input of ['a', 'b', 'c']) {
      okTurn(ctx, `正文${input}`, 'call_0', 'call_0')
      await ctx.engine.send(input)
    }
    expectGrowing(ctx.calls)
    const last = ctx.calls[8].body.messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content)
    expect(last).toEqual([
      doc('a'),
      JSON.stringify({ saved: true, characters: 3 }),
      plain('b'),
      JSON.stringify({ saved: true, characters: 3 }),
      plain('c'),
      JSON.stringify({ saved: true, characters: 3 }),
    ])
    expect(JSON.stringify(path(ctx).map((m) => m.trace))).not.toContain('document_prefix')
  })

  it('updates the carried parts when the setting or prefix changes, and drops them when both are blank', async () => {
    const ctx = await setup()
    toGemini(ctx)
    okTurn(ctx, '一', 'r1', 'w1')
    await ctx.engine.send('a')
    toGemini(ctx, '新设定', '新前置')
    okTurn(ctx, '二', 'r2', 'w2')
    await ctx.engine.send('b')
    for (const c of ctx.calls.slice(3)) expect(reads(c)[0]).toBe(doc('a', '新前置', '新设定'))
    expect(reads(ctx.calls[5])[1]).toBe(plain('b'))
    expect(JSON.stringify(ctx.calls.slice(3).map((c) => c.body))).not.toContain('灯塔看守人')
    expectGrowing(ctx.calls.slice(3))
    toGemini(ctx, '  ', '')
    okTurn(ctx, '三', 'r3', 'w3')
    await ctx.engine.send('c')
    expect(reads(ctx.calls[8])).toEqual([plain('a'), plain('b'), plain('c')])
  })

  it('uses only the selected branch and carries the parts in a new first turn after an edit', async () => {
    const ctx = await setup()
    toGemini(ctx)
    okTurn(ctx, '第一版', 'r1', 'w1')
    await ctx.engine.send('a')
    okTurn(ctx, '续写', 'r2', 'w2')
    await ctx.engine.send('b')
    const [q1] = path(ctx)
    okTurn(ctx, '另一版', 'r3', 'w3')
    await ctx.engine.edit(q1.id, 'a2')
    const edited = ctx.calls.slice(6)
    expect(edited[0].body.messages).toHaveLength(2)
    expect(reads(edited[2])).toEqual([doc('a2')])
    for (const c of edited) expect(wire(c)).not.toContain('第一版')
    expect(path(ctx).map((m) => m.text)).toEqual(['a2', '另一版'])
    // The original branch is kept and replays as before when selected again.
    ctx.engine.chooseBranch(snap(ctx).messages.find((m) => m.text === '续写')!.id)
    expect(path(ctx).map((m) => m.text)).toEqual(['a', '第一版', 'b', '续写'])
    okTurn(ctx, '第三段', 'r4', 'w4')
    await ctx.engine.send('c')
    expect(reads(ctx.calls[9])).toEqual([doc('a'), plain('b')])
    expect(wire(ctx.calls[9])).not.toContain('另一版')
  })

  it('skips failed, cancelled and incomplete turns and carries the parts in the first usable one', async () => {
    const ctx = await setup()
    toGemini(ctx)
    // A turn whose read result was answered but whose write failed.
    ctx.replies.push(() => tool('read_document', {}, 'r1'), () => text('不写'))
    await ctx.engine.send('a')
    expect(path(ctx)[1].status).toBe('error')
    okTurn(ctx, '二', 'r2', 'w2')
    await ctx.engine.send('b')
    // The failed turn is not replayed, so this turn carries the parts itself.
    expect(wire(ctx.calls[2])).not.toContain('"a"')
    expect(reads(ctx.calls[3])).toEqual([doc('b')])
    okTurn(ctx, '三', 'r3', 'w3')
    await ctx.engine.send('c')
    expect(reads(ctx.calls[7])).toEqual([doc('b'), plain('c')])
    expectGrowing([ctx.calls[4], ctx.calls[5]])
  })

  it('carries the parts in the first Gemini turn after plain chat history', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('普通回复'))
    await ctx.engine.send('你好')
    toGemini(ctx)
    okTurn(ctx, '一', 'r1', 'w1')
    await ctx.engine.send('a')
    expect(ctx.calls[1].body.messages.slice(1, 3)).toEqual([
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '普通回复' },
    ])
    expect(reads(ctx.calls[3])).toEqual([doc('a')])
    okTurn(ctx, '二', 'r2', 'w2')
    await ctx.engine.send('b')
    expect(reads(ctx.calls[6])).toEqual([doc('a'), plain('b')])
    expectGrowing([ctx.calls[3], ctx.calls[4]])
  })

  it('does not use a stored read result with other fields', async () => {
    const trace = [
      { role: 'user', content: 'i' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'x', type: 'function', function: { name: 'read_document', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'x', content: JSON.stringify({ document_prefix: '旧', request: 'a' }) },
    ]
    expect(readResultIndex(trace)).toBe(-1)
    expect(storedRequest(JSON.stringify({ request: 'a' }))).toBe('a')
    expect(storedRequest('a')).toBeUndefined()
    expect(storedRequest(JSON.stringify({ request: 1 }))).toBeUndefined()
    trace[2].content = plain('a')
    expect(readResultIndex(trace)).toBe(2)
  })

  it('sends the same first request for a retry as for the original turn', async () => {
    const ctx = await setup()
    toGemini(ctx)
    for (const input of ['a', 'b', 'c']) {
      okTurn(ctx, `正文${input}`, 'id', 'id')
      await ctx.engine.send(input)
    }
    const third = path(ctx)[5]
    okTurn(ctx, '重写', 'id', 'id')
    await ctx.engine.retry(third.id)
    expect(ctx.calls[9].body).toEqual(ctx.calls[6].body)
    expect(ctx.calls[10].body).toEqual(ctx.calls[7].body)
    expect(path(ctx)[5].id).toBe(third.id)
    // Retrying the first turn has no history, so it carries the parts itself.
    okTurn(ctx, '首段重写', 'id', 'id')
    await ctx.engine.retry(path(ctx)[1].id)
    expect(reads(ctx.calls[13])).toEqual([doc('a')])
  })

  it('replays the same messages after a restart and after a sync round trip', async () => {
    const ctx = await setup()
    toGemini(ctx)
    okTurn(ctx, '一', 'r1', 'w1')
    await ctx.engine.send('a')
    okTurn(ctx, '二', 'r2', 'w2')
    await ctx.engine.send('b')
    await settle()
    const before = ctx.calls[5].body.messages
    // Restart on the same storage.
    const again = mock(ctx.store, ctx.secrets)
    const reopened = await createEngine(again.platform)
    again.replies.push(() => tool('read_document', {}, 'r3'), () => tool('write_document', { text: '三' }, 'w3'), () => text('OK'))
    await reopened.send('c')
    expect(again.calls[0].body.messages.slice(0, before.length)).toEqual(before)
    expect(reads(again.calls[2])).toEqual([doc('a'), plain('b'), plain('c')])
    // Another device that receives the library through the sync document.
    const other = await setup()
    await other.engine.applyLibrary(parseRemoteLibraryDocument(serializeLibraryDocument(reopened.getSnapshot())))
    // The other device edited its default assistant later, so set the same mode and parts again.
    toGemini(other)
    other.engine.chooseTopic(reopened.getSnapshot().topicId)
    okTurn(other, '四', 'r4', 'w4')
    await other.engine.send('d')
    expect(other.calls[0].body.messages.slice(0, again.calls[2].body.messages.length)).toEqual(again.calls[2].body.messages)
    expect(reads(other.calls[2])).toEqual([doc('a'), plain('b'), plain('c'), plain('d')])
  })
})

describe('streamed document', () => {
  it('shows the text argument as it arrives without partial escapes', async () => {
    const ctx = await setup()
    toGemini(ctx, '', '')
    const body = '第一行\n"引号"\\ 中😀'
    const args = JSON.stringify({ text: body })
    const pieces: string[] = []
    for (let i = 0; i < args.length; i += 3) pieces.push(args.slice(i, i + 3))
    const seen: string[] = []
    ctx.engine.subscribe(() => {
      const m = snap(ctx).messages.at(-1)
      if (m?.role === 'assistant' && m.status === 'pending') seen.push(m.text)
    })
    ctx.replies.push(() => tool('read_document', {}, 'r'), () => toolPieces('write_document', pieces, 'w'), () => text('OK'))
    await ctx.engine.send('a')
    const distinct = seen.filter((t, i) => t && t !== seen[i - 1])
    expect(distinct.length).toBeGreaterThan(3)
    for (let i = 1; i < distinct.length; i++) expect(distinct[i].startsWith(distinct[i - 1])).toBe(true)
    for (const t of distinct) {
      expect(body.startsWith(t)).toBe(true)
      expect(/[\uD800-\uDBFF]$/.test(t)).toBe(false)
    }
    expect(path(ctx)[1]).toMatchObject({ status: 'done', text: body })
  })

  it('handles split escapes, unicode escapes and a later field', () => {
    const preview = documentPreview()
    const raw = '{"text":"a\\n\\u4e2d\\ud83d\\ude00b","x":"不显示"}'
    const out: string[] = []
    for (let i = 1; i <= raw.length; i++) out.push(preview(raw.slice(0, i)))
    expect(out.at(-1)).toBe('a\n中😀b')
    for (const t of out) expect('a\n中😀b'.startsWith(t)).toBe(true)
    expect(documentPreview()('{"other":1,"text":"x"}')).toBe('')
  })

  it('falls back to a whole JSON response', async () => {
    const ctx = await setup()
    toGemini(ctx, '', '')
    const json = (message: object) => new Response(JSON.stringify({ choices: [{ message, finish_reason: 'stop' }] }), { headers: { 'Content-Type': 'application/json' } })
    ctx.replies.push(
      () => json({ role: 'assistant', content: null, tool_calls: [{ id: 'r', type: 'function', function: { name: 'read_document', arguments: '{}' } }] }),
      () => json({ role: 'assistant', content: null, tool_calls: [{ id: 'w', type: 'function', function: { name: 'write_document', arguments: JSON.stringify({ text: '整包正文' }) } }] }),
      () => json({ role: 'assistant', content: 'OK' }),
    )
    await ctx.engine.send('a')
    expect(path(ctx)[1]).toMatchObject({ status: 'done', text: '整包正文' })
    expect(path(ctx)[1].trace).toHaveLength(6)
  })

  it('stores a cancelled document with its partial text and replays it as written', async () => {
    const ctx = await setup()
    toGemini(ctx)
    ctx.replies.push(
      () => tool('read_document', {}, 'r'),
      (call) => abortable(call, [ev({ tool_calls: [{ index: 0, id: 'w', type: 'function', function: { name: 'write_document', arguments: '{"text":"半截' } }] }), ev({ tool_calls: [{ index: 0, function: { arguments: '正文' } }] })]),
    )
    const running = ctx.engine.send('a')
    await until(() => snap(ctx).messages.at(-1)?.text === '半截正文')
    ctx.engine.cancel()
    await running
    const cancelled = path(ctx)[1]
    expect(cancelled).toMatchObject({ status: 'cancelled', text: '半截正文' })
    expect(JSON.stringify(cancelled.trace)).not.toContain('document_prefix')
    await settle()
    const reopened = await createEngine(mock(ctx.store, ctx.secrets).platform)
    expect(reopened.getSnapshot().messages.find((m) => m.id === cancelled.id)).toMatchObject({ status: 'cancelled', text: '半截正文' })
    okTurn(ctx, '二', 'r2', 'w2')
    await ctx.engine.send('b')
    // The cancelled turn is now the first one on the path, so it carries the document parts.
    expect(reads(ctx.calls.at(-1)!)).toEqual([doc('a'), plain('b')])
    expect(ctx.calls.at(-1)!.body.messages.slice(4, 7)).toEqual([
      { role: 'assistant', content: null, tool_calls: [{ id: 'w', type: 'function', function: { name: 'write_document', arguments: JSON.stringify({ text: '半截正文' }) } }] },
      { role: 'tool', tool_call_id: 'w', content: JSON.stringify({ saved: true, characters: 4 }) },
      { role: 'assistant', content: 'OK' },
    ])
  })

  it('marks an interrupted reply as an error after a restart and skips it when no text was saved', async () => {
    const ctx = await setup()
    ctx.replies.push((call) => abortable(call, [ev({ content: '收到一半' })]))
    const running = ctx.engine.send('a')
    await until(() => snap(ctx).messages.at(-1)?.text === '收到一半')
    // The app is closed here: storage holds the reply as pending.
    const stored = JSON.parse(ctx.store.get('library')!) as Library
    expect(stored.messages.find((m) => m.role === 'assistant')).toMatchObject({ status: 'pending' })
    const again = mock(new Map(ctx.store), ctx.secrets)
    const reopened = await createEngine(again.platform)
    expect(reopened.getSnapshot().messages.find((m) => m.role === 'assistant')).toMatchObject({ status: 'error', error: '应用关闭时回复未完成' })
    again.replies.push(() => text('好'))
    await reopened.send('b')
    expect(again.calls[0].body.messages).toEqual([{ role: 'user', content: 'b' }])
    ctx.engine.cancel()
    await running
  })

  it('does not send a request when stopped while the key is read', async () => {
    const ctx = await setup()
    const running = ctx.engine.send('a')
    ctx.engine.cancel()
    await running
    expect(ctx.calls).toHaveLength(0)
    expect(path(ctx)[1].status).toBe('cancelled')
  })
})

describe('side-by-side replies', () => {
  it('keeps a finished reply and its continuation selected until chooseBranch', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('A1'), () => text('A2'))
    await ctx.engine.send('Q1')
    await ctx.engine.send('Q2')
    const [q1, a1] = path(ctx)
    ctx.replies.push(() => text('A1b'))
    await ctx.engine.retry(a1.id, { providerId: snap(ctx).providers[0].id, model: 'm2' })
    expect(path(ctx).map((m) => m.text)).toEqual(['Q1', 'A1', 'Q2', 'A2'])
    const b = latestReply(ctx, q1.id)
    expect(b).toMatchObject({ text: 'A1b', status: 'done', model: 'm2' })
    ctx.replies.push(() => text('A3'))
    await ctx.engine.send('Q3')
    expect(ctx.calls[3].body.messages.map((m: any) => m.content)).toEqual(['Q1', 'A1', 'Q2', 'A2', 'Q3'])
    ctx.engine.chooseBranch(b.id)
    expect(path(ctx).map((m) => m.text)).toEqual(['Q1', 'A1b'])
    ctx.replies.push(() => text('B2'))
    await ctx.engine.send('Q2b')
    expect(ctx.calls[4].body.messages.map((m: any) => m.content)).toEqual(['Q1', 'A1b', 'Q2b'])
  })

  it('selects the new reply when it replaces a failed last turn, but not a failed turn with a continuation', async () => {
    const ctx = await setup()
    ctx.replies.push(() => new Response('', { status: 500 }))
    await ctx.engine.send('Q1')
    const failed = path(ctx)[1]
    expect(failed.status).toBe('error')
    ctx.replies.push(() => text('A1'))
    await ctx.engine.retry(failed.id)
    expect(path(ctx).map((m) => m.text)).toEqual(['Q1', 'A1'])
    // A failed reply followed by more turns stays selected.
    ctx.replies.push(() => stream([ev({ content: '断在一半' })]), () => text('A3'))
    await ctx.engine.send('Q2')
    const failed2 = path(ctx)[3]
    expect(failed2.status).toBe('error')
    await ctx.engine.send('Q3')
    ctx.replies.push(() => text('A2'))
    await ctx.engine.retry(failed2.id)
    expect(path(ctx).map((m) => m.text)).toEqual(['Q1', 'A1', 'Q2', '断在一半', 'Q3', 'A3'])
  })

  it('selects the new reply at once with `select`, and what followed the earlier reply stays on its branch', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('A1'), () => text('A2'))
    await ctx.engine.send('Q1')
    await ctx.engine.send('Q2')
    const a1 = path(ctx)[1]
    ctx.replies.push(() => text('A1b'))
    const retrying = ctx.engine.retry(a1.id, undefined, { select: true })
    expect(path(ctx).map((m) => m.status)).toEqual(['done', 'pending'])
    await retrying
    expect(path(ctx).map((m) => m.text)).toEqual(['Q1', 'A1b'])
    ctx.replies.push(() => text('B2'))
    await ctx.engine.send('Q2b')
    expect(ctx.calls[3].body.messages.map((m: any) => m.content)).toEqual(['Q1', 'A1b', 'Q2b'])
    ctx.engine.chooseBranch(a1.id)
    expect(path(ctx).map((m) => m.text)).toEqual(['Q1', 'A1', 'Q2', 'A2'])
  })
})

describe('deleteMessage', () => {
  async function tree() {
    const ctx = await setup()
    ctx.replies.push(() => text('A1'), () => text('A2'), () => text('A2b'))
    await ctx.engine.send('Q1')
    await ctx.engine.send('Q2')
    const [q1, a1, q2, a2] = path(ctx)
    await ctx.engine.retry(a2.id)
    const a2b = latestReply(ctx, q2.id)
    return { ctx, q1, a1, q2, a2, a2b }
  }
  const ids = (ctx: Ctx, id: string) => subtreeIds(snap(ctx).messages, msg(ctx, id))

  it('deletes the selected reply and its descendants and selects a remaining sibling', async () => {
    const { ctx, q2, a2, a2b } = await tree()
    ctx.replies.push(() => text('A3'))
    await ctx.engine.send('Q3')
    const q3 = path(ctx)[4]
    expect(ids(ctx, a2.id)).toEqual(new Set([a2.id, q3.id, path(ctx)[5].id]))
    ctx.engine.deleteMessage(a2.id, ids(ctx, a2.id))
    const s = snap(ctx)
    for (const id of [a2.id, q3.id]) expect(s.messages.find((m) => m.id === id)).toMatchObject({ deleted: true, base: expect.any(Number) })
    expect(msg(ctx, a2b.id).deleted).toBeUndefined()
    expect(path(ctx).map((m) => m.id).at(-1)).toBe(a2b.id)
    expect(path(ctx)[2].id).toBe(q2.id)
    await settle()
    const reopened = await createEngine(mock(ctx.store, ctx.secrets).platform)
    expect(reopened.getSnapshot().topics.find((t) => t.id === topic(ctx).id)!.leafId).toBe(a2b.id)
  })

  it('deletes an unselected branch without changing the selection', async () => {
    const { ctx, a2, a2b } = await tree()
    const leaf = topic(ctx).leafId
    ctx.engine.deleteMessage(a2b.id, new Set([a2b.id]))
    expect(msg(ctx, a2b.id).deleted).toBe(true)
    expect(topic(ctx).leafId).toBe(leaf)
    expect(leaf).toBe(a2.id)
  })

  it('selects the parent when no sibling remains and empties the topic when the root goes', async () => {
    const { ctx, q1, q2, a2, a2b } = await tree()
    ctx.engine.deleteMessage(a2b.id, new Set([a2b.id]))
    ctx.engine.deleteMessage(a2.id, new Set([a2.id]))
    expect(topic(ctx).leafId).toBe(q2.id)
    ctx.engine.deleteMessage(q1.id, ids(ctx, q1.id))
    expect(topic(ctx).leafId).toBeNull()
    expect(snap(ctx).messages.every((m) => m.deleted)).toBe(true)
    ctx.replies.push(() => text('新'))
    await ctx.engine.send('重新开始')
    expect(ctx.calls.at(-1)!.body.messages).toEqual([{ role: 'user', content: '重新开始' }])
  })

  it('refuses a changed subtree and a topic that is generating', async () => {
    const { ctx, q2, a2 } = await tree()
    const stale = ids(ctx, q2.id)
    ctx.replies.push(() => text('A3'))
    await ctx.engine.send('Q3')
    ctx.engine.deleteMessage(q2.id, stale)
    expect(snap(ctx).error).toBe('对话已更新，请重新确认删除范围')
    expect(snap(ctx).messages.some((m) => m.deleted)).toBe(false)
    let release!: () => void
    ctx.replies.push(() => new Promise<Response>((r) => (release = () => r(text('慢')))))
    const running = ctx.engine.send('Q4')
    await until(() => !!release)
    ctx.engine.deleteMessage(a2.id, ids(ctx, a2.id))
    expect(snap(ctx).error).toBe('这个话题正在生成回复，请先停止')
    expect(msg(ctx, a2.id).deleted).toBeUndefined()
    release()
    await running
  })

  it('repairs a selection that a sync deleted on another device', async () => {
    const { ctx, a2, a2b } = await tree()
    const b = await setup()
    await b.engine.applyLibrary(snap(ctx))
    b.engine.chooseTopic(topic(ctx).id)
    ctx.engine.deleteMessage(a2.id, ids(ctx, a2.id))
    // Device B selects a2 after the deletion, so its topic row is newer and points at a tombstone.
    b.engine.chooseBranch(a2b.id)
    b.engine.chooseBranch(a2.id)
    const merged = mergeLibraries(b.engine.getSnapshot(), snap(ctx))
    const leafId = merged.topics.find((t) => t.id === topic(ctx).id)!.leafId
    expect(leafId).toBe(a2.id)
    expect(merged.messages.find((m) => m.id === a2.id)!.deleted).toBe(true)
    await ctx.engine.applyLibrary(merged)
    expect(topic(ctx).leafId).toBe(a2b.id)
    ctx.replies.push(() => text('A3'))
    await ctx.engine.send('Q3')
    expect(ctx.calls.at(-1)!.body.messages.map((m: any) => m.content)).toEqual(['Q1', 'A1', 'Q2', 'A2b', 'Q3'])
  })

  it('never sends deleted messages for a continuation another device wrote below them', async () => {
    const { ctx, a2 } = await tree()
    const b = await setup()
    await b.engine.applyLibrary(snap(ctx))
    b.engine.chooseTopic(topic(ctx).id)
    ctx.engine.deleteMessage(a2.id, ids(ctx, a2.id))
    b.engine.chooseBranch(a2.id)
    b.replies.push(() => text('B3'))
    await b.engine.send('Q3 on B')
    await ctx.engine.applyLibrary(mergeLibraries(b.engine.getSnapshot(), snap(ctx)))
    // The views show the continuation as a root, and requests see the same path.
    expect(path(ctx).map((m) => m.text)).toEqual(['Q3 on B', 'B3'])
    ctx.replies.push(() => text('A4'))
    await ctx.engine.send('Q4')
    expect(ctx.calls.at(-1)!.body.messages.map((m: any) => m.content)).toEqual(['Q3 on B', 'B3', 'Q4'])
  })

  it('moves a selection on a tombstone to a remaining sibling when loading', async () => {
    const { ctx, a2, a2b } = await tree()
    await settle()
    const lib = JSON.parse(ctx.store.get('library')!) as Library
    lib.messages = lib.messages.map((m) => (m.id === a2.id ? { ...m, deleted: true } : m))
    lib.topics = lib.topics.map((t) => ({ ...t, leafId: a2.id }))
    ctx.store.set('library', JSON.stringify(lib))
    const reopened = await createEngine(mock(ctx.store, ctx.secrets).platform)
    expect(reopened.getSnapshot().topics.find((t) => !t.deleted && t.leafId)!.leafId).toBe(a2b.id)
  })
})

describe('sentAt', () => {
  it('records the send time, keeps it while streaming and on forks, and drops invalid values', async () => {
    const ctx = await setup()
    const before = Date.now()
    ctx.replies.push(() => stream([ev({ content: '一' }), ev({ content: '二' }), ev({}, 'stop'), 'data: [DONE]\n\n']))
    const times: number[] = []
    ctx.engine.subscribe(() => {
      const m = snap(ctx).messages.find((x) => x.role === 'assistant')
      if (m?.sentAt) times.push(m.sentAt)
    })
    await ctx.engine.send('Q')
    const [q, a] = path(ctx)
    expect(q.sentAt).toBeGreaterThanOrEqual(before)
    expect(a.sentAt).toBeGreaterThanOrEqual(q.sentAt!)
    expect(new Set(times).size).toBe(1)
    ctx.engine.forkTopic(a.id)
    expect(path(ctx).map((m) => m.sentAt)).toEqual([q.sentAt, a.sentAt])
    await settle()
    const lib = JSON.parse(ctx.store.get('library')!) as Library
    lib.messages[0] = { ...lib.messages[0], sentAt: 'x' as any }
    lib.messages[1] = { ...lib.messages[1], sentAt: -1 }
    ctx.store.set('library', JSON.stringify(lib))
    const reopened = await createEngine(mock(ctx.store, ctx.secrets).platform)
    const rows = reopened.getSnapshot().messages
    expect('sentAt' in rows[0]).toBe(false)
    expect('sentAt' in rows[1]).toBe(false)
    for (const sentAt of [1e300, -5, '1']) {
      const remote = parseRemoteLibraryDocument(serializeLibraryDocument({ ...lib, messages: [{ ...lib.messages[2], sentAt: sentAt as number }] }))
      expect('sentAt' in remote.messages[0]).toBe(false)
    }
    lib.messages[2] = { ...lib.messages[2], sentAt: 1e300 }
    ctx.store.set('library', JSON.stringify(lib))
    expect('sentAt' in (await createEngine(mock(ctx.store, ctx.secrets).platform)).getSnapshot().messages[2]).toBe(false)
  })

  it('keeps sentAt when a version without the field syncs the same row', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('A'))
    await ctx.engine.send('Q')
    const local = snap(ctx)
    const legacy: Library = { ...local, messages: local.messages.map(({ sentAt: _s, ...m }) => m) }
    const merged = mergeLibraries(legacy, local)
    expect(merged.messages.every((m) => typeof m.sentAt === 'number')).toBe(true)
  })
})
