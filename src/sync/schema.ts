import type {
  Assistant,
  CacheUsage,
  Library,
  Message,
  Mode,
  ModelChoice,
  Preset,
  Provider,
  Row,
  Topic,
  TopicSystem,
} from '../contracts'

import { isImageId } from '../images'
import { cleanLevels, cleanOverrides, isEffort } from '../reasoning'

export const LIBRARY_DOCUMENT_VERSION = 1

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const VALID_MODES = new Set<Mode>(['chat', 'gemini'])
const VALID_ROLES = new Set<Message['role']>(['user', 'assistant'])
const VALID_STATUSES = new Set<Message['status']>(['pending', 'done', 'error', 'cancelled'])
const MAX_JSON_DEPTH = 16

export class LibraryFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LibraryFormatError'
  }
}

export function emptyLibrary(): Library {
  return {
    providers: [],
    assistants: [],
    presets: [],
    topics: [],
    messages: [],
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/** Largest time a `Date` can hold, in milliseconds. */
const MAX_DATE_MS = 8.64e15

/** True for a usable `Message.sentAt` or `Message.finishedAt`: a time in milliseconds that a `Date` can hold. */
export function isMessageTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_DATE_MS
}

/**
 * The message's `finishedAt`, or undefined. It is kept only on a settled assistant reply; as for
 * `sentAt`, an invalid value is dropped without rejecting the row.
 */
export function messageFinishedAt(message: Pick<Message, 'role' | 'status'> & { finishedAt?: unknown }): number | undefined {
  const { role, status, finishedAt } = message
  return role === 'assistant' && status !== 'pending' && isMessageTime(finishedAt) ? finishedAt : undefined
}

/**
 * True for a usable `Message.cacheUsage`: a plain record whose `promptTokens` is a positive safe
 * integer and whose `cachedTokens` is a safe integer from 0 to `promptTokens`.
 */
export function isCacheUsage(value: unknown): value is CacheUsage {
  if (!isPlainRecord(value)) return false
  const { promptTokens, cachedTokens } = value
  return (
    Number.isSafeInteger(promptTokens) &&
    Number.isSafeInteger(cachedTokens) &&
    (promptTokens as number) > 0 &&
    (cachedTokens as number) >= 0 &&
    (cachedTokens as number) <= (promptTokens as number)
  )
}

/**
 * The message's cache usage with only its two fields, or undefined. It is kept only on a done
 * assistant reply; an invalid value or one on any other message is dropped without rejecting the
 * row, as for `sentAt`, because the field is display metadata only.
 */
export function messageCacheUsage(message: Pick<Message, 'role' | 'status'> & { cacheUsage?: unknown }): CacheUsage | undefined {
  const usage = message.cacheUsage
  if (message.role !== 'assistant' || message.status !== 'done' || !isCacheUsage(usage)) return undefined
  return { promptTokens: usage.promptTokens, cachedTokens: usage.cachedTokens }
}

/** The usable image ids of a question without repeats, or undefined. Anything else in `images` is dropped. */
export function messageImages(message: Pick<Message, 'role'> & { images?: unknown }): string[] | undefined {
  if (message.role !== 'user' || !Array.isArray(message.images)) return undefined
  const ids = [...new Set(message.images.filter(isImageId))]
  return ids.length ? ids : undefined
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function parseRowBase(raw: Record<string, unknown>): Row | null {
  if (!isNonEmptyString(raw.id) || !isFiniteNonNegativeNumber(raw.updated)) {
    return null
  }
  if (raw.deleted !== undefined && typeof raw.deleted !== 'boolean') {
    return null
  }
  const base: Row = { id: raw.id, updated: raw.updated }
  if (raw.deleted === true) {
    base.deleted = true
    // `base` is kept only on tombstones and only when it is a time no later than the deletion.
    // An invalid value is dropped instead of rejecting the row: losing the tombstone would bring
    // the deleted row back, while a tombstone without `base` makes merging keep unseen edits as copies.
    if (isFiniteNonNegativeNumber(raw.base) && raw.base <= raw.updated) {
      base.base = raw.base
    }
  }
  return base
}

function cloneJsonValue(value: unknown, depth: number): { ok: true; value: unknown } | { ok: false } {
  if (depth > MAX_JSON_DEPTH) {
    return { ok: false }
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return { ok: true, value }
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { ok: true, value } : { ok: false }
  }
  if (Array.isArray(value)) {
    const out: unknown[] = []
    for (const item of value) {
      const cloned = cloneJsonValue(item, depth + 1)
      if (!cloned.ok) return { ok: false }
      out.push(cloned.value)
    }
    return { ok: true, value: out }
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) continue
      if (entry === undefined) continue
      const cloned = cloneJsonValue(entry, depth + 1)
      if (!cloned.ok) return { ok: false }
      out[key] = cloned.value
    }
    return { ok: true, value: out }
  }
  return { ok: false }
}

function sanitizeTrace(raw: unknown): Record<string, unknown>[] | null {
  if (!Array.isArray(raw)) {
    return null
  }
  const out: Record<string, unknown>[] = []
  for (const entry of raw) {
    if (!isPlainRecord(entry)) {
      return null
    }
    const cloned = cloneJsonValue(entry, 1)
    if (!cloned.ok || !isPlainRecord(cloned.value)) {
      return null
    }
    out.push(cloned.value)
  }
  return out
}

export function sanitizeProvider(raw: unknown): Provider | null {
  if (!isPlainRecord(raw)) return null
  const base = parseRowBase(raw)
  if (!base) return null
  if (typeof raw.name !== 'string' || typeof raw.baseUrl !== 'string') {
    return null
  }
  if (!Array.isArray(raw.models) || !raw.models.every((m) => typeof m === 'string')) {
    return null
  }
  const reasoningLevels = cleanLevels(raw.reasoningLevels, raw.models)
  return {
    ...base,
    name: raw.name,
    baseUrl: raw.baseUrl,
    models: [...raw.models],
    ...(reasoningLevels ? { reasoningLevels } : {}),
  }
}

export function sanitizeAssistant(raw: unknown): Assistant | null {
  if (!isPlainRecord(raw)) return null
  const base = parseRowBase(raw)
  if (!base) return null
  if (
    typeof raw.name !== 'string' ||
    typeof raw.system !== 'string' ||
    typeof raw.providerId !== 'string' ||
    typeof raw.model !== 'string' ||
    typeof raw.presetId !== 'string' ||
    !VALID_MODES.has(raw.mode as Mode)
  ) {
    return null
  }
  if (
    raw.temperature !== undefined &&
    (typeof raw.temperature !== 'number' || !Number.isFinite(raw.temperature))
  ) {
    return null
  }
  if (
    raw.maxTokens !== undefined &&
    (typeof raw.maxTokens !== 'number' || !Number.isFinite(raw.maxTokens))
  ) {
    return null
  }
  const out: Assistant = {
    ...base,
    name: raw.name,
    system: raw.system,
    providerId: raw.providerId,
    model: raw.model,
    mode: raw.mode as Mode,
    presetId: raw.presetId,
  }
  if (isEffort(raw.reasoningEffort)) out.reasoningEffort = raw.reasoningEffort
  if (raw.temperature !== undefined) {
    out.temperature = raw.temperature
  }
  if (raw.maxTokens !== undefined) {
    out.maxTokens = raw.maxTokens
  }
  return out
}

export function sanitizePreset(raw: unknown): Preset | null {
  if (!isPlainRecord(raw)) return null
  const base = parseRowBase(raw)
  if (!base) return null
  if (
    typeof raw.name !== 'string' ||
    typeof raw.system !== 'string' ||
    typeof raw.instruction !== 'string' ||
    typeof raw.template !== 'string' ||
    typeof raw.readDescription !== 'string' ||
    typeof raw.writeDescription !== 'string' ||
    typeof raw.textDescription !== 'string' ||
    typeof raw.expected !== 'string' ||
    (raw.documentPrefix !== undefined && typeof raw.documentPrefix !== 'string')
  ) {
    return null
  }
  return {
    ...base,
    ...(raw.documentPrefix !== undefined ? { documentPrefix: raw.documentPrefix } : {}),
    name: raw.name,
    system: raw.system,
    instruction: raw.instruction,
    template: raw.template,
    readDescription: raw.readDescription,
    writeDescription: raw.writeDescription,
    textDescription: raw.textDescription,
    expected: raw.expected,
  }
}

/**
 * A topic's model override with only its two fields, or null when it is not a record of two
 * strings. A malformed override rejects the whole topic: dropping only the field would make the
 * topic silently send its requests to the assistant's default provider.
 */
function sanitizeModelChoice(raw: unknown): ModelChoice | null {
  if (!isPlainRecord(raw)) return null
  if (typeof raw.providerId !== 'string' || typeof raw.model !== 'string') return null
  return { providerId: raw.providerId, model: raw.model }
}

/**
 * A topic's `branchChoices` with only the entries whose key and value are non-empty strings, or
 * undefined when no entry is left. A malformed record or entry is dropped without rejecting the
 * topic, as for `sentAt`: the record only decides which continuation a branch switch follows, and
 * without it the newest one is used. Whether the ids exist is checked where the record is used.
 */
export function branchChoices(raw: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(raw)) return undefined
  const out: Record<string, string> = {}
  let count = 0
  for (const [key, value] of Object.entries(raw)) {
    if (!key || FORBIDDEN_KEYS.has(key) || !isNonEmptyString(value)) continue
    out[key] = value
    count++
  }
  return count ? out : undefined
}

/** 本机保留话题，损坏的覆盖值按自定义留空处理，避免误发助手的提示词。远端格式错误则拒绝合并。 */
export function cleanTopicSystem(raw: unknown, local = false): TopicSystem | undefined {
  if (raw === undefined) return undefined
  if (isPlainRecord(raw) && (raw.mode === 'locked' || raw.mode === 'custom') && typeof raw.text === 'string') {
    return { mode: raw.mode, text: raw.text }
  }
  return local ? { mode: 'custom', text: '' } : undefined
}

export function sanitizeTopic(raw: unknown, local = false): Topic | null {
  if (!isPlainRecord(raw)) return null
  const base = parseRowBase(raw)
  if (!base) return null
  if (
    typeof raw.assistantId !== 'string' ||
    typeof raw.title !== 'string' ||
    !(raw.leafId === null || typeof raw.leafId === 'string')
  ) {
    return null
  }
  const out: Topic = {
    ...base,
    assistantId: raw.assistantId,
    title: raw.title,
    leafId: raw.leafId,
  }
  if (raw.modelOverride !== undefined) {
    const choice = sanitizeModelChoice(raw.modelOverride)
    if (!choice && !local) return null
    // 本机保留历史，但必须重选模型才能发送。
    out.modelOverride = choice ?? { providerId: '', model: '' }
  }
  if (raw.systemOverride !== undefined) {
    const prompt = cleanTopicSystem(raw.systemOverride, local)
    if (!prompt) return null
    out.systemOverride = prompt
  }
  const overrides = cleanOverrides(raw.reasoningOverrides)
  if (overrides) out.reasoningOverrides = overrides
  const choices = branchChoices(raw.branchChoices)
  if (choices) out.branchChoices = choices
  return out
}

export function sanitizeMessage(raw: unknown): Message | null {
  if (!isPlainRecord(raw)) return null
  const base = parseRowBase(raw)
  if (!base) return null
  if (
    typeof raw.topicId !== 'string' ||
    !(raw.parentId === null || typeof raw.parentId === 'string') ||
    !VALID_ROLES.has(raw.role as Message['role']) ||
    typeof raw.text !== 'string' ||
    !VALID_STATUSES.has(raw.status as Message['status']) ||
    !VALID_MODES.has(raw.mode as Mode)
  ) {
    return null
  }
  if (raw.error !== undefined && typeof raw.error !== 'string') {
    return null
  }
  if (raw.model !== undefined && typeof raw.model !== 'string') {
    return null
  }
  if (raw.providerId !== undefined && typeof raw.providerId !== 'string') {
    return null
  }
  let trace: Record<string, unknown>[] | undefined
  if (raw.trace !== undefined) {
    const cleanTrace = sanitizeTrace(raw.trace)
    if (!cleanTrace) return null
    trace = cleanTrace
  }
  const out: Message = {
    ...base,
    topicId: raw.topicId,
    parentId: raw.parentId,
    role: raw.role as Message['role'],
    text: raw.text,
    status: raw.status as Message['status'],
    mode: raw.mode as Mode,
  }
  if (raw.error !== undefined) {
    out.error = raw.error
  }
  if (raw.model !== undefined) {
    out.model = raw.model
  }
  if (out.role === 'assistant' && isEffort(raw.reasoningEffort)) out.reasoningEffort = raw.reasoningEffort
  if (isMessageTime(raw.sentAt)) out.sentAt = raw.sentAt
  const finishedAt = messageFinishedAt({ role: out.role, status: out.status, finishedAt: raw.finishedAt })
  if (finishedAt !== undefined) out.finishedAt = finishedAt
  if (raw.providerId !== undefined) {
    out.providerId = raw.providerId
  }
  if (trace !== undefined) {
    out.trace = trace
  }
  const cacheUsage = messageCacheUsage({ role: out.role, status: out.status, cacheUsage: raw.cacheUsage })
  if (cacheUsage) out.cacheUsage = cacheUsage
  const images = messageImages({ role: out.role, images: raw.images })
  if (images) out.images = images
  return out
}

function sanitizeArrayLenient<T>(raw: unknown, fn: (item: unknown) => T | null): T[] {
  if (!Array.isArray(raw)) return []
  const out: T[] = []
  for (const item of raw) {
    const clean = fn(item)
    if (clean) out.push(clean)
  }
  return out
}

function sanitizeArrayStrict<T>(
  raw: unknown,
  label: string,
  fn: (item: unknown) => T | null,
): T[] {
  if (!Array.isArray(raw)) {
    throw new LibraryFormatError(`远端同步文件字段 ${label} 不是数组`)
  }
  const out: T[] = []
  for (let i = 0; i < raw.length; i++) {
    const clean = fn(raw[i])
    if (!clean) {
      throw new LibraryFormatError(`远端同步文件字段 ${label}[${i}] 结构无效`)
    }
    out.push(clean)
  }
  return out
}

/**
 * Pick only the five Library fields and validated rows, dropping extra local fields
 * and unvalidated structures without mutating the input.
 */
export function sanitizeLibraryLenient(input: unknown): Library {
  if (!isPlainRecord(input)) {
    return emptyLibrary()
  }
  return {
    providers: sanitizeArrayLenient(input.providers, sanitizeProvider),
    assistants: sanitizeArrayLenient(input.assistants, sanitizeAssistant),
    presets: sanitizeArrayLenient(input.presets, sanitizePreset),
    topics: sanitizeArrayLenient(input.topics, raw => sanitizeTopic(raw, true)),
    messages: sanitizeArrayLenient(input.messages, sanitizeMessage),
  }
}

export function parseRemoteLibraryDocument(rawText: string): Library {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new LibraryFormatError('远端同步文件不是有效的 JSON')
  }
  if (!isPlainRecord(parsed)) {
    throw new LibraryFormatError('远端同步文件根节点必须是对象')
  }
  if (parsed.version !== LIBRARY_DOCUMENT_VERSION) {
    throw new LibraryFormatError(
      `远端同步文件版本不受支持（期望 version=${LIBRARY_DOCUMENT_VERSION}）`,
    )
  }
  if (!isPlainRecord(parsed.library)) {
    throw new LibraryFormatError('远端同步文件缺少有效的 library 对象')
  }

  const lib = parsed.library
  const messages = sanitizeArrayStrict(lib.messages, 'messages', sanitizeMessage).filter(
    (msg) => msg.status !== 'pending',
  )

  return {
    providers: sanitizeArrayStrict(lib.providers, 'providers', sanitizeProvider),
    assistants: sanitizeArrayStrict(lib.assistants, 'assistants', sanitizeAssistant),
    presets: sanitizeArrayStrict(lib.presets, 'presets', sanitizePreset),
    topics: sanitizeArrayStrict(lib.topics, 'topics', sanitizeTopic),
    messages,
  }
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort()
  const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`)
  return `{${parts.join(',')}}`
}

export function serializeLibraryDocument(library: Library): string {
  // Always pick only the five Library fields so no extra properties can leak.
  const payload = {
    version: LIBRARY_DOCUMENT_VERSION,
    library: {
      providers: library.providers,
      assistants: library.assistants,
      presets: library.presets,
      topics: library.topics,
      messages: library.messages,
    },
  }
  return JSON.stringify(payload)
}

/**
 * Exclude pending local messages before uploading and walk topic leafIds away
 * from pending messages so remote devices never receive pending or dangling leaves.
 */
export function prepareUploadLibrary(local: Library): {
  uploadable: Library
  pendingMessages: Message[]
  activeTopicLeaves: Map<string, { leafId: string; updated: number }>
} {
  const pendingIds = new Set<string>()
  const pendingMessages: Message[] = []
  const byId = new Map<string, Message>()

  for (const msg of local.messages) {
    byId.set(msg.id, msg)
    if (msg.status === 'pending') {
      pendingIds.add(msg.id)
      pendingMessages.push(msg)
    }
  }

  const resolveSettledLeaf = (leafId: string | null): string | null => {
    let cursor = leafId
    const visited = new Set<string>()
    while (cursor !== null && pendingIds.has(cursor)) {
      if (visited.has(cursor)) return null
      visited.add(cursor)
      const node = byId.get(cursor)
      cursor = node ? node.parentId : null
    }
    return cursor
  }

  const activeTopicLeaves = new Map<string, { leafId: string; updated: number }>()
  const topics: Topic[] = local.topics.map((topic) => {
    if (topic.leafId !== null && pendingIds.has(topic.leafId)) {
      activeTopicLeaves.set(topic.id, { leafId: topic.leafId, updated: topic.updated })
      // Keep the downgraded leaf's timestamp strictly older than the local active topic so
      // settling the pending reply wins the next sync even if the engine keeps topic.updated.
      return {
        ...topic,
        leafId: resolveSettledLeaf(topic.leafId),
        updated: Math.max(0, topic.updated - 1),
      }
    }
    return { ...topic }
  })

  return {
    uploadable: {
      providers: local.providers,
      assistants: local.assistants,
      presets: local.presets,
      topics,
      messages: local.messages.filter((msg) => msg.status !== 'pending'),
    },
    pendingMessages,
    activeTopicLeaves,
  }
}

/**
 * Restore local pending messages and active topic leaf pointers after merging with remote,
 * without reverting a newer remote deletion tombstone on the topic.
 */
export function restoreLocalActiveState(
  mergedUploaded: Library,
  pendingMessages: Message[],
  activeTopicLeaves: Map<string, { leafId: string; updated: number }>,
): Library {
  if (pendingMessages.length === 0 && activeTopicLeaves.size === 0) {
    return mergedUploaded
  }

  const topics = mergedUploaded.topics.map((topic) => {
    const active = activeTopicLeaves.get(topic.id)
    if (!active) return topic
    if (topic.deleted === true && topic.updated >= active.updated) {
      return topic
    }
    return {
      ...topic,
      leafId: active.leafId,
      updated: Math.max(topic.updated, active.updated),
    }
  })

  const messageMap = new Map<string, Message>()
  for (const msg of mergedUploaded.messages) {
    messageMap.set(msg.id, msg)
  }
  for (const pending of pendingMessages) {
    const existing = messageMap.get(pending.id)
    // Keep remote settled version if it already has a newer or equal timestamp.
    if (!existing || pending.updated > existing.updated) {
      messageMap.set(pending.id, pending)
    }
  }

  const messages = Array.from(messageMap.values()).sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  )

  return {
    providers: mergedUploaded.providers,
    assistants: mergedUploaded.assistants,
    presets: mergedUploaded.presets,
    topics,
    messages,
  }
}
