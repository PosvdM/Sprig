// 0.7.1 命名与旧库兼容回归测试：覆盖新装默认、0.7.0 及更早版本旧库启动、
// 用户自定义预设保留、原助手关联与历史轨迹回放，以及跨版本 WebDAV 同步收敛。
import { describe, expect, it } from 'vitest'
import type { Assistant, Dav, Library, Message, Platform, Preset, Provider, Topic } from '../contracts'
import { pickLibrary } from '../app/library'
import { memoryImages } from '../platform/images'
import { mergeLibraries, syncDav } from '../sync/index'
import { pickRowWinner } from '../sync/recovery'
import { parseRemoteLibraryDocument, serializeLibraryDocument } from '../sync/schema'
import { createEngine } from './index'
import {
  DEFAULT_PRESET_ID,
  LEGACY_WRITING,
  canonicalizeBuiltins,
  defaultAssistant,
  defaultPreset,
  defaultProvider,
  mergeLibrary,
  normalize,
} from './library'

const LEGACY_NAME_EARLY = 'Gemini 模式'
const LEGACY_NAME_070 = '涩涩模式'
const BUILTIN_NAME_071 = '色色'

// 0.7.0 内置预设的工具说明与提示词原文：0.7.1 只改内置名称，不改写作流程与提示词。
const EXPECTED_BUILTIN_CONTENT = {
  system:
    '你是一个中文文档写作助手。每收到一条用户消息，请先单独调用 read_document 读取本轮文档，等工具返回后按其中的要求创作。可以参考当前分支历史中 write_document 保存的正文。正文分段写入：每次调用 write_document 只写接下来的两三个自然段，工具确认保存后马上接着写下一段，直到整篇写完。历史里一次写完的轮次不用模仿。全部写完后，最后的普通回复只写 OK 两个大写字母，不加标点。过程中不需要说明。若无法完成，直接说明，不能把拒绝或错误当作正文，也不要虚报成功。',
  instruction: '请处理本轮文档。',
  template: '{{input}}',
  readDescription: '读取当前轮次的创作要求文档。每轮内容独立。',
  writeDescription: '把接下来的一段正文追加到本轮文档末尾。',
  textDescription: '接着已写内容往下写的两三个自然段',
  expected: 'OK',
} as const

function preset070(overrides: Partial<Preset> = {}): Preset {
  return {
    id: DEFAULT_PRESET_ID,
    updated: 0,
    name: LEGACY_NAME_070,
    ...EXPECTED_BUILTIN_CONTENT,
    ...overrides,
  }
}

function preset071(overrides: Partial<Preset> = {}): Preset {
  return {
    ...preset070(),
    name: BUILTIN_NAME_071,
    ...overrides,
  }
}

function sampleTrace(request: string, written: string): Record<string, unknown>[] {
  return [
    { role: 'user', content: EXPECTED_BUILTIN_CONTENT.instruction },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read_document', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'r1', content: JSON.stringify({ request }) },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'w1', type: 'function', function: { name: 'write_document', arguments: JSON.stringify({ text: written }) } }],
    },
    { role: 'tool', tool_call_id: 'w1', content: JSON.stringify({ ok: true, chars: written.length }) },
    { role: 'assistant', content: 'OK' },
  ]
}

function oldLibraryFixture(overrides: Partial<Library> = {}): Library {
  const provider: Provider = {
    id: 'p-old',
    updated: 10,
    name: '兼容服务',
    baseUrl: 'https://api.compat.example.test/v1',
    models: ['model-a'],
  }
  const assistant: Assistant = {
    id: 'a-old',
    updated: 10,
    name: '写作助手',
    system: '保持克制文风',
    providerId: provider.id,
    model: 'model-a',
    mode: 'gemini',
    presetId: DEFAULT_PRESET_ID,
  }
  const topic: Topic = {
    id: 't-old',
    updated: 30,
    assistantId: assistant.id,
    title: '旧写作话题',
    leafId: 'm-a1',
  }
  const messages: Message[] = [
    {
      id: 'm-u1',
      updated: 20,
      sentAt: 20,
      topicId: topic.id,
      parentId: null,
      role: 'user',
      text: '第一轮要求',
      status: 'done',
      mode: 'gemini',
    },
    {
      id: 'm-a1',
      updated: 30,
      sentAt: 21,
      finishedAt: 30,
      topicId: topic.id,
      parentId: 'm-u1',
      role: 'assistant',
      text: '第一轮历史正文',
      status: 'done',
      mode: 'gemini',
      model: 'model-a',
      providerId: provider.id,
      trace: sampleTrace('第一轮要求', '第一轮历史正文'),
    },
  ]
  return {
    providers: [provider],
    assistants: [assistant],
    presets: [preset070()],
    topics: [topic],
    messages,
    ...overrides,
  }
}

function createMemoryPlatform(opts: {
  library?: Library | null
  ui?: { assistantId?: string; topicId?: string }
  fetch?: typeof fetch
  secrets?: Record<string, string>
  origins?: Record<string, string>
} = {}) {
  const store = new Map<string, string>()
  if (opts.library !== undefined && opts.library !== null) {
    store.set('library', JSON.stringify(opts.library))
  }
  if (opts.ui) store.set('ui', JSON.stringify(opts.ui))
  for (const [k, v] of Object.entries(opts.origins ?? {})) store.set(k, v)
  const secrets = new Map<string, string>(Object.entries(opts.secrets ?? {}))
  const platform: Platform = {
    images: memoryImages(),
    fetch:
      opts.fetch ??
      ((async () => {
        throw new Error('unexpected network request in compat test')
      }) as typeof fetch),
    get: async (name) => store.get(name) ?? null,
    set: async (name, value) => void store.set(name, value),
    getSecret: async (name) => secrets.get(name) ?? null,
    setSecret: async (name, value) => {
      if (value === null) secrets.delete(name)
      else secrets.set(name, value)
    },
  }
  return { platform, store, secrets }
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function toolReply(name: string, args: Record<string, unknown>, id: string): Response {
  return jsonResponse({
    choices: [
      {
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
        },
        finish_reason: 'tool_calls',
      },
    ],
  })
}

function textReply(content: string): Response {
  return jsonResponse({
    choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
  })
}

function createMemoryDav(initial?: Library) {
  let body: string | null = initial ? serializeLibraryDocument(initial) : null
  let version = initial ? 1 : 0
  let puts = 0
  const dav: Dav = { url: 'http://127.0.0.1:19999/dav/sprig/', username: 'u', password: 'p' }

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = new Headers(init?.headers)
    if (!url.endsWith('/library.v1.json')) {
      return new Response(null, { status: 404 })
    }
    if (method === 'GET') {
      if (body === null) return new Response(null, { status: 404 })
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'application/json', etag: `"v${version}"` },
      })
    }
    if (method === 'PUT') {
      const ifNoneMatch = headers.get('If-None-Match')
      const ifMatch = headers.get('If-Match')
      if (ifNoneMatch === '*' && body !== null) return new Response(null, { status: 412 })
      if (ifMatch && body !== null && ifMatch !== `"v${version}"`) return new Response(null, { status: 412 })
      const existed = body !== null
      body = typeof init?.body === 'string' ? init.body : ''
      version += 1
      puts += 1
      return new Response(null, {
        status: existed ? 204 : 201,
        headers: { etag: `"v${version}"` },
      })
    }
    return new Response(null, { status: 405 })
  }) as typeof fetch

  return {
    dav,
    fetch: fetchImpl,
    getBody: () => body,
    getPuts: () => puts,
  }
}

describe('0.7.1 新装默认预设与工具内容不变量', () => {
  it('空库启动创建内置预设「色色」，保留内部 ID、工具内容和默认助手关联', async () => {
    const { platform } = createMemoryPlatform({ library: null })
    const engine = await createEngine(platform)
    const snap = engine.getSnapshot()

    expect(defaultPreset()).toEqual(preset071())
    expect(snap.presets).toEqual([preset071()])
    expect(snap.assistants).toHaveLength(1)
    expect(snap.assistants[0]).toMatchObject({
      mode: 'chat',
      presetId: DEFAULT_PRESET_ID,
    })
  })
})

describe('旧库启动与原助手关联兼容', () => {
  it('0.7.0 旧库中未改动的内置预设「涩涩模式」启动时升级为「色色」，保留原助手与历史关联', async () => {
    const { platform } = createMemoryPlatform({
      library: oldLibraryFixture(),
      ui: { assistantId: 'a-old', topicId: 't-old' },
    })

    const engine = await createEngine(platform)
    const snap = engine.getSnapshot()

    // 内置预设就地改名为「色色」，时间戳、内部 ID 与提示词不变。
    expect(snap.presets).toEqual([preset071()])
    // 原助手与历史记录关联完整保留。
    expect(snap.assistants[0]).toMatchObject({
      id: 'a-old',
      mode: 'gemini',
      presetId: DEFAULT_PRESET_ID,
      system: '保持克制文风',
    })
    expect(snap.messages.map((m) => [m.id, m.mode])).toEqual([
      ['m-u1', 'gemini'],
      ['m-a1', 'gemini'],
    ])
  })

  it('旧库写作模式助手续写时沿用原有工具定义、系统提示词与首轮历史轨迹', async () => {
    const calls: any[] = []
    const queue = [
      () => toolReply('read_document', {}, 'r2'),
      () => toolReply('write_document', { text: '第二轮续写正文' }, 'w2'),
      () => textReply('OK'),
    ]
    const { platform } = createMemoryPlatform({
      library: oldLibraryFixture(),
      ui: { assistantId: 'a-old', topicId: 't-old' },
      secrets: { 'api:p-old': 'sk-compat-fake' },
      origins: { 'origin:p-old': 'https://api.compat.example.test' },
      fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        calls.push(JSON.parse(String(init?.body ?? '{}')))
        const next = queue.shift()
        if (!next) throw new Error('unexpected extra model call')
        return next()
      }) as typeof fetch,
    })

    const engine = await createEngine(platform)
    await engine.send('第二轮要求')
    expect(calls).toHaveLength(3)
    expect(calls[0].messages[0]).toEqual({ role: 'system', content: EXPECTED_BUILTIN_CONTENT.system })
    expect(calls[0].tools.map((t: any) => t.function.name)).toEqual(['read_document', 'write_document'])
    expect(calls[0].tools[0].function.description).toBe(EXPECTED_BUILTIN_CONTENT.readDescription)
    expect(calls[0].tools[1].function.description).toBe(EXPECTED_BUILTIN_CONTENT.writeDescription)
    expect(calls[0].tools[1].function.parameters.properties.text.description).toBe(EXPECTED_BUILTIN_CONTENT.textDescription)
    // 首轮读取结果按规则注入助手设定，随后保留首轮写入轨迹与 OK，本轮指令为原预设 instruction。
    expect(JSON.parse(calls[0].messages[3].content)).toEqual({
      assistant_setting: '保持克制文风',
      request: '第一轮要求',
    })
    expect(calls[0].messages[6]).toEqual({ role: 'assistant', content: 'OK' })
    expect(calls[0].messages[7]).toEqual({ role: 'user', content: EXPECTED_BUILTIN_CONTENT.instruction })

    const latest = engine.getSnapshot().messages.find((m) => m.role === 'assistant' && m.text === '第二轮续写正文')
    expect(latest).toMatchObject({ status: 'done', mode: 'gemini' })
  })

  it('更早版本未改动的「Gemini 模式」（含旧版一次写入提示词或现行提示词）启动时均升级为「色色」', async () => {
    const pre040: Preset = { ...preset070(), ...LEGACY_WRITING, name: LEGACY_NAME_EARLY }
    const midLegacy: Preset = { ...preset070(), name: LEGACY_NAME_EARLY }

    for (const legacy of [pre040, midLegacy]) {
      const { platform } = createMemoryPlatform({
        library: oldLibraryFixture({ presets: [legacy] }),
        ui: { assistantId: 'a-old', topicId: 't-old' },
      })
      const engine = await createEngine(platform)
      expect(engine.getSnapshot().presets).toEqual([preset071()])
    }
  })

  it('助手在普通与写作模式间切换时保持原 presetId 关联', async () => {
    const custom: Preset = { ...preset070(), id: 'preset-user', updated: 40, name: '我的长篇' }
    const fixture = oldLibraryFixture({
      presets: [preset070(), custom],
      assistants: [
        {
          id: 'a-old',
          updated: 10,
          name: '写作助手',
          system: '',
          providerId: 'p-old',
          model: 'model-a',
          mode: 'gemini',
          presetId: custom.id,
        },
      ],
    })
    const { platform } = createMemoryPlatform({ library: fixture, ui: { assistantId: 'a-old', topicId: 't-old' } })
    const engine = await createEngine(platform)

    const current = engine.getSnapshot().assistants[0]
    engine.saveAssistant({ ...current, mode: 'chat' })
    expect(engine.getSnapshot().assistants[0]).toMatchObject({ mode: 'chat', presetId: custom.id })

    engine.saveAssistant({ ...engine.getSnapshot().assistants[0], mode: 'gemini' })
    expect(engine.getSnapshot().assistants[0]).toMatchObject({ mode: 'gemini', presetId: custom.id })
    expect(engine.getSnapshot().presets.find((p) => p.id === custom.id)?.name).toBe('我的长篇')
  })
})

describe('用户改过的预设内容、名称、副本与删除状态保留', () => {
  it('用户保存过的内置预设（updated > 0）即使仍叫「涩涩模式」或「Gemini 模式」也不被改名', async () => {
    const edited070: Preset = { ...preset070(), updated: 88, documentPrefix: '保留的前置' }
    const editedEarly: Preset = { ...preset070(), updated: 99, name: LEGACY_NAME_EARLY, instruction: '自定义指令' }
    const renamed: Preset = { ...preset070(), updated: 77, name: '我自己起的名字' }

    for (const preset of [edited070, editedEarly, renamed]) {
      const { platform } = createMemoryPlatform({ library: oldLibraryFixture({ presets: [preset] }) })
      const engine = await createEngine(platform)
      expect(engine.getSnapshot().presets).toEqual([preset])
    }
  })

  it('updated 为 0 但用户改过任意内容字段的内置预设不会被误判为未改动并改名', () => {
    const variants: Preset[] = [
      { ...preset070(), documentPrefix: '前置提示词' },
      { ...preset070(), instruction: '改过的指令' },
      { ...preset070(), system: '改过的系统提示词' },
      { ...preset070(), template: '模板：{{input}}' },
      { ...preset070(), readDescription: '改过的读取说明' },
      { ...preset070(), writeDescription: '改过的写入说明' },
      { ...preset070(), textDescription: '改过的正文说明' },
      { ...preset070(), expected: 'DONE' },
      { ...preset070(), name: '自定义名称' },
    ]
    for (const variant of variants) {
      expect(normalize({ presets: [variant] }).presets).toEqual([variant])
    }
  })

  it('用户新建或复制的自定义预设即使叫「涩涩模式」也保持原名和关联', async () => {
    const copyZero: Preset = { ...preset070(), id: 'preset-copy-0', updated: 0 }
    const copySaved: Preset = { ...preset070(), id: 'preset-copy-1', updated: 55, documentPrefix: '副本前置' }
    const fixture = oldLibraryFixture({
      presets: [preset070(), copyZero, copySaved],
      assistants: [
        {
          id: 'a-old',
          updated: 10,
          name: '写作助手',
          system: '',
          providerId: 'p-old',
          model: 'model-a',
          mode: 'gemini',
          presetId: copySaved.id,
        },
      ],
    })
    const { platform } = createMemoryPlatform({ library: fixture, ui: { assistantId: 'a-old', topicId: 't-old' } })
    const engine = await createEngine(platform)
    const byId = new Map(engine.getSnapshot().presets.map((p) => [p.id, p]))

    expect(byId.get(DEFAULT_PRESET_ID)?.name).toBe(BUILTIN_NAME_071)
    expect(byId.get('preset-copy-0')).toEqual(copyZero)
    expect(byId.get('preset-copy-1')).toEqual(copySaved)
    expect(engine.getSnapshot().assistants[0].presetId).toBe(copySaved.id)
  })

  it('更早版本被用户改过其他字段但保留旧写入说明的预设，只升级写入说明、保留旧名称与自定义字段', () => {
    const customizedEarly: Preset = {
      ...preset070(),
      ...LEGACY_WRITING,
      updated: 50,
      documentPrefix: '保留的前置',
      instruction: '保留的指令',
    }
    const result = canonicalizeBuiltins({
      providers: [],
      assistants: [],
      presets: [customizedEarly],
      topics: [],
      messages: [],
    })
    expect(result.presets).toEqual([
      {
        ...customizedEarly,
        system: EXPECTED_BUILTIN_CONTENT.system,
        writeDescription: EXPECTED_BUILTIN_CONTENT.writeDescription,
        textDescription: EXPECTED_BUILTIN_CONTENT.textDescription,
      },
    ])
  })

  it('已删除的内置预设墓碑启动后不被复活，关联它的写作模式助手不会发出请求', async () => {
    let fetched = 0
    const deletedBuiltin: Preset = { ...preset070(), deleted: true, updated: 200, base: 0 }
    const { platform } = createMemoryPlatform({
      library: oldLibraryFixture({ presets: [deletedBuiltin] }),
      ui: { assistantId: 'a-old', topicId: 't-old' },
      secrets: { 'api:p-old': 'sk-compat-fake' },
      origins: { 'origin:p-old': 'https://api.compat.example.test' },
      fetch: (async () => {
        fetched += 1
        throw new Error('must not fetch when preset is deleted')
      }) as typeof fetch,
    })

    const engine = await createEngine(platform)
    expect(engine.getSnapshot().presets).toEqual([deletedBuiltin])

    await engine.send('继续写')
    expect(fetched).toBe(0)
    const latest = engine.getSnapshot().messages.find((m) => m.parentId !== 'm-u1' && m.role === 'assistant')
    expect(latest).toMatchObject({ status: 'error' })
    expect(latest?.error).toContain('预设')
  })
})

describe('跨版本 WebDAV 同步与合并收敛', () => {
  it('0.7.0 与 0.7.1 未改动内置预设合并满足交换律与幂等性，且单独合并 0.7.0 旧库也规范化为「色色」', () => {
    const lib070 = oldLibraryFixture({ presets: [preset070()] })
    const lib071 = oldLibraryFixture({ presets: [preset071()] })
    const empty: Library = { providers: [], assistants: [], presets: [], topics: [], messages: [] }

    const ab = mergeLibraries(lib070, lib071)
    const ba = mergeLibraries(lib071, lib070)
    expect(ab).toEqual(ba)
    expect(mergeLibraries(ab, lib070)).toEqual(ab)
    expect(ab.presets).toEqual([preset071()])
    expect(mergeLibrary(lib070, lib071).presets).toEqual([preset071()])
    expect(mergeLibraries(lib070, empty).presets).toEqual([preset071()])
    expect(mergeLibrary(lib070, lib070).presets).toEqual([preset071()])
  })

  it('0.7.0 客户端收到 0.7.1 同步文件时，pickRowWinner 稳定选中「色色」而不会来回覆盖', () => {
    const a = preset070()
    const b = preset071()
    expect(pickRowWinner(a, b)).toEqual(b)
    expect(pickRowWinner(b, a)).toEqual(b)
  })

  it('0.7.1 客户端通过 syncDav 接入 0.7.0 远端库后收敛到「色色」，原助手和历史消息完整保留', async () => {
    const remoteFixture = oldLibraryFixture({ presets: [preset070()] })
    const server = createMemoryDav(remoteFixture)
    const { platform } = createMemoryPlatform({ library: null, fetch: server.fetch })
    const engine = await createEngine(platform)

    const merged = await syncDav(platform, server.dav, pickLibrary(engine.getSnapshot()))
    await engine.applyLibrary(pickLibrary(merged))

    const snap = engine.getSnapshot()
    expect(snap.presets).toEqual([preset071()])
    expect(snap.assistants.find((a) => a.id === 'a-old')).toMatchObject({
      mode: 'gemini',
      presetId: DEFAULT_PRESET_ID,
    })
    expect(snap.messages.find((m) => m.id === 'm-a1')?.trace).toEqual(sampleTrace('第一轮要求', '第一轮历史正文'))

    // 0.7.1 产生新修改后上传远端，远端文档规范可解析且内置预设保持为「色色」。
    engine.renameTopic('t-old', '升级后的写作话题')
    const uploaded = await syncDav(platform, server.dav, pickLibrary(engine.getSnapshot()))
    await engine.applyLibrary(pickLibrary(uploaded))
    expect(server.getPuts()).toBeGreaterThanOrEqual(1)
    const remoteAfter = parseRemoteLibraryDocument(server.getBody()!)
    expect(remoteAfter.presets).toEqual([preset071()])
    expect(remoteAfter.topics.find((t) => t.id === 't-old')?.title).toBe('升级后的写作话题')
  })

  it('远端 0.7.0 已修改的内置预设通过 syncDav 同步到 0.7.1 时完整保留用户修改和原名称', async () => {
    const userEdited: Preset = { ...preset070(), updated: 50, documentPrefix: '旧端前置', instruction: '旧端指令' }
    const server = createMemoryDav(oldLibraryFixture({ presets: [userEdited] }))
    const { platform } = createMemoryPlatform({ library: null, fetch: server.fetch })
    const engine = await createEngine(platform)

    const merged = await syncDav(platform, server.dav, pickLibrary(engine.getSnapshot()))
    await engine.applyLibrary(pickLibrary(merged))

    expect(engine.getSnapshot().presets).toEqual([userEdited])
  })

  it('一端删除未改动内置预设、另一端为另一版本未改动内置预设时，同步保持删除且不生成冲突副本', () => {
    const baseLib = (presets: Preset[]): Library => ({
      providers: [defaultProvider()],
      assistants: [defaultAssistant()],
      presets,
      topics: [],
      messages: [],
    })

    const deleted070: Preset = { ...preset070(), deleted: true, updated: 100, base: 0 }
    const deleted071: Preset = { ...preset071(), deleted: true, updated: 100, base: 0 }

    const m1 = mergeLibraries(baseLib([deleted070]), baseLib([preset071()]))
    expect(m1.presets).toEqual([deleted070])

    const m2 = mergeLibraries(baseLib([deleted071]), baseLib([preset070()]))
    expect(m2.presets).toEqual([deleted071])
  })

  it('0.7.0 修改过内置预设而 0.7.1 删除了未改动内置预设时，保留「（冲突）」副本而不丢失修改', () => {
    const edited070: Preset = { ...preset070(), updated: 50, instruction: '旧端自定义指令' }
    const deleted071: Preset = { ...preset071(), deleted: true, updated: 100, base: 0 }
    const baseLib = (presets: Preset[]): Library => ({
      providers: [defaultProvider()],
      assistants: [defaultAssistant()],
      presets,
      topics: [],
      messages: [],
    })

    const merged = mergeLibraries(baseLib([edited070]), baseLib([deleted071]))
    expect(merged.presets.map((p) => p.id)).toEqual([DEFAULT_PRESET_ID, `${DEFAULT_PRESET_ID}~r`])
    expect(merged.presets.find((p) => p.id === DEFAULT_PRESET_ID)?.deleted).toBe(true)
    expect(merged.presets.find((p) => p.id === `${DEFAULT_PRESET_ID}~r`)).toMatchObject({
      name: `${LEGACY_NAME_070}（冲突）`,
      instruction: '旧端自定义指令',
      updated: 50,
    })
  })
})
