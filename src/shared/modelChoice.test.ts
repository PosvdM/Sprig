import { describe, expect, it } from 'vitest'
import type { Assistant, Provider, Topic } from '../contracts'
import { modelChoiceEquals, providerNameFor, resolveEffectiveModel } from './modelChoice'

const providers: Provider[] = [
  { id: 'p1', updated: 1, name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', models: ['gpt-4o', 'gpt-4o-mini'] },
  { id: 'p2', updated: 1, name: 'Claude', baseUrl: 'https://api.anthropic.com/v1', models: ['claude-3.7'] },
  { id: 'p-del', updated: 1, deleted: true, name: 'Deleted', baseUrl: 'https://del.invalid/v1', models: ['old'] },
]

const assistantWithDefault: Assistant = {
  id: 'a1',
  updated: 1,
  name: '默认助手',
  system: '',
  providerId: 'p1',
  model: 'gpt-4o',
  mode: 'chat',
  presetId: 'preset-gemini',
}

const assistantNoDefault: Assistant = {
  ...assistantWithDefault,
  id: 'a2',
  providerId: 'p1',
  model: '',
}

const baseTopic: Topic = { id: 't1', updated: 1, assistantId: 'a1', title: '话题 1', leafId: null }

describe('resolveEffectiveModel', () => {
  it('inherits assistant default when topic has no override', () => {
    const res = resolveEffectiveModel(assistantWithDefault, baseTopic, providers)
    expect(res.source).toBe('assistant')
    expect(res.isOverride).toBe(false)
    expect(res.choice).toEqual({ providerId: 'p1', model: 'gpt-4o' })
    expect(res.provider?.id).toBe('p1')
    expect(res.ready).toBe(true)
    expect(res.hasAnyModels).toBe(true)
  })

  it('keeps a blank override visible for reset without selecting the default', () => {
    const topic = { ...baseTopic, modelOverride: { providerId: 'p2', model: ' ' } }
    expect(resolveEffectiveModel(assistantWithDefault, topic, providers)).toMatchObject({ choice: null, isOverride: true, ready: false })
  })

  it('prefers topic modelOverride across providers over assistant default', () => {
    const overridden: Topic = { ...baseTopic, modelOverride: { providerId: 'p2', model: 'claude-3.7' } }
    const res = resolveEffectiveModel(assistantWithDefault, overridden, providers)
    expect(res.source).toBe('topic')
    expect(res.isOverride).toBe(true)
    expect(res.choice).toEqual({ providerId: 'p2', model: 'claude-3.7' })
    expect(res.defaultChoice).toEqual({ providerId: 'p1', model: 'gpt-4o' })
    expect(res.provider?.id).toBe('p2')
    expect(res.ready).toBe(true)
  })

  it('allows topic override even when assistant has no default model', () => {
    const overridden: Topic = { ...baseTopic, modelOverride: { providerId: 'p2', model: 'claude-3.7' } }
    const res = resolveEffectiveModel(assistantNoDefault, overridden, providers)
    expect(res.source).toBe('topic')
    expect(res.isOverride).toBe(true)
    expect(res.defaultChoice).toBeNull()
    expect(res.choice).toEqual({ providerId: 'p2', model: 'claude-3.7' })
    expect(res.ready).toBe(true)
  })

  it('reports hasAnyModels=true and ready=false when assistant has no default and topic has no override', () => {
    const res = resolveEffectiveModel(assistantNoDefault, baseTopic, providers)
    expect(res.source).toBe('none')
    expect(res.choice).toBeNull()
    expect(res.ready).toBe(false)
    expect(res.hasAnyModels).toBe(true)
  })

  it('ignores deleted providers and compares choices cleanly', () => {
    const overridden: Topic = { ...baseTopic, modelOverride: { providerId: 'p-del', model: 'old' } }
    const res = resolveEffectiveModel(assistantNoDefault, overridden, providers)
    expect(res.isOverride).toBe(true)
    expect(res.provider).toBeUndefined()
    expect(res.ready).toBe(false)
    expect(providerNameFor(providers, 'p-del')).toBeUndefined()
    expect(providerNameFor(providers, 'p2')).toBe('Claude')
    expect(modelChoiceEquals({ providerId: 'p1', model: 'gpt-4o' }, { providerId: 'p1', model: 'gpt-4o' })).toBe(true)
    expect(modelChoiceEquals({ providerId: 'p1', model: 'gpt-4o' }, { providerId: 'p2', model: 'gpt-4o' })).toBe(false)
  })
})
