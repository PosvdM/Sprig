// Prompt cache use of replies: usage parsing, sums over a turn's requests, the stream_options
// fallback, and how the field is stored, edited, copied and synced.
import { describe, expect, it } from 'vitest'
import type { Library, Message, Platform } from '../contracts'
import { mergeLibraries } from '../sync/merge'
import { parseRemoteLibraryDocument, sanitizeLibraryLenient, serializeLibraryDocument } from '../sync/schema'
import { createEngine } from './index'
import { ERROR_BODY_LIMIT, reportedUsage, rejectsUsageOption } from './net'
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
const json = (value: unknown, status = 200) => new Response(typeof value === 'string' ? value : JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const ev = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }], usage: null })}\n\n`
/** The final chunk of a stream with include_usage: no choices, only the usage. */
const usageEv = (usage: unknown) => `data: ${JSON.stringify({ choices: [], usage })}\n\n`
const usage = (prompt: unknown, cached?: unknown) => ({
  prompt_tokens: prompt,
  completion_tokens: 7,
  total_tokens: typeof prompt === 'number' ? prompt + 7 : 7,
  ...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached } }),
})
const text = (s: string, u?: unknown) => stream([ev({ content: s }), ev({}, 'stop'), ...(u === undefined ? [] : [usageEv(u)]), 'data: [DONE]\n\n'])
const tool = (name: string, args: object, callId: string, u?: unknown) =>
  stream([
    ev({ tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: '' } }] }),
    ev({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] }),
    ev({}, 'tool_calls'),
    ...(u === undefined ? [] : [usageEv(u)]),
    'data: [DONE]\n\n',
  ])

async function setup(store?: Map<string, string>, secrets?: Map<string, string>) {
  const m = mock(store, secrets)
  const engine = await createEngine(m.platform)
  const s = engine.getSnapshot()
  engine.saveProvider({ ...s.providers[0], baseUrl: 'https://api.example.com' })
  engine.saveAssistant({ ...s.assistants[0], model: 'm1' })
  await engine.setKey(s.providers[0].id, 'sk-test')
  return { ...m, engine, assistantId: s.assistants[0].id }
}
type Ctx = Awaited<ReturnType<typeof setup>>
const snap = (ctx: Ctx) => ctx.engine.getSnapshot()
const path = (ctx: Ctx): Message[] => {
  const s = snap(ctx)
  const topic = s.topics.find((t) => t.id === s.topicId)!
  const out: Message[] = []
  let cur = s.messages.find((m) => m.id === topic.leafId)
  while (cur) {
    out.unshift(cur)
    cur = s.messages.find((m) => m.id === cur!.parentId)
  }
  return out
}
const replyOf = (ctx: Ctx) => path(ctx).at(-1)!
const gemini = (ctx: Ctx) => {
  const a = snap(ctx).assistants.find((x) => x.id === ctx.assistantId)!
  ctx.engine.saveAssistant({ ...a, mode: 'gemini' })
}
const geminiTurn = (ctx: Ctx, body: string, n: number, usages: unknown[]) =>
  ctx.replies.push(
    () => tool('read_document', {}, `r${n}`, usages[0]),
    () => tool('write_document', { text: body }, `w${n}`, usages[1]),
    () => text('OK', usages[2]),
  )

describe('usage reported by a response', () => {
  it('reads cached_tokens, falls back to prompt_cache_hit_tokens and never guesses a count', () => {
    expect(reportedUsage(usage(1000, 800))).toEqual({ promptTokens: 1000, cachedTokens: 800 })
    expect(reportedUsage(usage(1000, 0))).toEqual({ promptTokens: 1000, cachedTokens: 0 })
    expect(reportedUsage({ prompt_tokens: 200, prompt_cache_hit_tokens: 128, prompt_cache_miss_tokens: 72 })).toEqual({ promptTokens: 200, cachedTokens: 128 })
    expect(reportedUsage({ ...usage(200, 50), prompt_cache_hit_tokens: 128 })).toEqual({ promptTokens: 200, cachedTokens: 50 })
    expect(reportedUsage({ prompt_tokens: 200, prompt_tokens_details: { cached_tokens: null }, prompt_cache_hit_tokens: 10 })).toEqual({ promptTokens: 200, cachedTokens: 10 })
    for (const bad of [
      usage(1000),
      { prompt_tokens: 1000, prompt_tokens_details: {} },
      { prompt_tokens: 1000, prompt_tokens_details: null },
      usage(0, 0),
      usage(-1, 0),
      usage(10, 11),
      usage(10, -1),
      usage(10.5, 1),
      usage(10, 1.5),
      usage('10', 1),
      usage(10, '1'),
      usage(2 ** 53, 1),
      { prompt_tokens_details: { cached_tokens: 1 } },
      null,
      [],
      'usage',
    ]) {
      expect(reportedUsage(bad)).toBeNull()
    }
  })
})

describe('cache use of a chat reply', () => {
  it('asks for usage, reads the final chunk without choices and keeps the request otherwise unchanged', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('A', usage(1000, 800)))
    await ctx.engine.send('Q')
    const [q, a] = path(ctx)
    expect(ctx.calls[0].body).toEqual({ model: 'm1', messages: [{ role: 'user', content: 'Q' }], stream: true, stream_options: { include_usage: true } })
    expect(a).toMatchObject({ status: 'done', text: 'A', cacheUsage: { promptTokens: 1000, cachedTokens: 800 } })
    expect('cacheUsage' in q).toBe(false)
    // The usage never reaches the next request.
    ctx.replies.push(() => text('B', usage(1100, 1000)))
    await ctx.engine.send('Q2')
    expect(ctx.calls[1].body.messages).toEqual([
      { role: 'user', content: 'Q' },
      { role: 'assistant', content: 'A' },
      { role: 'user', content: 'Q2' },
    ])
    expect(replyOf(ctx).cacheUsage).toEqual({ promptTokens: 1100, cachedTokens: 1000 })
  })

  it('takes the last usage of a stream instead of adding repeated totals', async () => {
    const ctx = await setup()
    ctx.replies.push(() => stream([`data: ${JSON.stringify({ choices: [{ delta: { content: 'A' } }], usage: usage(500, 100) })}\n\n`, ev({}, 'stop'), usageEv(usage(500, 400)), 'data: [DONE]\n\n']))
    await ctx.engine.send('Q')
    expect(replyOf(ctx).cacheUsage).toEqual({ promptTokens: 500, cachedTokens: 400 })
  })

  it('reads the usage of a whole JSON body, including a real zero and prompt_cache_hit_tokens', async () => {
    const ctx = await setup()
    ctx.replies.push(() => json({ choices: [{ message: { content: 'A' }, finish_reason: 'stop' }], usage: usage(50, 0) }))
    await ctx.engine.send('Q')
    expect(replyOf(ctx)).toMatchObject({ status: 'done', cacheUsage: { promptTokens: 50, cachedTokens: 0 } })
    ctx.replies.push(() => json({ choices: [{ message: { content: 'B' }, finish_reason: 'stop' }], usage: { prompt_tokens: 200, prompt_cache_hit_tokens: 128, prompt_cache_miss_tokens: 72 } }))
    await ctx.engine.send('Q2')
    expect(replyOf(ctx).cacheUsage).toEqual({ promptTokens: 200, cachedTokens: 128 })
  })

  it('records nothing when the usage is missing, incomplete or invalid', async () => {
    const ctx = await setup()
    const cases: (() => Response)[] = [
      () => text('A'),
      () => text('A', usage(1000)),
      () => text('A', usage(0, 0)),
      () => text('A', usage(10, 11)),
      () => text('A', usage(10.5, 1)),
      () => json({ choices: [{ message: { content: 'A' }, finish_reason: 'stop' }] }),
      () => json({ choices: [{ message: { content: 'A' }, finish_reason: 'stop' }], usage: { prompt_tokens: 9 } }),
      // A valid usage followed by an invalid one: the last report counts.
      () => stream([ev({ content: 'A' }), usageEv(usage(10, 5)), ev({}, 'stop'), usageEv(usage(10)), 'data: [DONE]\n\n']),
    ]
    for (const reply of cases) {
      ctx.replies.push(reply)
      await ctx.engine.send('Q')
      const a = replyOf(ctx)
      expect(a.status).toBe('done')
      expect('cacheUsage' in a).toBe(false)
    }
  })

  it('records nothing for a reply that failed or was cancelled after the usage arrived', async () => {
    const ctx = await setup()
    ctx.replies.push(() => stream([ev({ content: 'A' }), usageEv(usage(10, 5))]))
    await ctx.engine.send('Q')
    expect(replyOf(ctx).status).toBe('error')
    expect('cacheUsage' in replyOf(ctx)).toBe(false)
    ctx.replies.push(({ init }) => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode(ev({ content: 'A' }) + usageEv(usage(10, 5))))
          init.signal!.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')))
        },
      })
      return new Response(body)
    })
    const running = ctx.engine.send('Q2')
    await settle()
    await settle()
    ctx.engine.cancel()
    await running
    expect(replyOf(ctx).status).toBe('cancelled')
    expect('cacheUsage' in replyOf(ctx)).toBe(false)
  })
})

describe('cache use of a Gemini turn', () => {
  it('divides the summed cached tokens of the three requests by their summed prompt tokens', async () => {
    const ctx = await setup()
    gemini(ctx)
    geminiTurn(ctx, '正文', 1, [usage(1000, 0), usage(2000, 1500), usage(3000, 2900)])
    await ctx.engine.send('写')
    const a = replyOf(ctx)
    expect(a).toMatchObject({ status: 'done', text: '正文', cacheUsage: { promptTokens: 6000, cachedTokens: 4400 } })
    expect(ctx.calls.map((c) => c.body.stream_options)).toEqual([{ include_usage: true }, { include_usage: true }, { include_usage: true }])
    // Neither the stored trace nor the next requests carry the usage.
    expect(JSON.stringify(a.trace)).not.toMatch(/usage|promptTokens|cachedTokens/i)
    geminiTurn(ctx, '续写', 2, [usage(4000, 3000), usage(5000, 4000), usage(6000, 5000)])
    await ctx.engine.send('续')
    for (const call of ctx.calls.slice(3)) expect(JSON.stringify(call.body.messages)).not.toMatch(/usage|promptTokens|cachedTokens/i)
    expect(replyOf(ctx).cacheUsage).toEqual({ promptTokens: 15000, cachedTokens: 12000 })
  })

  it('records nothing when one of the three requests reports no usable usage', async () => {
    for (const missing of [0, 1, 2]) {
      const ctx = await setup()
      gemini(ctx)
      const usages: unknown[] = [usage(1000, 500), usage(1000, 500), usage(1000, 500)]
      usages[missing] = missing === 1 ? usage(1000) : undefined
      geminiTurn(ctx, '正文', 1, usages)
      await ctx.engine.send('写')
      expect(replyOf(ctx).status).toBe('done')
      expect('cacheUsage' in replyOf(ctx)).toBe(false)
    }
  })

  it('records nothing for a turn that stops after the first request', async () => {
    const ctx = await setup()
    gemini(ctx)
    ctx.replies.push(() => text('不读', usage(1000, 500)))
    await ctx.engine.send('写')
    expect(replyOf(ctx).status).toBe('error')
    expect('cacheUsage' in replyOf(ctx)).toBe(false)
  })
})

describe('retry, edit and fork', () => {
  it('gives a retry its own usage, an edited copy none, and keeps it on a fork', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('A', usage(1000, 800)))
    await ctx.engine.send('Q')
    const first = replyOf(ctx)
    ctx.replies.push(() => text('A2', usage(1000, 0)))
    await ctx.engine.retry(first.id)
    const retried = snap(ctx).messages.find((m) => m.parentId === first.parentId && m.id !== first.id)!
    ctx.engine.chooseBranch(retried.id)
    expect(retried.cacheUsage).toEqual({ promptTokens: 1000, cachedTokens: 0 })
    expect(snap(ctx).messages.find((m) => m.id === first.id)!.cacheUsage).toEqual({ promptTokens: 1000, cachedTokens: 800 })

    await ctx.engine.edit(retried.id, '手改')
    const edited = replyOf(ctx)
    expect(edited).toMatchObject({ text: '手改', status: 'done' })
    expect('cacheUsage' in edited).toBe(false)

    ctx.engine.chooseBranch(first.id)
    ctx.engine.forkTopic(first.id)
    expect(path(ctx).at(-1)!.cacheUsage).toEqual({ promptTokens: 1000, cachedTokens: 800 })
  })

  it('drops the usage when an edited Gemini reply keeps its trace', async () => {
    const ctx = await setup()
    gemini(ctx)
    geminiTurn(ctx, '正文', 1, [usage(10, 1), usage(10, 2), usage(10, 3)])
    await ctx.engine.send('写')
    await ctx.engine.edit(replyOf(ctx).id, '改过的正文')
    const edited = replyOf(ctx)
    expect(edited.trace).toBeDefined()
    expect('cacheUsage' in edited).toBe(false)
  })
})

/** The rejection of the Google API and services built on it. */
const GOOGLE = 'Invalid JSON payload received. Unknown name "stream_options": Cannot find field.'

describe('services that reject stream_options', () => {
  const rejected: [string, () => Response][] = [
    ['an OpenAI-style 400', () => json({ error: { message: 'Unrecognized request argument supplied: stream_options', type: 'invalid_request_error', param: null } }, 400)],
    ['a 400 naming the param', () => json({ error: { message: 'Unknown parameter', param: 'stream_options.include_usage' } }, 400)],
    ['a FastAPI 422', () => json({ detail: [{ type: 'extra_forbidden', loc: ['body', 'stream_options'], msg: 'Extra inputs are not permitted', input: { include_usage: true } }] }, 422)],
    ['a plain text 400', () => new Response('unknown field `stream_options`', { status: 400 })],
    ['a 400 saying the field is not supported', () => json({ error: { message: 'stream_options is not supported by this model' } }, 400)],
    ['an unsupported_parameter code', () => json({ error: { message: 'Parameter is not supported', code: 'unsupported_parameter', param: 'stream_options' } }, 400)],
    ['a serde error with the expected fields', () => new Response('Failed to deserialize the JSON body: unknown field `stream_options`, expected one of `model`, `messages`', { status: 422 })],
    ['a Pydantic error list as text', () => json({ object: 'error', message: "[{'type': 'extra_forbidden', 'loc': ('body', 'stream_options'), 'msg': 'Extra inputs are not permitted', 'input': {'include_usage': True}}]" }, 400)],
    ['a FastAPI 422 from Pydantic 1', () => json({ detail: [{ loc: ['body', 'stream_options'], msg: 'extra fields not permitted', type: 'value_error.extra' }] }, 422)],
    ['a Google 400', () => json({ error: { code: 400, message: GOOGLE, status: 'INVALID_ARGUMENT' } }, 400)],
    ['a Google 422', () => json({ error: { code: 422, message: GOOGLE } }, 422)],
    ['a Google 400 in a one-item array', () => json([{ error: { code: 400, message: GOOGLE, status: 'INVALID_ARGUMENT' } }], 400)],
    ['a Google 400 as plain text', () => new Response(GOOGLE, { status: 400 })],
    ['a Google 400 with a location', () => json({ error: { code: 400, message: `Invalid JSON payload received. Unknown name "stream_options" at 'generation_config': Cannot find field.` } }, 400)],
  ]
  for (const [name, reply] of rejected) {
    it(`sends once more without the field after ${name}, and leaves it out of later requests`, async () => {
      const ctx = await setup()
      ctx.replies.push(reply, () => text('A'))
      await ctx.engine.send('Q')
      expect(ctx.calls).toHaveLength(2)
      expect(ctx.calls[0].body.stream_options).toEqual({ include_usage: true })
      expect(ctx.calls[1].body).toEqual({ model: 'm1', messages: [{ role: 'user', content: 'Q' }], stream: true })
      expect(replyOf(ctx)).toMatchObject({ status: 'done', text: 'A' })
      expect('cacheUsage' in replyOf(ctx)).toBe(false)
      ctx.replies.push(() => text('B'))
      await ctx.engine.send('Q2')
      expect(ctx.calls).toHaveLength(3)
      expect('stream_options' in ctx.calls[2].body).toBe(false)
      // Another model of the same service asks for usage again.
      ctx.engine.setTopicModel({ providerId: snap(ctx).providers[0].id, model: 'm2' })
      ctx.replies.push(() => text('C', usage(10, 5)))
      await ctx.engine.send('Q3')
      expect(ctx.calls[3].body.stream_options).toEqual({ include_usage: true })
      expect(replyOf(ctx).cacheUsage).toEqual({ promptTokens: 10, cachedTokens: 5 })
    })
  }

  const other: [string, () => Response][] = [
    ['a 400 about something else', () => json({ error: { message: 'This model maximum context length is 8192 tokens' } }, 400)],
    ['a 422 about something else', () => json({ detail: [{ loc: ['body', 'messages'], msg: 'Field required', input: { stream_options: { include_usage: true } } }] }, 422)],
    ['a 400 echoing the request in another field', () => json({ error: { message: 'Invalid request' }, request: { stream_options: { include_usage: true } } }, 400)],
    ['a 500 naming the field', () => json({ error: { message: 'stream_options failed' } }, 500)],
    ['a 429', () => json({ error: { message: 'stream_options' } }, 429)],
    ['a 400 without a body', () => new Response(null, { status: 400 })],
    ['a 400 echoing the request in its message', () => json({ error: { message: 'Invalid request: {"model":"m1","stream":true,"stream_options":{"include_usage":true}}' } }, 400)],
    ['a plain text 400 echoing the request', () => new Response('Bad Request: {"model":"m1","stream":true,"stream_options":{"include_usage":true}}', { status: 400 })],
    ['a 400 rejecting another argument next to an echo', () => json({ error: { message: 'Unrecognized request argument supplied: foo; request had stream_options and include_usage' } }, 400)],
    ['a 400 for another param', () => json({ error: { message: 'Unknown parameter: temperature', param: 'temperature', note: 'stream_options' } }, 400)],
    ['a 400 about the field value', () => json({ error: { message: 'Invalid value for stream_options.include_usage: expected a boolean', param: 'stream_options.include_usage' } }, 400)],
    ['a 400 on the use of the field', () => json({ error: { message: 'stream_options is only allowed when stream is true' } }, 400)],
    ['a 422 about the field value', () => json({ detail: [{ type: 'bool_parsing', loc: ['body', 'stream_options', 'include_usage'], msg: 'Input should be a valid boolean' }] }, 422)],
    ['a 400 with a cut-off JSON body', () => json('{"error":{"message":"Unrecognized request argument supplied: stream_options"', 400)],
    ['a JSON 400 whose body is plain text', () => json('unknown field `stream_options`', 400)],
    ['a 400 longer than the limit', () => json({ error: { message: 'Unrecognized request argument supplied: stream_options' }, pad: 'x'.repeat(ERROR_BODY_LIMIT) }, 400)],
    ['a Google 400 for another field', () => json({ error: { code: 400, message: 'Invalid JSON payload received. Unknown name "temperature": Cannot find field.' } }, 400)],
    ['a Google 400 for a field inside stream_options', () => json({ error: { code: 400, message: `Invalid JSON payload received. Unknown name "include_usage" at 'stream_options': Cannot find field.` } }, 400)],
    ['a Google 400 for another field next to an echo', () => json({ error: { code: 400, message: 'Invalid JSON payload received. Unknown name "foo": Cannot find field. Request: {"stream_options":{"include_usage":true}}' } }, 400)],
    ['a Google 400 with another reason', () => json({ error: { code: 400, message: 'Invalid JSON payload received. Unknown name "stream_options": Invalid value.' } }, 400)],
    ['a Google 400 with the message in another field', () => json({ error: { code: 400, message: 'Invalid JSON payload received.', details: [{ description: GOOGLE }] } }, 400)],
    ['a Google 400 in an array of two', () => json([{ error: { message: GOOGLE } }, { error: { message: GOOGLE } }], 400)],
    ['a Google 500', () => json({ error: { code: 500, message: GOOGLE } }, 500)],
    ['a Google 429', () => json({ error: { code: 429, message: GOOGLE } }, 429)],
  ]
  for (const [name, reply] of other) {
    it(`reports ${name} without sending again`, async () => {
      const ctx = await setup()
      ctx.replies.push(reply)
      await ctx.engine.send('Q')
      expect(ctx.calls).toHaveLength(1)
      expect(replyOf(ctx).status).toBe('error')
      expect(replyOf(ctx).error).toMatch(/^请求失败（HTTP \d+/)
      expect(replyOf(ctx).error).not.toMatch(/stream_options|context/)
    })
  }

  it('does not send again after a stream that failed once generation started', async () => {
    const ctx = await setup()
    ctx.replies.push(() => stream([ev({ content: '半' }), 'data: {"error":{"message":"stream_options"}}\n\n']))
    await ctx.engine.send('Q')
    expect(ctx.calls).toHaveLength(1)
    expect(replyOf(ctx)).toMatchObject({ status: 'error', text: '半' })
  })

  for (const message of ['Unrecognized request argument supplied: stream_options', GOOGLE]) {
    it(`sends at most once more, even when the second request is rejected the same way (${message})`, async () => {
      const ctx = await setup()
      const reject = () => json({ error: { message } }, 400)
      ctx.replies.push(reject, reject)
      await ctx.engine.send('Q')
      expect(ctx.calls).toHaveLength(2)
      expect(replyOf(ctx)).toMatchObject({ status: 'error', error: '请求失败（HTTP 400）' })
    })
  }

  it('does not send again when stopped while a Google rejection is read', async () => {
    const ctx = await setup()
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    ctx.replies.push(() => {
      const body = new ReadableStream<Uint8Array>({
        async pull(c) {
          await gate
          c.enqueue(enc.encode(JSON.stringify({ error: { code: 400, message: GOOGLE } })))
          c.close()
        },
      })
      return new Response(body, { status: 400 })
    })
    const running = ctx.engine.send('Q')
    await settle()
    await settle()
    ctx.engine.cancel()
    release()
    await running
    expect(ctx.calls).toHaveLength(1)
    expect(replyOf(ctx).status).toBe('cancelled')
  })

  it('does not send again when stopped while the rejection is read', async () => {
    const ctx = await setup()
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    ctx.replies.push(() => {
      const body = new ReadableStream<Uint8Array>({
        async pull(c) {
          await gate
          c.enqueue(enc.encode(JSON.stringify({ error: { message: 'Unrecognized request argument supplied: stream_options' } })))
          c.close()
        },
      })
      return new Response(body, { status: 400 })
    })
    const running = ctx.engine.send('Q')
    await settle()
    await settle()
    ctx.engine.cancel()
    release()
    await running
    expect(ctx.calls).toHaveLength(1)
    expect(replyOf(ctx).status).toBe('cancelled')
  })

  it('stops reading an error body that never ends when the request is stopped, without sending again', async () => {
    const ctx = await setup()
    ctx.replies.push(() => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode('{"error":{"message":"Unrecognized request argument supplied: stream_options"}}'))
        },
        pull: () => new Promise<void>(() => undefined),
      })
      return new Response(body, { status: 400, headers: { 'Content-Type': 'application/json' } })
    })
    const running = ctx.engine.send('Q')
    await settle()
    await settle()
    ctx.engine.cancel()
    await running
    expect(ctx.calls).toHaveLength(1)
    expect(replyOf(ctx).status).toBe('cancelled')
  })

  it('also falls back inside a Gemini turn and records no usage for it', async () => {
    const ctx = await setup()
    gemini(ctx)
    ctx.replies.push(() => json({ error: { message: 'Unrecognized request argument supplied: stream_options' } }, 400))
    geminiTurn(ctx, '正文', 1, [undefined, undefined, undefined])
    await ctx.engine.send('写')
    expect(ctx.calls).toHaveLength(4)
    expect(ctx.calls.slice(1).every((c) => !('stream_options' in c.body))).toBe(true)
    expect(replyOf(ctx)).toMatchObject({ status: 'done', text: '正文' })
    expect('cacheUsage' in replyOf(ctx)).toBe(false)
  })
})

describe('reading a rejection of stream_options', () => {
  const explicit = JSON.stringify({ error: { message: 'Unrecognized request argument supplied: stream_options' } })
  /** A body sent in the given chunks that records how many of them were read. */
  const chunked = (parts: Uint8Array[]) => {
    let pulls = 0
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulls < parts.length) c.enqueue(parts[pulls++])
        else c.close()
      },
    })
    return { res: new Response(body, { status: 400 }), pulls: () => pulls }
  }
  /** The explicit message padded with spaces to exactly `bytes` bytes. */
  const padded = (bytes: number) => explicit + ' '.repeat(bytes - enc.encode(explicit).byteLength)

  it('accepts a body of exactly the limit and refuses one byte more', async () => {
    expect(await rejectsUsageOption(new Response(padded(ERROR_BODY_LIMIT), { status: 400 }))).toBe(true)
    expect(await rejectsUsageOption(new Response(padded(ERROR_BODY_LIMIT + 1), { status: 400 }))).toBe(false)
  })

  it('counts bytes, not characters', async () => {
    // About 6000 characters but 18000 bytes.
    const body = JSON.stringify({ error: { message: 'Unrecognized request argument supplied: stream_options' }, note: '缓'.repeat(6000) })
    expect(body.length).toBeLessThan(ERROR_BODY_LIMIT)
    expect(await rejectsUsageOption(new Response(body, { status: 400 }))).toBe(false)
  })

  it('stops reading at the first chunk past the limit', async () => {
    const big = chunked([enc.encode(explicit), new Uint8Array(ERROR_BODY_LIMIT), new Uint8Array(8), new Uint8Array(8)])
    expect(await rejectsUsageOption(big.res)).toBe(false)
    expect(big.pulls()).toBe(2)
    const many = chunked(Array.from({ length: 40 }, () => new Uint8Array(1024).fill(32)))
    expect(await rejectsUsageOption(many.res)).toBe(false)
    expect(many.pulls()).toBe(17)
  })

  it('reads a body split across chunks and multibyte boundaries', async () => {
    const bytes = enc.encode(JSON.stringify({ error: { message: '不支持：Unrecognized request argument supplied: stream_options' } }))
    const parts = Array.from({ length: Math.ceil(bytes.length / 5) }, (_, i) => bytes.slice(i * 5, i * 5 + 5))
    expect(await rejectsUsageOption(chunked(parts).res)).toBe(true)
  })

  it('refuses a body that is not valid UTF-8, a read error and a missing body', async () => {
    const invalid = chunked([enc.encode('unknown field `stream_options` '), new Uint8Array([0xff, 0xfe])])
    expect(await rejectsUsageOption(invalid.res)).toBe(false)
    const broken = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode('unknown field `stream_options`'))
        c.error(new Error('reset'))
      },
    })
    expect(await rejectsUsageOption(new Response(broken, { status: 400 }))).toBe(false)
    expect(await rejectsUsageOption(new Response(null, { status: 400 }))).toBe(false)
  })

  it('refuses once the signal is aborted, before or during the read', async () => {
    const before = new AbortController()
    before.abort()
    expect(await rejectsUsageOption(new Response(explicit, { status: 400 }), before.signal)).toBe(false)
    const during = new AbortController()
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(explicit))
      },
      pull: () => new Promise<void>(() => undefined),
    })
    const reading = rejectsUsageOption(new Response(body, { status: 400 }), during.signal)
    await settle()
    during.abort()
    expect(await reading).toBe(false)
  })
})

describe('storage and sync of the usage', () => {
  it('keeps the usage after a restart, through the sync document and in merges with older versions', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('A', usage(1000, 800)))
    await ctx.engine.send('Q')
    await settle()
    const reopened = await createEngine(mock(ctx.store, ctx.secrets).platform)
    const stored = reopened.getSnapshot().messages.find((m) => m.role === 'assistant')!
    expect(stored.cacheUsage).toEqual({ promptTokens: 1000, cachedTokens: 800 })

    const local = snap(ctx)
    const remote = parseRemoteLibraryDocument(serializeLibraryDocument(local))
    expect(remote.messages.find((m) => m.role === 'assistant')!.cacheUsage).toEqual({ promptTokens: 1000, cachedTokens: 800 })
    // A version without the field syncs the same rows without changing `updated`.
    const legacy: Library = { ...local, messages: local.messages.map(({ cacheUsage: _u, ...m }) => m) }
    for (const merged of [mergeLibraries(legacy, local), mergeLibraries(local, legacy)]) {
      expect(merged.messages.find((m) => m.role === 'assistant')!.cacheUsage).toEqual({ promptTokens: 1000, cachedTokens: 800 })
    }
    await ctx.engine.applyLibrary(legacy)
    expect(replyOf(ctx).cacheUsage).toEqual({ promptTokens: 1000, cachedTokens: 800 })
  })

  it('applies a reply with usage from another device', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('A'))
    await ctx.engine.send('Q')
    const local = snap(ctx)
    const a = replyOf(ctx)
    const incoming: Library = { ...local, messages: local.messages.map((m) => (m.id === a.id ? { ...m, cacheUsage: { promptTokens: 3, cachedTokens: 3 }, updated: m.updated + 1 } : m)) }
    await ctx.engine.applyLibrary(parseRemoteLibraryDocument(serializeLibraryDocument(incoming)))
    expect(replyOf(ctx).cacheUsage).toEqual({ promptTokens: 3, cachedTokens: 3 })
  })

  it('loads older data without the field and drops invalid or misplaced values without losing the message', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('A', usage(10, 5)), () => json({}, 500))
    await ctx.engine.send('Q')
    await ctx.engine.send('Q2')
    await settle()
    const lib = JSON.parse(ctx.store.get('library')!) as Library
    const [q, a, , failed] = lib.messages
    expect(failed.status).toBe('error')
    const bad: unknown[] = [
      { promptTokens: 0, cachedTokens: 0 },
      { promptTokens: 10, cachedTokens: 11 },
      { promptTokens: 10, cachedTokens: -1 },
      { promptTokens: 10.5, cachedTokens: 1 },
      { promptTokens: '10', cachedTokens: 1 },
      { promptTokens: 10 },
      [10, 5],
      null,
      'x',
    ]
    const variants: Message[][] = [
      ...bad.map((value) => [{ ...a, cacheUsage: value as any }]),
      [{ ...q, cacheUsage: { promptTokens: 10, cachedTokens: 5 } }],
      [{ ...failed, cacheUsage: { promptTokens: 10, cachedTokens: 5 } }],
      [{ ...a, status: 'cancelled', cacheUsage: { promptTokens: 10, cachedTokens: 5 } }],
    ]
    for (const messages of variants) {
      const doc = parseRemoteLibraryDocument(serializeLibraryDocument({ ...lib, messages }))
      expect(doc.messages).toHaveLength(1)
      expect('cacheUsage' in doc.messages[0]).toBe(false)
      expect('cacheUsage' in sanitizeLibraryLenient({ ...lib, messages }).messages[0]).toBe(false)
      ctx.store.set('library', JSON.stringify({ ...lib, messages }))
      const loaded = (await createEngine(mock(ctx.store, ctx.secrets).platform)).getSnapshot().messages
      expect(loaded).toHaveLength(1)
      expect('cacheUsage' in loaded[0]).toBe(false)
    }
    // Extra fields inside the usage are not kept.
    const extra = parseRemoteLibraryDocument(serializeLibraryDocument({ ...lib, messages: [{ ...a, cacheUsage: { promptTokens: 10, cachedTokens: 5, note: 'x' } as any }] }))
    expect(extra.messages[0].cacheUsage).toEqual({ promptTokens: 10, cachedTokens: 5 })
    // Data written before the field existed loads unchanged.
    const old = lib.messages.map(({ cacheUsage: _u, ...m }) => m)
    ctx.store.set('library', JSON.stringify({ ...lib, messages: old }))
    const loaded = (await createEngine(mock(ctx.store, ctx.secrets).platform)).getSnapshot().messages
    expect(loaded.map((m) => m.id)).toEqual(old.map((m) => m.id))
    expect(loaded.some((m) => 'cacheUsage' in m)).toBe(false)
  })
})
