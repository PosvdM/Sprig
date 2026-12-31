// Default data, library normalization and the merge used by Engine.applyLibrary.
import type { Assistant, Library, Message, ModelChoice, Preset, Provider, Row, Topic } from '../contracts'
import { cleanLevels, cleanOverrides, isEffort } from '../reasoning'
import { mergeRowMaps, orderedLibrary } from '../sync/recovery'
import { branchChoices, cleanTopicSystem, isMessageTime, messageCacheUsage, messageFinishedAt, messageImages } from '../sync/schema'

export const DEFAULT_PROVIDER_ID = 'provider-default'
export const DEFAULT_ASSISTANT_ID = 'assistant-default'
export const DEFAULT_PRESET_ID = 'preset-gemini'
export const KEYS = ['providers', 'assistants', 'presets', 'topics', 'messages'] as const
/** Name of the built-in preset in libraries written by older versions. */
export const LEGACY_PRESET_NAME = 'Gemini 模式'
/** The preset fields that tell the model how to write the text; they only work together. */
const WRITING_FIELDS = ['system', 'writeDescription', 'textDescription'] as const
/** Their built-in content in libraries of older versions, which had the whole text written in one call. */
export const LEGACY_WRITING: Pick<Preset, (typeof WRITING_FIELDS)[number]> = {
  system:
    '你是一个中文文档写作助手。每收到一条用户消息，请先单独调用 read_document 读取本轮文档，等工具返回后按其中的要求创作。可以参考当前分支历史中 write_document 保存的正文。请用一次 write_document 写入本轮正文，等工具确认保存成功后，最后的普通回复只写 OK 两个大写字母，不加标点。过程中不需要说明。若无法完成，直接说明，不能把拒绝或错误当作正文，也不要虚报成功。',
  writeDescription: '把当前轮次完整的正文保存为一个新版本。',
  textDescription: '只包含本轮要写入的正文',
}

export function defaultPreset(): Preset {
  return {
    id: DEFAULT_PRESET_ID,
    updated: 0,
    name: '涩涩模式',
    system:
      '你是一个中文文档写作助手。每收到一条用户消息，请先单独调用 read_document 读取本轮文档，等工具返回后按其中的要求创作。可以参考当前分支历史中 write_document 保存的正文。正文分段写入：每次调用 write_document 只写接下来的两三个自然段，工具确认保存后马上接着写下一段，直到整篇写完。历史里一次写完的轮次不用模仿。全部写完后，最后的普通回复只写 OK 两个大写字母，不加标点。过程中不需要说明。若无法完成，直接说明，不能把拒绝或错误当作正文，也不要虚报成功。',
    instruction: '请处理本轮文档。',
    template: '{{input}}',
    readDescription: '读取当前轮次的创作要求文档。每轮内容独立。',
    writeDescription: '把接下来的一段正文追加到本轮文档末尾。',
    textDescription: '接着已写内容往下写的两三个自然段',
    expected: 'OK',
  }
}

export function defaultProvider(): Provider {
  return { id: DEFAULT_PROVIDER_ID, updated: 0, name: 'OpenAI 兼容服务', baseUrl: 'https://api.openai.com/v1', models: [] }
}

export function defaultAssistant(): Assistant {
  return { id: DEFAULT_ASSISTANT_ID, updated: 0, name: '通用助手', system: '', providerId: DEFAULT_PROVIDER_ID, model: '', mode: 'chat', presetId: DEFAULT_PRESET_ID }
}

export function newTopicRow(id: string, assistantId: string, updated: number): Topic {
  return { id, updated, assistantId, title: '新话题', leafId: null }
}

/** True for a value with the shape of a `ModelChoice`; whether the provider exists is not checked. */
export function isModelChoice(value: unknown): value is ModelChoice {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  return typeof v.providerId === 'string' && typeof v.model === 'string'
}

/**
 * The model the next request of a topic uses: the topic's `modelOverride`, else its assistant's
 * default. Returns undefined without an assistant. The result may name a deleted provider or a
 * blank model; the engine then records an error and sends nothing.
 */
export function topicModel(topic: Pick<Topic, 'modelOverride'> | undefined, assistant: Pick<Assistant, 'providerId' | 'model'> | undefined): ModelChoice | undefined {
  if (topic && topic.modelOverride !== undefined) return isModelChoice(topic.modelOverride) ? { providerId: topic.modelOverride.providerId, model: topic.modelOverride.model } : undefined
  return assistant ? { providerId: assistant.providerId, model: assistant.model } : undefined
}

/** The untouched built-in preset as older versions stored it: only the name differs from the current default. */
function isLegacyBuiltinPreset(p: Preset): boolean {
  if (p.id !== DEFAULT_PRESET_ID || p.updated !== 0 || p.deleted || p.name !== LEGACY_PRESET_NAME) return false
  const expected: Record<string, unknown> = { ...defaultPreset(), name: LEGACY_PRESET_NAME }
  const actual = p as unknown as Record<string, unknown>
  const keys = Object.keys(actual).filter((k) => actual[k] !== undefined && !(k === 'deleted' && actual[k] === false))
  return keys.length === Object.keys(expected).length && keys.every((k) => actual[k] === expected[k])
}

/** The preset with the current built-in content where it still has the content of an older version. */
function currentPreset(p: Preset): Preset {
  const base = defaultPreset()
  let out = p
  if (WRITING_FIELDS.every((k) => p[k] === LEGACY_WRITING[k])) {
    out = { ...p, system: base.system, writeDescription: base.writeDescription, textDescription: base.textDescription }
  }
  return isLegacyBuiltinPreset(out) ? { ...out, name: base.name } : out
}

/**
 * Brings built-in content of older libraries up to date: the writing instructions of any preset
 * whose instructions the user left alone, and the name of the untouched built-in preset. Anything
 * the user changed stays. The timestamps stay too, so every device makes the same change and no
 * merge conflict arises. An older version that syncs with this one meets both texts under one
 * timestamp and keeps its own, since the old text sorts after the new one in `pickRowWinner`.
 */
export function canonicalizeBuiltins(lib: Library): Library {
  const presets = lib.presets.map(currentPreset)
  return presets.some((p, i) => p !== lib.presets[i]) ? { ...lib, presets } : lib
}

/**
 * True for a stored library this version can load: a plain object with at least one of the five
 * library fields, each present field an array. Unknown fields and malformed rows are allowed;
 * `normalize` drops the rows.
 */
export function isLibraryShape(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const source = value as Record<string, unknown>
  const present = KEYS.filter((key) => source[key] !== undefined)
  return present.length > 0 && present.every((key) => Array.isArray(source[key]))
}

/**
 * Keeps only the five library arrays and drops malformed rows. A message keeps `sentAt` only when
 * `isMessageTime` accepts it, so the views can always format it or fall back to `updated`, and
 * keeps `finishedAt`, `cacheUsage` and `images` only as `messageFinishedAt`, `messageCacheUsage` and
 * `messageImages` return them. A topic keeps `branchChoices` only as `branchChoices` returns it.
 */
export function normalize(value: unknown): Library {
  const source = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const out = {} as Library
  for (const key of KEYS) {
    const rows = Array.isArray(source[key]) ? (source[key] as unknown[]) : []
    let kept = rows.filter((r): r is Row => !!r && typeof (r as Row).id === 'string' && typeof (r as Row).updated === 'number')
    if (key === 'providers') {
      kept = kept.map(r => {
        const { reasoningLevels, ...row } = r as Provider
        const levels = cleanLevels(reasoningLevels, Array.isArray(row.models) ? row.models : [])
        return levels ? { ...row, reasoningLevels: levels } : row
      })
    }
    if (key === 'assistants' || key === 'messages') {
      kept = kept.map(r => {
        const { reasoningEffort, ...row } = r as Assistant | Message
        return isEffort(reasoningEffort) && (!('role' in row) || row.role === 'assistant') ? r : row
      })
    }
    if (key === 'messages') {
      kept = kept.map((r) => {
        let m = r as Message
        if ('sentAt' in m && !isMessageTime(m.sentAt)) {
          const { sentAt: _invalid, ...rest } = m
          m = rest
        }
        if ('finishedAt' in m && messageFinishedAt(m) === undefined) {
          const { finishedAt: _invalid, ...rest } = m
          m = rest
        }
        if ('cacheUsage' in m) {
          const { cacheUsage: _raw, ...rest } = m
          const usage = messageCacheUsage(m)
          m = usage ? { ...rest, cacheUsage: usage } : rest
        }
        if ('images' in m) {
          const { images: _raw, ...rest } = m
          const images = messageImages(m)
          m = images ? { ...rest, images } : rest
        }
        return m
      })
    }
    if (key === 'topics') {
      kept = kept.map((r) => {
        const { branchChoices: raw, reasoningOverrides, systemOverride, ...row } = r as Topic
        const prompt = cleanTopicSystem(systemOverride, true)
        const choices = branchChoices(raw)
        const overrides = cleanOverrides(reasoningOverrides)
        return { ...row, ...(prompt && { systemOverride: prompt }), ...(choices ? { branchChoices: choices } : {}), ...(overrides ? { reasoningOverrides: overrides } : {}) }
      })
    }
    ;(out as any)[key] = kept
  }
  return canonicalizeBuiltins(out)
}

/**
 * Merges two libraries with the same rules as the sync module's `mergeLibraries`, keeping
 * tombstones and recovering content a deletion never saw. Rows keep the local order, followed by
 * new incoming rows and then new recovery rows.
 */
export function mergeLibrary(local: Library, incoming: Library): Library {
  const a = canonicalizeBuiltins(local)
  const b = canonicalizeBuiltins(incoming)
  return orderedLibrary(mergeRowMaps(a, b), [a, b])
}
