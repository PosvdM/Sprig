// Model choice per topic and per retry, topic forks, and the Gemini-mode system prompt.
import { describe, expect, it } from 'vitest'
import type { Library, Message, Platform, Topic } from '../contracts'
import { mergeLibraries } from '../sync/merge'
import { parseRemoteLibraryDocument, sanitizeLibraryLenient, serializeLibraryDocument } from '../sync/schema'
import { createEngine, defaultPreset, topicModel } from './index'
import { memoryImages } from '../platform/images'

type Call = { url: string; init: RequestInit; body: any }
type Responder = (call: Call) => Response | Promise<Response>

const enc = new TextEncoder()

function mock() {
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
const ev = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
const text = (s: string) => stream([ev({ content: s }), ev({}, 'stop'), 'data: [DONE]\n\n'])
const tool = (name: string, args: object, callId: string) =>
  stream([ev({ tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: '' } }] }), ev({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] }), ev({}, 'tool_calls'), 'data: [DONE]\n\n'])
const settle = () => new Promise((r) => setTimeout(r, 0))

const KEY_A = 'sk-alpha-111'
const KEY_B = 'sk-bravo-222'
const B = 'provider-b'

/** Provider A (the assistant's default, model m1) and provider B, each with its own key. */
async function setup() {
  const m = mock()
  const engine = await createEngine(m.platform)
  const s = engine.getSnapshot()
  const assistant = s.assistants[0]
  const provider = s.providers[0]
  engine.saveProvider({ ...provider, baseUrl: 'https://a.example.com', models: ['m1'] })
  engine.saveProvider({ id: B, updated: 0, name: 'B', baseUrl: 'https://b.example.net', models: ['mb'] })
  engine.saveAssistant({ ...assistant, model: 'm1' })
  await engine.setKey(provider.id, KEY_A)
  await engine.setKey(B, KEY_B)
  return { ...m, engine, assistantId: assistant.id, providerId: provider.id }
}
type Ctx = Awaited<ReturnType<typeof setup>>

const topicOf = (ctx: Ctx, id = ctx.engine.getSnapshot().topicId): Topic => ctx.engine.getSnapshot().topics.find((t) => t.id === id)!
const path = (ctx: Ctx): Message[] => {
  const s = ctx.engine.getSnapshot()
  const out: Message[] = []
  let cur = s.messages.find((m) => m.id === topicOf(ctx).leafId)
  while (cur) {
    out.unshift(cur)
    cur = s.messages.find((m) => m.id === cur!.parentId)
  }
  return out
}
const auth = (c: Call) => (c.init.headers as Record<string, string>).Authorization
const assistantOf = (ctx: Ctx) => ctx.engine.getSnapshot().assistants.find((a) => a.id === ctx.assistantId)!
/** The reply added last under the question, which a retry creates without selecting it. */
const latestReply = (ctx: Ctx, userId: string): Message => ctx.engine.getSnapshot().messages.filter((m) => m.parentId === userId && !m.deleted).at(-1)!
const okTurn = (ctx: Ctx, body: string, n: number) =>
  ctx.replies.push(() => tool('read_document', {}, `r${n}`), () => tool('write_document', { text: body }, `w${n}`), () => text('OK'))

describe('思考等级', () => {
  it('按话题、服务商和模型取值，区分服务商默认、关闭和跟随助手', async () => {
    const ctx = await setup()
    const e = ctx.engine
    ctx.replies.push(...Array.from({ length: 8 }, () => () => text('回答')))
    await e.send('默认')
    e.saveAssistant({ ...assistantOf(ctx), reasoningEffort: 'medium' })
    await e.send('跟随助手')
    e.setReasoningEffort('high')
    await e.send('覆盖')
    const last = path(ctx).at(-1)!
    expect(last.reasoningEffort).toBe('high')
    await e.retry(last.id, { providerId: B, model: 'm1' })
    e.setTopicModel({ providerId: B, model: 'm1' })
    e.setReasoningEffort('none')
    await e.retry(last.id)
    e.setTopicModel(null)
    await e.retry(last.id)
    e.setReasoningEffort('default')
    await e.edit(last.parentId!, '使用服务商默认')
    e.setReasoningEffort(null)
    await e.send('跟随')
    expect(ctx.calls.map(c => c.body.reasoning_effort)).toEqual([
      undefined, 'medium', 'high', undefined, 'none', 'high', undefined, 'medium',
    ])
    expect(ctx.calls[0].body).not.toHaveProperty('reasoning_effort')
    expect(ctx.calls.every(c => !JSON.stringify(c.body.messages).includes('reasoningEffort'))).toBe(true)
    await e.edit(last.id, '手工改写')
    expect(path(ctx).at(-1)).not.toHaveProperty('reasoningEffort')
    expect(e.getSnapshot().messages.find(m => m.id === last.id)?.reasoningEffort).toBe('high')
  })

  it('旧配置的 Neon 直接可用，涩涩模式三步和兼容重发都使用发送时的等级', async () => {
    const ctx = await setup()
    const e = ctx.engine
    e.saveAssistant({ ...assistantOf(ctx), mode: 'gemini', model: 'agy-cli/gemini-4-neon' })
    e.setReasoningEffort('none')
    expect(topicOf(ctx).reasoningOverrides).toBeUndefined()
    e.setReasoningEffort('xhigh')
    ctx.replies.push(() => Response.json({ error: { message: 'unknown field stream_options' } }, { status: 400 }))
    okTurn(ctx, '正文', 1)
    const sending = e.send('第一轮')
    e.setReasoningEffort('low')
    await sending
    expect(ctx.calls.map(c => c.body.reasoning_effort)).toEqual(Array(4).fill('xhigh'))
    expect(path(ctx)[1]).toMatchObject({ reasoningEffort: 'xhigh', status: 'done' })
    const fork = e.forkTopic(path(ctx)[1].id)!
    expect(topicOf(ctx, fork.topicId).reasoningOverrides?.[0].effort).toBe('low')
    okTurn(ctx, '续写', 2)
    await e.send('第二轮')
    expect(ctx.calls.slice(4).map(c => c.body.reasoning_effort)).toEqual(Array(3).fill('low'))
    expect(JSON.stringify(path(ctx)[1].trace)).not.toContain('xhigh')
    e.newTopic()
    expect(topicOf(ctx).reasoningOverrides).toBeUndefined()
  })

  /** 拉取后添加列出的全部模型。 */
  async function pullAll(ctx: Awaited<ReturnType<typeof setup>>) {
    const listing = await ctx.engine.fetchModels(ctx.providerId)
    await ctx.engine.pickModels(ctx.providerId, listing, { add: listing.models, remove: [] })
  }

  it('拉取只返回列表，选择后才增减模型，没有选的不保存', async () => {
    const ctx = await setup()
    const e = ctx.engine
    const provider = () => e.getSnapshot().providers[0]
    e.saveProvider({ ...provider(), models: ['m1', '手填'] })
    const before = provider()
    ctx.replies.push(() => Response.json({ data: [{ id: 'm3', reasoning: false }, { id: 'm1', reasoning_levels: ['low'] }, { id: 'm2', reasoning_levels: ['high'] }] }))
    const listing = await e.fetchModels(ctx.providerId)
    expect(listing).toEqual({ baseUrl: before.baseUrl, models: ['m1', 'm2', 'm3'], reasoningLevels: { m1: ['low'], m2: ['high'], m3: [] } })
    expect(provider()).toEqual(before)

    await e.pickModels(ctx.providerId, listing, { add: ['m2'], remove: [] })
    expect(provider()).toMatchObject({ models: ['m1', '手填', 'm2'], reasoningLevels: { m1: ['low'], m2: ['high'] } })
    expect(provider().reasoningLevels).not.toHaveProperty('m3')
    await e.pickModels(ctx.providerId, listing, { add: ['m3', 'm2'], remove: ['m1', '手填'] })
    expect(provider()).toMatchObject({ models: ['m2', 'm3'], reasoningLevels: { m2: ['high'], m3: [] } })
    expect(provider().updated).toBeGreaterThan(before.updated)
    expect((await createEngine(ctx.platform)).getSnapshot().providers[0]).toEqual(provider())
  })

  it('选择期间服务商改了地址或被删除时，不写入原地址的模型', async () => {
    const ctx = await setup()
    const e = ctx.engine
    const provider = () => e.getSnapshot().providers.find(p => p.id === ctx.providerId)!
    ctx.replies.push(() => Response.json([{ id: 'm2' }]))
    const listing = await e.fetchModels(ctx.providerId)
    const change = { add: ['m2'], remove: ['m1'] }
    e.saveProvider({ ...provider(), baseUrl: 'https://new.example.com' })
    await expect(e.pickModels(ctx.providerId, listing, change)).rejects.toThrow('服务地址已变更')
    expect(provider().models).toEqual(['m1'])
    e.saveProvider({ ...provider(), deleted: true })
    await expect(e.pickModels(ctx.providerId, listing, change)).rejects.toThrow('模型服务不存在')
    expect(provider()).toMatchObject({ deleted: true, models: ['m1'] })
  })

  it('拉取两种等级列表并保留手填模型，忽略未知等级，按最新能力限制参数', async () => {
    const ctx = await setup()
    const e = ctx.engine
    const provider = () => e.getSnapshot().providers[0]
    ctx.replies.push(() => Response.json({ data: [
      { id: 'm2', reasoning_levels: ['high', 'low', 'low', 'other'] },
      { id: 'm3', supported_reasoning_levels: [{ effort: 'max', extra: 'ignore' }, { effort: 'none' }] },
      { id: 'm4', reasoning: false }, { id: 'm5', reasoning_levels: [] }, 'm6',
    ] }))
    await pullAll(ctx)
    expect(provider().models).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6'])
    expect(provider().reasoningLevels).toEqual({ m2: ['low', 'high'], m3: ['none', 'max'], m4: [], m5: [] })
    e.setTopicModel({ providerId: ctx.providerId, model: 'm2' })
    e.setReasoningEffort('high')
    e.setReasoningEffort('xhigh')
    expect(topicOf(ctx).reasoningOverrides?.[0].effort).toBe('high')
    ctx.replies.push(() => Response.json([{ id: 'm2', reasoning_levels: ['low'] }]), () => text('回答'))
    await pullAll(ctx)
    expect(provider().reasoningLevels).toMatchObject({ m2: ['low'], m4: [], m5: [] })
    await e.send('更新后')
    expect(ctx.calls.at(-1)!.body).not.toHaveProperty('reasoning_effort')
    e.saveProvider({ ...provider(), baseUrl: 'https://new.example.com' })
    expect(provider().reasoningLevels).toBeUndefined()
  })

  it('模型接口返回错误内容时保留已知限制和列表，后续请求仍不传禁用的等级', async () => {
    const ctx = await setup()
    const e = ctx.engine
    e.setReasoningEffort('high')
    ctx.replies.push(() => Response.json({ data: [{ id: 'm1', reasoning: false }] }))
    await pullAll(ctx)
    const original = e.getSnapshot().providers[0]
    for (const body of ['<html>', '{}', '{"data":[{"error":true}]}']) {
      ctx.replies.push(() => new Response(body))
      await expect(e.fetchModels(ctx.providerId)).rejects.toThrow('模型列表')
      expect(e.getSnapshot().providers[0]).toEqual(original)
    }
    ctx.replies.push(() => text('回答'))
    await e.send('还能对话吗')
    expect(ctx.calls.at(-1)!.body).not.toHaveProperty('reasoning_effort')
  })

  it('重启、同步及旧客户端丢掉可选字段后保留档位，排除无效数据', async () => {
    const ctx = await setup()
    const e = ctx.engine
    e.saveAssistant({ ...assistantOf(ctx), reasoningEffort: 'low' })
    ctx.replies.push(() => Response.json([{ id: 'm1', reasoning_levels: ['medium', 'low'] }]), () => text('好'))
    await pullAll(ctx)
    e.setReasoningEffort('medium')
    await e.send('请回答')
    const reloaded = (await createEngine(ctx.platform)).getSnapshot()
    const doc = parseRemoteLibraryDocument(serializeLibraryDocument(reloaded))
    expect(doc.providers[0].reasoningLevels).toEqual({ m1: ['low', 'medium'] })
    expect(doc.assistants[0].reasoningEffort).toBe('low')
    expect(doc.topics[0].reasoningOverrides).toEqual([{ providerId: ctx.providerId, model: 'm1', effort: 'medium' }])
    expect(doc.messages[1].reasoningEffort).toBe('medium')
    const old = structuredClone(doc)
    delete old.providers[0].reasoningLevels
    delete old.assistants[0].reasoningEffort
    delete old.topics[0].reasoningOverrides
    delete old.messages[1].reasoningEffort
    for (const merged of [mergeLibraries(old, doc), mergeLibraries(doc, old)]) {
      expect(merged.providers).toContainEqual(doc.providers[0])
      expect(merged.assistants).toEqual(doc.assistants)
      expect(merged.topics).toEqual(doc.topics)
      expect(merged.messages).toContainEqual(doc.messages[1])
    }
    const bad = JSON.parse(JSON.stringify(doc).replaceAll('medium', 'invalid'))
    const clean = sanitizeLibraryLenient(bad)
    expect(clean.messages[1].reasoningEffort).toBeUndefined()
    expect(clean.topics[0].reasoningOverrides).toBeUndefined()
    expect(clean.providers[0].reasoningLevels).toEqual({ m1: ['low'] })
  })
})

describe('topic model', () => {
  it('sends to the chosen provider with its own key and records the model on the reply', async () => {
    const ctx = await setup()
    ctx.engine.setTopicModel({ providerId: B, model: '  mb  ' })
    expect(topicOf(ctx).modelOverride).toEqual({ providerId: B, model: 'mb' })
    ctx.replies.push(() => text('来自 B'))
    await ctx.engine.send('你好')
    expect(ctx.calls).toHaveLength(1)
    expect(ctx.calls[0].url).toBe('https://b.example.net/v1/chat/completions')
    expect(ctx.calls[0].body.model).toBe('mb')
    expect(auth(ctx.calls[0])).toBe(`Bearer ${KEY_B}`)
    expect(JSON.stringify(ctx.calls)).not.toContain(KEY_A)
    expect(path(ctx)[1]).toMatchObject({ status: 'done', model: 'mb', providerId: B })
    // The assistant's default is unchanged.
    expect(assistantOf(ctx)).toMatchObject({ providerId: ctx.providerId, model: 'm1' })
    await settle()
    expect(ctx.store.get('library')).not.toContain(KEY_B)
  })

  it('follows the assistant while not overridden and returns to it after null', async () => {
    const ctx = await setup()
    const a = assistantOf(ctx)
    ctx.engine.saveAssistant({ ...a, model: 'typed-by-hand' })
    expect(topicModel(topicOf(ctx), assistantOf(ctx))).toEqual({ providerId: ctx.providerId, model: 'typed-by-hand' })
    ctx.replies.push(() => text('1'))
    await ctx.engine.send('a')
    expect(ctx.calls[0].body.model).toBe('typed-by-hand')
    ctx.engine.setTopicModel({ providerId: B, model: 'mb' })
    ctx.engine.setTopicModel(null)
    expect('modelOverride' in topicOf(ctx)).toBe(false)
    ctx.replies.push(() => text('2'))
    await ctx.engine.send('b')
    expect(ctx.calls[1].url).toBe('https://a.example.com/v1/chat/completions')
    expect(ctx.calls[1].body.model).toBe('typed-by-hand')
    expect(auth(ctx.calls[1])).toBe(`Bearer ${KEY_A}`)
    // The first reply keeps the model it was generated with.
    expect(path(ctx).map((m) => m.model)).toEqual([undefined, 'typed-by-hand', undefined, 'typed-by-hand'])
  })

  it('rejects an unknown provider or a blank model and keeps the topic unchanged', async () => {
    const ctx = await setup()
    const before = topicOf(ctx)
    ctx.engine.setTopicModel({ providerId: 'missing', model: 'x' })
    expect(ctx.engine.getSnapshot().error).toBe('模型服务不存在')
    ctx.engine.setTopicModel({ providerId: B, model: '   ' })
    expect(ctx.engine.getSnapshot().error).toBe('请选择模型')
    ctx.engine.setTopicModel({ providerId: 7, model: 'x' } as any)
    expect(ctx.engine.getSnapshot().error).toBe('模型选择无效')
    expect(topicOf(ctx)).toEqual(before)
  })

  it('never sends to another provider when the chosen one is deleted or the override is malformed', async () => {
    const ctx = await setup()
    ctx.engine.setTopicModel({ providerId: B, model: 'mb' })
    const b = ctx.engine.getSnapshot().providers.find((p) => p.id === B)!
    ctx.engine.saveProvider({ ...b, deleted: true })
    await ctx.engine.send('a')
    expect(ctx.calls).toHaveLength(0)
    expect(path(ctx)[1]).toMatchObject({ status: 'error', error: '所选模型的服务不存在，请重新选择模型', providerId: B, model: 'mb' })

    // A malformed override that arrives in synced data is not replaced by the assistant's default.
    const s = ctx.engine.getSnapshot()
    const t = topicOf(ctx)
    await ctx.engine.applyLibrary({ ...s, topics: [{ ...t, modelOverride: { providerId: 1 } as any, updated: t.updated + 1000 }] })
    expect(topicModel(topicOf(ctx), assistantOf(ctx))).toBeUndefined()
    await ctx.engine.send('b')
    expect(ctx.calls).toHaveLength(0)
    expect(path(ctx).at(-1)).toMatchObject({ status: 'error', error: '话题的模型设置无效，请重新选择模型' })
  })

  it('does not send a key the chosen provider has not been given', async () => {
    const ctx = await setup()
    ctx.engine.saveProvider({ id: 'provider-c', updated: 0, name: 'C', baseUrl: 'https://c.example.org', models: [] })
    ctx.engine.setTopicModel({ providerId: 'provider-c', model: 'mc' })
    await ctx.engine.send('a')
    expect(ctx.calls).toHaveLength(0)
    expect(path(ctx)[1]).toMatchObject({ status: 'error', error: '请先填写 API Key' })
  })

  it('is kept per topic, restored when switching back and after a restart', async () => {
    const ctx = await setup()
    // Chosen on the empty topic a fresh start opens.
    const first = ctx.engine.getSnapshot().topicId
    ctx.engine.setTopicModel({ providerId: B, model: 'mb' })
    ctx.replies.push(() => text('1'))
    await ctx.engine.send('a')
    ctx.engine.newTopic()
    const second = ctx.engine.getSnapshot().topicId
    expect(second).not.toBe(first)
    expect(topicOf(ctx).modelOverride).toBeUndefined()
    ctx.replies.push(() => text('2'))
    await ctx.engine.send('b')
    expect(ctx.calls[1].body.model).toBe('m1')
    ctx.engine.chooseTopic(first)
    expect(topicOf(ctx).modelOverride).toEqual({ providerId: B, model: 'mb' })
    await settle()

    const reopened = await createEngine(ctx.platform)
    const s = reopened.getSnapshot()
    expect(s.topicId).toBe(first)
    expect(s.topics.find((t) => t.id === first)!.modelOverride).toEqual({ providerId: B, model: 'mb' })
    expect(s.topics.find((t) => t.id === second)!.modelOverride).toBeUndefined()
    ctx.replies.push(() => text('3'))
    await reopened.send('c')
    expect(ctx.calls[2].url).toBe('https://b.example.net/v1/chat/completions')
    expect(auth(ctx.calls[2])).toBe(`Bearer ${KEY_B}`)
  })

  it('leaves a running reply on its model and applies a change to the next request', async () => {
    const ctx = await setup()
    let release!: () => void
    ctx.replies.push(() => new Promise<Response>((r) => (release = () => r(text('慢')))))
    const running = ctx.engine.send('a')
    await settle()
    await settle()
    expect(ctx.engine.getSnapshot().busy).toBe(true)
    ctx.engine.setTopicModel({ providerId: B, model: 'mb' })
    release()
    await running
    expect(ctx.calls[0].body.model).toBe('m1')
    expect(path(ctx)[1]).toMatchObject({ status: 'done', model: 'm1', providerId: ctx.providerId })
    ctx.replies.push(() => text('快'))
    await ctx.engine.send('b')
    expect(ctx.calls[1].body.model).toBe('mb')
  })
})

describe('retry with a model', () => {
  it('creates a sibling with the chosen model only for that request', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('原回复'))
    await ctx.engine.send('问题')
    const [user, first] = path(ctx)
    const topicBefore = topicOf(ctx)
    ctx.replies.push(() => text('B 的回复'))
    await ctx.engine.retry(first.id, { providerId: B, model: 'mb ' })
    expect(ctx.calls[1].url).toBe('https://b.example.net/v1/chat/completions')
    expect(ctx.calls[1].body.model).toBe('mb')
    expect(auth(ctx.calls[1])).toBe(`Bearer ${KEY_B}`)
    // The finished original stays selected until the new reply is chosen.
    expect(path(ctx)[1].id).toBe(first.id)
    const second = latestReply(ctx, user.id)
    expect(second.id).not.toBe(first.id)
    expect(second).toMatchObject({ parentId: user.id, model: 'mb', providerId: B, text: 'B 的回复' })
    expect(ctx.engine.getSnapshot().messages.find((m) => m.id === first.id)).toMatchObject({ text: '原回复', model: 'm1', providerId: ctx.providerId })
    // Neither the topic setting nor the assistant default changed.
    expect(topicOf(ctx).modelOverride).toBe(topicBefore.modelOverride)
    expect(assistantOf(ctx)).toMatchObject({ providerId: ctx.providerId, model: 'm1' })
    ctx.replies.push(() => text('默认'))
    await ctx.engine.retry(second.id)
    expect(ctx.calls[2].body.model).toBe('m1')
    expect(auth(ctx.calls[2])).toBe(`Bearer ${KEY_A}`)
  })

  it('rejects an invalid choice without a request or a new reply', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('原回复'))
    await ctx.engine.send('问题')
    const reply = path(ctx)[1]
    const count = ctx.engine.getSnapshot().messages.length
    await ctx.engine.retry(reply.id, { providerId: 'missing', model: 'x' })
    expect(ctx.engine.getSnapshot().error).toBe('模型服务不存在')
    await ctx.engine.retry(reply.id, { providerId: B, model: '' })
    expect(ctx.engine.getSnapshot().error).toBe('请选择模型')
    expect(ctx.calls).toHaveLength(1)
    expect(ctx.engine.getSnapshot().messages).toHaveLength(count)
  })

  it('is refused while a reply is being generated', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('原回复'))
    await ctx.engine.send('问题')
    const reply = path(ctx)[1]
    let release!: () => void
    ctx.replies.push(() => new Promise<Response>((r) => (release = () => r(text('慢')))))
    const running = ctx.engine.send('再问')
    await settle()
    await settle()
    await ctx.engine.retry(reply.id, { providerId: B, model: 'mb' })
    expect(ctx.engine.getSnapshot().error).toBe('正在生成回复，请稍候或先停止')
    release()
    await running
    expect(ctx.calls).toHaveLength(2)
    expect(ctx.calls.every((c) => c.body.model === 'm1')).toBe(true)
  })
})

describe('话题系统提示词', () => {
  it('锁定的是保存时的助手文本，重启和重答沿用；切回跟随后使用最新版本', async () => {
    const ctx = await setup()
    const e = ctx.engine
    ctx.replies.push(...Array.from({ length: 6 }, () => () => text('回答')))
    e.saveAssistant({ ...assistantOf(ctx), system: '初版' })
    await e.send('第一问')
    e.saveAssistant({ ...assistantOf(ctx), system: '  第二版  ' })
    e.setTopicSystem({ mode: 'locked' })
    const saved = topicOf(ctx)
    expect(saved.systemOverride).toEqual({ mode: 'locked', text: '  第二版  ' })
    e.setTopicSystem({ mode: 'locked' })
    expect(topicOf(ctx).updated).toBe(saved.updated)
    e.saveAssistant({ ...assistantOf(ctx), system: '最新版' })
    await settle()
    ctx.engine = await createEngine(ctx.platform)
    const restored = ctx.engine
    await restored.send('续聊')
    await restored.retry(path(ctx)[1].id, { providerId: B, model: 'mb' })
    restored.setTopicSystem({ mode: 'custom', text: '本话题' })
    await restored.edit(path(ctx)[0].id, '改写提问')
    restored.setTopicSystem(null)
    expect(topicOf(ctx)).not.toHaveProperty('systemOverride')
    await restored.send('恢复跟随')
    restored.saveAssistant({ ...assistantOf(ctx), system: '再更新' })
    await restored.send('跟随更新')
    expect(ctx.calls.map(c => c.body.messages[0].content)).toEqual(['初版', '第二版', '第二版', '本话题', '最新版', '再更新'])
    expect(assistantOf(ctx).system).toBe('再更新')
  })

  it('复制为新话题会继承设置，之后互不影响；空白覆盖不回退到助手', async () => {
    const ctx = await setup()
    const e = ctx.engine
    ctx.replies.push(...Array.from({ length: 4 }, () => () => text('回答')))
    const source = topicOf(ctx).id
    e.saveAssistant({ ...assistantOf(ctx), system: '助手原文' })
    e.setTopicSystem({ mode: 'custom', text: '只用于分支' })
    await e.send('开头')
    e.forkTopic(path(ctx)[1].id)
    expect(topicOf(ctx).systemOverride).toEqual({ mode: 'custom', text: '只用于分支' })
    e.setTopicSystem({ mode: 'custom', text: '' })
    await e.send('不带提示词')
    expect(ctx.calls[1].body.messages[0].role).toBe('user')
    e.newTopic()
    expect(topicOf(ctx)).not.toHaveProperty('systemOverride')
    await e.send('新话题')
    expect(ctx.calls[2].body.messages[0].content).toBe('助手原文')
    e.chooseTopic(source)
    await e.send('回到原话题')
    expect(ctx.calls[3].body.messages[0].content).toBe('只用于分支')
  })

  it('没有消息但已设置提示词的话题也会保留，新话题跟随助手', async () => {
    const ctx = await setup()
    ctx.engine.setTopicSystem({ mode: 'locked' })
    const saved = topicOf(ctx)
    ctx.engine.newTopic()
    expect(topicOf(ctx).id).not.toBe(saved.id)
    expect(topicOf(ctx).systemOverride).toBeUndefined()
    expect(topicOf(ctx, saved.id)).toEqual(saved)
  })

  it('生成中切换不会修改正在发出的请求，下一次才生效', async () => {
    const ctx = await setup()
    const e = ctx.engine
    e.saveAssistant({ ...assistantOf(ctx), system: '' })
    e.setTopicSystem({ mode: 'locked' })
    e.saveAssistant({ ...assistantOf(ctx), system: '新版' })
    ctx.replies.push(() => text('回答'), () => text('回答'))
    const running = e.send('锁定空串')
    e.setTopicSystem(null)
    await running
    await e.send('下一轮')
    expect(ctx.calls[0].body.messages[0].role).toBe('user')
    expect(ctx.calls[1].body.messages[0].content).toBe('新版')
  })
})

describe('Gemini mode assistant setting', () => {
  const SETTING = '你扮演一位温和的图书管理员，语气平静。'
  const toGemini = (ctx: Ctx, system: string) => ctx.engine.saveAssistant({ ...assistantOf(ctx), mode: 'gemini', system })
  /** The tool result of the turn's read_document in a step 2 or step 3 request. */
  const currentRead = (call: Call, readId: string) => call.body.messages.filter((m: any) => m.role === 'tool' && m.tool_call_id === readId).at(-1)

  it('话题提示词只替代助手设定，回放沿用锁定版本，自定义留空时仍有预设前缀', async () => {
    const ctx = await setup()
    const e = ctx.engine
    toGemini(ctx, '锁定文本')
    e.setTopicSystem({ mode: 'locked' })
    toGemini(ctx, '助手新文本')
    e.savePreset({ ...defaultPreset(), documentPrefix: '文档前置' })
    for (const n of [1, 2, 3, 4]) {
      if (n === 3) e.setTopicSystem({ mode: 'custom', text: '单独设置' })
      if (n === 4) e.setTopicSystem({ mode: 'custom', text: '' })
      okTurn(ctx, '正文', n)
      await e.send('问题' + n)
      for (const call of ctx.calls.slice(n === 1 ? -2 : -3)) {
        expect(call.body.messages[0].content).toBe(defaultPreset().system)
        const prompt = n < 3 ? '锁定文本' : n === 3 ? '单独设置' : ''
        expect(JSON.parse(currentRead(call, 'r1').content)).toEqual({
          document_prefix: '文档前置', ...(prompt && { assistant_setting: prompt }), request: '问题1',
        })
        expect(JSON.stringify(call.body).match(/assistant_setting/g)?.length ?? 0).toBe(prompt ? 1 : 0)
      }
    }
    expect(JSON.stringify(e.getSnapshot().messages)).not.toContain('assistant_setting')
  })

  it('sends the setting only inside the read_document result of steps 2 and 3, and stores the document alone', async () => {
    const ctx = await setup()
    toGemini(ctx, `  ${SETTING}  `)
    const assistantBefore = assistantOf(ctx)
    const presetBefore = ctx.engine.getSnapshot().presets[0]
    okTurn(ctx, '第一章', 1)
    await ctx.engine.send('写一段开头')
    expect(ctx.calls).toHaveLength(3)
    for (const call of ctx.calls) {
      expect(call.body.messages[0]).toEqual({ role: 'system', content: defaultPreset().system })
      expect(call.body.messages[1]).toEqual({ role: 'user', content: defaultPreset().instruction })
    }
    expect(JSON.stringify(ctx.calls[0].body)).not.toContain('图书管理员')
    for (const call of ctx.calls.slice(1)) {
      expect(JSON.parse(currentRead(call, 'r1').content)).toEqual({ assistant_setting: SETTING, request: '写一段开头' })
      expect(JSON.stringify(call.body).split('图书管理员')).toHaveLength(2)
    }
    expect(ctx.calls[1].body.messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'r1' })
    const reply = path(ctx)[1]
    expect(reply).toMatchObject({ status: 'done', text: '第一章' })
    expect(reply.trace!.find((s) => s.role === 'tool')).toEqual({ role: 'tool', tool_call_id: 'r1', content: JSON.stringify({ request: '写一段开头' }) })
    expect(JSON.stringify(reply.trace)).not.toContain('图书管理员')
    expect(assistantOf(ctx)).toEqual(assistantBefore)
    expect(ctx.engine.getSnapshot().presets[0]).toEqual(presetBefore)
    await settle()
    expect(ctx.store.get('library')!.split('图书管理员')).toHaveLength(2) // only the assistant row
  })

  it('puts the current setting into the replayed first turn and leaves the new turn with its document alone', async () => {
    const ctx = await setup()
    toGemini(ctx, '旧设定：园丁')
    okTurn(ctx, '一', 1)
    await ctx.engine.send('a')
    toGemini(ctx, '新设定：灯塔看守人')
    okTurn(ctx, '二', 2)
    await ctx.engine.send('b')
    const later = ctx.calls.slice(3)
    for (const call of later) {
      expect(JSON.stringify(call.body)).not.toContain('旧设定')
      expect(JSON.parse(currentRead(call, 'r1').content)).toEqual({ assistant_setting: '新设定：灯塔看守人', request: 'a' })
      expect(JSON.stringify(call.body).split('灯塔看守人')).toHaveLength(2)
    }
    for (const call of later.slice(1)) expect(currentRead(call, 'r2').content).toBe(JSON.stringify({ request: 'b' }))
    expect(JSON.stringify(path(ctx).map((m) => m.trace))).not.toContain('设定')
  })

  it('applies the template, keeps user text equal to the setting, and works on retry with another model', async () => {
    const ctx = await setup()
    toGemini(ctx, SETTING)
    const preset = ctx.engine.getSnapshot().presets[0]
    ctx.engine.savePreset({ ...preset, template: '要求：{{input}}' })
    okTurn(ctx, '一', 1)
    await ctx.engine.send(SETTING)
    const first = path(ctx)[1]
    expect(first.trace!.find((s) => s.role === 'tool')!.content).toBe(JSON.stringify({ request: `要求：${SETTING}` }))
    okTurn(ctx, '二', 2)
    await ctx.engine.retry(first.id, { providerId: B, model: 'mb' })
    expect(path(ctx)[1].id).toBe(first.id)
    const retried = ctx.calls.slice(3)
    expect(retried.map((c) => c.body.model)).toEqual(['mb', 'mb', 'mb'])
    expect(retried.every((c) => c.url.startsWith('https://b.example.net/') && auth(c) === `Bearer ${KEY_B}`)).toBe(true)
    expect(retried[0].body.messages.map((m: any) => m.role)).toEqual(['system', 'user'])
    for (const call of retried.slice(1)) expect(JSON.parse(currentRead(call, 'r2').content)).toEqual({ assistant_setting: SETTING, request: `要求：${SETTING}` })
    const second = latestReply(ctx, first.parentId!)
    expect(second).toMatchObject({ status: 'done', model: 'mb', providerId: B })
    expect(second.trace!.find((s) => s.role === 'tool')!.content).toBe(JSON.stringify({ request: `要求：${SETTING}` }))
    // A topic model keeps the setting as well.
    ctx.engine.setTopicModel({ providerId: B, model: 'mb2' })
    okTurn(ctx, '三', 3)
    await ctx.engine.send('c')
    expect(ctx.calls.slice(6).map((c) => c.body.model)).toEqual(['mb2', 'mb2', 'mb2'])
    // The selected first turn carries the setting; the new turn sends its document alone.
    for (const call of ctx.calls.slice(6)) expect(JSON.parse(currentRead(call, 'r1').content)).toEqual({ assistant_setting: SETTING, request: `要求：${SETTING}` })
    expect(currentRead(ctx.calls[8], 'r3').content).toBe(JSON.stringify({ request: '要求：c' }))
  })

  it('adds the setting only to the read result when the provider reuses the read call id for the write call', async () => {
    const ctx = await setup()
    toGemini(ctx, SETTING)
    ctx.replies.push(() => tool('read_document', {}, 'call_0'), () => tool('write_document', { text: '正文' }, 'call_0'), () => text('OK'))
    await ctx.engine.send('a')
    expect(path(ctx)[1]).toMatchObject({ status: 'done', text: '正文' })
    const tools = ctx.calls[2].body.messages.filter((m: any) => m.role === 'tool')
    expect(tools).toEqual([
      { role: 'tool', tool_call_id: 'call_0', content: JSON.stringify({ assistant_setting: SETTING, request: 'a' }) },
      { role: 'tool', tool_call_id: 'call_0', content: JSON.stringify({ saved: true, characters: 2 }) },
    ])
    expect(path(ctx)[1].trace!.filter((s) => s.role === 'tool').map((s) => s.content)).toEqual([JSON.stringify({ request: 'a' }), JSON.stringify({ saved: true, characters: 2 })])
  })

  it('keeps the document intact when editing a reply with reused tool IDs', async () => {
    const ctx = await setup()
    toGemini(ctx, SETTING)
    ctx.replies.push(() => tool('read_document', {}, 'same'), () => tool('write_document', { text: '正文' }, 'same'), () => text('OK'))
    await ctx.engine.send('a')
    await ctx.engine.edit(path(ctx)[1].id, '新正文')
    expect(path(ctx)[1].trace!.filter(s => s.role === 'tool').map(s => s.content)).toEqual([JSON.stringify({ request: 'a' }), JSON.stringify({ saved: true, characters: 3 })])
  })

  it('orders the document prefix, the setting and the rendered input, skips blank parts and keeps the prefix out of the template', async () => {
    const ctx = await setup()
    const PREFIX = '以下为共用前置说明，含 {{input}} 字样。'
    ctx.engine.savePreset({ ...ctx.engine.getSnapshot().presets[0], template: '要求：{{input}}', documentPrefix: `  ${PREFIX}\n` })
    /** Sends one turn; returns the read results of r1 and of this turn in its step 2 and 3 requests. */
    const sentReads = async (system: string, input: string, n: number) => {
      toGemini(ctx, system)
      const from = ctx.calls.length
      okTurn(ctx, '正文', n)
      await ctx.engine.send(input)
      const calls = ctx.calls.slice(from)
      for (const call of calls) {
        expect(call.body.messages[0]).toEqual({ role: 'system', content: defaultPreset().system })
        expect(call.body.messages.filter((m: any) => m.role === 'user').map((m: any) => m.content)).not.toContain(PREFIX)
        expect(JSON.stringify(call.body).split('共用前置').length).toBeLessThanOrEqual(2)
      }
      expect(path(ctx).at(-1)!.trace!.find((s) => s.role === 'tool')!.content).toBe(JSON.stringify({ request: `要求：${input}` }))
      return { first: calls.map((c) => currentRead(c, 'r1')?.content), own: calls.slice(1).map((c) => currentRead(c, `r${n}`).content as string) }
    }
    const one = await sentReads(SETTING, 'a', 1)
    expect(JSON.stringify(ctx.calls[0].body)).not.toContain('共用前置')
    expect(one.own).toEqual(Array(2).fill(JSON.stringify({ document_prefix: PREFIX, assistant_setting: SETTING, request: '要求：a' })))
    // Later turns carry the current parts in the first turn's result and send their own document alone.
    const two = await sentReads('', 'b', 2)
    expect(two.first).toEqual(Array(3).fill(JSON.stringify({ document_prefix: PREFIX, request: '要求：a' })))
    expect(two.own).toEqual(Array(2).fill(JSON.stringify({ request: '要求：b' })))
    // A retry of the second turn does the same.
    const before = ctx.calls.length
    okTurn(ctx, '重写', 3)
    await ctx.engine.retry(path(ctx).at(-1)!.id)
    for (const call of ctx.calls.slice(before)) expect(currentRead(call, 'r1').content).toBe(JSON.stringify({ document_prefix: PREFIX, request: '要求：a' }))
    expect(currentRead(ctx.calls.at(-1)!, 'r3').content).toBe(JSON.stringify({ request: '要求：b' }))
    // A blank prefix is left out.
    ctx.engine.savePreset({ ...ctx.engine.getSnapshot().presets[0], documentPrefix: '   ' })
    const four = await sentReads(SETTING, 'c', 4)
    expect(four.first).toEqual(Array(3).fill(JSON.stringify({ assistant_setting: SETTING, request: '要求：a' })))
    expect(four.own).toEqual(Array(2).fill(JSON.stringify({ request: '要求：c' })))
    await settle()
    expect(ctx.store.get('library')!.split('共用前置')).toHaveLength(1)
  })

  it('keeps the document prefix after a restart', async () => {
    const ctx = await setup()
    ctx.engine.savePreset({ ...ctx.engine.getSnapshot().presets[0], documentPrefix: '前置' })
    toGemini(ctx, '')
    await settle()
    const reopened = await createEngine(ctx.platform)
    expect(reopened.getSnapshot().presets[0].documentPrefix).toBe('前置')
  })

  it('sends the document unchanged for an assistant without a setting', async () => {
    const ctx = await setup()
    toGemini(ctx, '   ')
    okTurn(ctx, '正文', 1)
    await ctx.engine.send('a')
    for (const call of ctx.calls) expect(call.body.messages[0]).toEqual({ role: 'system', content: defaultPreset().system })
    for (const call of ctx.calls.slice(1)) expect(currentRead(call, 'r1').content).toBe(JSON.stringify({ request: 'a' }))
  })

  it('leaves chat mode with the setting as its system message', async () => {
    const ctx = await setup()
    ctx.engine.saveAssistant({ ...assistantOf(ctx), system: SETTING })
    ctx.replies.push(() => text('好'))
    await ctx.engine.send('a')
    expect(ctx.calls[0].body.messages).toEqual([
      { role: 'system', content: SETTING },
      { role: 'user', content: 'a' },
    ])
    expect(ctx.calls[0].body.tools).toBeUndefined()
  })
})

describe('forkTopic', () => {
  it('puts the selected question in a draft and sends it once after the copied context', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('r1'), () => text('r2'), () => text('r3'))
    await ctx.engine.send('q1')
    await ctx.engine.send('q2')
    const fork = ctx.engine.forkTopic(path(ctx)[2].id)
    expect(fork).toEqual({ topicId: topicOf(ctx).id, draft: 'q2' })
    expect(path(ctx).map(m => m.text)).toEqual(['q1', 'r1'])
    expect(ctx.calls).toHaveLength(2)
    await ctx.engine.send(fork!.draft!)
    expect(ctx.calls[2].body.messages.slice(-3).map((m: any) => m.content)).toEqual(['q1', 'r1', 'q2'])
  })
  it('copies the current path into a new selected topic and leaves the source tree unchanged', async () => {
    const ctx = await setup()
    ctx.engine.setTopicModel({ providerId: B, model: 'mb' })
    ctx.replies.push(() => text('r1'), () => text('r2'), () => text('r2b'), () => text('r3'))
    await ctx.engine.send('q1')
    await ctx.engine.send('q2')
    const r2 = path(ctx)[3]
    await ctx.engine.retry(r2.id)
    ctx.engine.chooseBranch(latestReply(ctx, r2.parentId!).id)
    await ctx.engine.send('q3')
    const source = topicOf(ctx)
    const target = path(ctx)[3] // r2b on the selected branch
    const before = structuredClone(ctx.engine.getSnapshot().messages)
    const sourceBefore = structuredClone(source)

    ctx.engine.forkTopic(target.id)
    const s = ctx.engine.getSnapshot()
    const fork = topicOf(ctx)
    expect(fork.id).not.toBe(source.id)
    expect(s.topicId).toBe(fork.id)
    expect(fork).toMatchObject({ assistantId: source.assistantId, title: `分支 · ${source.title}`, modelOverride: { providerId: B, model: 'mb' } })
    expect(source.title).toBe('q1')
    const copied = path(ctx)
    expect(copied.map((m) => m.text)).toEqual(['q1', 'r1', 'q2', 'r2b'])
    expect(copied[0].parentId).toBeNull()
    for (let i = 1; i < copied.length; i++) expect(copied[i].parentId).toBe(copied[i - 1].id)
    const oldIds = new Set(before.map((m) => m.id))
    expect(copied.every((m) => !oldIds.has(m.id) && m.topicId === fork.id)).toBe(true)
    expect(copied[3]).toMatchObject({ model: 'mb', providerId: B, status: 'done' })
    expect(s.messages.filter((m) => m.topicId === fork.id)).toHaveLength(4)
    // The source topic and its messages, including the other branch and q3, are unchanged.
    expect(s.messages.filter((m) => oldIds.has(m.id))).toEqual(before)
    expect(s.topics.find((t) => t.id === source.id)).toEqual(sourceBefore)

    await settle()
    const reopened = await createEngine(ctx.platform)
    expect(reopened.getSnapshot().topicId).toBe(fork.id)
    ctx.replies.push(() => text('r4'))
    await reopened.send('q4')
    expect(ctx.calls.at(-1)!.body.messages.map((m: any) => m.content)).toEqual(['q1', 'r1', 'q2', 'r2b', 'q4'])
  })

  it('marks the title once, also for a fork of a fork', async () => {
    const ctx = await setup()
    ctx.replies.push(() => text('r1'))
    await ctx.engine.send('提问')
    ctx.engine.forkTopic(path(ctx)[1].id)
    expect(topicOf(ctx).title).toBe('分支 · 提问')
    ctx.engine.forkTopic(path(ctx)[1].id)
    expect(topicOf(ctx).title).toBe('分支 · 提问')
    expect(ctx.engine.getSnapshot().topics.filter((t) => !t.deleted).map((t) => t.title).sort()).toEqual(['分支 · 提问', '分支 · 提问', '提问'])
  })

  it('copies Gemini traces without changing them', async () => {
    const ctx = await setup()
    ctx.engine.saveAssistant({ ...assistantOf(ctx), mode: 'gemini' })
    okTurn(ctx, '正文', 1)
    await ctx.engine.send('a')
    const reply = path(ctx)[1]
    ctx.engine.forkTopic(reply.id)
    const copy = path(ctx)[1]
    expect(copy.id).not.toBe(reply.id)
    expect(copy.trace).toEqual(reply.trace)
    expect(copy.trace).not.toBe(reply.trace)
  })

  it('refuses a path with a reply still being generated', async () => {
    const ctx = await setup()
    let release!: () => void
    ctx.replies.push(() => new Promise<Response>((r) => (release = () => r(text('慢')))))
    const running = ctx.engine.send('a')
    await settle()
    await settle()
    const pending = path(ctx)[1]
    expect(pending.status).toBe('pending')
    const topics = ctx.engine.getSnapshot().topics.length
    ctx.engine.forkTopic(pending.id)
    expect(ctx.engine.getSnapshot().error).toBe('正在生成回复，请稍候或先停止')
    expect(ctx.engine.getSnapshot().topics).toHaveLength(topics)
    // The user message above it is settled and may be copied while the reply runs.
    ctx.engine.forkTopic(path(ctx)[0].id)
    expect(ctx.engine.getSnapshot().topics).toHaveLength(topics + 1)
    release()
    await running
  })
})

describe('sync of model fields', () => {
  const lib = (): Library => ({
    providers: [],
    assistants: [],
    presets: [],
    topics: [{ id: 't', updated: 5, assistantId: 'a', title: 'x', leafId: 'm', modelOverride: { providerId: 'p', model: 'mx' } }],
    messages: [{ id: 'm', updated: 5, topicId: 't', parentId: null, role: 'assistant', text: 'hi', status: 'done', mode: 'chat', model: 'mx', providerId: 'p' }],
  })

  it('keeps the topic override and the reply provider through the sync document and merges', () => {
    const doc = parseRemoteLibraryDocument(serializeLibraryDocument(lib()))
    expect(doc.topics[0].modelOverride).toEqual({ providerId: 'p', model: 'mx' })
    expect(doc.messages[0].providerId).toBe('p')
    const merged = mergeLibraries(lib(), { ...lib(), topics: [{ ...lib().topics[0], modelOverride: undefined, updated: 4 }] })
    expect(merged.topics[0].modelOverride).toEqual({ providerId: 'p', model: 'mx' })
    const cleared = mergeLibraries(lib(), { ...lib(), topics: [{ id: 't', updated: 6, assistantId: 'a', title: 'x', leafId: 'm' }] })
    expect('modelOverride' in cleared.topics[0]).toBe(false)
  })

  it('reads documents without the fields and drops extra override fields', () => {
    const old = lib()
    delete old.topics[0].modelOverride
    delete old.messages[0].providerId
    expect(parseRemoteLibraryDocument(serializeLibraryDocument(old))).toEqual(old)
    const extra = lib()
    ;(extra.topics[0].modelOverride as any).note = 'x'
    expect(sanitizeLibraryLenient(extra).topics[0].modelOverride).toEqual({ providerId: 'p', model: 'mx' })
  })

  it('keeps the preset document prefix through the sync document and reads presets without it', () => {
    const withPrefix: Library = { ...lib(), presets: [{ ...defaultPreset(), updated: 5, documentPrefix: '前置' }] }
    expect(parseRemoteLibraryDocument(serializeLibraryDocument(withPrefix)).presets[0].documentPrefix).toBe('前置')
    const old: Library = { ...lib(), presets: [{ ...defaultPreset(), updated: 5 }] }
    const parsed = parseRemoteLibraryDocument(serializeLibraryDocument(old)).presets[0]
    expect('documentPrefix' in parsed).toBe(false)
    for (const merged of [mergeLibraries(withPrefix, old), mergeLibraries(old, withPrefix)]) expect(merged.presets[0].documentPrefix).toBe('前置')
    const bad = { ...lib(), presets: [{ ...defaultPreset(), updated: 5, documentPrefix: 3 }] } as unknown as Library
    expect(() => parseRemoteLibraryDocument(serializeLibraryDocument(bad))).toThrow(/presets\[0\]/)
  })

  it('rejects a malformed override or reply provider instead of dropping only the field', () => {
    const badTopic = lib()
    ;(badTopic.topics[0] as any).modelOverride = { providerId: 'p' }
    expect(() => parseRemoteLibraryDocument(serializeLibraryDocument(badTopic))).toThrow(/topics\[0\]/)
    const recovered = sanitizeLibraryLenient(badTopic)
    expect(recovered.topics[0].modelOverride).toEqual({ providerId: '', model: '' })
    expect(recovered.messages[0].topicId).toBe(recovered.topics[0].id)
    const badMessage = lib()
    ;(badMessage.messages[0] as any).providerId = 3
    expect(() => parseRemoteLibraryDocument(serializeLibraryDocument(badMessage))).toThrow(/messages\[0\]/)
  })

  it('applies a newer override from another device to the engine', async () => {
    const ctx = await setup()
    const s = ctx.engine.getSnapshot()
    const t = topicOf(ctx)
    const remote = parseRemoteLibraryDocument(
      serializeLibraryDocument({ ...s, topics: [{ ...t, modelOverride: { providerId: B, model: 'mb' }, updated: t.updated + 1000 }] }),
    )
    await ctx.engine.applyLibrary(mergeLibraries(s, remote))
    ctx.replies.push(() => text('好'))
    await ctx.engine.send('a')
    expect(ctx.calls[0].url).toBe('https://b.example.net/v1/chat/completions')
    expect(auth(ctx.calls[0])).toBe(`Bearer ${KEY_B}`)
  })
})

describe('generation', () => {
  it('reports the running reply and its start time only while busy and never stores it', async () => {
    const ctx = await setup()
    expect(ctx.engine.getSnapshot().generation).toBeUndefined()
    let release!: () => void
    ctx.replies.push(() => new Promise<Response>((r) => (release = () => r(text('慢')))))
    const before = Date.now()
    const running = ctx.engine.send('a')
    await settle()
    await settle()
    const s = ctx.engine.getSnapshot()
    expect(s.busy).toBe(true)
    expect(s.generation!.messageId).toBe(path(ctx)[1].id)
    expect(s.generation!.startedAt).toBeGreaterThanOrEqual(before)
    expect(s.generation!.startedAt).toBeLessThanOrEqual(Date.now())
    expect(ctx.store.get('library')).not.toContain('startedAt')
    expect(ctx.store.get('ui')).not.toContain('startedAt')
    release()
    await running
    expect(ctx.engine.getSnapshot()).toMatchObject({ busy: false })
    expect(ctx.engine.getSnapshot().generation).toBeUndefined()

    // A cancelled reply clears it too, and a retry gets its own reply id.
    ctx.replies.push((call) => new Promise<Response>((_r, reject) => call.init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))))
    const retry = ctx.engine.retry(path(ctx)[1].id)
    await settle()
    await settle()
    const id = ctx.engine.getSnapshot().generation!.messageId
    const selected = path(ctx)[1]
    expect(id).not.toBe(selected.id)
    expect(latestReply(ctx, selected.parentId!)).toMatchObject({ id, status: 'pending' })
    ctx.engine.cancel()
    await retry
    expect(ctx.engine.getSnapshot().generation).toBeUndefined()
    expect(latestReply(ctx, selected.parentId!)).toMatchObject({ id, status: 'cancelled' })
    expect(path(ctx)[1].id).toBe(selected.id)
  })

  it('is not set when no request can be sent', async () => {
    const ctx = await setup()
    ctx.engine.saveAssistant({ ...assistantOf(ctx), model: '' })
    const seen: unknown[] = []
    ctx.engine.subscribe(() => seen.push(ctx.engine.getSnapshot().generation))
    await ctx.engine.send('a')
    expect(ctx.calls).toHaveLength(0)
    expect(seen.every((g) => g === undefined)).toBe(true)
  })
})
