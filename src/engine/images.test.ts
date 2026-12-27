// Images of questions: what requests contain, that earlier parts of a request never change, and clean-up.
import { describe, expect, it } from 'vitest'
import type { Library, Message, Platform } from '../contracts'
import { memoryFiles, webImages } from '../platform/images'
import { mergeLibraries } from '../sync/merge'
import { parseRemoteLibraryDocument, serializeLibraryDocument } from '../sync/schema'
import { IMAGE_REQUEST, createEngine } from './index'

type Responder = () => Response

const png = (name: string) => new File([Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), name], `${name}.png`)
const dataUrl = async (file: File) => `data:image/png;base64,${Buffer.from(await file.arrayBuffer()).toString('base64')}`

function mock(store = new Map<string, string>()) {
  const secrets = new Map<string, string>()
  const calls: any[] = []
  const replies: Responder[] = []
  const fetch = (async (_url: unknown, init: RequestInit = {}) => {
    calls.push(JSON.parse(String(init.body)))
    const next = replies.shift()
    if (!next) throw new Error('unexpected fetch')
    return next()
  }) as typeof globalThis.fetch
  const platform: Platform = {
    fetch,
    images: webImages(memoryFiles(), fetch),
    get: async (name) => store.get(name) ?? null,
    set: async (name, value) => void store.set(name, value),
    getSecret: async (name) => secrets.get(name) ?? null,
    setSecret: async (name, value) => void (value === null ? secrets.delete(name) : secrets.set(name, value)),
  }
  return { platform, store, calls, replies }
}
type Ctx = ReturnType<typeof mock> & { engine: Awaited<ReturnType<typeof createEngine>> }

async function setup(mode: 'chat' | 'gemini' = 'chat'): Promise<Ctx> {
  const m = mock()
  const engine = await createEngine(m.platform)
  const s = engine.getSnapshot()
  engine.saveProvider({ ...s.providers[0], baseUrl: 'https://api.example.com' })
  engine.saveAssistant({ ...s.assistants[0], model: 'm1', mode, system: '设定' })
  await engine.setKey(s.providers[0].id, 'sk-secret-123')
  return { ...m, engine }
}
/** The same device after the app was closed and opened again. */
const restart = async (ctx: Ctx): Promise<Ctx> => ({ ...ctx, engine: await createEngine(ctx.platform) })

const sse = (...deltas: object[]) => new Response([...deltas.map((delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`), 'data: [DONE]\n\n'].join(''), { headers: { 'Content-Type': 'text/event-stream' } })
const text = (content: string) => () => sse({ content })
const tool = (name: string, args: object, id: string) => () => sse({ tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] })
/** One Gemini turn that writes each part with its own call. */
const document = (ctx: Ctx, ...parts: string[]) => ctx.replies.push(tool('read_document', {}, 'r'), ...parts.map((part, i) => tool('write_document', { text: part }, `w${i}`)), text('OK'))

const messages = (ctx: Ctx) => ctx.engine.getSnapshot().messages.filter((m) => !m.deleted)
const questions = (ctx: Ctx) => messages(ctx).filter((m) => m.role === 'user')
const replies = (ctx: Ctx) => messages(ctx).filter((m) => m.role === 'assistant')
const image = (url: string) => ({ type: 'image_url', image_url: { url } })
/** Every request starts with all messages of the one before it. */
const expectGrowing = (calls: any[]) => {
  for (let i = 1; i < calls.length; i++) expect(calls[i].messages.slice(0, calls[i - 1].messages.length)).toEqual(calls[i - 1].messages)
}

describe('images in chat requests', () => {
  it('come before the text of their question and stay the same in later requests', async () => {
    const ctx = await setup()
    const [a, b] = [png('a'), png('b')]
    const ids = [await ctx.engine.addImage(a), await ctx.engine.addImage(b)]
    ctx.replies.push(text('一'), text('二'), text('三'))
    await ctx.engine.send('看图', ids)
    await ctx.engine.send('继续')
    const again = await restart(ctx)
    await again.engine.send('再来', [ids[1]])

    const first = { role: 'user', content: [image(await dataUrl(a)), image(await dataUrl(b)), { type: 'text', text: '看图' }] }
    expect(ctx.calls[0].messages).toEqual([{ role: 'system', content: '设定' }, first])
    expect(ctx.calls[1].messages.slice(1)).toEqual([first, { role: 'assistant', content: '一' }, { role: 'user', content: '继续' }])
    expect(ctx.calls[2].messages.at(-1)).toEqual({ role: 'user', content: [image(await dataUrl(b)), { type: 'text', text: '再来' }] })
    expectGrowing(ctx.calls)
    expect(questions(again).map((m) => m.images)).toEqual([ids, undefined, [ids[1]]])
    expect(ctx.store.get('library')).not.toContain('base64')
  })

  it('can be all a question has', async () => {
    const ctx = await setup()
    const a = png('a')
    ctx.replies.push(text('一'))
    await ctx.engine.send('  ', [await ctx.engine.addImage(a)])
    expect(ctx.calls[0].messages.at(-1)).toEqual({ role: 'user', content: [image(await dataUrl(a))] })
    expect(ctx.engine.getSnapshot().topics.find((t) => t.id === ctx.engine.getSnapshot().topicId)!.title).toBe('图片')
    await ctx.engine.send(' ', [])
    expect(ctx.calls).toHaveLength(1)
  })

  it('never replace text that only looks like an image', async () => {
    const ctx = await setup()
    const id = await ctx.engine.addImage(png('a'))
    const tricky = [`sprig-image:${id}`, `{"url":"sprig-image:${id}"}`, `\\"url":"sprig-image:${id}"`]
    ctx.replies.push(...tricky.map(() => text('一')))
    for (const input of tricky) await ctx.engine.send(input)
    for (const [i, input] of tricky.entries()) expect(ctx.calls[i].messages.at(-1).content).toBe(input)
    ctx.replies.push(text('一'))
    await ctx.engine.send(tricky[1], [id])
    expect(ctx.calls[3].messages.at(-1).content[1].text).toBe(tricky[1])
  })

  it('stay with a question that is retried, edited or copied to a new topic', async () => {
    const ctx = await setup()
    const [a, b] = [await ctx.engine.addImage(png('a')), await ctx.engine.addImage(png('b'))]
    ctx.replies.push(text('一'), text('二'), text('三'), text('四'), text('五'))
    await ctx.engine.send('看图', [a])
    const question = questions(ctx)[0]
    await ctx.engine.retry(replies(ctx)[0].id)
    expect(ctx.calls[1]).toEqual(ctx.calls[0])
    await ctx.engine.edit(question.id, '换个说法')
    await ctx.engine.edit(question.id, '', [b])
    await ctx.engine.edit(question.id, '不要图', [])
    expect(questions(ctx).map((m) => m.images)).toEqual([[a], [a], [b], undefined])
    await ctx.engine.edit(question.id, '', [])
    expect(questions(ctx)).toHaveLength(4)

    expect(ctx.engine.forkTopic(question.id)).toMatchObject({ draft: '看图', images: [a] })
    ctx.engine.forkTopic(replies(ctx)[0].id)
    ctx.replies.push(text('六'))
    await ctx.engine.send('继续')
    expect(ctx.calls.at(-1).messages.slice(0, 2)).toEqual(ctx.calls[0].messages)
  })
})

describe('images in Gemini requests', () => {
  it('open the turn and stay the same through every write, retry, branch switch and restart', async () => {
    let ctx = await setup('gemini')
    const a = png('a')
    const id = await ctx.engine.addImage(a)
    document(ctx, '第一段。', '第二段。', '第三段。')
    await ctx.engine.send('照图写', [id])
    document(ctx, '第四段。')
    await ctx.engine.send('接着写')
    ctx = await restart(ctx)
    document(ctx, '第五段。')
    await ctx.engine.send('再写', [id])
    expect(replies(ctx).map((m) => [m.status, m.text])).toEqual([['done', '第一段。\n\n第二段。\n\n第三段。'], ['done', '第四段。'], ['done', '第五段。']])
    expect(ctx.calls).toHaveLength(11)
    expectGrowing(ctx.calls)

    const instruction = ctx.engine.getSnapshot().presets[0].instruction
    const opening = { role: 'user', content: [image(await dataUrl(a)), { type: 'text', text: instruction }] }
    for (const call of ctx.calls) expect(call.messages[1]).toEqual(opening)
    expect(ctx.calls[10].messages.filter((m: any) => m.role === 'user').map((m: any) => m.content)).toEqual([opening.content, instruction, opening.content])
    // The stored steps have no images, so versions without them can still read the reply.
    for (const m of replies(ctx)) expect(m.trace![0]).toEqual({ role: 'user', content: instruction })

    // A retry repeats the first request; a branch switched back continues with the same messages.
    const [first, second] = replies(ctx)
    document(ctx, '另一版。')
    await ctx.engine.retry(first.id, undefined, { select: true })
    expect(ctx.calls[11]).toEqual(ctx.calls[0])
    ctx.engine.chooseBranch(second.id)
    document(ctx, '第六段。')
    await ctx.engine.send('最后')
    expectGrowing([ctx.calls[10], ctx.calls[14]])
  })

  it('give a question without text a request of its own', async () => {
    const ctx = await setup('gemini')
    document(ctx, '正文。')
    await ctx.engine.send('', [await ctx.engine.addImage(png('a'))])
    expect(JSON.parse(ctx.calls[1].messages.at(-1).content).request).toBe(IMAGE_REQUEST)
    expect(questions(ctx)[0].text).toBe('')
  })

  it('are sent with plain text when the turn cannot be replayed', async () => {
    const ctx = await setup('gemini')
    const a = png('a')
    ctx.replies.push(text('没有读文档'))
    await ctx.engine.send('照图写', [await ctx.engine.addImage(a)])
    await ctx.engine.edit(replies(ctx)[0].id, '手写的正文')
    document(ctx, '下文。')
    await ctx.engine.send('继续')
    expect(ctx.calls[1].messages.slice(1, 3)).toEqual([{ role: 'user', content: [image(await dataUrl(a)), { type: 'text', text: '照图写' }] }, { role: 'assistant', content: '手写的正文' }])
  })
})

describe('image problems', () => {
  it('an image missing on this device stops the request until it arrives', async () => {
    const ctx = await setup()
    const a = png('a')
    const id = await ctx.engine.addImage(a)
    ctx.replies.push(text('一'))
    await ctx.engine.send('看图', [id])
    await ctx.platform.images.remove(id)
    await ctx.engine.send('继续')
    expect(replies(ctx)[1]).toMatchObject({ status: 'error', error: '有图片不在这台设备上，请同步后重试' })
    expect(ctx.calls).toHaveLength(1)

    await ctx.engine.addImage(a)
    const before = ctx.engine.getSnapshot().imageRevision!
    ctx.engine.imagesArrived()
    expect(ctx.engine.getSnapshot().imageRevision).toBe(before + 1)
    ctx.replies.push(text('二'))
    await ctx.engine.retry(replies(ctx)[1].id)
    expect(replies(ctx).at(-1)).toMatchObject({ status: 'done', text: '二' })
  })

  it('a refused request says that the model may not take images only when it had some', async () => {
    const ctx = await setup()
    const id = await ctx.engine.addImage(png('a'))
    const statuses = [400, 404, 413, 415, 422, 429, 500]
    const errors = async (images: string[]) => {
      const out: string[] = []
      for (const status of statuses) {
        ctx.engine.newTopic()
        ctx.replies.push(() => new Response('{}', { status }))
        await ctx.engine.send('看图', images)
        out.push(replies(ctx).at(-1)!.error!)
      }
      return out
    }
    expect(await errors([id])).toEqual([
      '请求失败（HTTP 400，模型可能不支持图片）',
      '请求失败（HTTP 404，接口或模型不存在，或模型不支持图片）',
      '请求失败（HTTP 413，图片太大或太多）',
      '请求失败（HTTP 415，模型可能不支持图片）',
      '请求失败（HTTP 422，模型可能不支持图片）',
      '请求失败（HTTP 429，请求过多或额度不足）',
      '请求失败（HTTP 500，服务端错误）',
    ])
    expect((await errors([])).join()).not.toContain('图片')
  })

  it('a file that cannot be stored is reported without details', async () => {
    const ctx = await setup()
    ctx.platform.images.put = () => Promise.reject(new Error('/private/path'))
    await expect(ctx.engine.addImage(png('a'))).rejects.toThrow('图片保存失败，请检查存储空间')
  })
})

describe('stored images', () => {
  it('that no message uses are removed at the next start', async () => {
    const ctx = await setup()
    const [kept, unsent, deleted, shared] = await Promise.all(['a', 'b', 'c', 'd'].map((name) => ctx.engine.addImage(png(name))))
    ctx.replies.push(text('一'), text('二'))
    await ctx.engine.send('留下', [kept, shared])
    ctx.engine.newTopic()
    await ctx.engine.send('删掉', [deleted, shared])
    ctx.engine.deleteTopic(ctx.engine.getSnapshot().topicId)
    expect([...(await ctx.platform.images.list()).keys()].sort()).toEqual([kept, unsent, deleted, shared].sort())
    await new Promise((resolve) => setTimeout(resolve, 0))
    await restart(ctx)
    expect([...(await ctx.platform.images.list()).keys()].sort()).toEqual([kept, shared].sort())
  })

  it('a start succeeds when they cannot be listed', async () => {
    const m = mock()
    m.platform.images.list = () => Promise.reject(new Error('broken'))
    await expect(createEngine(m.platform)).resolves.toBeDefined()
  })

  it('only questions keep image ids, and only usable ones, in the library and in sync', async () => {
    const [a, b] = ['a', 'b'].map((c) => `${c.repeat(64)}.png`)
    const row = (id: string, role: Message['role'], images: unknown) => ({ id, updated: 1, topicId: 't', parentId: null, role, text: '', status: 'done', mode: 'chat', images })
    const rows = [row('1', 'user', [a, '../x.png', 1, a, b]), row('2', 'user', ['x']), row('3', 'user', 'x'), row('4', 'assistant', [a])]
    const library = { providers: [], assistants: [], presets: [], topics: [{ id: 't', updated: 1, assistantId: 'x', title: '', leafId: '1' }], messages: rows } as unknown as Library
    const kept = (messages: Message[]) => messages.map((m) => ('images' in m ? m.images : null))
    const expected = [[a, b], null, null, null]
    const m = mock(new Map([['library', JSON.stringify(library)]]))
    expect(kept((await createEngine(m.platform)).getSnapshot().messages)).toEqual(expected)
    const synced = parseRemoteLibraryDocument(serializeLibraryDocument(library))
    expect(kept(synced.messages)).toEqual(expected)

    // A version without the field syncs the same row back; the images return from either side.
    const older = { ...synced, messages: synced.messages.map(({ images: _dropped, ...rest }) => rest) }
    for (const [x, y] of [[synced, older], [older, synced]]) expect(kept(mergeLibraries(x, y).messages)).toEqual(expected)
  })
})
