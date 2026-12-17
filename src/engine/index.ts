// Local chat state engine: library state, branching, persistence through Platform and model requests.
import type { Assistant, Engine, Library, Message, Mode, Platform, Preset, Provider, Snapshot, Topic } from '../contracts'
import { DEFAULT_PRESET_ID, KEYS, defaultAssistant, defaultPreset, defaultProvider, mergeLibrary, newTopicRow, normalize } from './library'
import { SafeError, apiRoot, httpError, originOf, readReply, type Reply, type ToolCall } from './net'

export { defaultPreset } from './library'

const LIBRARY_KEY = 'library'
const STREAM_SAVE_MS = 1000
const UI_KEY = 'ui'
const secretKey = (providerId: string) => `api:${providerId}`
const originKey = (providerId: string) => `origin:${providerId}`

type Wire = Record<string, unknown>
type Turn = { messageId: string; topicId: string; assistant: Assistant; preset: Preset; context: Wire[]; input: string }

export async function createEngine(platform: Platform): Promise<Engine> {
  let lib: Library
  let ui: { assistantId?: string; topicId?: string } = {}
  try {
    lib = normalize(JSON.parse((await platform.get(LIBRARY_KEY)) ?? '{}'))
  } catch {
    lib = normalize({})
  }
  try {
    ui = JSON.parse((await platform.get(UI_KEY)) ?? '{}') ?? {}
  } catch {
    ui = {}
  }

  let clock = 0
  const now = () => (clock = Math.max(Date.now(), clock + 1))
  const id = () => (typeof globalThis.crypto?.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`)
  for (const key of KEYS) for (const row of lib[key]) clock = Math.max(clock, row.updated)

  if (!lib.providers.length) lib.providers.push(defaultProvider())
  if (!lib.presets.length) lib.presets.push(defaultPreset())
  if (!lib.assistants.length) lib.assistants.push(defaultAssistant())
  // A reply still pending at load time was interrupted by closing the app.
  lib.messages = lib.messages.map((m) => (m.status === 'pending' ? { ...m, status: 'error', error: '应用关闭时回复未完成', updated: now() } : m))

  let assistantId = ''
  let topicId = ''
  let busy = false
  let error: string | undefined
  let controller: AbortController | null = null
  let snapshot: Snapshot
  const listeners = new Set<() => void>()

  const live = <T extends { deleted?: boolean }>(rows: T[]) => rows.filter((r) => !r.deleted)
  const find = <K extends (typeof KEYS)[number]>(key: K, rowId: string) => (lib[key] as Library[K]).find((r) => r.id === rowId && !r.deleted) as Library[K][number] | undefined
  const upsert = <K extends (typeof KEYS)[number]>(key: K, row: Library[K][number]) => {
    const rows = lib[key] as Library[K][number][]
    const at = rows.findIndex((r) => r.id === row.id)
    ;(lib as any)[key] = at >= 0 ? rows.map((r, i) => (i === at ? row : r)) : [...rows, row]
  }
  const patchMessage = (messageId: string, patch: Partial<Message>) => {
    const m = lib.messages.find((r) => r.id === messageId)
    if (m) upsert('messages', { ...m, ...patch, updated: now() })
  }

  const emit = () => {
    snapshot = { ...lib, assistantId, topicId, busy, ...(error ? { error } : {}) }
    for (const fn of [...listeners]) fn()
  }

  // Writes are serialized; each write stores the newest state, and a failed write rejects its callers.
  let queue: Promise<void> = Promise.resolve()
  const persist = (): Promise<void> => {
    const run = queue.then(async () => {
      const data: Library = { providers: lib.providers, assistants: lib.assistants, presets: lib.presets, topics: lib.topics, messages: lib.messages }
      await platform.set(LIBRARY_KEY, JSON.stringify(data))
      await platform.set(UI_KEY, JSON.stringify({ assistantId, topicId }))
    })
    queue = run.catch(() => undefined)
    return run
  }
  const save = () => {
    persist().then(
      () => {
        if (error === '保存失败') {
          error = undefined
          emit()
        }
      },
      () => {
        error = '保存失败'
        emit()
      },
    )
  }
  const fail = (text: string) => {
    error = text
    emit()
  }

  const topicsOf = (aid: string) => live(lib.topics).filter((t) => t.assistantId === aid).sort((a, b) => b.updated - a.updated)
  const hasMessages = (tid: string) => lib.messages.some((m) => m.topicId === tid && !m.deleted)
  const openTopicFor = (aid: string) => {
    const existing = topicsOf(aid)[0]
    if (existing) return existing.id
    const topic = newTopicRow(id(), aid, now())
    upsert('topics', topic)
    return topic.id
  }
  const fixSelection = () => {
    if (!find('assistants', assistantId)) assistantId = live(lib.assistants)[0]?.id ?? ''
    if (!assistantId) {
      const a = { ...defaultAssistant(), id: id(), updated: now() }
      upsert('assistants', a)
      assistantId = a.id
    }
    const t = find('topics', topicId)
    if (!t || t.assistantId !== assistantId) topicId = openTopicFor(assistantId)
  }
  assistantId = ui.assistantId ?? ''
  topicId = ui.topicId ?? ''
  fixSelection()
  snapshot = { ...lib, assistantId, topicId, busy }

  /** Messages from the root to `leafId`, inclusive. */
  const pathTo = (leafId: string | null): Message[] => {
    const out: Message[] = []
    const seen = new Set<string>()
    let cur = leafId ? lib.messages.find((m) => m.id === leafId) : undefined
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id)
      out.unshift(cur)
      cur = cur.parentId ? lib.messages.find((m) => m.id === cur!.parentId) : undefined
    }
    return out
  }
  /** Follows the most recently updated child down to a leaf. */
  const deepest = (messageId: string): string => {
    let cur = messageId
    const seen = new Set<string>()
    for (;;) {
      seen.add(cur)
      const kids = live(lib.messages).filter((m) => m.parentId === cur && !seen.has(m.id)).sort((a, b) => b.updated - a.updated)
      if (!kids.length) return cur
      cur = kids[0].id
    }
  }

  const presetFor = (a: Assistant): Preset => find('presets', a.presetId) ?? find('presets', DEFAULT_PRESET_ID) ?? defaultPreset()

  /** Request context for the current path; failed turns are skipped. */
  const contextFor = (history: Message[], mode: Mode): Wire[] => {
    const out: Wire[] = []
    for (let i = 0; i < history.length; i++) {
      const m = history[i]
      if (m.role !== 'user') continue
      const reply = history[i + 1]
      if (!reply || reply.role !== 'assistant' || reply.status !== 'done') continue
      if (mode === 'gemini' && reply.mode === 'gemini' && Array.isArray(reply.trace) && reply.trace.length) out.push(...(reply.trace as Wire[]))
      else out.push({ role: 'user', content: m.text }, { role: 'assistant', content: reply.text })
      i++
    }
    return out
  }

  const geminiTools = (p: Preset) => [
    { type: 'function', function: { name: 'read_document', description: p.readDescription, parameters: { type: 'object', properties: {}, required: [] } } },
    {
      type: 'function',
      function: {
        name: 'write_document',
        description: p.writeDescription,
        parameters: { type: 'object', properties: { text: { type: 'string', description: p.textDescription } }, required: ['text'] },
      },
    },
  ]

  const credentials = async (provider: Provider): Promise<string> => {
    const origin = originOf(provider.baseUrl)
    const key = await platform.getSecret(secretKey(provider.id))
    if (!key) throw new SafeError('请先填写 API Key')
    if ((await platform.get(originKey(provider.id))) !== origin) throw new SafeError('服务地址已变更，请重新填写 API Key')
    return key
  }

  const request = async (provider: Provider, path: string, init: RequestInit, signal?: AbortSignal): Promise<Response> => {
    const root = apiRoot(provider.baseUrl)
    const key = await credentials(provider)
    let res: Response
    try {
      res = await platform.fetch(root + path, {
        ...init,
        redirect: 'error',
        signal,
        headers: { ...(init.body ? { 'Content-Type': 'application/json' } : {}), Accept: path.endsWith('completions') ? 'text/event-stream, application/json' : 'application/json', Authorization: `Bearer ${key}` },
      })
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') throw e
      throw new SafeError('无法连接服务')
    }
    if (!res.ok) {
      res.body?.cancel().catch(() => undefined)
      throw httpError(res.status)
    }
    return res
  }

  const complete = async (turn: Turn, messages: Wire[], tools: boolean, signal: AbortSignal, onDelta: (r: Reply) => void): Promise<Reply> => {
    const a = turn.assistant
    const provider = find('providers', a.providerId)
    if (!provider) throw new SafeError('助手没有可用的模型服务')
    if (!a.model) throw new SafeError('请先为助手选择模型')
    const body: Wire = { model: a.model, messages, stream: true }
    if (typeof a.temperature === 'number') body.temperature = a.temperature
    if (typeof a.maxTokens === 'number') body.max_tokens = a.maxTokens
    if (tools) body.tools = geminiTools(turn.preset)
    const reply: Reply = { content: '', toolCalls: [], finished: false }
    const res = await request(provider, '/chat/completions', { method: 'POST', body: JSON.stringify(body) }, signal)
    ;(turn as any).reply = reply
    await readReply(res, reply, () => onDelta(reply))
    return reply
  }

  const runChat = async (turn: Turn, signal: AbortSignal) => {
    const sys = turn.assistant.system.trim()
    const messages: Wire[] = [...(sys ? [{ role: 'system', content: sys }] : []), ...turn.context, { role: 'user', content: turn.input }]
    // Received text is saved at most once per STREAM_SAVE_MS, so closing or killing the app keeps
    // it; the next start marks the still pending reply as interrupted.
    let savedAt = Date.now()
    const reply = await complete(turn, messages, false, signal, (r) => {
      patchMessage(turn.messageId, { text: r.content })
      emit()
      if (Date.now() - savedAt >= STREAM_SAVE_MS) {
        savedAt = Date.now()
        save()
      }
    })
    patchMessage(turn.messageId, { text: reply.content, status: 'done' })
  }

  const assistantWire = (r: Reply): Wire => ({ role: 'assistant', content: r.content || null, ...(r.toolCalls.length ? { tool_calls: r.toolCalls } : {}) })

  /** Gemini mode: read_document → write_document → final reply equal to preset.expected. */
  const runGemini = async (turn: Turn, signal: AbortSignal) => {
    const p = turn.preset
    const trace: Wire[] = [{ role: 'user', content: p.instruction }]
    const keep = () => patchMessage(turn.messageId, { trace: trace.map((t) => ({ ...t })) })
    const base: Wire[] = [{ role: 'system', content: p.system }, ...turn.context]
    const ask = async () => {
      try {
        return await complete(turn, [...base, ...trace], true, signal, () => undefined)
      } catch (e) {
        const partial = (turn as any).reply as Reply | undefined
        if (partial && (partial.content || partial.toolCalls.length)) trace.push(assistantWire(partial))
        keep()
        ;(turn as any).reply = undefined
        throw e
      }
    }
    const reject = (text: string, r?: Reply): never => {
      if (r) trace.push(assistantWire(r))
      keep()
      throw new SafeError(text)
    }

    // Step 1: the model must call read_document alone.
    let r = await ask()
    ;(turn as any).reply = undefined
    if (!r.toolCalls.length) reject(r.content.trim() ? '模型没有读取文档，直接回复了内容' : '模型没有读取文档', r)
    if (r.toolCalls.length !== 1 || r.toolCalls[0].function.name !== 'read_document') reject('模型没有先单独调用 read_document', r)
    const read = r.toolCalls[0]
    trace.push(assistantWire(r), { role: 'tool', tool_call_id: read.id, content: JSON.stringify({ request: p.template.split('{{input}}').join(turn.input) }) })
    keep()
    emit()

    // Step 2: one write_document with a non-empty text.
    r = await ask()
    ;(turn as any).reply = undefined
    if (!r.toolCalls.length) reject(r.content.trim() ? '模型没有写入正文，直接回复了内容' : '模型没有写入正文', r)
    const write = r.toolCalls[0] as ToolCall
    if (r.toolCalls.length !== 1 || write.function.name !== 'write_document') reject('模型调用工具的顺序不对', r)
    let text: unknown
    try {
      text = JSON.parse(write.function.arguments || '{}').text
    } catch {
      text = undefined
    }
    if (typeof text !== 'string' || !text.trim()) reject('write_document 的 text 参数缺失或为空', r)
    trace.push(assistantWire(r))
    patchMessage(turn.messageId, { text: text as string, trace: trace.map((t) => ({ ...t })) })
    emit()
    try {
      await persist()
    } catch {
      trace.push({ role: 'tool', tool_call_id: write.id, content: JSON.stringify({ saved: false }) })
      keep()
      throw new SafeError('正文保存失败')
    }
    trace.push({ role: 'tool', tool_call_id: write.id, content: JSON.stringify({ saved: true, characters: (text as string).length }) })
    keep()

    // Step 3: the final plain reply must equal the expected text.
    r = await ask()
    ;(turn as any).reply = undefined
    if (r.toolCalls.length) reject('模型在保存后继续调用工具，超出轮次', r)
    if (r.content.trim() !== p.expected) reject(`模型最后的回复不是 ${p.expected}`, r)
    trace.push(assistantWire(r))
    patchMessage(turn.messageId, { status: 'done', trace: trace.map((t) => ({ ...t })) })
  }

  /** Creates the pending assistant reply under `parent` and runs one turn. */
  const generate = async (topic: Topic, userMessage: Message) => {
    const assistant = find('assistants', topic.assistantId)
    if (!assistant) return fail('助手不存在')
    const mode: Mode = assistant.mode
    const reply: Message = { id: id(), updated: now(), topicId: topic.id, parentId: userMessage.id, role: 'assistant', text: '', status: 'pending', mode, model: assistant.model }
    upsert('messages', reply)
    const t = find('topics', topic.id) ?? topic
    upsert('topics', { ...t, leafId: reply.id, updated: now() })
    const turn: Turn = {
      messageId: reply.id,
      topicId: topic.id,
      assistant: { ...assistant },
      preset: { ...presetFor(assistant) },
      context: contextFor(pathTo(userMessage.parentId), mode),
      input: userMessage.text,
    }
    busy = true
    error = undefined
    controller = new AbortController()
    const signal = controller.signal
    emit()
    try {
      await persist()
    } catch {
      patchMessage(reply.id, { status: 'error', error: '保存失败' })
      busy = false
      controller = null
      return fail('保存失败')
    }
    try {
      if (mode === 'gemini') await runGemini(turn, signal)
      else await runChat(turn, signal)
    } catch (e) {
      const partial = (turn as any).reply as Reply | undefined
      if (partial && mode === 'chat') patchMessage(reply.id, { text: partial.content })
      if (signal.aborted) patchMessage(reply.id, { status: 'cancelled' })
      else patchMessage(reply.id, { status: 'error', error: e instanceof SafeError ? e.message : '请求失败' })
    } finally {
      busy = false
      controller = null
      emit()
      save()
    }
  }

  const guard = (): boolean => {
    if (busy) fail('正在生成回复，请稍候或先停止')
    return !busy
  }

  const engine: Engine = {
    getSnapshot: () => snapshot,
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    chooseAssistant(aid) {
      if (!find('assistants', aid)) return fail('助手不存在')
      assistantId = aid
      topicId = openTopicFor(aid)
      emit()
      save()
    },
    newTopic() {
      const current = find('topics', topicId)
      if (current && current.assistantId === assistantId && !hasMessages(current.id)) return
      const topic = newTopicRow(id(), assistantId, now())
      upsert('topics', topic)
      topicId = topic.id
      emit()
      save()
    },
    chooseTopic(tid) {
      const t = find('topics', tid)
      if (!t) return fail('话题不存在')
      topicId = tid
      assistantId = t.assistantId
      emit()
      save()
    },
    renameTopic(tid, title) {
      const t = find('topics', tid)
      if (!t) return
      upsert('topics', { ...t, title: title.trim() || t.title, updated: now() })
      emit()
      save()
    },
    deleteTopic(tid) {
      const t = find('topics', tid)
      if (!t) return
      if (busy && lib.messages.some((m) => m.topicId === tid && m.status === 'pending')) return fail('这个话题正在生成回复，请先停止')
      const stamp = now()
      upsert('topics', { ...t, deleted: true, updated: stamp })
      lib.messages = lib.messages.map((m) => (m.topicId === tid && !m.deleted ? { ...m, deleted: true, updated: stamp } : m))
      if (topicId === tid) topicId = openTopicFor(assistantId)
      emit()
      save()
    },
    chooseBranch(messageId) {
      const m = find('messages', messageId)
      if (!m) return
      const t = find('topics', m.topicId)
      if (!t) return
      upsert('topics', { ...t, leafId: deepest(m.id), updated: now() })
      topicId = t.id
      assistantId = t.assistantId
      emit()
      save()
    },
    async send(input) {
      if (!input.trim() || !guard()) return
      fixSelection()
      const topic = find('topics', topicId)!
      const assistant = find('assistants', topic.assistantId)
      const leaf = topic.leafId && find('messages', topic.leafId) ? topic.leafId : null
      const user: Message = { id: id(), updated: now(), topicId: topic.id, parentId: leaf, role: 'user', text: input, status: 'done', mode: assistant?.mode ?? 'chat' }
      // The first message of an untitled topic becomes its title; checked before the message is added.
      const title = topic.title === '新话题' && !hasMessages(topic.id) ? input.trim().replace(/\s+/g, ' ').slice(0, 20) : topic.title
      upsert('messages', user)
      upsert('topics', { ...topic, title, leafId: user.id, updated: now() })
      await generate(find('topics', topic.id)!, user)
    },
    async edit(messageId, text) {
      const m = find('messages', messageId)
      if (!m || !guard()) return
      const topic = find('topics', m.topicId)
      if (!topic) return
      if (m.role === 'user') {
        if (!text.trim()) return
        const assistant = find('assistants', topic.assistantId)
        const user: Message = { id: id(), updated: now(), topicId: m.topicId, parentId: m.parentId, role: 'user', text, status: 'done', mode: assistant?.mode ?? m.mode }
        upsert('messages', user)
        await generate(topic, user)
        return
      }
      // Editing a reply creates a finished sibling; Gemini traces get the new text in write_document.
      const trace = m.trace?.map((step) => {
        const s = structuredClone(step) as any
        for (const call of s.tool_calls ?? []) if (call.function?.name === 'write_document') call.function.arguments = JSON.stringify({ text })
        return s
      })
      const writeIds = new Set((trace ?? []).flatMap((s: any) => (s.tool_calls ?? []).filter((c: any) => c.function?.name === 'write_document').map((c: any) => c.id)))
      for (const s of (trace ?? []) as any[]) if (s.role === 'tool' && writeIds.has(s.tool_call_id)) s.content = JSON.stringify({ saved: true, characters: text.length })
      const copy: Message = { ...m, id: id(), updated: now(), text, status: 'done', error: undefined, ...(trace ? { trace } : {}) }
      delete copy.error
      upsert('messages', copy)
      upsert('topics', { ...topic, leafId: copy.id, updated: now() })
      emit()
      try {
        await persist()
      } catch {
        fail('保存失败')
      }
    },
    async retry(messageId) {
      const m = find('messages', messageId)
      if (!m || m.role !== 'assistant' || !m.parentId || !guard()) return
      const user = find('messages', m.parentId)
      const topic = find('topics', m.topicId)
      if (!user || !topic) return
      await generate(topic, user)
    },
    cancel() {
      controller?.abort()
    },
    saveAssistant(value) {
      upsert('assistants', { ...value, updated: now() })
      emit()
      save()
    },
    saveProvider(value) {
      const before = lib.providers.find((p) => p.id === value.id)
      upsert('providers', { ...value, updated: now() })
      emit()
      save()
      // A key is bound to the origin it was issued for; changing the origin requires entering the key again.
      if (before && !before.deleted) {
        let same = false
        try {
          same = originOf(before.baseUrl) === originOf(value.baseUrl)
        } catch {
          same = false
        }
        if (!same) {
          platform.setSecret(secretKey(value.id), null).catch(() => undefined)
          platform.set(originKey(value.id), '').catch(() => undefined)
        }
      }
    },
    savePreset(value) {
      upsert('presets', { ...value, updated: now() })
      emit()
      save()
    },
    async setKey(providerId, key) {
      const provider = find('providers', providerId)
      if (!provider) throw new Error('模型服务不存在')
      if (!key.trim()) {
        await platform.setSecret(secretKey(providerId), null)
        await platform.set(originKey(providerId), '')
        return
      }
      const origin = originOf(provider.baseUrl)
      await platform.setSecret(secretKey(providerId), key.trim())
      await platform.set(originKey(providerId), origin)
    },
    async hasKey(providerId) {
      const provider = find('providers', providerId)
      if (!provider) return false
      try {
        return !!(await platform.getSecret(secretKey(providerId))) && (await platform.get(originKey(providerId))) === originOf(provider.baseUrl)
      } catch {
        return false
      }
    },
    async fetchModels(providerId) {
      const provider = find('providers', providerId)
      if (!provider) throw new Error('模型服务不存在')
      try {
        const res = await request(provider, '/models', { method: 'GET' })
        const body = await res.json().catch(() => null)
        const list = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : []
        const models = [...new Set<string>(list.map((x: any) => (typeof x === 'string' ? x : x?.id)).filter((x: unknown) => typeof x === 'string'))].sort()
        const current = find('providers', providerId) ?? provider
        upsert('providers', { ...current, models, updated: now() })
        emit()
        await persist()
        return models
      } catch (e) {
        throw new Error(e instanceof SafeError ? e.message : '获取模型列表失败')
      }
    },
    async applyLibrary(incoming) {
      if (busy) throw new Error('正在生成回复，同步结果暂不应用')
      // The incoming library is merged with the local one, so rows changed locally during sync are kept.
      lib = mergeLibrary(lib, normalize(incoming))
      fixSelection()
      emit()
      await persist()
    },
  }
  emit()
  return engine
}
