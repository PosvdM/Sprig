// Branch selection records (Topic.branchChoices) and answering or replacing a question without a reply.
import { describe, expect, it } from 'vitest'
import type { Dav, Library, Message, Platform, Topic } from '../contracts'
import { pickLibrary } from '../app/library'
import { syncDav } from '../sync'
import { mergeLibraries } from '../sync/merge'
import { parseRemoteLibraryDocument, serializeLibraryDocument } from '../sync/schema'
import { pickRowWinner } from '../sync/recovery'
import { createEngine } from './index'
import { carriedTurns, subtreeIds } from './messageTree'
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

async function setup(m = mock()) {
  const engine = await createEngine(m.platform)
  const s = engine.getSnapshot()
  engine.saveProvider({ ...s.providers[0], baseUrl: 'https://api.example.com' })
  engine.saveAssistant({ ...s.assistants[0], model: 'm1' })
  await engine.setKey(s.providers[0].id, 'sk-test')
  return { ...m, engine }
}
type Ctx = Awaited<ReturnType<typeof setup>>
const snap = (ctx: Ctx) => ctx.engine.getSnapshot()
const topic = (ctx: Ctx) => snap(ctx).topics.find((t) => t.id === snap(ctx).topicId)!
const byText = (ctx: Ctx, s: string) => {
  const found = snap(ctx).messages.filter((m) => m.text === s && !m.deleted)
  expect(found).toHaveLength(1)
  return found[0]
}
const path = (ctx: Ctx): string[] => {
  const out: string[] = []
  let cur = snap(ctx).messages.find((m) => m.id === topic(ctx).leafId && !m.deleted)
  while (cur) {
    out.unshift(cur.text)
    cur = snap(ctx).messages.find((m) => m.id === cur!.parentId && !m.deleted)
  }
  return out
}
const say = async (ctx: Ctx, q: string, a: string) => {
  ctx.replies.push(() => text(a))
  await ctx.engine.send(q)
}
const wire = (c: Call) => c.body.messages.map((m: any) => m.content)
const updatedOf = (ctx: Ctx) => new Map(snap(ctx).messages.map((m) => [m.id, m.updated]))
const deleteOne = (ctx: Ctx, id: string) => {
  const m = snap(ctx).messages.find((x) => x.id === id)!
  ctx.engine.deleteMessage(id, subtreeIds(snap(ctx).messages, m))
}

/** Q1→A1→Q2→A2, then B1 as a second reply to Q1 while A1→Q2→A2 stays selected. */
async function compared(m = mock()) {
  const ctx = await setup(m)
  await say(ctx, 'Q1', 'A1')
  await say(ctx, 'Q2', 'A2')
  ctx.replies.push(() => text('B1'))
  await ctx.engine.retry(byText(ctx, 'A1').id)
  expect(path(ctx)).toEqual(['Q1', 'A1', 'Q2', 'A2'])
  return ctx
}

describe('branch selection records', () => {
  it('returns to A1→Q2→A2 after a retry and an edit of Q1, and the next request carries that path', async () => {
    const ctx = await compared()
    expect(topic(ctx).branchChoices).toEqual({ [byText(ctx, 'Q1').id]: byText(ctx, 'A1').id })
    ctx.replies.push(() => text('R1'))
    await ctx.engine.edit(byText(ctx, 'Q1').id, "Q1'")
    expect(path(ctx)).toEqual(["Q1'", 'R1'])
    const before = updatedOf(ctx)
    ctx.engine.chooseBranch(byText(ctx, 'Q1').id)
    expect(path(ctx)).toEqual(['Q1', 'A1', 'Q2', 'A2'])
    // Switching changes only the topic: no message timestamp moves.
    expect(updatedOf(ctx)).toEqual(before)
    ctx.replies.push(() => text('A3'))
    await ctx.engine.send('Q3')
    expect(wire(ctx.calls.at(-1)!)).toEqual(['Q1', 'A1', 'Q2', 'A2', 'Q3'])
  })

  it('keeps an explicit choice of the newer reply when switching away and back', async () => {
    const ctx = await compared()
    ctx.engine.chooseBranch(byText(ctx, 'B1').id)
    expect(path(ctx)).toEqual(['Q1', 'B1'])
    ctx.engine.chooseBranch(byText(ctx, 'A1').id)
    expect(path(ctx)).toEqual(['Q1', 'A1', 'Q2', 'A2'])
    ctx.engine.chooseBranch(byText(ctx, 'B1').id)
    ctx.replies.push(() => text('R1'))
    await ctx.engine.edit(byText(ctx, 'Q1').id, "Q1'")
    ctx.engine.chooseBranch(byText(ctx, 'Q1').id)
    expect(path(ctx)).toEqual(['Q1', 'B1'])
  })

  it('records deeper versions and follows them from any message chosen in the tree', async () => {
    const ctx = await compared()
    // A second reply to Q2, then back to the first one: the older A2 stays chosen.
    ctx.replies.push(() => text('C2'))
    await ctx.engine.retry(byText(ctx, 'A2').id)
    expect(path(ctx)).toEqual(['Q1', 'A1', 'Q2', 'A2'])
    ctx.engine.chooseBranch(byText(ctx, 'C2').id)
    ctx.engine.chooseBranch(byText(ctx, 'A2').id)
    ctx.engine.chooseBranch(byText(ctx, 'B1').id)
    expect(path(ctx)).toEqual(['Q1', 'B1'])
    ctx.engine.chooseBranch(byText(ctx, 'A1').id)
    expect(path(ctx)).toEqual(['Q1', 'A1', 'Q2', 'A2'])
    ctx.engine.chooseBranch(byText(ctx, 'B1').id)
    ctx.engine.chooseBranch(byText(ctx, 'Q1').id)
    expect(path(ctx)).toEqual(['Q1', 'B1'])
    ctx.engine.chooseBranch(byText(ctx, 'Q2').id)
    expect(path(ctx)).toEqual(['Q1', 'A1', 'Q2', 'A2'])
    // A version of Q2 chosen and left the same way.
    ctx.replies.push(() => text('R2'))
    await ctx.engine.edit(byText(ctx, 'Q2').id, "Q2'")
    expect(path(ctx)).toEqual(['Q1', 'A1', "Q2'", 'R2'])
    ctx.engine.chooseBranch(byText(ctx, 'B1').id)
    ctx.engine.chooseBranch(byText(ctx, 'A1').id)
    expect(path(ctx)).toEqual(['Q1', 'A1', "Q2'", 'R2'])
  })

  it('records only messages with more than one live child', async () => {
    const ctx = await setup()
    await say(ctx, 'Q1', 'A1')
    await say(ctx, 'Q2', 'A2')
    expect('branchChoices' in topic(ctx)).toBe(false)
    const ctx2 = await compared()
    expect(Object.keys(topic(ctx2).branchChoices!)).toEqual([byText(ctx2, 'Q1').id])
  })

  it('survives a restart', async () => {
    const m = mock()
    const ctx = await compared(m)
    ctx.replies.push(() => text('R1'))
    await ctx.engine.edit(byText(ctx, 'Q1').id, "Q1'")
    const again = await createEngine(m.platform)
    const restarted = { ...ctx, engine: again }
    restarted.engine.chooseBranch(byText(restarted, 'Q1').id)
    expect(path(restarted)).toEqual(['Q1', 'A1', 'Q2', 'A2'])
  })

  it('drops the entry of a deleted reply and falls back to the newest remaining one', async () => {
    const ctx = await compared()
    const q1 = byText(ctx, 'Q1').id
    ctx.replies.push(() => text('C1'))
    await ctx.engine.retry(byText(ctx, 'A1').id)
    expect(topic(ctx).branchChoices).toEqual({ [q1]: byText(ctx, 'A1').id })
    deleteOne(ctx, byText(ctx, 'A1').id)
    expect(path(ctx)).toEqual(['Q1', 'C1'])
    expect(topic(ctx).branchChoices).toEqual({ [q1]: byText(ctx, 'C1').id })
    deleteOne(ctx, byText(ctx, 'C1').id)
    expect(path(ctx)).toEqual(['Q1', 'B1'])
    expect('branchChoices' in topic(ctx)).toBe(false)
  })

  it('does not copy the record into a forked topic', async () => {
    const ctx = await compared()
    const source = topic(ctx)
    ctx.engine.forkTopic(byText(ctx, 'A2').id)
    expect(topic(ctx).id).not.toBe(source.id)
    expect('branchChoices' in topic(ctx)).toBe(false)
    expect(snap(ctx).topics.find((t) => t.id === source.id)).toEqual(source)
    expect(path(ctx)).toEqual(['Q1', 'A1', 'Q2', 'A2'])
  })

  it('loads a library without records and follows the newest continuation there', async () => {
    const ctx = await compared()
    const stored = JSON.parse(ctx.store.get('library')!) as Library
    stored.topics = stored.topics.map(({ branchChoices: _gone, ...t }) => t)
    const m = mock(new Map([...ctx.store, ['library', JSON.stringify(stored)]]), ctx.secrets)
    const old = { ...ctx, ...m, engine: await createEngine(m.platform) }
    expect(path(old)).toEqual(['Q1', 'A1', 'Q2', 'A2'])
    old.engine.chooseBranch(byText(old, 'Q1').id)
    expect(path(old)).toEqual(['Q1', 'B1'])
    // Choosing writes the record again.
    old.engine.chooseBranch(byText(old, 'A1').id)
    old.engine.chooseBranch(byText(old, 'Q1').id)
    expect(path(old)).toEqual(['Q1', 'A1', 'Q2', 'A2'])
  })

  it('ignores malformed, stale, foreign and looping entries', async () => {
    const ctx = await compared()
    const s = snap(ctx)
    const q1 = byText(ctx, 'Q1').id
    const a1 = byText(ctx, 'A1').id
    const b1 = byText(ctx, 'B1').id
    const q2 = byText(ctx, 'Q2').id
    const stored = JSON.parse(ctx.store.get('library')!) as Library
    const other: Topic = { id: 'other', updated: 1, assistantId: s.assistantId, title: 'x', leafId: 'x1' }
    const foreign: Message = { id: 'x1', updated: 1, topicId: 'other', parentId: q1, role: 'assistant', text: 'X', status: 'done', mode: 'chat' }
    const cases: [string, unknown][] = [
      ['not a record', 'nope'],
      ['an array', [a1]],
      ['a number value', { [q1]: 5 }],
      ['an empty value', { [q1]: '' }],
      ['a missing message', { [q1]: 'missing' }],
      ['a message of another topic', { [q1]: 'x1' }],
      ['a message that is not a child', { [q1]: q2 }],
      ['a deleted child', { [q1]: 'gone' }],
    ]
    for (const [name, choices] of cases) {
      const lib = structuredClone(stored)
      lib.topics = [...lib.topics.map((t) => (t.id === s.topicId ? { ...t, branchChoices: choices as any } : t)), other]
      lib.messages = [...lib.messages, foreign, { ...foreign, id: 'gone', topicId: s.topicId, deleted: true }]
      const m = mock(new Map([...ctx.store, ['library', JSON.stringify(lib)]]), ctx.secrets)
      const loaded = { ...ctx, ...m, engine: await createEngine(m.platform) }
      loaded.engine.chooseBranch(q1)
      expect(path(loaded), name).toEqual(['Q1', 'B1'])
      expect(topic(loaded).branchChoices, name).toEqual({ [q1]: b1 })
    }
    // A record that points a child back at its ancestor cannot loop.
    const lib = structuredClone(stored)
    lib.messages = lib.messages.map((m) => (m.id === q1 ? { ...m, parentId: byText(ctx, 'A2').id } : m))
    lib.topics = lib.topics.map((t) => (t.id === s.topicId ? { ...t, branchChoices: { [q1]: a1, [byText(ctx, 'A2').id]: q1 } } : t))
    const m = mock(new Map([...ctx.store, ['library', JSON.stringify(lib)]]), ctx.secrets)
    const looped = { ...ctx, ...m, engine: await createEngine(m.platform) }
    looped.engine.chooseBranch(a1)
    expect(topic(looped).leafId).toBe(b1)
  })

  it('hides a message whose id an earlier live row of another topic uses, as a lookup by id does', async () => {
    const row = (id: string, topicId: string, parentId: string | null, updated: number, role: Message['role'] = 'assistant'): Message => ({ id, updated, topicId, parentId, role, text: id, status: 'done', mode: 'chat' })
    const lib: Library = {
      providers: [],
      assistants: [],
      presets: [],
      topics: [
        { id: 'main', updated: 10, assistantId: 'assistant-default', title: 'main', leafId: 'a1' },
        { id: 'other', updated: 1, assistantId: 'assistant-default', title: 'other', leafId: 'b1' },
      ],
      messages: [row('b1', 'other', null, 1, 'user'), row('q1', 'main', null, 1, 'user'), row('a1', 'main', 'q1', 2), row('b1', 'main', 'q1', 3)],
    }
    const m = mock(new Map([['library', JSON.stringify(lib)], ['ui', JSON.stringify({ assistantId: 'assistant-default', topicId: 'main' })]]))
    const engine = await createEngine(m.platform)
    engine.chooseBranch('q1')
    const main = engine.getSnapshot().topics.find((t) => t.id === 'main')!
    expect(main.leafId).toBe('a1')
    expect('branchChoices' in main).toBe(false)
  })

  it('syncs the record and keeps it when an older version drops it', async () => {
    const ctx = await compared()
    ctx.engine.chooseBranch(byText(ctx, 'B1').id)
    ctx.engine.chooseBranch(byText(ctx, 'A1').id)
    const local = snap(ctx)
    const doc = parseRemoteLibraryDocument(serializeLibraryDocument(local))
    const t = doc.topics.find((x) => x.id === local.topicId)!
    expect(t.branchChoices).toEqual(topic(ctx).branchChoices)
    // An older device uploads the same row without the field: the original keeps it.
    const { branchChoices: _dropped, ...legacy } = t
    expect(pickRowWinner(t, legacy as Topic)).toBe(t)
    const merged = mergeLibraries(doc, { ...doc, topics: doc.topics.map((x) => (x.id === t.id ? (legacy as Topic) : x)) })
    expect(merged.topics.find((x) => x.id === t.id)!.branchChoices).toEqual(t.branchChoices)
    // A malformed remote record is dropped without rejecting the document.
    const bad = JSON.parse(serializeLibraryDocument(local))
    bad.library.topics = bad.library.topics.map((x: any) => (x.id === t.id ? { ...x, branchChoices: { a: 1, ['__proto__']: 'x', ok: 'y' } } : x))
    expect(parseRemoteLibraryDocument(JSON.stringify(bad)).topics.find((x) => x.id === t.id)!.branchChoices).toEqual({ ok: 'y' })
    bad.library.topics = bad.library.topics.map((x: any) => (x.id === t.id ? { ...x, branchChoices: 'x' } : x))
    expect('branchChoices' in parseRemoteLibraryDocument(JSON.stringify(bad)).topics.find((x) => x.id === t.id)!).toBe(false)
  })

  it('applies a choice made on another device', async () => {
    const ctx = await compared()
    const mine = snap(ctx)
    const q1 = byText(ctx, 'Q1').id
    const b1 = byText(ctx, 'B1').id
    // The other device chose B1 and then a new version of Q1, later than anything here.
    const other = structuredClone(mine) as Library
    const r: Message = { id: 'q1b', updated: Date.now() + 10_000, topicId: mine.topicId, parentId: null, role: 'user', text: "Q1'", status: 'done', mode: 'chat' }
    other.messages.push(r)
    other.topics = other.topics.map((t) => (t.id === mine.topicId ? { ...t, leafId: 'q1b', branchChoices: { [q1]: b1 }, updated: Date.now() + 10_000 } : t))
    await ctx.engine.applyLibrary(other)
    expect(path(ctx)).toEqual(["Q1'"])
    ctx.engine.chooseBranch(q1)
    expect(path(ctx)).toEqual(['Q1', 'B1'])
  })
})

describe('a question without a reply', () => {
  /** Q1→A1→Q2 with the only reply to Q2 deleted. */
  async function unanswered() {
    const ctx = await setup()
    await say(ctx, 'Q1', 'A1')
    await say(ctx, 'Q2', 'A2')
    deleteOne(ctx, byText(ctx, 'A2').id)
    expect(path(ctx)).toEqual(['Q1', 'A1', 'Q2'])
    return ctx
  }

  it('keeps the question selected without a request when its only reply is deleted', async () => {
    const ctx = await unanswered()
    expect(ctx.calls).toHaveLength(2)
    expect(topic(ctx).leafId).toBe(byText(ctx, 'Q2').id)
  })

  it('is answered once by retry with its id, without copying it', async () => {
    const ctx = await unanswered()
    const q2 = byText(ctx, 'Q2')
    const count = snap(ctx).messages.length
    ctx.replies.push(() => text('B2'))
    await ctx.engine.retry(q2.id)
    expect(ctx.calls).toHaveLength(3)
    expect(wire(ctx.calls[2])).toEqual(['Q1', 'A1', 'Q2'])
    expect(snap(ctx).messages).toHaveLength(count + 1)
    expect(path(ctx)).toEqual(['Q1', 'A1', 'Q2', 'B2'])
    expect(byText(ctx, 'B2').parentId).toBe(q2.id)
    expect(byText(ctx, 'Q2').updated).toBe(q2.updated)
    // The question has a reply now; another call sends nothing.
    await ctx.engine.retry(q2.id)
    expect(ctx.calls).toHaveLength(3)
  })

  it('sends nothing for a repeated call while the answer is generated', async () => {
    const ctx = await unanswered()
    const q2 = byText(ctx, 'Q2').id
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    ctx.replies.push(async () => {
      await gate
      return text('B2')
    })
    const first = ctx.engine.retry(q2)
    await settle()
    await ctx.engine.retry(q2)
    await ctx.engine.retry(q2, { providerId: snap(ctx).providers[0].id, model: 'm2' })
    release()
    await first
    expect(ctx.calls).toHaveLength(3)
    expect(snap(ctx).messages.filter((m) => m.parentId === q2 && !m.deleted)).toHaveLength(1)
  })

  it('uses the model chosen for the request and rejects an invalid choice without a request', async () => {
    const ctx = await unanswered()
    const q2 = byText(ctx, 'Q2').id
    await ctx.engine.retry(q2, { providerId: 'missing', model: 'm2' })
    expect(ctx.calls).toHaveLength(2)
    expect(snap(ctx).error).toBe('模型服务不存在')
    ctx.replies.push(() => text('B2'))
    await ctx.engine.retry(q2, { providerId: snap(ctx).providers[0].id, model: ' m2 ' })
    expect(ctx.calls[2].body.model).toBe('m2')
    expect(byText(ctx, 'B2')).toMatchObject({ model: 'm2', status: 'done' })
  })

  it('ignores a question that has a reply', async () => {
    const ctx = await setup()
    await say(ctx, 'Q1', 'A1')
    await say(ctx, 'Q2', 'A2')
    const before = structuredClone(snap(ctx).messages)
    await ctx.engine.retry(byText(ctx, 'Q1').id)
    await ctx.engine.retry(byText(ctx, 'Q2').id)
    expect(ctx.calls).toHaveLength(2)
    expect(snap(ctx).messages).toEqual(before)
    expect(snap(ctx).error).toBeUndefined()
  })

  it('ignores a question without a reply that is not the selection', async () => {
    const ctx = await unanswered()
    ctx.replies.push(() => text('B2'))
    await ctx.engine.send('Q2b')
    const before = structuredClone(snap(ctx).messages)
    await ctx.engine.retry(byText(ctx, 'Q2').id)
    expect(ctx.calls).toHaveLength(3)
    expect(snap(ctx).messages).toEqual(before)
  })

  it('is refused while another reply is being generated', async () => {
    const ctx = await unanswered()
    const q2 = byText(ctx, 'Q2').id
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    ctx.replies.push(async () => {
      await gate
      return text('other')
    })
    ctx.engine.newTopic()
    const running = ctx.engine.send('elsewhere')
    await settle()
    await ctx.engine.retry(q2)
    expect(snap(ctx).error).toBe('正在生成回复，请稍候或先停止')
    release()
    await running
    expect(ctx.calls).toHaveLength(3)
    expect(snap(ctx).messages.filter((m) => m.parentId === q2 && !m.deleted)).toHaveLength(0)
  })

  it('gets another version when a new question is sent, without the deleted reply in the request', async () => {
    const ctx = await unanswered()
    const q2 = byText(ctx, 'Q2')
    ctx.replies.push(() => text('B2'))
    await ctx.engine.send('Q2b')
    expect(wire(ctx.calls[2])).toEqual(['Q1', 'A1', 'Q2b'])
    expect(JSON.stringify(ctx.calls[2].body)).not.toContain('A2')
    expect(byText(ctx, 'Q2b').parentId).toBe(q2.parentId)
    expect(path(ctx)).toEqual(['Q1', 'A1', 'Q2b', 'B2'])
    expect(byText(ctx, 'Q2').updated).toBe(q2.updated)
    // The original question stays as a version that can be selected and answered.
    ctx.engine.chooseBranch(q2.id)
    expect(path(ctx)).toEqual(['Q1', 'A1', 'Q2'])
    ctx.engine.chooseBranch(byText(ctx, 'A1').id)
    expect(path(ctx)).toEqual(['Q1', 'A1', 'Q2'])
    ctx.replies.push(() => text('C2'))
    await ctx.engine.retry(q2.id)
    expect(path(ctx)).toEqual(['Q1', 'A1', 'Q2', 'C2'])
  })

  it('gets another version at the start of a topic too', async () => {
    const ctx = await setup()
    await say(ctx, 'Q1', 'A1')
    deleteOne(ctx, byText(ctx, 'A1').id)
    expect(path(ctx)).toEqual(['Q1'])
    ctx.replies.push(() => text('B1'))
    await ctx.engine.send('Q1b')
    expect(wire(ctx.calls[1])).toEqual(['Q1b'])
    expect(byText(ctx, 'Q1b').parentId).toBeNull()
    expect(path(ctx)).toEqual(['Q1b', 'B1'])
    expect(snap(ctx).topics.find((t) => t.id === snap(ctx).topicId)!.title).toBe('Q1')
  })

  it('gets another version too when its reply failed without any text', async () => {
    const ctx = await setup()
    await say(ctx, 'Q1', 'A1')
    ctx.replies.push(() => new Response('{}', { status: 500 }))
    await ctx.engine.send('Q2')
    const q2 = byText(ctx, 'Q2')
    expect(path(ctx)).toEqual(['Q1', 'A1', 'Q2', ''])
    ctx.replies.push(() => text('B2'))
    await ctx.engine.send('Q2b')
    expect(wire(ctx.calls[2])).toEqual(['Q1', 'A1', 'Q2b'])
    expect(byText(ctx, 'Q2b').parentId).toBe(q2.parentId)
    expect(path(ctx)).toEqual(['Q1', 'A1', 'Q2b', 'B2'])
    // The original question stays with its failed reply, which can still be retried.
    ctx.engine.chooseBranch(q2.id)
    expect(path(ctx)).toEqual(['Q1', 'A1', 'Q2', ''])
    ctx.replies.push(() => text('C2'))
    await ctx.engine.retry(topic(ctx).leafId!)
    expect(wire(ctx.calls[3])).toEqual(['Q1', 'A1', 'Q2'])
    expect(path(ctx)).toEqual(['Q1', 'A1', 'Q2', 'C2'])
  })

  it('gets another version when its reply was stopped before any text, also at the start of a topic', async () => {
    const ctx = await setup()
    const running = ctx.engine.send('Q1')
    ctx.engine.cancel()
    await running
    expect(snap(ctx).messages.at(-1)).toMatchObject({ role: 'assistant', status: 'cancelled', text: '' })
    ctx.replies.push(() => text('B1'))
    await ctx.engine.send('Q1b')
    expect(wire(ctx.calls[0])).toEqual(['Q1b'])
    expect(byText(ctx, 'Q1b').parentId).toBeNull()
    expect(path(ctx)).toEqual(['Q1b', 'B1'])
  })

  it('is continued when its failed reply has text', async () => {
    const ctx = await setup()
    ctx.replies.push(() => stream([ev({ content: '写到一半' })]))
    await ctx.engine.send('Q1')
    expect(byText(ctx, '写到一半').status).toBe('error')
    ctx.replies.push(() => text('A2'))
    await ctx.engine.send('Q2')
    expect(path(ctx)).toEqual(['Q1', '写到一半', 'Q2', 'A2'])
    expect(wire(ctx.calls[1])).toEqual(['Q1', '写到一半', 'Q2'])
  })

  it('is left out of the request when a stored conversation goes on below it', async () => {
    const at = { updated: 1, topicId: 't', status: 'done', mode: 'chat' } as const
    const chain: Message[] = [
      { ...at, id: 'q1', parentId: null, role: 'user', text: 'Q1' },
      { ...at, id: 'e1', parentId: 'q1', role: 'assistant', text: ' ', status: 'error', error: 'HTTP 500' },
      { ...at, id: 'q2', parentId: 'e1', role: 'user', text: 'Q2' },
      { ...at, id: 'q3', parentId: 'q2', role: 'user', text: 'Q3' },
      { ...at, id: 'a3', parentId: 'q3', role: 'assistant', text: 'A3' },
    ]
    const ctx = await setup()
    await ctx.engine.applyLibrary({ providers: [], assistants: [], presets: [], topics: [{ id: 't', updated: 1, assistantId: snap(ctx).assistantId, title: 't', leafId: 'a3' }], messages: chain })
    ctx.engine.chooseTopic('t')
    expect(carriedTurns(chain).flat().map((m) => m.text)).toEqual(['Q3', 'A3'])
    ctx.replies.push(() => text('A4'))
    await ctx.engine.send('Q4')
    expect(wire(ctx.calls[0])).toEqual(['Q3', 'A3', 'Q4'])
    expect(path(ctx)).toEqual(['Q1', ' ', 'Q2', 'Q3', 'A3', 'Q4', 'A4'])
  })
})

describe('an answered question left selected by a merge', () => {
  const dav: Dav = { url: 'https://dav.example.com/sprig/', username: 'u', password: 'p' }
  /** An in-memory WebDAV folder shared by the devices; `puts` counts uploads. */
  function davFolder() {
    const files = new Map<string, { body: string; etag: string }>()
    let version = 0
    const folder = {
      puts: 0,
      fetch: (async (input: any, init: RequestInit = {}) => {
        const file = files.get(String(input))
        const headers = (init.headers ?? {}) as Record<string, string>
        if (init.method === 'GET') return file ? new Response(file.body, { status: 200, headers: { ETag: file.etag } }) : new Response(null, { status: 404 })
        if (init.method !== 'PUT') return new Response(null, { status: 405 })
        if (headers['If-None-Match'] === '*' ? file : headers['If-Match'] !== file?.etag) return new Response(null, { status: 412 })
        const etag = `"${++version}"`
        files.set(String(input), { body: String(init.body), etag })
        folder.puts++
        return new Response(null, { status: 201, headers: { ETag: etag } })
      }) as typeof fetch,
    }
    return folder
  }
  type Folder = ReturnType<typeof davFolder>
  /** One sync of a device as the app runs it: syncDav, then applyLibrary with the result. */
  const syncOn = async (ctx: Ctx, folder: Folder) => {
    const merged = await syncDav({ ...ctx.platform, fetch: folder.fetch }, dav, pickLibrary(snap(ctx)))
    await ctx.engine.applyLibrary(pickLibrary(merged))
  }
  /** Waits until the wall clock has passed the device's logical clock, which runs ahead after several quick changes. */
  const later = async (ctx: Ctx) => {
    while (Date.now() <= topic(ctx).updated) await new Promise((r) => setTimeout(r, 1))
  }

  /**
   * Devices A and B share Q1→A1. B, offline, answers Q1 again (B1); A then deletes A1, its only
   * answer there, so A's topic row is newer and selects Q1. A syncs, then B.
   */
  async function diverged() {
    const folder = davFolder()
    const b = await setup()
    await say(b, 'Q1', 'A1')
    await syncOn(b, folder)
    const ma = mock(new Map(b.store), new Map(b.secrets))
    const a = { ...ma, engine: await createEngine(ma.platform) }
    b.replies.push(() => text('B1'))
    await b.engine.retry(byText(b, 'A1').id)
    await later(b)
    deleteOne(a, byText(a, 'A1').id)
    expect(path(a)).toEqual(['Q1'])
    expect(topic(a).updated).toBeGreaterThan(topic(b).updated)
    await syncOn(a, folder)
    await syncOn(b, folder)
    return { folder, a, b }
  }

  it('selects the reply that is still live on both devices, and the next turn carries it', async () => {
    const { folder, a, b } = await diverged()
    expect(path(b)).toEqual(['Q1', 'B1'])
    await syncOn(a, folder)
    expect(path(a)).toEqual(['Q1', 'B1'])
    // The devices settle on one row and then stop uploading.
    for (let i = 0; i < 2; i++) {
      await syncOn(b, folder)
      await syncOn(a, folder)
    }
    const puts = folder.puts
    const settled = topic(a)
    await syncOn(b, folder)
    await syncOn(a, folder)
    expect(folder.puts).toBe(puts)
    expect(topic(a)).toEqual(settled)
    expect(topic(b)).toEqual(settled)
    // The selection survives a restart, and the next question follows B1 in the request.
    const restarted = { ...b, engine: await createEngine(b.platform) }
    expect(topic(restarted)).toEqual(settled)
    restarted.replies.push(() => text('A2'))
    await restarted.engine.send('Q2')
    expect(wire(restarted.calls.at(-1)!)).toEqual(['Q1', 'B1', 'Q2'])
    expect(path(restarted)).toEqual(['Q1', 'B1', 'Q2', 'A2'])
  })

  it('is repaired when a stored library selects such a question at startup', async () => {
    const ctx = await setup()
    await say(ctx, 'Q1', 'A1')
    ctx.replies.push(() => text('B1'))
    await ctx.engine.retry(byText(ctx, 'A1').id)
    const a1 = byText(ctx, 'A1').id
    const q1 = byText(ctx, 'Q1').id
    const stored = JSON.parse(ctx.store.get('library')!) as Library
    stored.messages = stored.messages.map((m) => (m.id === a1 ? { ...m, deleted: true, updated: m.updated + 1 } : m))
    stored.topics = stored.topics.map(({ branchChoices: _gone, ...t }) => (t.id === snap(ctx).topicId ? { ...t, leafId: q1 } : t))
    const m = mock(new Map([...ctx.store, ['library', JSON.stringify(stored)]]), ctx.secrets)
    const loaded = { ...ctx, ...m, engine: await createEngine(m.platform) }
    expect(path(loaded)).toEqual(['Q1', 'B1'])
    // As with the other startup repairs, the row is stored with the next write.
    const again = { ...loaded, engine: await createEngine(m.platform) }
    expect(path(again)).toEqual(['Q1', 'B1'])
    again.replies.push(() => text('A2'))
    await again.engine.send('Q2')
    expect(wire(again.calls.at(-1)!)).toEqual(['Q1', 'B1', 'Q2'])
    const stored2 = topic(again)
    expect(topic({ ...again, engine: await createEngine(m.platform) })).toEqual(stored2)
  })

  const row = (id: string, parentId: string | null, updated: number, role: Message['role'] = 'assistant', extra: Partial<Message> = {}): Message => ({
    id,
    updated,
    topicId: 'main',
    parentId,
    role,
    text: id,
    status: 'done',
    mode: 'chat',
    ...extra,
  })
  const load = async (main: Topic, messages: Message[], topics: Topic[] = []) => {
    const lib: Library = { providers: [], assistants: [], presets: [], topics: [main, ...topics], messages }
    const m = mock(new Map([['library', JSON.stringify(lib)], ['ui', JSON.stringify({ assistantId: 'assistant-default', topicId: 'main' })]]))
    const engine = await createEngine(m.platform)
    return { lib, engine, main: () => engine.getSnapshot().topics.find((t) => t.id === 'main')! }
  }
  const mainTopic = (leafId: string | null, branchChoices?: Record<string, string>): Topic => ({
    id: 'main',
    updated: 100,
    assistantId: 'assistant-default',
    title: 'main',
    leafId,
    ...(branchChoices ? { branchChoices } : {}),
  })

  it('follows the recorded reply, else the newest finished one, and then its continuation', async () => {
    const replies = [row('q1', null, 1, 'user'), row('a1', 'q1', 2, 'assistant', { deleted: true }), row('c1', 'q1', 3), row('b1', 'q1', 5), row('e1', 'q1', 9, 'assistant', { status: 'error' })]
    const follow = [row('q2', 'c1', 4, 'user'), row('a2', 'q2', 6)]
    expect((await load(mainTopic('q1', { q1: 'c1' }), [...replies, ...follow])).main()).toMatchObject({ leafId: 'a2', branchChoices: { q1: 'c1' } })
    expect((await load(mainTopic('q1'), [...replies, ...follow])).main()).toMatchObject({ leafId: 'b1', branchChoices: { q1: 'b1' } })
    expect((await load(mainTopic('q1', { q1: 'missing' }), replies)).main().leafId).toBe('b1')
    // A failed reply is selected when it is the only one.
    expect((await load(mainTopic('q1'), [row('q1', null, 1, 'user'), row('e1', 'q1', 9, 'assistant', { status: 'error' })])).main().leafId).toBe('e1')
  })

  it('leaves other selections alone, at startup and after a merge', async () => {
    const other: Topic = { ...mainTopic('x1'), id: 'other', title: 'other' }
    const cases: [string, Topic, Message[], Topic[]?][] = [
      ['a question without a live reply', mainTopic('q1'), [row('q1', null, 1, 'user'), row('a1', 'q1', 2, 'assistant', { deleted: true })]],
      ['a reply in another topic', mainTopic('q1'), [row('q1', null, 1, 'user'), { ...row('x1', 'q1', 2), topicId: 'other' }], [other]],
      ['a question followed by a question only', mainTopic('q1'), [row('q1', null, 1, 'user'), row('q2', 'q1', 2, 'user')]],
      ['a loop through the reply', mainTopic('q1'), [row('q1', 'b1', 1, 'user'), row('b1', 'q1', 2)]],
      ['an empty topic', mainTopic(null), []],
      ['a selected reply', mainTopic('a1'), [row('q1', null, 1, 'user'), row('a1', 'q1', 2), row('b1', 'q1', 3)]],
    ]
    for (const [name, main, messages, topics] of cases) {
      const loaded = await load(main, messages, topics)
      expect(loaded.main(), name).toEqual(main)
      await loaded.engine.applyLibrary(loaded.lib)
      expect(loaded.main(), name).toEqual(main)
    }
  })

  it('leaves a question whose reply is not finished', async () => {
    // A merge is refused while this device generates the reply.
    const ctx = await setup()
    await say(ctx, 'Q1', 'A1')
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    ctx.replies.push(async () => {
      await gate
      return text('A2')
    })
    const running = ctx.engine.send('Q2')
    await settle()
    const q2 = byText(ctx, 'Q2').id
    const incoming = pickLibrary(structuredClone(snap(ctx)))
    incoming.topics = incoming.topics.map((t) => (t.id === snap(ctx).topicId ? { ...t, leafId: q2, updated: Date.now() + 10_000 } : t))
    await expect(ctx.engine.applyLibrary(incoming)).rejects.toThrow('正在生成回复')
    expect(topic(ctx).leafId).not.toBe(q2)
    release()
    await running
    expect(path(ctx)).toEqual(['Q1', 'A1', 'Q2', 'A2'])
    // A pending reply among the merged rows is not selected in place of its question.
    const loaded = await load(mainTopic('q1'), [row('q1', null, 1, 'user')])
    const pending = structuredClone(loaded.lib)
    pending.messages.push(row('p1', 'q1', Date.now() + 10_000, 'assistant', { status: 'pending' }))
    await loaded.engine.applyLibrary(pending)
    expect(loaded.engine.getSnapshot().messages.find((m) => m.id === 'p1')?.status).toBe('pending')
    expect(loaded.main()).toEqual(mainTopic('q1'))
  })
})
