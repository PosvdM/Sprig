import type { Assistant, ModelChoice, Provider, Topic } from '../contracts'

export interface EffectiveModel {
  /** Currently active model choice for this topic (override > assistant default). */
  choice: ModelChoice | null
  /** Whether the active model comes from a topic override, assistant default, or neither. */
  source: 'topic' | 'assistant' | 'none'
  /** True when the topic explicitly overrides the assistant's default model. */
  isOverride: boolean
  /** Live provider matching `choice`, if still present. */
  provider: Provider | undefined
  /** Assistant's configured default model choice, if any. */
  defaultChoice: ModelChoice | null
  /** Live provider matching `defaultChoice`, if still present. */
  defaultProvider: Provider | undefined
  /** True when at least one live provider has at least one configured model. */
  hasAnyModels: boolean
  /** True when `choice` resolves to a live provider and non-empty model ID. */
  ready: boolean
}

function cleanChoice(choice: ModelChoice | undefined): ModelChoice | undefined {
  if (!choice) return undefined
  const providerId = choice.providerId.trim()
  const model = choice.model.trim()
  return providerId && model ? { providerId, model } : undefined
}

export function modelChoiceEquals(a: ModelChoice | null | undefined, b: ModelChoice | null | undefined): boolean {
  if (!a || !b) return false
  return a.providerId === b.providerId && a.model === b.model
}

export function providerNameFor(providers: Provider[], providerId: string | undefined): string | undefined {
  if (!providerId) return undefined
  const found = providers.find((p) => !p.deleted && p.id === providerId)
  return found?.name?.trim() || undefined
}

export function resolveEffectiveModel(
  assistant: Assistant | null | undefined,
  topic: Topic | null | undefined,
  providers: Provider[],
): EffectiveModel {
  const liveProviders = providers.filter((p) => !p.deleted)
  const hasAnyModels = liveProviders.some((p) => p.models.some((m) => m.trim().length > 0))

  const defaultProviderId = assistant?.providerId?.trim() || ''
  const defaultModel = assistant?.model?.trim() || ''
  const defaultProvider = defaultProviderId
    ? liveProviders.find((p) => p.id === defaultProviderId)
    : undefined
  const defaultChoice: ModelChoice | null =
    defaultProviderId && defaultModel
      ? { providerId: defaultProviderId, model: defaultModel }
      : null

  const override = cleanChoice(topic?.modelOverride)
  if (topic?.modelOverride !== undefined && !override) {
    return { choice: null, source: 'topic', isOverride: true, provider: undefined, defaultChoice, defaultProvider, hasAnyModels, ready: false }
  }
  if (override) {
    const provider = liveProviders.find((p) => p.id === override.providerId)
    return {
      choice: override,
      source: 'topic',
      isOverride: true,
      provider,
      defaultChoice,
      defaultProvider,
      hasAnyModels,
      ready: Boolean(provider && override.model),
    }
  }

  if (defaultChoice) {
    return {
      choice: defaultChoice,
      source: 'assistant',
      isOverride: false,
      provider: defaultProvider,
      defaultChoice,
      defaultProvider,
      hasAnyModels,
      ready: Boolean(defaultProvider && defaultChoice.model),
    }
  }

  return {
    choice: null,
    source: 'none',
    isOverride: false,
    provider: defaultProvider,
    defaultChoice: null,
    defaultProvider,
    hasAnyModels,
    ready: false,
  }
}
