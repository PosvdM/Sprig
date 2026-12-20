import type { Assistant, ModelChoice, Provider, ReasoningEffort, ReasoningOverride, Topic } from './contracts'

export const effortLabels: Record<ReasoningEffort, string> = {
  none: '关闭', auto: '自动', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高',
  max: '最高', ultra: '极高', persistent: '持续',
}
const efforts = Object.keys(effortLabels) as ReasoningEffort[]
const neon: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh']
const compatible: ReasoningEffort[] = ['none', 'minimal', ...neon]

export function isEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && Object.hasOwn(effortLabels, value)
}

// 只保留客户端能发送的枚举。空数组表示服务商明确没有可选档位，缺少字段表示未知。
export function cleanLevels(raw: unknown, models: string[]): Provider['reasoningLevels'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  const allowed = new Set(models)
  const entries: [string, ReasoningEffort[]][] = []
  for (const [model, values] of Object.entries(raw)) {
    if (!allowed.has(model) || !Array.isArray(values) || ['__proto__', 'constructor', 'prototype'].includes(model)) continue
    entries.push([model, efforts.filter(e => values.includes(e))])
  }
  return entries.length ? Object.fromEntries(entries) : undefined
}

export function modelLevels(list: unknown[], models: string[]): Provider['reasoningLevels'] {
  const levels = new Map<string, unknown[]>()
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    if (typeof row.id !== 'string') continue
    const raw = Array.isArray(row.reasoning_levels) ? row.reasoning_levels : row.supported_reasoning_levels
    if (row.reasoning === false) levels.set(row.id, [])
    else if (Array.isArray(raw)) levels.set(row.id, raw.map(v => typeof v === 'string' ? v : v?.effort))
  }
  return cleanLevels(Object.fromEntries(levels), models)
}

export function cleanOverrides(raw: unknown): ReasoningOverride[] | undefined {
  if (!Array.isArray(raw)) return
  const choices = new Map<string, ReasoningOverride>()
  for (const item of raw) {
    const { providerId, model, effort } = item ?? {}
    if (typeof providerId !== 'string' || !providerId || typeof model !== 'string' || !model) continue
    if (effort !== 'default' && !isEffort(effort)) continue
    choices.set(JSON.stringify([providerId, model]), { providerId, model, effort })
  }
  return choices.size ? Array.from(choices.values()) : undefined
}

export function reasoningOptions(provider: Provider | undefined, model: string) {
  const declared = provider?.reasoningLevels?.[model]
  if (Array.isArray(declared)) return { levels: declared, source: 'provider' as const }
  if (model.split('/').at(-1)?.toLowerCase() === 'gemini-4-neon') return { levels: neon, source: 'model' as const }
  return { levels: compatible, source: 'compatible' as const }
}

/** 重答按本次目标查找设置，避免把当前模型的档位传给另一个服务商。 */
export function resolveReasoning(assistant: Assistant, topic: Topic, provider: Provider, choice: ModelChoice) {
  const options = reasoningOptions(provider, choice.model)
  const matches = (c: ModelChoice) => c.providerId === choice.providerId && c.model === choice.model
  const inherited = matches(assistant) && assistant.reasoningEffort && options.levels.includes(assistant.reasoningEffort)
    ? assistant.reasoningEffort : undefined
  const stored = topic.reasoningOverrides?.find(matches)?.effort
  const override = stored === 'default' || (stored && options.levels.includes(stored)) ? stored : undefined
  const effort = override === 'default' ? undefined : override ?? inherited
  return { ...options, inherited, stored, override, effort }
}
