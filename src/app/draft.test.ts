import { describe, expect, it } from 'vitest'
import type { Assistant, Preset, Provider } from '../contracts'
import { defaultPreset } from '../engine'
import { follow, isDirty, refreshProviderDraft } from './draft'

const provider: Provider = { id: 'p', updated: 1, name: '本机', baseUrl: 'http://127.0.0.1:1/v1', models: [] }
const assistant: Assistant = { id: 'a', updated: 1, name: '助手', system: '', providerId: 'p', model: 'm', mode: 'chat', presetId: 'g' }
const preset: Preset = { ...defaultPreset(), updated: 1 }

describe('settings drafts', () => {
  it('a saved draft is clean although the engine refreshed updated', () => {
    for (const row of [provider, assistant, preset] as object[]) {
      const draft = { ...row }
      const stored = { ...row, updated: 99 }
      expect(isDirty(draft, stored, false)).toBe(false)
      expect(follow(draft, row, stored)).toBe(stored)
    }
  })

  it('key order and undefined or emptied optional fields do not count as edits', () => {
    const { name, ...rest } = assistant
    const reordered = { ...rest, temperature: undefined, name }
    expect(isDirty(reordered, { ...assistant, updated: 5 }, false)).toBe(false)
    const plain: Preset = { ...preset, documentPrefix: undefined }
    expect(isDirty({ ...plain, documentPrefix: '' }, plain, false)).toBe(false)
    expect(isDirty({ ...plain, documentPrefix: '' }, { ...plain, documentPrefix: '前置' }, false)).toBe(true)
  })

  it('an unsaved edit stays dirty and is kept when the stored row changes', () => {
    const draft = { ...provider, baseUrl: 'https://new.example/v1' }
    const synced = { ...provider, name: '远端改名', updated: 7 }
    expect(isDirty(draft, synced, false)).toBe(true)
    expect(follow(draft, provider, synced)).toBeNull()
  })

  it('a clean draft follows fetched models', () => {
    const fetched = { ...provider, models: ['a', 'b'], updated: 3 }
    expect(follow({ ...provider }, provider, fetched)).toBe(fetched)
  })

  it('服务商同址刷新时，保留未提交的增删与改名，采用最新能力', () => {
    const base = { ...provider, models: ['a', 'b'] }
    const draft = { ...base, models: ['b', 'c'], name: '改名' }
    const source: Provider = { ...base, models: ['a', 'b', 'd'], reasoningLevels: { a: ['high'], b: ['low'], d: [] }, updated: 3 }
    expect(refreshProviderDraft(draft, base, source)).toEqual({
      ...draft, models: ['b', 'd', 'c'], reasoningLevels: { b: ['low'], d: [] },
    })
    expect(refreshProviderDraft({ ...draft, baseUrl: 'https://new.example/v1' }, base, source)).toBeNull()
    expect(refreshProviderDraft(draft, base, { ...source, id: 'other' })).toBeNull()
  })

  it('a new row is dirty until saved', () => {
    expect(isDirty({ ...preset }, preset, true)).toBe(true)
    expect(isDirty(null, preset, false)).toBe(false)
  })
})
