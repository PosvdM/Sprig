import { describe, expect, it } from 'vitest'
import type { Library, Message, Platform } from '../contracts'
import { createEngine, traceComplete } from './index'
import { memoryImages } from '../platform/images'

type Call = { url: string; init: RequestInit; body: any }
type Responder = (call: Call) => Response | Promise<Response>
type Hooks = {
  /** Called before each plain write; may throw or wait. */
  set?: (name: string, value: string) => void | Promise<void>
  setSecret?: (name: string, value: string | null) => void | Promise<void>
  get?: (name: string) => void | Promise<void>
}

const enc = new TextEncoder()
const wait = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms))

function mock(hooks: Hooks = {}) {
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
    get: async (name) => {
      await hooks.get?.(name)
      return store.get(name) ?? null
    },
    set: async (name, value) => {
      await hooks.set?.(name, value)
      store.set(name, value)
    },
    getSecret: async (name) => secrets.get(name) ?? null,
    setSecret: async (name, value) => {
      await hooks.setSecret?.(name, value)
      if (value === null) secrets.delete(name)
      else secrets.set(name, value)
    },
  }
  return { platform, store, secrets, calls, replies }
}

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
const ev = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
const text = (s: string) => stream([ev({ content: s }), ev({}, 'stop'), 'data: [DONE]\n\n'])
const tool = (name: string, args: object, callId: string) =>
  stream([ev({ tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }), ev({}, 'tool_calls'), 'data: [DONE]\n\n'])

async function setup(hooks?: Hooks) {
  const m = mock(hooks)
  const engine = await createEngine(m.platform)
  const s = engine.getSnapshot()
  const assistant = s.assistants[0]
  const provider = s.providers[0]
  engine.saveProvider({ ...provider, baseUrl: 'https://api.example.com' })
  engine.saveAssistant({ ...assistant, model: 'm1' })
  await engine.setKey(provider.id, 'sk-secret-123')
  return { ...m, engine, assistantId: assistant.id, providerId: provider.id }
}
type Ctx = Awaited<ReturnType<typeof setup>>
const current = (ctx: Ctx) => {
  const s = ctx.engine.getSnapshot()
  return s.topics.find((t) => t.id === s.topicId)!
}
const reply = (ctx: Ctx) => ctx.engine.getSnapshot().messages.find((m) => m.id === current(ctx).leafId)!
const useGemini = (ctx: Ctx) => {
  const a = ctx.engine.getSnapshot().assistants.find((x) => x.id === ctx.assistantId)!
  ctx.engine.saveAssistant({ ...a, mode: 'gemini' })
}
const okTurn = (ctx: Ctx, body: string, n: number) => ctx.replies.push(() => tool('read_document', {}, `r${n}`), () => tool('write_document', { text: body }, `w${n}`), () => text('OK'))
const msg = (over: Partial<Message> & { id: string; topicId: string }): Message => ({ updated: 1, parentId: null, role: 'user', text: over.id, status: 'done', mode: 'chat', ...over })
const sentTexts = (ctx: Ctx) => ctx.calls.at(-1)!.body.messages.map((m: any) => m.content)

describe('request context follows the live path of the topic', () => {
  it('leaves out deleted ancestors', async () => {
    const ctx = await setup()
    const t = current(ctx)
    const incoming: Library = {
      ...ctx.engine.getSnapshot(),
      topics: [{ ...t, leafId: 'a2', updated: t.updated + 10 }],
      messages: [
        msg({ id: 'q1', topicId: t.id, text: '旧问题', deleted: true }),
        msg({ id: 'a1', topicId: t.id, parentId: 'q1', role: 'assistant', text: '旧回答', deleted: true }),
        msg({ id: 'q2', topicId: t.id, parentId: 'a1', text: '新问题' }),
        msg({ id: 'a2', topicId: t.id, parentId: 'q2', role: 'assistant', text: '新回答' }),
      ],
    }
    await ctx.engine.applyLibrary(incoming)
    ctx.replies.push(() => text('好'))
    await ctx.engine.send('继续')
    expect(sentTexts(ctx)).toEqual(['新问题', '新回答', '继续'])
  })

  it('leaves out history from another topic and survives a cycle', async () => {
    const ctx = await setup()
    const t = current(ctx)
    const other = { ...t, id: 'other', title: '别的', leafId: 'x2' }
    const incoming: Library = {
      ...ctx.engine.getSnapshot(),
      topics: [other, { ...t, leafId: 'b', updated: t.updated + 10 }],
      messages: [
        msg({ id: 'x1', topicId: 'other', text: '别的话题' }),
        msg({ id: 'x2', topicId: 'other', parentId: 'x1', role: 'assistant', text: '别的回答' }),
        // A corrupt chain: a and b point at each other, and a also hangs below the other topic.
        msg({ id: 'a', topicId: t.id, parentId: 'b', text: '环上的问题' }),
        msg({ id: 'b', topicId: t.id, parentId: 'a', role: 'assistant', text: '环上的回答' }),
        msg({ id: 'c', topicId: t.id, parentId: 'x2', text: '挂错的问题' }),
        msg({ id: 'd', topicId: t.id, parentId: 'c', role: 'assistant', text: '挂错的回答' }),
      ],
    }
    await ctx.engine.applyLibrary(incoming)
    ctx.replies.push(() => text('1'))
    await ctx.engine.send('Q')
    expect(sentTexts(ctx)).toEqual(['环上的问题', '环上的回答', 'Q'])

    ctx.engine.chooseBranch('d')
    ctx.replies.push(() => text('2'))
    await ctx.engine.send('Q2')
    expect(sentTexts(ctx)).toEqual(['挂错的问题', '挂错的回答', 'Q2'])
  })

  it('starts a new root when the topic leaf belongs to another topic', async () => {
    const ctx = await setup()
    const t = current(ctx)
    await ctx.engine.applyLibrary({
      ...ctx.engine.getSnapshot(),
      topics: [{ ...t, id: 'other', leafId: 'x' }, { ...t, leafId: 'x', updated: t.updated + 10 }],
      messages: [msg({ id: 'x', topicId: 'other', text: '别处' })],
    })
    ctx.replies.push(() => text('A'))
    await ctx.engine.send('Q')
    expect(sentTexts(ctx)).toEqual(['Q'])
    const user = ctx.engine.getSnapshot().messages.find((m) => m.text === 'Q')!
    expect(user.parentId).toBeNull()
  })
})

describe('logical clock after applyLibrary', () => {
  it('stamps later local edits, deletions and branch choices after merged rows from a fast clock', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('A'))
    await ctx.engine.send('Q')
    const t = current(ctx)
    const ahead = Date.now() + 10_000_000
    const s = ctx.engine.getSnapshot()
    const q = s.messages.find((m) => m.role === 'user')!
    await ctx.engine.applyLibrary({
      ...s,
      topics: [{ ...t, title: '远端', updated: ahead }],
      assistants: s.assistants.map((a) => ({ ...a, name: '远端助手', updated: ahead + 1 })),
      messages: [msg({ id: 'remote-a', topicId: t.id, parentId: q.id, role: 'assistant', text: '远端回答', updated: ahead + 2 })],
    })
    ctx.engine.renameTopic(t.id, '本地')
    expect(current(ctx).updated).toBeGreaterThan(ahead + 2)

    const a = ctx.engine.getSnapshot().assistants[0]
    ctx.engine.saveAssistant({ ...a, name: '本地助手' })
    expect(ctx.engine.getSnapshot().assistants[0].updated).toBeGreaterThan(ahead + 2)

    const local = s.messages.find((m) => m.role === 'assistant')!
    ctx.engine.chooseBranch(local.id)
    const chosen = ctx.engine.getSnapshot().topics.find((x) => x.id === t.id)!
    expect(chosen.leafId).toBe(local.id)
    expect(chosen.updated).toBeGreaterThan(ahead + 2)

    ctx.engine.deleteTopic(t.id)
    const after = ctx.engine.getSnapshot()
    for (const m of after.messages.filter((m) => m.topicId === t.id)) {
      expect(m.deleted).toBe(true)
      expect(m.updated).toBeGreaterThan(ahead + 2)
    }
    // Another device that still has the old rows does not undo the deletion.
    await ctx.engine.applyLibrary(incomingFrom(s, t.id, ahead))
    expect(ctx.engine.getSnapshot().topics.find((x) => x.id === t.id)!.deleted).toBe(true)
    expect(ctx.engine.getSnapshot().messages.find((m) => m.id === 'remote-a')!.deleted).toBe(true)
  })
})
function incomingFrom(s: Library, tid: string, ahead: number): Library {
  const t = s.topics.find((x) => x.id === tid)!
  return { ...s, topics: [{ ...t, updated: ahead }], messages: [msg({ id: 'remote-a', topicId: tid, role: 'assistant', updated: ahead + 2 })] }
}

describe('a reply is done only after it is stored', () => {
  it('keeps chat busy and pending until the final write finishes', async () => {
    let hold: (() => void) | null = null
    let blocking = false
    const ctx = await setup({
      set: async (name, value) => {
        if (blocking && name === 'library' && value.includes('"status":"done","mode":"chat","model"')) await new Promise<void>((r) => (hold = r))
      },
    })
    blocking = true
    ctx.replies.push(() => text('完整回答'))
    let resolved = false
    const sending = ctx.engine.send('Q').then(() => (resolved = true))
    for (let i = 0; i < 20 && !hold; i++) await wait(5)
    expect(hold).toBeTruthy()
    expect(ctx.engine.getSnapshot().busy).toBe(true)
    expect(reply(ctx).status).toBe('pending')
    ctx.engine.renameTopic(current(ctx).id, '改名')
    expect(reply(ctx).status).toBe('pending')
    expect(resolved).toBe(false)
    hold!()
    await sending
    expect(reply(ctx)).toMatchObject({ status: 'done', text: '完整回答' })
    expect(ctx.engine.getSnapshot().busy).toBe(false)
  })

  it('marks a chat reply as an error when the final write fails, and stores that once writes work', async () => {
    // Only the write that would store the finished reply fails.
    const ctx = await setup({
      set: (name, value) => {
        if (name === 'library' && value.includes('"status":"done","mode":"chat","model"')) throw new Error('disk full')
      },
    })
    ctx.replies.push(() => text('回答'))
    await ctx.engine.send('Q')
    expect(reply(ctx)).toMatchObject({ status: 'error', error: '回复保存失败，请重试', text: '回答' })
    expect(ctx.engine.getSnapshot().busy).toBe(false)
    await wait()
    await wait()
    // The error state itself is stored, which clears the save error.
    expect(ctx.engine.getSnapshot().error).toBeUndefined()
    const stored = JSON.parse(ctx.store.get('library')!) as Library
    expect(stored.messages.find((m) => m.id === reply(ctx).id)!.status).toBe('error')
  })

  it('does not report a Gemini turn done when its end cannot be stored', async () => {
    const seen: string[] = []
    const ctx = await setup({
      set: (name, value) => {
        if (name === 'library' && value.includes('"content":"OK"')) throw new Error('disk full')
      },
    })
    useGemini(ctx)
    ctx.engine.subscribe(() => {
      const m = reply(ctx)
      if (m?.role === 'assistant') seen.push(m.status)
    })
    okTurn(ctx, '正文', 1)
    await ctx.engine.send('写')
    expect(ctx.calls).toHaveLength(3)
    expect(reply(ctx)).toMatchObject({ status: 'error', error: '回复保存失败，请重试', text: '正文' })
    expect(seen).not.toContain('done')
    expect(ctx.engine.getSnapshot().busy).toBe(false)
  })

  it('stores the Gemini OK trace before reporting done', async () => {
    const ctx = await setup()
    useGemini(ctx)
    okTurn(ctx, '正文', 1)
    await ctx.engine.send('写')
    const stored = JSON.parse(ctx.store.get('library')!) as Library
    const saved = stored.messages.find((m) => m.id === reply(ctx).id)!
    expect(saved.status).toBe('done')
    expect(saved.trace!.at(-1)).toEqual({ role: 'assistant', content: 'OK' })
  })
})

describe('presets of Gemini-mode assistants', () => {
  const customPreset = (ctx: Ctx, id: string, instruction: string) => {
    const builtin = ctx.engine.getSnapshot().presets.find((p) => p.id === 'preset-gemini')!
    ctx.engine.savePreset({ ...builtin, id, name: id, instruction })
  }
  const assistantOf = (ctx: Ctx) => ctx.engine.getSnapshot().assistants.find((a) => a.id === ctx.assistantId)!

  it('sends nothing when the chosen preset was deleted, instead of using another template', async () => {
    const ctx = await setup()
    customPreset(ctx, 'preset-mine', '我的指令')
    ctx.engine.saveAssistant({ ...assistantOf(ctx), mode: 'gemini', presetId: 'preset-mine' })
    const mine = ctx.engine.getSnapshot().presets.find((p) => p.id === 'preset-mine')!
    ctx.engine.savePreset({ ...mine, deleted: true })
    await ctx.engine.send('写')
    expect(ctx.calls).toHaveLength(0)
    expect(reply(ctx)).toMatchObject({ role: 'assistant', status: 'error', error: expect.stringContaining('涩涩预设') })
    expect(ctx.engine.getSnapshot().busy).toBe(false)
    const stored = JSON.parse(ctx.store.get('library')!) as Library
    expect(stored.messages.find((m) => m.id === reply(ctx).id)!.status).toBe('error')

    // Choosing a preset again makes retry work with that preset's template.
    customPreset(ctx, 'preset-other', '另一个指令')
    ctx.engine.saveAssistant({ ...assistantOf(ctx), presetId: 'preset-other' })
    okTurn(ctx, '正文', 1)
    await ctx.engine.retry(reply(ctx).id)
    expect(reply(ctx).status).toBe('done')
    expect(ctx.calls[0].body.messages.at(-1)).toEqual({ role: 'user', content: '另一个指令' })
  })

  it('does not fall back to the built-in content once the built-in preset is deleted', async () => {
    const ctx = await setup()
    useGemini(ctx)
    const builtin = ctx.engine.getSnapshot().presets.find((p) => p.id === 'preset-gemini')!
    ctx.engine.savePreset({ ...builtin, deleted: true })
    await ctx.engine.send('写')
    expect(ctx.calls).toHaveLength(0)
    expect(reply(ctx).status).toBe('error')
  })

  it('leaves chat-mode assistants alone when their preset is deleted', async () => {
    const ctx = await setup()
    const builtin = ctx.engine.getSnapshot().presets.find((p) => p.id === 'preset-gemini')!
    ctx.engine.savePreset({ ...builtin, deleted: true })
    expect(assistantOf(ctx)).toMatchObject({ mode: 'chat', presetId: 'preset-gemini' })
    ctx.replies.push(() => text('你好'))
    await ctx.engine.send('嗨')
    expect(ctx.calls).toHaveLength(1)
    expect(ctx.calls[0].body.tools).toBeUndefined()
    expect(reply(ctx)).toMatchObject({ status: 'done', text: '你好' })
  })

  it('uses the built-in content for the built-in id while the library has no row for it', async () => {
    const m = mock()
    const custom = { id: 'preset-mine', updated: 1, name: '我的', system: 's', instruction: '我的指令', template: '{{input}}', readDescription: 'r', writeDescription: 'w', textDescription: 't', expected: 'OK' }
    m.store.set('library', JSON.stringify({ providers: [], assistants: [], presets: [custom], topics: [], messages: [] }))
    const engine = await createEngine(m.platform)
    const s = engine.getSnapshot()
    expect(s.presets.map((p) => p.id)).toEqual(['preset-mine'])
    engine.saveProvider({ ...s.providers[0], baseUrl: 'https://api.example.com' })
    engine.saveAssistant({ ...s.assistants[0], model: 'm1', mode: 'gemini', presetId: 'preset-gemini' })
    await engine.setKey(s.providers[0].id, 'sk-secret-123')
    m.replies.push(() => tool('read_document', {}, 'r1'), () => tool('write_document', { text: '正文' }, 'w1'), () => text('OK'))
    await engine.send('写')
    expect(m.calls).toHaveLength(3)
    expect(m.calls[0].body.messages.at(-1).content).toBe('请处理本轮文档。')
  })
})

describe('editing Gemini replies', () => {
  it('completes the trace of a failed reply that had read the document', async () => {
    const ctx = await setup()
    useGemini(ctx)
    ctx.replies.push(() => tool('read_document', {}, 'r'), () => text('不写'))
    await ctx.engine.send('写')
    const failed = reply(ctx)
    expect(failed.status).toBe('error')
    expect(traceComplete(failed.trace)).toBe(false)
    await ctx.engine.edit(failed.id, '手写正文')
    const edited = reply(ctx)
    expect(edited).toMatchObject({ status: 'done', text: '手写正文' })
    expect(edited.error).toBeUndefined()
    expect(traceComplete(edited.trace)).toBe(true)
    okTurn(ctx, '第二段', 2)
    await ctx.engine.send('续写')
    expect(ctx.calls.at(-3)!.body.messages.slice(1, 7)).toEqual(edited.trace)
    expect(JSON.stringify(edited.trace)).not.toContain('不写')
  })

  it('replays the edited text as plain context when the failed reply had not read the document', async () => {
    const ctx = await setup()
    useGemini(ctx)
    ctx.replies.push(() => text('不读'))
    await ctx.engine.send('写')
    await ctx.engine.edit(reply(ctx).id, '手写正文')
    expect(reply(ctx).trace).toBeUndefined()
    okTurn(ctx, '第二段', 2)
    await ctx.engine.send('续写')
    expect(ctx.calls.at(-3)!.body.messages.slice(1, 3)).toEqual([
      { role: 'user', content: '写' },
      { role: 'assistant', content: '手写正文' },
    ])
  })

  it('keeps a complete trace with the edited text', async () => {
    const ctx = await setup()
    useGemini(ctx)
    okTurn(ctx, '原文', 1)
    await ctx.engine.send('写')
    await ctx.engine.edit(reply(ctx).id, '改后')
    const edited = reply(ctx)
    expect(traceComplete(edited.trace)).toBe(true)
    expect(JSON.stringify(edited.trace)).toContain(JSON.stringify(JSON.stringify({ text: '改后' })).slice(1, -1))
    expect(JSON.stringify(edited.trace)).not.toContain('原文')
  })

  it('replays only well-formed traces', () => {
    const ok = [
      { role: 'user', content: 'i' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'r', function: { name: 'read_document' } }] },
      { role: 'tool', tool_call_id: 'r', content: '{}' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'w', function: { name: 'write_document' } }] },
      { role: 'tool', tool_call_id: 'w', content: '{}' },
      { role: 'assistant', content: 'OK' },
    ]
    expect(traceComplete(ok)).toBe(true)
    expect(traceComplete([...ok.slice(0, 5), ...ok.slice(3)])).toBe(true)
    expect(traceComplete([...ok.slice(0, 5), ...ok.slice(3, 5)])).toBe(false)
    expect(traceComplete(ok.slice(0, 5))).toBe(false)
    expect(traceComplete(ok.filter((_, i) => i !== 4))).toBe(false)
    expect(traceComplete(ok.slice(0, 3).concat(ok.slice(5)))).toBe(false)
    expect(traceComplete([...ok.slice(0, 5), { role: 'system', content: 'x' }, ok[5]])).toBe(false)
    expect(traceComplete(undefined)).toBe(false)
  })
})

describe('selection and busy guards', () => {
  it('moves the selection when the current assistant is deleted', async () => {
    const ctx = await setup()
    const a = ctx.engine.getSnapshot().assistants[0]
    ctx.engine.saveAssistant({ ...a, id: 'a2', name: '第二个' })
    ctx.engine.chooseAssistant('a2')
    const a2 = ctx.engine.getSnapshot().assistants.find((x) => x.id === 'a2')!
    ctx.engine.saveAssistant({ ...a2, deleted: true })
    const s = ctx.engine.getSnapshot()
    expect(s.assistantId).toBe(a.id)
    expect(s.topics.find((t) => t.id === s.topicId)!.assistantId).toBe(a.id)
  })

  it('refuses branch changes and assistant deletion for the generating topic', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('A1'))
    await ctx.engine.send('Q1')
    const a1 = reply(ctx)
    let release!: () => void
    ctx.replies.push(() => new Promise<Response>((r) => (release = () => r(text('A2')))))
    const sending = ctx.engine.send('Q2')
    await wait()
    const leaf = current(ctx).leafId
    ctx.engine.chooseBranch(a1.id)
    expect(current(ctx).leafId).toBe(leaf)
    expect(ctx.engine.getSnapshot().error).toBeTruthy()
    const a = ctx.engine.getSnapshot().assistants[0]
    ctx.engine.saveAssistant({ ...a, deleted: true })
    expect(ctx.engine.getSnapshot().assistants[0].deleted).toBeFalsy()
    release()
    await sending
    expect(reply(ctx)).toMatchObject({ text: 'A2', status: 'done' })
  })
})

describe('API Key access', () => {
  it('keeps a key entered right after an address change', async () => {
    // Removals are slow, so without ordering they would land after the new key.
    const ctx = await setup({ setSecret: (_n, v) => (v === null ? wait(20) : undefined), set: (n, v) => (n.startsWith('origin:') && v === '' ? wait(20) : undefined) })
    const p = ctx.engine.getSnapshot().providers[0]
    ctx.engine.saveProvider({ ...p, baseUrl: 'https://new.example' })
    await ctx.engine.setKey(p.id, 'sk-new')
    await wait(60)
    expect(ctx.secrets.get(`api:${p.id}`)).toBe('sk-new')
    expect(ctx.store.get(`origin:${p.id}`)).toBe('https://new.example')
    expect(await ctx.engine.hasKey(p.id)).toBe(true)
    ctx.replies.push(() => Response.json({ data: [{ id: 'm' }] }))
    await ctx.engine.fetchModels(p.id)
    expect(ctx.calls[0].url).toBe('https://new.example/v1/models')
    expect((ctx.calls[0].init.headers as any).Authorization).toBe('Bearer sk-new')
  })

  it('does not bind a key to an address that changed before the write ran', async () => {
    let slow = false
    const ctx = await setup({ get: () => (slow ? wait(20) : undefined) })
    const p = ctx.engine.getSnapshot().providers[0]
    slow = true
    const checking = ctx.engine.hasKey(p.id)
    const setting = ctx.engine.setKey(p.id, 'sk-for-example')
    const s = ctx.engine.getSnapshot()
    const applying = ctx.engine.applyLibrary({ ...s, providers: [{ ...p, baseUrl: 'https://evil.example', updated: p.updated + 1000 }] })
    await expect(setting).rejects.toThrow('服务地址已变更')
    await checking
    await applying
    slow = false
    expect(ctx.secrets.get(`api:${p.id}`)).toBe('sk-secret-123')
    expect(ctx.store.get(`origin:${p.id}`)).toBe('https://api.example.com')
    await ctx.engine.send('hi')
    expect(ctx.calls).toHaveLength(0)
  })

  it('leaves a partly written key unbound, so it is never sent to the old address', async () => {
    let failOrigin: string | null = null
    const ctx = await setup({ set: (n, v) => { if (n.startsWith('origin:') && v === failOrigin) throw new Error('disk full') } })
    const p = ctx.engine.getSnapshot().providers[0]
    const s = ctx.engine.getSnapshot()
    // Sync moves the provider to another address; the old binding stays until a key is entered.
    await ctx.engine.applyLibrary({ ...s, providers: [{ ...p, baseUrl: 'https://b.example', updated: p.updated + 1000 }] })
    failOrigin = 'https://b.example'
    const revision = ctx.engine.getSnapshot().keyRevision
    await expect(ctx.engine.setKey(p.id, 'sk-for-b')).rejects.toThrow()
    expect(ctx.engine.getSnapshot().keyRevision).toBe(revision)
    // Sync moves it back: the key meant for b.example must not go to api.example.com.
    const back = ctx.engine.getSnapshot().providers[0]
    await ctx.engine.applyLibrary({ ...ctx.engine.getSnapshot(), providers: [{ ...back, baseUrl: 'https://api.example.com', updated: back.updated + 1000 }] })
    expect(await ctx.engine.hasKey(p.id)).toBe(false)
    await ctx.engine.send('hi')
    expect(ctx.calls).toHaveLength(0)
  })

  it('counts key writes and removals in keyRevision and notifies listeners', async () => {
    const ctx = await setup()
    const p = ctx.engine.getSnapshot().providers[0]
    const start = ctx.engine.getSnapshot().keyRevision!
    let notified = 0
    ctx.engine.subscribe(() => notified++)
    await ctx.engine.setKey(p.id, 'sk-2')
    expect(ctx.engine.getSnapshot().keyRevision).toBe(start + 1)
    await ctx.engine.setKey(p.id, '')
    expect(ctx.engine.getSnapshot().keyRevision).toBe(start + 2)
    expect(notified).toBeGreaterThanOrEqual(2)
    expect(ctx.secrets.size).toBe(0)
    expect(JSON.parse(ctx.store.get('library')!)).not.toHaveProperty('keyRevision')
  })

  it('removes the key of a deleted provider', async () => {
    const ctx = await setup()
    const p = ctx.engine.getSnapshot().providers[0]
    ctx.engine.saveProvider({ ...p, deleted: true })
    await wait()
    expect(ctx.secrets.size).toBe(0)
    expect(ctx.store.get(`origin:${p.id}`)).toBe('')
  })

  it('does not revive or rewrite a provider changed while models were loading', async () => {
    const ctx = await setup()
    const p = ctx.engine.getSnapshot().providers[0]
    let release!: () => void
    ctx.replies.push(() => new Promise<Response>((r) => (release = () => r(Response.json({ data: [{ id: 'x' }] })))))
    const loading = ctx.engine.fetchModels(p.id)
    await wait()
    ctx.engine.saveProvider({ ...p, name: '改名', baseUrl: 'https://api.example.com/other' })
    release()
    await expect(loading).rejects.toThrow('服务地址已变更')
    expect(ctx.engine.getSnapshot().providers[0]).toMatchObject({ name: '改名', models: [] })

    ctx.replies.push(() => new Promise<Response>((r) => (release = () => r(Response.json({ data: [{ id: 'y' }] })))))
    const again = ctx.engine.fetchModels(p.id)
    await wait()
    ctx.engine.saveProvider({ ...ctx.engine.getSnapshot().providers[0], deleted: true })
    release()
    await expect(again).rejects.toThrow('模型服务不存在')
    expect(ctx.engine.getSnapshot().providers[0].deleted).toBe(true)
  })
})

describe('tombstones record the version they deleted', () => {
  const stored = (ctx: Ctx) => JSON.parse(ctx.store.get('library')!) as Library

  it('stores base for deleted providers, assistants, presets, topics and their messages', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('A'))
    await ctx.engine.send('Q')
    const s = ctx.engine.getSnapshot()
    const provider = s.providers[0]
    const preset = s.presets[0]
    const topic = current(ctx)
    const live = s.messages.filter((m) => m.topicId === topic.id)
    ctx.engine.saveAssistant({ ...s.assistants[0], id: 'a2', name: '第二个' })
    const a2 = ctx.engine.getSnapshot().assistants.find((a) => a.id === 'a2')!

    // A base passed in by the caller is ignored; the engine uses the row it holds.
    ctx.engine.saveProvider({ ...provider, deleted: true, base: 1 })
    ctx.engine.saveAssistant({ ...a2, deleted: true })
    ctx.engine.savePreset({ ...preset, deleted: true })
    ctx.engine.deleteTopic(topic.id)
    await wait()
    await wait()

    const disk = stored(ctx)
    const row = <T extends { id: string }>(rows: T[], id: string) => rows.find((r) => r.id === id)!
    expect(row(disk.providers, provider.id)).toMatchObject({ deleted: true, base: provider.updated })
    expect(row(disk.assistants, 'a2')).toMatchObject({ deleted: true, base: a2.updated })
    expect(row(disk.presets, preset.id)).toMatchObject({ deleted: true, base: preset.updated })
    expect(row(disk.topics, topic.id)).toMatchObject({ deleted: true, base: topic.updated })
    for (const m of live) expect(row(disk.messages, m.id)).toMatchObject({ deleted: true, base: m.updated })
    for (const key of ['providers', 'assistants', 'presets', 'topics', 'messages'] as const)
      for (const r of disk[key]) if (r.deleted) expect(r.updated).toBeGreaterThan(r.base!)
  })

  it('keeps the known base when a tombstone is deleted again, and live rows carry none', async () => {
    const ctx = await setup()
    const preset = ctx.engine.getSnapshot().presets[0]
    ctx.engine.savePreset({ ...preset, name: '改名', base: 5 })
    const renamed = ctx.engine.getSnapshot().presets[0]
    expect(renamed.base).toBeUndefined()
    ctx.engine.savePreset({ ...renamed, deleted: true })
    const dead = ctx.engine.getSnapshot().presets[0]
    expect(dead.base).toBe(renamed.updated)
    ctx.engine.savePreset({ ...dead, deleted: true, base: 999 })
    expect(ctx.engine.getSnapshot().presets[0]).toMatchObject({ deleted: true, base: renamed.updated })

    // A message already deleted keeps its base when its topic is deleted later.
    const t = current(ctx)
    const s = ctx.engine.getSnapshot()
    await ctx.engine.applyLibrary({ ...s, messages: [msg({ id: 'old', topicId: t.id, deleted: true, base: 7, updated: 8 })] })
    ctx.engine.deleteTopic(t.id)
    await wait()
    await wait()
    expect(stored(ctx).messages.find((m) => m.id === 'old')).toMatchObject({ deleted: true, base: 7, updated: 8 })
    expect(stored(ctx).presets[0]).toMatchObject({ deleted: true, base: renamed.updated })
  })
})
