// Local chat state engine: library state, branching, persistence through Platform and model requests.
import type { Assistant, BodyPart, CacheUsage, Engine, GenerationStage, Library, Message, Mode, ModelChoice, Platform, Preset, Row, Snapshot, Topic } from '../contracts'
import { cleanLevels, modelLevels, resolveReasoning } from '../reasoning'
import { documentPreview } from './documentStream'
import { carriedTurns, openQuestion, subtreeIds } from './messageTree'
import { imageType, readImage } from '../images'
import { withKeyAccess } from '../keyAccess'
import { DEFAULT_PRESET_ID, KEYS, defaultAssistant, defaultPreset, defaultProvider, isLibraryShape, isModelChoice, mergeLibrary, newTopicRow, normalize, topicModel } from './library'
import { ConnectionError, SafeError, apiRoot, httpError, originOf, readReply, rejectsUsageOption, type Reply, type ToolCall } from './net'
import { isCacheUsage, isMessageTime } from '../sync/schema'

export { defaultPreset, topicModel } from './library'

const LIBRARY_KEY = 'library'
const STREAM_SAVE_MS = 1000
/** Wait before a request that lost its connection is sent again, so a device that just woke up is back on its network. */
export const RECONNECT_MS = 2000
/** Most write_document calls in one turn, so a model that never ends its turn is stopped. */
export const MAX_WRITES = 100
/** Why a Gemini reply is incomplete when the service ended the response before the model did. */
const CUT_SHORT = { length: '达到输出上限，没有写完', content_filter: '内容被服务商拦截，没有写完' }
const UI_KEY = 'ui'
/** Marks the title of a topic made by forkTopic; a fork of a fork keeps a single prefix. */
export const FORK_PREFIX = '分支 · '
const forkTitle = (title: string) => (title.startsWith(FORK_PREFIX) ? title : FORK_PREFIX + title)
/** The request of a Gemini turn whose question has only images. With an empty one the model may refuse to write. */
export const IMAGE_REQUEST = '请根据本轮的图片创作。'
const MISSING_IMAGE = '有图片不在这台设备上，请同步后重试'
const MISSING_PRESET = '助手没有可用的写作预设，请在「设置 → 助手」中重新选择预设'
const LIBRARY_UNREADABLE = '无法读取本机的聊天记录。为避免覆盖已有数据，Sprig 没有继续启动，请稍后重新打开。'
const LIBRARY_INVALID = '本机的聊天记录无法识别，可能已损坏。为避免覆盖已有数据，Sprig 没有继续启动。'
const secretKey = (providerId: string) => `api:${providerId}`
const originKey = (providerId: string) => `origin:${providerId}`

type Wire = Record<string, unknown>
// The document prefix and the assistant setting that requests add to one read_document result.
type DocumentParts = { prefix: string; setting: string }
// `preset` is only set, and only used, in Gemini mode. `providerId` and `model` are the model the
// request is sent to; `assistant.system` is the effective topic prompt for this turn. `inject` is
// set when this turn's own read_document result carries the document parts in requests, because
// no earlier turn on the path can carry them. `usage` sums the cache use reported by the turn's
// requests so far, and is null once a request reported none. `partial` is the response being read,
// kept when it breaks off. `text` is the text of the reply shown so far. `images` are the images of the question.
type Turn = { messageId: string; topicId: string; assistant: Assistant; providerId: string; model: string; reasoningEffort?: Message['reasoningEffort']; preset?: Preset; context: Wire[]; input: string; images: readonly string[]; inject?: DocumentParts; usage: CacheUsage | null; partial?: Reply; text: string }
// Where the model of a turn comes from: the assistant's default, the topic's override, or a retry.
type ChoiceSource = 'default' | 'topic' | 'retry'

/** A 400 or 422 response that names the `stream_options` field; nothing was generated. */
class UsageOptionRejected extends SafeError {}

const sameOrigin = (a: string, b: string) => {
  try {
    return originOf(a) === originOf(b)
  } catch {
    return false
  }
}

/**
 * The content of a user message with images. They come before the text, so that a provider can still
 * reuse its cache of them when only the text differs. The address of an image is a stand-in for its
 * content, see `bodyParts`.
 */
const withImages = (text: string, images: readonly string[] = []): Wire['content'] =>
  images.length ? [...images.map((id) => ({ type: 'image_url', image_url: { url: `sprig-image:${id}` } })), ...(text.trim() ? [{ type: 'text', text }] : [])] : text
/** The steps of a Gemini turn with the images of its question in the user message that opens the turn. */
const traceWithImages = (trace: Wire[], images?: readonly string[]): Wire[] =>
  images?.length ? trace.map((s, i) => (i === 0 && s.role === 'user' ? { ...s, content: withImages(String(s.content ?? ''), images) } : s)) : trace

/**
 * The JSON of a request, cut where the content of an image goes. A text cannot pass for an image
 * address, because its quotes are escaped in JSON.
 */
const bodyParts = (json: string): BodyPart[] =>
  json.split(/"url":"sprig-image:([0-9a-f]{64}\.[a-z]+)"/).flatMap((part, i): BodyPart[] => (i % 2 ? [`"url":"data:${imageType(part)};base64,`, { image: part, base64: true }, '"'] : [part]))

const callsOf = (step: any): any[] => (Array.isArray(step?.tool_calls) ? step.tool_calls : [])
const isWrite = (call: any) => call?.function?.name === 'write_document'

/**
 * True for a Gemini trace that can be replayed as request context: every tool call is answered
 * before the next assistant step, write_document was called at least once, and the trace ends
 * with a plain assistant reply.
 */
export function traceComplete(trace: unknown): boolean {
  if (!Array.isArray(trace) || !trace.length) return false
  const open = new Set<string>()
  let written = false
  for (const step of trace as any[]) {
    if (!step || typeof step !== 'object') return false
    if (step.role === 'assistant') {
      if (open.size) return false
      for (const call of callsOf(step)) {
        if (typeof call?.id !== 'string' || !call.id || open.has(call.id)) return false
        open.add(call.id)
        if (isWrite(call)) written = true
      }
    } else if (step.role === 'tool') {
      if (!open.delete(step.tool_call_id)) return false
    } else if (step.role !== 'user') return false
  }
  const last = trace[trace.length - 1] as any
  return !open.size && written && last.role === 'assistant' && !callsOf(last).length
}

/**
 * The rendered input of a stored read_document result, or undefined. Stored results hold the
 * input alone as `{"request": …}`; anything else is not used to carry the document parts.
 */
export function storedRequest(content: unknown): string | undefined {
  if (typeof content !== 'string') return undefined
  try {
    const value = JSON.parse(content)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    const keys = Object.keys(value)
    return keys.length === 1 && keys[0] === 'request' && typeof value.request === 'string' ? value.request : undefined
  } catch {
    return undefined
  }
}

/**
 * Index of the first read_document result in a trace, or -1. A tool result answers a call of the
 * assistant step just before it, so a provider that reuses call ids across steps or turns (such as
 * `call_0` for every call) still maps each result to its own call.
 */
function readStepIndex(trace: readonly Wire[]): number {
  let calls = new Map<unknown, unknown>()
  for (let i = 0; i < trace.length; i++) {
    const step = trace[i] as any
    if (step?.role === 'assistant') {
      calls = new Map(callsOf(step).map((c) => [c?.id, c?.function?.name]))
    } else if (step?.role === 'tool' && calls.get(step.tool_call_id) === 'read_document') return i
  }
  return -1
}

/** `readStepIndex` when `storedRequest` accepts the content of that result, else -1. */
export function readResultIndex(trace: readonly Wire[]): number {
  const at = readStepIndex(trace)
  return at >= 0 && storedRequest(trace[at].content) !== undefined ? at : -1
}

const writeReceipt = (text: string) => JSON.stringify({ saved: true, characters: text.length })

/** The text of a complete write_document call, or undefined when it has none. */
const textOf = (call: any): string | undefined => {
  if (!isWrite(call)) return undefined
  try {
    const { text } = JSON.parse(call.function.arguments)
    return typeof text === 'string' && text.trim() ? text : undefined
  } catch {
    return undefined
  }
}

const BLANK_LINES = /^(?:[^\S\n]*\n)+/
/** The text of a reply after one more write, which starts a new paragraph. The first write is kept as it is. */
const append = (text: string, part: string) => (text && part.trim() ? `${text.trimEnd()}\n\n${part.replace(BLANK_LINES, '')}` : text || part)
/** What `text` has after `written` when it ends there or goes on with a new paragraph, else undefined. */
const textAfter = (text: string, written: string): string | undefined => {
  const head = written.trimEnd()
  if (!text.startsWith(head)) return undefined
  const rest = text.slice(head.length)
  return !rest.trim() ? '' : BLANK_LINES.test(rest) ? rest.replace(BLANK_LINES, '') : undefined
}

/**
 * A complete trace that says `text` was written, made from the trace of a reply that may have
 * broken off or been edited: its steps up to the read_document result, the confirmed writes that
 * `text` still starts with, one write for the rest of `text`, and the plain reply `closing`. The
 * steps it keeps are repeated as they were sent, and the same input always gives the same steps, so
 * later requests share their start with earlier ones. Undefined when the trace has no read_document
 * result.
 */
export function writtenTrace(trace: unknown, text: string, closing: string): Wire[] | undefined {
  if (!Array.isArray(trace)) return undefined
  const at = readStepIndex(trace)
  if (at < 0) return undefined
  let end = at + 1
  let writes = 0
  let written = ''
  let rest = text
  for (;;) {
    const calls = trace[end]?.role === 'assistant' ? callsOf(trace[end]) : []
    const parts = calls.map((c) => textOf(c) ?? '')
    const ids = new Set(calls.map((c) => c?.id).filter((id) => id && typeof id === 'string'))
    const answered = (c: any, i: number) => {
      const step = trace[end + 1 + i]
      return step?.role === 'tool' && step.tool_call_id === c.id && step.content === writeReceipt(parts[i])
    }
    const confirmed = calls.length > 0 && ids.size === calls.length && calls.every((c, i) => parts[i] && answered(c, i))
    const next = confirmed ? parts.reduce(append, written) : ''
    const after = confirmed ? textAfter(text, next) : undefined
    if (after === undefined) break
    written = next
    rest = after
    writes += calls.length
    end += 1 + calls.length
  }
  const out: Wire[] = trace.slice(0, end)
  if (rest.trim()) {
    const begun = callsOf(trace[end]).find(isWrite)?.id
    const callId = typeof begun === 'string' && begun ? begun : `${trace[at].tool_call_id}_write${writes ? writes + 1 : ''}`
    out.push(
      { role: 'assistant', content: null, tool_calls: [{ id: callId, type: 'function', function: { name: 'write_document', arguments: JSON.stringify({ text: rest }) } }] },
      { role: 'tool', tool_call_id: callId, content: writeReceipt(rest) },
    )
  }
  out.push({ role: 'assistant', content: closing })
  return traceComplete(out) ? out : undefined
}

/** The plain reply that ends a Gemini turn. */
const closingOf = (p?: Preset) => p?.expected?.trim() || 'OK'

/**
 * A read_document result: the preset's document prefix, the topic's effective prompt and the
 * input with the preset template applied, in this order. Blank parts are left out; the first two
 * are sent as written, without template substitution.
 */
export const readResult = (request: string, prefix = '', setting = '') =>
  JSON.stringify({ ...(prefix ? { document_prefix: prefix } : {}), ...(setting ? { assistant_setting: setting } : {}), request })

/**
 * The stored library, or an empty one when none has been stored yet (`get` returns null). A
 * library that cannot be read or parsed stops the start: an engine started empty would overwrite
 * it on its first save. The library is only ever written as JSON, so a stored empty or blank
 * string is invalid too. The thrown message never contains the stored text or the underlying error.
 */
async function loadLibrary(platform: Platform): Promise<Library> {
  let raw: string | null
  try {
    raw = await platform.get(LIBRARY_KEY)
  } catch {
    throw new Error(LIBRARY_UNREADABLE)
  }
  if (raw === null) return normalize({})
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(LIBRARY_INVALID)
  }
  if (!isLibraryShape(parsed)) throw new Error(LIBRARY_INVALID)
  return normalize(parsed)
}

export async function createEngine(platform: Platform): Promise<Engine> {
  let lib: Library = await loadLibrary(platform)
  let ui: { assistantId?: string; topicId?: string } = {}
  try {
    ui = JSON.parse((await platform.get(UI_KEY)) ?? '{}') ?? {}
  } catch {
    ui = {}
  }

  // Logical clock: every local change is stamped later than any row this device has seen,
  // including rows merged from other devices, so a local edit never loses to an older one.
  let clock = 0
  const now = () => (clock = Math.max(Date.now(), clock + 1))
  const advanceClock = () => {
    for (const key of KEYS) for (const row of lib[key]) if (Number.isFinite(row.updated)) clock = Math.max(clock, row.updated)
  }
  const id = () => (typeof globalThis.crypto?.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`)
  advanceClock()

  if (!lib.providers.length) lib.providers.push(defaultProvider())
  if (!lib.presets.length) lib.presets.push(defaultPreset())
  if (!lib.assistants.length) lib.assistants.push(defaultAssistant())
  // A reply still pending at load time was interrupted by closing the app, some time after its last save.
  lib.messages = lib.messages.map((m) => (m.status === 'pending' ? { ...m, status: 'error', error: '应用关闭时回复未完成', ...(isMessageTime(m.updated) ? { finishedAt: m.updated } : {}), updated: now() } : m))

  let assistantId = ''
  let topicId = ''
  let busy = false
  // The reply being generated and the wall-clock time it started; set and cleared together with busy.
  let generation: Snapshot['generation']
  // Topic of the running generation, and the reply whose final state is being written to disk.
  let activeTopicId = ''
  let finalizing = ''
  let error: string | undefined
  let errorSeq = 0
  const setError = (text: string) => {
    error = text
    errorSeq++
  }
  let controller: AbortController | null = null
  // Counts successful API Key writes and removals on this device; never stored or synced.
  let keyRevision = 0
  let imageRevision = 0
  let snapshot: Snapshot
  const listeners = new Set<() => void>()

  const live = <T extends { deleted?: boolean }>(rows: T[]) => rows.filter((r) => !r.deleted)
  const find = <K extends (typeof KEYS)[number]>(key: K, rowId: string) => (lib[key] as Library[K]).find((r) => r.id === rowId && !r.deleted) as Library[K][number] | undefined
  const upsert = <K extends (typeof KEYS)[number]>(key: K, row: Library[K][number]) => {
    const rows = lib[key] as Library[K][number][]
    const at = rows.findIndex((r) => r.id === row.id)
    ;(lib as any)[key] = at >= 0 ? rows.map((r, i) => (i === at ? row : r)) : [...rows, row]
  }
  /**
   * The row stored for a settings save. A tombstone records in `base` the `updated` of the live row
   * this device deleted; deleting a tombstone again keeps its base. Live rows carry no base, and a
   * base passed in by the caller is ignored.
   */
  const settingsRow = <K extends 'providers' | 'assistants' | 'presets'>(key: K, value: Library[K][number]): Library[K][number] => {
    const stored = (lib[key] as Row[]).find((r) => r.id === value.id)
    const { base: _ignored, ...row } = value
    const next = { ...row, updated: now() } as Library[K][number]
    if (!value.deleted || !stored) return next
    const base = stored.deleted ? stored.base : stored.updated
    return base === undefined ? next : { ...next, base }
  }
  const patchMessage = (messageId: string, patch: Partial<Message>) => {
    const m = lib.messages.find((r) => r.id === messageId)
    if (m) upsert('messages', { ...m, ...patch, updated: now() })
  }

  const emit = () => {
    // A finished reply is shown as done only after its final state is stored.
    const messages = finalizing ? lib.messages.map((m) => (m.id === finalizing ? { ...m, status: 'pending' as const } : m)) : lib.messages
    snapshot = { ...lib, messages, assistantId, topicId, busy, keyRevision, imageRevision, ...(generation ? { generation } : {}), ...(error ? { error, errorSeq } : {}) }
    for (const fn of [...listeners]) fn()
  }

  const setStage = (stage?: GenerationStage) => {
    if (!generation || generation.stage === stage) return
    const { stage: _before, ...rest } = generation
    generation = stage ? { ...rest, stage } : rest
    emit()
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
        setError('保存失败')
        emit()
      },
    )
  }
  const fail = (text: string) => {
    setError(text)
    emit()
  }
  /** Stores the library as it is now and tells whether that worked. */
  const stored = () => persist().then(() => true, () => false)
  /**
   * Marks a complete reply as done and stores it; views show it as pending until the write has
   * finished. Its text is complete now unless `patch` has an earlier `finishedAt`. Resolves to
   * false, with the reply marked as failed, when it could not be stored.
   */
  const settle = async (messageId: string, patch: Partial<Message>) => {
    patchMessage(messageId, { finishedAt: Date.now(), ...patch, status: 'done' })
    finalizing = messageId
    const ok = await stored()
    finalizing = ''
    if (!ok) patchMessage(messageId, { status: 'error', error: '回复保存失败，请重试' })
    return ok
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
  snapshot = { ...lib, assistantId, topicId, busy, keyRevision, imageRevision }

  // Images that only deleted messages use, or that were added but never sent, are removed here, where no draft can hold one.
  try {
    const used = new Set(live(lib.messages).flatMap((m) => m.images ?? []))
    await Promise.all([...(await platform.images.list()).keys()].filter((image) => !used.has(image)).map((image) => platform.images.remove(image)))
  } catch {
    // Left for the next start.
  }

  /** A live message of the topic, or undefined. */
  const messageIn = (tid: string, messageId: string | null | undefined) => {
    if (!messageId) return undefined
    const m = find('messages', messageId)
    return m && m.topicId === tid ? m : undefined
  }
  /**
   * The live messages of one topic by id, and their live children by parent id in library order.
   * As in `messageIn`, only the first live row of an id counts, so a row with a repeated id in
   * another topic hides it here too. Built with one pass over the library for the selection work of
   * a single operation and never kept, so it cannot go stale; a row added during the operation is
   * added with `indexAdd`.
   */
  type TopicIndex = { byId: Map<string, Message>; kids: Map<string, Message[]> }
  const indexAdd = (ix: TopicIndex, m: Message) => {
    ix.byId.set(m.id, m)
    if (m.parentId === null) return
    const list = ix.kids.get(m.parentId)
    if (list) list.push(m)
    else ix.kids.set(m.parentId, [m])
  }
  const indexTopic = (tid: string): TopicIndex => {
    const rows = lib.messages
    const first = new Map<string, { m: Message; at: number }>()
    for (let at = 0; at < rows.length; at++) {
      const m = rows[at]
      if (!m.deleted && m.topicId === tid && !first.has(m.id)) first.set(m.id, { m, at })
    }
    // A live row of another topic before the topic's row with the same id hides it.
    for (let at = 0; at < rows.length; at++) {
      const m = rows[at]
      if (m.deleted || m.topicId === tid) continue
      const own = first.get(m.id)
      if (own && at < own.at) first.delete(m.id)
    }
    const ix: TopicIndex = { byId: new Map(), kids: new Map() }
    for (const { m } of first.values()) indexAdd(ix, m)
    return ix
  }
  const childrenOf = (ix: TopicIndex, parentId: string): readonly Message[] => ix.kids.get(parentId) ?? []
  /** The most recently updated message; on a tie the first in library order. */
  const newestOf = (rows: readonly Message[]) => rows.reduce<Message | undefined>((best, m) => (!best || m.updated > best.updated ? m : best), undefined)
  /**
   * Live messages of the topic from the root to `leafId`, inclusive. The walk stops at a deleted,
   * missing or other-topic parent and at a repeated message, so request context never contains
   * deleted or foreign history and a corrupt chain cannot loop.
   */
  const pathTo = (ix: TopicIndex, leafId: string | null): Message[] => {
    const out: Message[] = []
    const seen = new Set<string>()
    let cur = leafId ? ix.byId.get(leafId) : undefined
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id)
      out.push(cur)
      cur = cur.parentId ? ix.byId.get(cur.parentId) : undefined
    }
    return out.reverse()
  }
  /** The child recorded in `branchChoices` for `parentId` when it is still one of `kids`. */
  const recordedChild = (t: Topic, parentId: string, kids: readonly Message[]) => {
    const choices = t.branchChoices
    const childId = choices && Object.prototype.hasOwnProperty.call(choices, parentId) ? choices[parentId] : undefined
    return typeof childId === 'string' ? kids.find((k) => k.id === childId) : undefined
  }
  /**
   * Follows the selection down to a leaf: below each message, the child recorded in the topic's
   * `branchChoices`, else the most recently updated live child.
   */
  const deepest = (t: Topic, ix: TopicIndex, messageId: string): string => {
    let cur = messageId
    const seen = new Set<string>()
    for (;;) {
      seen.add(cur)
      const kids = childrenOf(ix, cur).filter((m) => !seen.has(m.id))
      const next = recordedChild(t, cur, kids) ?? newestOf(kids)
      if (!next) return cur
      cur = next.id
    }
  }
  /** Of `kids` below `parentId`: the recorded one, else finished ones first, then the most recently updated. */
  const bestChild = (t: Topic, parentId: string | null, kids: readonly Message[]) => {
    const sorted = [...kids].sort((a, b) => Number(b.status === 'done') - Number(a.status === 'done') || b.updated - a.updated)
    return (parentId !== null && recordedChild(t, parentId, sorted)) || sorted[0]
  }
  /**
   * The selection after a branch below `parentId` became unusable: the latest continuation of the
   * best remaining child (the recorded one, else finished replies first, then the most recently
   * updated), else the parent itself. Below null, the children are the topic's roots, including live
   * messages whose parent is deleted, missing or in another topic, as the views show them.
   */
  const fallbackLeaf = (t: Topic, ix: TopicIndex, parentId: string | null): string | null => {
    const kids = parentId === null ? [...ix.byId.values()].filter((m) => !m.parentId || !ix.byId.has(m.parentId)) : childrenOf(ix, parentId)
    const best = bestChild(t, parentId, kids)
    return best ? deepest(t, ix, best.id) : parentId
  }
  /** The child that continues the selection below `parentId`: the one on the selected path, else as in `deepest`. */
  const continuation = (t: Topic, ix: TopicIndex, parentId: string): string | undefined => {
    const onPath = pathTo(ix, t.leafId).find((m) => m.parentId === parentId)
    if (onPath) return onPath.id
    const kids = childrenOf(ix, parentId)
    return (recordedChild(t, parentId, kids) ?? newestOf(kids))?.id
  }
  /**
   * The topic with `leafId` selected and `branchChoices` updated: each message on the new path whose
   * parent has more than one live child is recorded as that parent's choice, and `pin` (a parent and
   * child) is recorded when it is such a pair. Other entries are kept while their child is still a
   * live child of a live parent with more than one live child, so a branch left now is continued the
   * same way when it is selected again; entries that no longer apply are dropped. `updated` is not
   * changed.
   */
  const select = (t: Topic, ix: TopicIndex, leafId: string | null, pin?: [string, string]): Topic => {
    const fork = (parentId: string, childId: string) => {
      if (!ix.byId.has(parentId)) return false
      const kids = childrenOf(ix, parentId)
      return kids.length > 1 && kids.some((k) => k.id === childId)
    }
    const next: Record<string, string> = {}
    for (const [parentId, childId] of Object.entries(t.branchChoices ?? {})) if (fork(parentId, childId)) next[parentId] = childId
    if (pin && fork(pin[0], pin[1])) next[pin[0]] = pin[1]
    for (const m of pathTo(ix, leafId)) if (m.parentId && fork(m.parentId, m.id)) next[m.parentId] = m.id
    const { branchChoices: _old, ...rest } = t
    return Object.keys(next).length ? { ...rest, leafId, branchChoices: next } : { ...rest, leafId }
  }
  const sameSelection = (a: Topic, b: Topic) => {
    const x = Object.entries(a.branchChoices ?? {})
    const y = b.branchChoices ?? {}
    return a.leafId === b.leafId && x.length === Object.keys(y).length && x.every(([k, v]) => Object.prototype.hasOwnProperty.call(y, k) && y[k] === v)
  }
  /**
   * The selection for a topic whose selected question has live replies, or undefined. A merge can
   * leave it there: one device deletes the only reply and selects the question, another adds a reply
   * to it, and the newer topic row wins. A question stays selected only while it has no reply, so
   * the selection moves to the best reply as in `bestChild` and its continuation. A question with a
   * reply still being generated is left alone.
   */
  const answeredLeaf = (t: Topic): { ix: TopicIndex; leafId: string } | undefined => {
    const ix = indexTopic(t.id)
    const leaf = t.leafId ? ix.byId.get(t.leafId) : undefined
    if (leaf?.role !== 'user') return undefined
    const kids = childrenOf(ix, leaf.id)
    if (kids.some((m) => m.status === 'pending' || m.id === finalizing)) return undefined
    const best = bestChild(t, leaf.id, kids.filter((m) => m.role === 'assistant'))
    return best ? { ix, leafId: deepest(t, ix, best.id) } : undefined
  }
  /**
   * Points the selection of each live topic at a live message of the topic again. A merge can leave
   * it on a message another device deleted or moved, or empty while the topic has messages. The
   * selection moves to the nearest live ancestor in the topic, found through the stored rows
   * including tombstones, and then as in `fallbackLeaf`. A selected question with live replies is
   * handled as in `answeredLeaf`. Returns whether a topic changed.
   */
  const repairLeaves = (): boolean => {
    const rows = new Map(lib.messages.map((m) => [m.id, m]))
    // Only a question that some live message names as its parent is indexed for `answeredLeaf`.
    const parents = new Set(live(lib.messages).map((m) => m.parentId))
    let changed = false
    for (const t of live(lib.topics)) {
      const leaf = t.leafId === null ? undefined : messageIn(t.id, t.leafId)
      if (leaf) {
        if (leaf.role !== 'user' || !parents.has(leaf.id)) continue
        const answered = answeredLeaf(t)
        if (!answered || answered.leafId === t.leafId) continue
        upsert('topics', { ...select(t, answered.ix, answered.leafId), updated: now() })
        changed = true
        continue
      }
      if (t.leafId === null && !hasMessages(t.id)) continue
      let anchor: string | null = null
      const seen = new Set<string>()
      let cur = t.leafId ? rows.get(t.leafId) : undefined
      while (cur && cur.topicId === t.id && cur.parentId && !seen.has(cur.id)) {
        seen.add(cur.id)
        const parent = rows.get(cur.parentId)
        if (parent && !parent.deleted && parent.topicId === t.id) {
          anchor = parent.id
          break
        }
        cur = parent
      }
      const ix = indexTopic(t.id)
      const leafId = fallbackLeaf(t, ix, anchor)
      if (leafId === t.leafId) continue
      upsert('topics', { ...select(t, ix, leafId), updated: now() })
      changed = true
    }
    return changed
  }
  repairLeaves()

  /**
   * The preset of a Gemini-mode assistant, or undefined when it is missing or deleted: another
   * preset's template is never used in its place. The built-in id falls back to the built-in
   * content only while the library has no row for it at all, deleted or not.
   */
  const presetFor = (a: Assistant): Preset | undefined => {
    const row = find('presets', a.presetId)
    if (row) return row
    if (a.presetId === DEFAULT_PRESET_ID && !lib.presets.some((p) => p.id === DEFAULT_PRESET_ID)) return defaultPreset()
    return undefined
  }

  /**
   * Request context for the given path. A turn counts when its reply is done, or broke off or was
   * stopped after some text; other turns are skipped. In Gemini mode a complete trace of a Gemini
   * reply is replayed as it is, whatever the status of the reply, and any other as `writtenTrace`
   * makes it from the text and `closing`; a reply without such a trace is sent as plain text. The
   * images of each question are sent with it. With `parts`, the first replayed trace that has a
   * stored read_document result carries them in that result, and `injected` is true. The stored
   * traces are not changed. `images` lists the images the context needs.
   */
  const contextFor = (history: Message[], mode: Mode, closing: string, parts?: DocumentParts): { wire: Wire[]; injected: boolean; images: string[] } => {
    const out: Wire[] = []
    const images: string[] = []
    let injected = false
    for (const [m, reply] of carriedTurns(history)) {
      images.push(...(m.images ?? []))
      const stored = mode !== 'gemini' || reply.mode !== 'gemini' ? undefined : traceComplete(reply.trace) ? (reply.trace as Wire[]) : writtenTrace(reply.trace, reply.text, closing)
      if (!stored) {
        out.push({ role: 'user', content: withImages(m.text, m.images) }, { role: 'assistant', content: reply.text })
        continue
      }
      const trace = traceWithImages(stored, m.images)
      const at = parts && !injected ? readResultIndex(trace) : -1
      if (at < 0) {
        out.push(...trace)
        continue
      }
      injected = true
      out.push(...trace.map((s, j) => (j === at ? { ...s, content: readResult(storedRequest(s.content)!, parts!.prefix, parts!.setting) } : s)))
    }
    return { wire: out, injected, images }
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

  // API Keys. A key is stored with the origin it was entered for (`origin:<id>`) and is only sent
  // to that origin. All key reads and writes run under withKeyAccess, so a removal queued by an
  // address change and a key entered right after it are applied in call order.
  const keyChanged = () => {
    keyRevision++
    emit()
  }
  /** Removes the origin binding first, so a key left behind by a failed step is never sent. */
  const unbind = async (providerId: string) => {
    let failed = false
    try {
      await platform.set(originKey(providerId), '')
    } catch {
      failed = true
    }
    try {
      await platform.setSecret(secretKey(providerId), null)
    } catch {
      failed = true
    }
    if (failed) throw new Error('API Key 清除失败')
  }

  /** Reads the key and the request root from the provider as it is when the key is read. */
  const credentials = (providerId: string) =>
    withKeyAccess(platform, async () => {
      const provider = find('providers', providerId)
      if (!provider) throw new SafeError('助手没有可用的模型服务')
      const root = apiRoot(provider.baseUrl)
      const key = await platform.getSecret(secretKey(providerId))
      if (!key) throw new SafeError('请先填写 API Key')
      if ((await platform.get(originKey(providerId))) !== originOf(provider.baseUrl)) throw new SafeError('服务地址已变更，请重新填写 API Key')
      return { key, root, baseUrl: provider.baseUrl }
    })

  /**
   * `usageOption`: the body carries `stream_options`; a 400 or 422 response that names it throws
   * `UsageOptionRejected` instead of the HTTP error.
   */
  const request = async (providerId: string, path: string, { method, body }: { method: string; body?: string | BodyPart[] }, signal?: AbortSignal, usageOption = false): Promise<{ res: Response; baseUrl: string }> => {
    const { key, root, baseUrl } = await credentials(providerId)
    // Stopping while the key was being read must not start the request.
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError')
    const headers: Record<string, string> = { ...(body ? { 'Content-Type': 'application/json' } : {}), Accept: path.endsWith('completions') ? 'text/event-stream, application/json' : 'application/json', Authorization: `Bearer ${key}` }
    const images = Array.isArray(body)
    let res: Response
    try {
      res = await (images ? platform.images.send(root + path, { method, headers, body, signal }) : platform.fetch(root + path, { method, body, redirect: 'error', signal, headers }))
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') throw e
      throw new ConnectionError('无法连接服务，请检查网络后重试')
    }
    if (!res.ok) {
      const status = res.status
      if (usageOption && (status === 400 || status === 422) && (await rejectsUsageOption(res, signal))) throw new UsageOptionRejected(httpError(status, images).message)
      // A request stopped while its error was read ends as cancelled and is never sent again.
      if (signal?.aborted) throw new DOMException('aborted', 'AbortError')
      res.body?.cancel().catch(() => undefined)
      throw httpError(status, images)
    }
    return { res, baseUrl }
  }

  // Services that rejected `stream_options`, by provider, address and model; kept until restart.
  // Their requests leave the field out and report no cache use.
  const noUsageOption = new Set<string>()

  /** Resolves after `ms`; a stop ends the wait as an AbortError. */
  const pause = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      const stop = () => {
        clearTimeout(timer)
        reject(new DOMException('aborted', 'AbortError'))
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', stop)
        resolve()
      }, ms)
      if (signal.aborted) stop()
      else signal.addEventListener('abort', stop, { once: true })
    })

  /**
   * Sends one request of a turn and reads its response. When the connection fails before the
   * response added to the text of the reply, the request is sent once more.
   */
  const complete = async (turn: Turn, messages: Wire[], tools: boolean, signal: AbortSignal, onDelta: (r: Reply) => void = () => undefined): Promise<Reply> => {
    const a = turn.assistant
    if (!find('providers', turn.providerId)) throw new SafeError('模型服务不存在，请重新选择模型')
    if (!turn.model.trim()) throw new SafeError('请先选择模型')
    const body: Wire = { model: turn.model, messages, stream: true }
    if (turn.reasoningEffort) body.reasoning_effort = turn.reasoningEffort
    if (typeof a.temperature === 'number') body.temperature = a.temperature
    if (typeof a.maxTokens === 'number') body.max_tokens = a.maxTokens
    if (tools && turn.preset) body.tools = geminiTools(turn.preset)
    const service = `${turn.providerId}\0${find('providers', turn.providerId)!.baseUrl}\0${turn.model}`
    const shown = turn.text
    // What the turn waits for until this request thinks or adds text, as set by the step before it.
    const waiting = generation?.stage
    const post = (usageOption: boolean) => {
      const json = JSON.stringify(usageOption ? { ...body, stream_options: { include_usage: true } } : body)
      const parts = bodyParts(json)
      return request(turn.providerId, '/chat/completions', { method: 'POST', body: parts.length > 1 ? parts : json }, signal, usageOption)
    }
    const attempt = async (): Promise<Reply> => {
      const reply: Reply = { content: '', toolCalls: [], finished: false }
      let res: Response
      try {
        ;({ res } = await post(!noUsageOption.has(service)))
      } catch (e) {
        // Sent once more without the field only when the service rejected it by name before
        // generating anything; any other failure is reported as it is.
        if (!(e instanceof UsageOptionRejected)) throw e
        noUsageOption.add(service)
        ;({ res } = await post(false))
      }
      setStage(waiting)
      turn.partial = reply
      await readReply(res, reply, () => {
        onDelta(reply)
        if (turn.text !== shown) setStage()
        else setStage(reply.thinking ? 'thinking' : waiting)
      })
      turn.partial = undefined
      turn.usage = turn.usage && reply.usage ? { promptTokens: turn.usage.promptTokens + reply.usage.promptTokens, cachedTokens: turn.usage.cachedTokens + reply.usage.cachedTokens } : null
      return reply
    }
    try {
      return await attempt()
    } catch (e) {
      if (!(e instanceof ConnectionError) || turn.text !== shown) throw e
      turn.partial = undefined
      setStage('reconnecting')
      await pause(RECONNECT_MS, signal)
      return attempt()
    }
  }

  // Both modes save partial text at the same cadence for recovery after interruption.
  const streamText = (turn: Turn) => {
    let savedAt = Date.now()
    return (text: string) => {
      // Blank text before the first word shows nothing, so the reply still counts as waiting.
      if (text === turn.text || (!turn.text && !text.trim())) return
      turn.text = text
      patchMessage(turn.messageId, { text })
      emit()
      if (Date.now() - savedAt >= STREAM_SAVE_MS) {
        savedAt = Date.now()
        save()
      }
    }
  }

  /** The turn's `cacheUsage` as a patch; sums past the safe integers are left out. */
  const usageOf = (turn: Turn): Partial<Message> => (isCacheUsage(turn.usage) ? { cacheUsage: { ...turn.usage } } : {})

  /** Runs a chat turn and stores the reply. Resolves to false when the reply could not be stored. */
  const runChat = async (turn: Turn, signal: AbortSignal): Promise<boolean> => {
    const sys = turn.assistant.system
    const messages: Wire[] = [...(sys ? [{ role: 'system', content: sys }] : []), ...turn.context, { role: 'user', content: withImages(turn.input, turn.images) }]
    const publish = streamText(turn)
    const reply = await complete(turn, messages, false, signal, (r) => publish(r.content))
    publish(reply.content)
    return settle(turn.messageId, usageOf(turn))
  }

  const assistantWire = (r: Reply): Wire => ({ role: 'assistant', content: r.content || null, ...(r.toolCalls.length ? { tool_calls: r.toolCalls } : {}) })

  /**
   * Runs a Gemini turn: read_document, then any number of write_document calls that each add
   * paragraphs to the text, then a plain closing reply. The text is shown and stored with its trace
   * after each write. Only the model knows when the text is complete, so the reply is done once the
   * closing reply has the text the preset asks for. When the turn ends any other way, the reply is an
   * error that keeps the text written so far. Resolves as `runChat` does.
   */
  const runGemini = async (turn: Turn, signal: AbortSignal): Promise<boolean> => {
    const p = turn.preset
    if (!p) throw new SafeError(MISSING_PRESET)
    const trace: Wire[] = [{ role: 'user', content: p.instruction }]
    const keep = () => patchMessage(turn.messageId, { trace: trace.map((t) => ({ ...t })) })
    const base: Wire[] = [{ role: 'system', content: p.system }, ...turn.context]
    // The trace stores the rendered input alone. When no earlier turn carries the document parts
    // (see generate), only the requests of this turn add them to its read_document result. The
    // read_document result step of this turn is matched by identity: a provider may reuse the
    // read call's id for the write call, and the write receipt must stay as stored.
    let readStep: Wire | undefined
    let readSent = ''
    const sent = () => traceWithImages(readStep ? trace.map((s) => (s === readStep ? { ...s, content: readSent } : s)) : trace, turn.images)
    const ask = async (onDelta?: (r: Reply) => void) => {
      try {
        return await complete(turn, [...base, ...sent()], true, signal, onDelta)
      } catch (e) {
        // A plain reply that broke off is left out, or it would pass for the end of the turn.
        if (turn.partial?.toolCalls.length) trace.push(assistantWire(turn.partial))
        keep()
        throw e
      }
    }
    const reject = (text: string, r: Reply): never => {
      trace.push(assistantWire(r))
      keep()
      throw new SafeError(r.cut ? CUT_SHORT[r.cut] : text)
    }

    // Step 1: the model must call read_document alone.
    let r = await ask()
    if (!r.toolCalls.length) reject(r.content.trim() ? '模型没有读取文档，直接回复了内容' : '模型没有读取文档', r)
    if (r.toolCalls.length !== 1 || r.toolCalls[0].function.name !== 'read_document') reject('模型没有先单独调用 read_document', r)
    const read = r.toolCalls[0]
    const doc = p.template.split('{{input}}').join(turn.input)
    const readTool: Wire = { role: 'tool', tool_call_id: read.id, content: readResult(doc) }
    trace.push(assistantWire(r), readTool)
    if (turn.inject) {
      readStep = readTool
      readSent = readResult(doc, turn.inject.prefix, turn.inject.setting)
    }
    keep()
    setStage('read')

    // Step 2: every write adds to the text. Previews only show it; a complete, valid call is still
    // required before it is confirmed.
    const publish = streamText(turn)
    let body = ''
    let finishedAt = 0
    let writes = 0
    for (;;) {
      let response: Reply | undefined
      let previews: ((args: string) => string)[] = []
      r = await ask((next) => {
        // A request that was sent again starts its arguments over.
        if (response !== next) {
          response = next
          previews = []
        }
        if (next.toolCalls.every(isWrite)) publish(next.toolCalls.map((c, i) => (previews[i] ??= documentPreview())(c.function.arguments)).reduce(append, body))
      })
      if (writes && !r.toolCalls.length) {
        // Not added to the trace, where a plain reply would pass for the end of the turn.
        if (r.cut) throw new SafeError(CUT_SHORT[r.cut])
        break
      }
      if (!r.toolCalls.length) reject(r.content.trim() ? '模型没有写入正文，直接回复了内容' : '模型没有写入正文', r)
      if (!r.toolCalls.every(isWrite)) reject('模型调用工具的顺序不对', r)
      const parts = r.toolCalls.map((c) => textOf(c) ?? '')
      if (parts.includes('')) reject('write_document 的 text 参数缺失或为空', r)
      trace.push(assistantWire(r))
      body = parts.reduce(append, body)
      finishedAt = Date.now()
      writes += parts.length
      publish(body)
      setStage('more')
      const receipts = r.toolCalls.map((c, i): Wire => ({ role: 'tool', tool_call_id: c.id, content: writeReceipt(parts[i]) }))
      patchMessage(turn.messageId, { trace: [...trace, ...receipts] })
      if (!(await stored())) {
        trace.push(...receipts.map((s) => ({ ...s, content: JSON.stringify({ saved: false }) })))
        keep()
        throw new SafeError('正文保存失败')
      }
      trace.push(...receipts)
      if (writes >= MAX_WRITES) throw new SafeError(`已写 ${writes} 段仍未写完，停止继续写入`)
    }

    const closing = closingOf(p)
    if (!r.content.includes(closing)) throw new SafeError('模型没有确认写完，正文可能不完整')
    // The closing reply is kept as the model wrote it when it matches, so the next request repeats it exactly.
    trace.push(r.content.trim() === closing ? assistantWire(r) : { role: 'assistant', content: closing })
    return settle(turn.messageId, { trace, finishedAt, ...usageOf(turn) })
  }

  /**
   * Why a model choice cannot be used, or undefined when it can. A choice that names no live
   * provider is never replaced by another provider, so no request goes anywhere the user did not choose.
   */
  const choiceProblem = (choice: unknown, source: ChoiceSource): string | undefined => {
    if (!isModelChoice(choice)) return '话题的模型设置无效，请重新选择模型'
    if (!find('providers', choice.providerId)) return source === 'default' ? '助手没有可用的模型服务' : '所选模型的服务不存在，请重新选择模型'
    if (!choice.model.trim()) return source === 'default' ? '请先为助手选择模型' : '请重新选择模型'
    return undefined
  }
  /** A choice passed in by the caller with the model trimmed, or the message rejecting it. */
  const cleanChoice = (choice: unknown): ModelChoice | string => {
    if (!isModelChoice(choice)) return '模型选择无效'
    if (!find('providers', choice.providerId)) return '模型服务不存在'
    const model = choice.model.trim()
    if (!model) return '请选择模型'
    return { providerId: choice.providerId, model }
  }

  /**
   * Creates the pending assistant reply under `userMessage` and runs one turn. The model is
   * `choice` when given (a retry), else the topic's override, else the assistant's default; the
   * reply records the provider and model it is sent to. The engine stays busy until the last request
   * of the turn has ended and the reply is stored; a reply that cannot be stored is marked as an
   * error instead of done.
   * `index` is the caller's index of the topic when the library has not changed since it was built.
   */
  const generate = async (topic: Topic, userMessage: Message, choice?: ModelChoice, keepSelection = false, index?: TopicIndex) => {
    const assistant = find('assistants', topic.assistantId)
    if (!assistant) return fail('助手不存在')
    const mode: Mode = assistant.mode
    const preset = mode === 'gemini' ? presetFor(assistant) : undefined
    const t = find('topics', topic.id) ?? topic
    const source: ChoiceSource = choice ? 'retry' : t.modelOverride !== undefined ? 'topic' : 'default'
    const picked: unknown = choice ?? (t.modelOverride !== undefined ? t.modelOverride : { providerId: assistant.providerId, model: assistant.model })
    const target = isModelChoice(picked) ? { providerId: picked.providerId, model: picked.model } : undefined
    const provider = target && find('providers', target.providerId)
    const effort = target && provider ? resolveReasoning(assistant, t, provider, target).effort : undefined
    // A comparison keeps the reply that continued the question before this one was added as the
    // question's recorded choice, so switching branches later does not move to the new reply.
    const ix = index ?? indexTopic(t.id)
    const before = keepSelection ? continuation(t, ix, userMessage.id) : undefined
    const reply: Message = {
      id: id(),
      sentAt: Date.now(),
      updated: now(),
      topicId: topic.id,
      parentId: userMessage.id,
      role: 'assistant',
      text: '',
      status: 'pending',
      mode,
      ...(target ? { model: target.model, providerId: target.providerId } : {}),
      ...(effort ? { reasoningEffort: effort } : {}),
    }
    const problem = mode === 'gemini' && !preset ? MISSING_PRESET : choiceProblem(picked, source)
    // No request is sent on a problem; the reply records why, and retry works once the cause is fixed.
    const row: Message = problem || !target ? { ...reply, status: 'error', error: problem ?? '请重新选择模型', finishedAt: reply.sentAt } : reply
    upsert('messages', row)
    indexAdd(ix, row)
    // A comparison must not detach the conversation that already follows the original reply.
    const selected = keepSelection ? select(t, ix, t.leafId, before ? [userMessage.id, before] : undefined) : select(t, ix, reply.id)
    if (!sameSelection(selected, t)) upsert('topics', { ...selected, updated: now() })
    if (problem || !target) {
      emit()
      try {
        await persist()
      } catch {
        fail('保存失败')
      }
      return
    }
    // The current document prefix and assistant setting go into one read_document result in the
    // requests only: the first usable one on the path above this question, else this turn's own.
    // Each turn therefore sends the same earlier messages as the turn before it on the same path,
    // as long as the parts are unchanged, which lets a provider reuse its prompt cache; whether it
    // does depends on the provider. Saved and synced traces never contain the parts.
    const prefix = preset && typeof preset.documentPrefix === 'string' ? preset.documentPrefix.trim() : ''
    // 两种模式共用本轮的提示词。自定义空串表示不发助手设定。
    const setting = (t.systemOverride?.text ?? assistant.system).trim()
    const parts = mode === 'gemini' && (prefix || setting) ? { prefix, setting } : undefined
    const context = contextFor(pathTo(ix, userMessage.parentId), mode, closingOf(preset), parts)
    const turn: Turn = {
      messageId: reply.id,
      topicId: topic.id,
      assistant: { ...assistant, system: setting },
      providerId: target.providerId,
      model: target.model,
      reasoningEffort: effort,
      ...(preset ? { preset: { ...preset } } : {}),
      context: context.wire,
      input: mode === 'gemini' && !userMessage.text.trim() ? IMAGE_REQUEST : userMessage.text,
      images: userMessage.images ?? [],
      ...(parts && !context.injected ? { inject: parts } : {}),
      usage: { promptTokens: 0, cachedTokens: 0 },
      text: '',
    }
    busy = true
    generation = { messageId: reply.id, startedAt: Date.now() }
    activeTopicId = topic.id
    error = undefined
    controller = new AbortController()
    const signal = controller.signal
    emit()
    try {
      await persist()
    } catch {
      patchMessage(reply.id, { status: 'error', error: '保存失败', finishedAt: Date.now() })
      busy = false
      generation = undefined
      activeTopicId = ''
      controller = null
      return fail('保存失败')
    }
    let ok: boolean
    try {
      const images = [...context.images, ...turn.images]
      if (images.length) {
        const have = await platform.images.list()
        if (!images.every((image) => have.has(image))) throw new SafeError(MISSING_IMAGE)
      }
      ok = await (mode === 'gemini' ? runGemini : runChat)(turn, signal)
    } catch (e) {
      const text = e instanceof ConnectionError && turn.text ? '连接中断，已保留收到的内容' : e instanceof SafeError ? e.message : '请求失败'
      patchMessage(reply.id, { finishedAt: Date.now(), ...(signal.aborted ? { status: 'cancelled' } : { status: 'error', error: text }) })
      ok = await stored()
    }
    if (!ok) setError('保存失败')
    busy = false
    generation = undefined
    activeTopicId = ''
    controller = null
    emit()
    // Stores the newest state once the disk accepts writes again; success clears the save error.
    if (!ok) save()
  }

  /**
   * The provider a model listing belongs to. It may have been deleted or given another address while
   * the request was running or the user was picking.
   */
  const listedProvider = (providerId: string, baseUrl: string) => {
    const current = find('providers', providerId)
    if (!current) throw new SafeError('模型服务不存在')
    if (current.baseUrl !== baseUrl) throw new SafeError('服务地址已变更，请重新获取模型列表')
    return current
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
      if (current && current.assistantId === assistantId && !current.systemOverride && !hasMessages(current.id)) return
      const topic = newTopicRow(id(), assistantId, now())
      upsert('topics', topic)
      topicId = topic.id
      emit()
      save()
    },
    chooseTopic(tid) {
      const t = find('topics', tid)
      if (!t) return fail('话题不存在')
      if (!find('assistants', t.assistantId)) return fail('助手不存在')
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
      if (busy && activeTopicId === tid) return fail('这个话题正在生成回复，请先停止')
      const stamp = now()
      upsert('topics', { ...t, deleted: true, base: t.updated, updated: stamp })
      lib.messages = lib.messages.map((m) => (m.topicId === tid && !m.deleted ? { ...m, deleted: true, base: m.updated, updated: stamp } : m))
      if (topicId === tid) topicId = openTopicFor(assistantId)
      emit()
      save()
    },
    deleteMessage(messageId, expectedIds) {
      const m = find('messages', messageId)
      const t = m && find('topics', m.topicId)
      if (!m || !t) return fail('消息不存在')
      if (busy && activeTopicId === t.id) return fail('这个话题正在生成回复，请先停止')
      // The caller confirmed a count; any change to the subtree since then needs a new confirmation.
      const ids = subtreeIds(lib.messages, m)
      if (ids.size !== expectedIds.size || [...ids].some((x) => !expectedIds.has(x))) return fail('对话已更新，请重新确认删除范围')
      const stamp = now()
      lib.messages = lib.messages.map((row) => (ids.has(row.id) ? { ...row, deleted: true, base: row.updated, updated: stamp } : row))
      // A selection inside the deleted subtree moves to a remaining sibling, else to the parent.
      const ix = indexTopic(t.id)
      const parent = m.parentId ? ix.byId.get(m.parentId) : undefined
      const leafId = t.leafId && !ids.has(t.leafId) ? t.leafId : fallbackLeaf(t, ix, parent?.id ?? null)
      upsert('topics', { ...select(t, ix, leafId), updated: stamp })
      emit()
      save()
    },
    chooseBranch(messageId) {
      const m = find('messages', messageId)
      if (!m) return
      const t = find('topics', m.topicId)
      if (!t) return
      if (busy && activeTopicId === t.id) return fail('正在生成回复，请稍候或先停止')
      const ix = indexTopic(t.id)
      upsert('topics', { ...select(t, ix, deepest(t, ix, m.id)), updated: now() })
      topicId = t.id
      assistantId = t.assistantId
      emit()
      save()
    },
    async addImage(file) {
      const { id, bytes } = await readImage(file)
      try {
        await platform.images.put(id, bytes)
      } catch {
        throw new Error('图片保存失败，请检查存储空间')
      }
      return id
    },
    imageUrl: (id) => platform.images.url(id),
    imagesArrived() {
      imageRevision++
      emit()
    },
    async send(input, images = []) {
      if ((!input.trim() && !images.length) || !guard()) return
      fixSelection()
      const topic = find('topics', topicId)!
      const assistant = find('assistants', topic.assistantId)
      const ix = indexTopic(topic.id)
      const leaf = topic.leafId ? ix.byId.get(topic.leafId) : undefined
      // An unanswered question gets another version beside it instead of a follow-up below it. The
      // path then shows what is sent, and the original stays selectable.
      const open = openQuestion(pathTo(ix, topic.leafId))
      const replace = open && (open !== leaf || !childrenOf(ix, open.id).length)
      const parentId = (replace ? ix.byId.get(open.parentId ?? '') : leaf)?.id ?? null
      const user: Message = { id: id(), sentAt: Date.now(), updated: now(), topicId: topic.id, parentId, role: 'user', text: input, status: 'done', mode: assistant?.mode ?? 'chat', ...(images.length ? { images: [...images] } : {}) }
      // The first message of an untitled topic becomes its title; checked before the message is added.
      const title = topic.title === '新话题' && !hasMessages(topic.id) ? input.trim().replace(/\s+/g, ' ').slice(0, 20) || '图片' : topic.title
      upsert('messages', user)
      indexAdd(ix, user)
      upsert('topics', { ...select(topic, ix, user.id), title, updated: now() })
      await generate(find('topics', topic.id)!, user, undefined, false, ix)
    },
    async edit(messageId, text, images) {
      const m = find('messages', messageId)
      if (!m || !guard()) return
      const topic = find('topics', m.topicId)
      if (!topic) return
      if (m.role === 'user') {
        const kept = images ?? m.images ?? []
        if (!text.trim() && !kept.length) return
        const assistant = find('assistants', topic.assistantId)
        const parentId = messageIn(topic.id, m.parentId)?.id ?? null
        const user: Message = { id: id(), sentAt: Date.now(), updated: now(), topicId: m.topicId, parentId, role: 'user', text, status: 'done', mode: assistant?.mode ?? m.mode, ...(kept.length ? { images: [...kept] } : {}) }
        upsert('messages', user)
        await generate(topic, user)
        return
      }
      // Editing a reply creates a finished sibling. A Gemini reply whose trace has a read_document
      // result gets a complete trace for the new text; any other is replayed as plain text. The
      // copy was not generated, so it has no cache use and is finished when it is saved.
      const { trace: original, error: _error, cacheUsage: _usage, reasoningEffort: _effort, ...rest } = m
      const assistant = find('assistants', topic.assistantId)
      const trace = writtenTrace(structuredClone(original), text, closingOf(assistant && presetFor(assistant)))
      const at = Date.now()
      const copy: Message = { ...rest, id: id(), sentAt: at, finishedAt: at, updated: now(), text, status: 'done', ...(trace ? { trace } : {}) }
      upsert('messages', copy)
      upsert('topics', { ...select(topic, indexTopic(topic.id), copy.id), updated: now() })
      emit()
      try {
        await persist()
      } catch {
        fail('保存失败')
      }
    },
    async retry(messageId, choice, options) {
      const m = find('messages', messageId)
      if (!m) return
      const pick = (): ModelChoice | undefined | string => (choice != null ? cleanChoice(choice) : undefined)
      if (m.role === 'user') {
        // Answers the selected question that has no reply. A question with any live child, or one
        // that is not the selection, is ignored; a running reply counts as a child, so a repeated
        // call during generation sends nothing.
        const topic = find('topics', m.topicId)
        if (!topic || topic.leafId !== m.id) return
        const ix = indexTopic(topic.id)
        if (childrenOf(ix, m.id).length || !guard()) return
        const picked = pick()
        if (typeof picked === 'string') return fail(picked)
        await generate(topic, m, picked, false, ix)
        return
      }
      if (m.role !== 'assistant' || !m.parentId || !guard()) return
      const user = messageIn(m.topicId, m.parentId)
      const topic = find('topics', m.topicId)
      if (!user || user.role !== 'user' || !topic) return
      const picked = pick()
      if (typeof picked === 'string') return fail(picked)
      // Without `select` the new reply is selected only when nothing usable is replaced: the
      // question ends the selected path, or its selected reply is the failed last turn. Otherwise
      // the selected reply and what follows it stay as the context until chooseBranch selects the
      // new reply.
      const ix = indexTopic(topic.id)
      const path = pathTo(ix, topic.leafId)
      const selected = path.find((x) => x.parentId === user.id && x.role === 'assistant')
      const replace = options?.select || (path.some((x) => x.id === user.id) ? !selected || (selected.status !== 'done' && selected.id === topic.leafId) : !path.length)
      await generate(topic, user, picked, !replace, ix)
    },
    setTopicModel(choice) {
      fixSelection()
      const t = find('topics', topicId)
      if (!t) return
      let next: Topic
      if (choice === null) {
        if (t.modelOverride === undefined) return
        const { modelOverride: _cleared, ...rest } = t
        next = { ...rest, updated: now() }
      } else {
        const clean = cleanChoice(choice)
        if (typeof clean === 'string') return fail(clean)
        const have = t.modelOverride
        if (have && have.providerId === clean.providerId && have.model === clean.model) return
        next = { ...t, modelOverride: clean, updated: now() }
      }
      // A running reply keeps the model it was started with; the change applies to the next request.
      upsert('topics', next)
      emit()
      save()
    },
    setTopicSystem(choice) {
      const t = find('topics', topicId)
      const assistant = t && find('assistants', t.assistantId)
      if (!t || !assistant) return
      const { systemOverride, ...rest } = t
      const next = choice && { mode: choice.mode, text: choice.mode === 'locked' ? assistant.system : choice.text }
      if (systemOverride?.mode === next?.mode && systemOverride?.text === next?.text) return
      upsert('topics', { ...rest, ...(next && { systemOverride: next }), updated: now() })
      emit()
      save()
    },
    setReasoningEffort(effort) {
      fixSelection()
      const t = find('topics', topicId)
      const assistant = t && find('assistants', t.assistantId)
      const target = topicModel(t, assistant)
      const provider = target && find('providers', target.providerId)
      if (!t || !assistant || !target?.model.trim() || !provider) return fail('请先选择模型')
      const { levels } = resolveReasoning(assistant, t, provider, target)
      if (effort !== null && effort !== 'default' && !levels.includes(effort)) return fail('此模型不支持该思考等级')
      const { reasoningOverrides = [], ...rest } = t
      const next = reasoningOverrides.filter(c => c.providerId !== target.providerId || c.model !== target.model)
      if (effort !== null) next.push({ ...target, effort })
      upsert('topics', { ...rest, ...(next.length ? { reasoningOverrides: next } : {}), updated: now() })
      emit()
      save()
    },
    forkTopic(messageId) {
      const m = find('messages', messageId)
      if (!m) return fail('消息不存在')
      const source = find('topics', m.topicId)
      if (!source) return fail('话题不存在')
      if (!find('assistants', source.assistantId)) return fail('助手不存在')
      const history = pathTo(indexTopic(source.id), m.id)
      // A reply still being generated or stored is not copied, so the copy never shows a state the original later loses.
      if (history.some((x) => x.id === generation?.messageId)) return fail('正在生成回复，请稍候或先停止')
      const tid = id()
      let parentId: string | null = null
      // contextFor replays complete turns. Leave the last question in the composer until sent.
      if (m.role === 'user') history.pop()
      const copies = history.map((x) => {
        const { base: _base, deleted: _deleted, ...rest } = x
        const copy: Message = { ...structuredClone(rest), id: id(), sentAt: x.sentAt ?? x.updated, ...(x.role === 'assistant' ? { finishedAt: x.finishedAt ?? x.updated } : {}), updated: now(), topicId: tid, parentId }
        parentId = copy.id
        return copy
      })
      const topic: Topic = {
        ...newTopicRow(tid, source.assistantId, now()),
        title: forkTitle(source.title),
        leafId: parentId,
        ...(source.modelOverride !== undefined ? { modelOverride: structuredClone(source.modelOverride) } : {}),
        ...(source.systemOverride ? { systemOverride: { ...source.systemOverride } } : {}),
        ...(source.reasoningOverrides ? { reasoningOverrides: structuredClone(source.reasoningOverrides) } : {}),
      }
      lib.messages = [...lib.messages, ...copies]
      upsert('topics', topic)
      topicId = tid
      assistantId = source.assistantId
      emit()
      save()
      return m.role === 'user' ? { topicId: tid, draft: m.text, ...(m.images ? { images: [...m.images] } : {}) } : { topicId: tid }
    },
    cancel() {
      controller?.abort()
    },
    saveAssistant(value) {
      if (value.deleted && busy && find('topics', activeTopicId)?.assistantId === value.id) return fail('这个助手正在生成回复，请先停止')
      upsert('assistants', settingsRow('assistants', value))
      fixSelection()
      emit()
      save()
    },
    saveProvider(value) {
      const before = find('providers', value.id)
      const { reasoningLevels, ...row } = value
      const levels = before && before.baseUrl !== value.baseUrl ? undefined : cleanLevels(reasoningLevels, value.models)
      upsert('providers', settingsRow('providers', levels ? { ...row, reasoningLevels: levels } : row))
      emit()
      save()
      // A key is bound to the origin it was entered for; a new origin or a deleted provider drops it.
      // The removal is queued now, so a key entered after this call is written after the removal.
      if (before && (value.deleted || !sameOrigin(before.baseUrl, value.baseUrl))) {
        withKeyAccess(platform, () => unbind(value.id)).then(keyChanged, () => fail('API Key 清除失败'))
      }
    },
    savePreset(value) {
      upsert('presets', settingsRow('presets', value))
      emit()
      save()
    },
    async setKey(providerId, key) {
      const provider = find('providers', providerId)
      if (!provider) throw new Error('模型服务不存在')
      const value = key.trim()
      // The origin is taken when the user submits the key; if the address changes before the
      // write runs, the key is not stored, so it cannot be bound to an address the user did not see.
      const origin = value ? originOf(provider.baseUrl) : ''
      await withKeyAccess(platform, async () => {
        if (!value) return unbind(providerId)
        const current = find('providers', providerId)
        if (!current) throw new Error('模型服务不存在')
        if (!sameOrigin(current.baseUrl, origin)) throw new Error('服务地址已变更，请重新填写 API Key')
        await platform.set(originKey(providerId), '')
        await platform.setSecret(secretKey(providerId), value)
        await platform.set(originKey(providerId), origin)
      })
      keyChanged()
    },
    async hasKey(providerId) {
      try {
        return await withKeyAccess(platform, async () => {
          const provider = find('providers', providerId)
          if (!provider) return false
          return !!(await platform.getSecret(secretKey(providerId))) && (await platform.get(originKey(providerId))) === originOf(provider.baseUrl)
        })
      } catch {
        return false
      }
    },
    async hasStoredKey(providerId) {
      try {
        return await withKeyAccess(platform, async () => !!(await platform.getSecret(secretKey(providerId))))
      } catch {
        return false
      }
    },
    async fetchModels(providerId) {
      if (!find('providers', providerId)) throw new Error('模型服务不存在')
      try {
        const { res, baseUrl } = await request(providerId, '/models', { method: 'GET' })
        const body = await res.json().catch(() => null)
        const list = Array.isArray(body?.data) ? body.data : body
        if (!Array.isArray(list)) throw new SafeError('获取模型列表失败，服务商返回的格式不正确')
        const ids = list.map(item => typeof item === 'string' ? item : item?.id)
        const models = [...new Set(ids.filter((id): id is string => typeof id === 'string' && !!id.trim()))].sort()
        if (list.length && !models.length) throw new SafeError('获取模型列表失败，未找到有效的模型 ID')
        listedProvider(providerId, baseUrl)
        const reasoningLevels = modelLevels(list, models)
        return { baseUrl, models, ...(reasoningLevels ? { reasoningLevels } : {}) }
      } catch (e) {
        throw new Error(e instanceof SafeError ? e.message : '获取模型列表失败')
      }
    },
    async pickModels(providerId, listing, { add, remove }) {
      const { reasoningLevels: previous, ...row } = listedProvider(providerId, listing.baseUrl)
      const models = [...new Set([...row.models.filter((id) => !remove.includes(id)), ...add])]
      // 列表可能分页，没有列出的模型保留已知限制。
      const retained = Object.entries(previous ?? {}).filter(([id]) => !listing.models.includes(id))
      const reasoningLevels = cleanLevels({ ...Object.fromEntries(retained), ...listing.reasoningLevels }, models)
      upsert('providers', { ...row, models, ...(reasoningLevels ? { reasoningLevels } : {}), updated: now() })
      emit()
      if (!(await stored())) throw new Error('保存失败')
    },
    async applyLibrary(incoming) {
      if (busy) throw new Error('正在生成回复，同步结果暂不应用')
      // The incoming library is merged with the local one, so rows changed locally during sync are kept.
      lib = mergeLibrary(lib, normalize(incoming))
      advanceClock()
      repairLeaves()
      fixSelection()
      emit()
      await persist()
    },
  }
  emit()
  return engine
}
