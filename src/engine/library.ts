// Default data, library normalization and the id/updated merge used by Engine.applyLibrary.
import type { Assistant, Library, Preset, Provider, Row, Topic } from '../contracts'

export const DEFAULT_PROVIDER_ID = 'provider-default'
export const DEFAULT_ASSISTANT_ID = 'assistant-default'
export const DEFAULT_PRESET_ID = 'preset-gemini'
export const KEYS = ['providers', 'assistants', 'presets', 'topics', 'messages'] as const

export function defaultPreset(): Preset {
  return {
    id: DEFAULT_PRESET_ID,
    updated: 0,
    name: 'Gemini 模式',
    system:
      '你是一个中文文档写作助手。每收到一条用户消息，请先单独调用 read_document 读取本轮文档，等工具返回后按其中的要求创作。可以参考当前分支历史中 write_document 保存的正文。请用一次 write_document 写入本轮正文，等工具确认保存成功后，最后的普通回复只写 OK 两个大写字母，不加标点。过程中不需要说明。若无法完成，直接说明，不能把拒绝或错误当作正文，也不要虚报成功。',
    instruction: '请处理本轮文档。',
    template: '{{input}}',
    readDescription: '读取当前轮次的创作要求文档。每轮内容独立。',
    writeDescription: '把当前轮次完整的正文保存为一个新版本。',
    textDescription: '只包含本轮要写入的正文',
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

/** Keeps only the five library arrays and drops malformed rows. */
export function normalize(value: unknown): Library {
  const source = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const out = {} as Library
  for (const key of KEYS) {
    const rows = Array.isArray(source[key]) ? (source[key] as unknown[]) : []
    ;(out as any)[key] = rows.filter((r): r is Row => !!r && typeof (r as Row).id === 'string' && typeof (r as Row).updated === 'number')
  }
  return out
}

/** Picks the newer row; on equal `updated` a tombstone wins, otherwise the first argument. */
function pick<T extends Row>(a: T, b: T): T {
  if (b.updated > a.updated) return b
  if (b.updated === a.updated && b.deleted && !a.deleted) return b
  return a
}

/** Merges two libraries row by row on id and `updated`, keeping tombstones. */
export function mergeLibrary(local: Library, incoming: Library): Library {
  const out = {} as Library
  for (const key of KEYS) {
    const map = new Map<string, Row>()
    for (const row of local[key] as Row[]) map.set(row.id, row)
    for (const row of incoming[key] as Row[]) {
      const have = map.get(row.id)
      map.set(row.id, have ? pick(have, row) : row)
    }
    ;(out as any)[key] = [...map.values()]
  }
  return out
}
