import { describe, expect, it } from 'vitest'
import type { Assistant, Preset, Provider } from '../contracts'
import { defaultPreset } from '../engine'
import { follow, isDirty } from './draft'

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

  it('key order and undefined optional fields do not count as edits', () => {
    const { name, ...rest } = assistant
    const reordered = { ...rest, temperature: undefined, name }
    expect(isDirty(reordered, { ...assistant, updated: 5 }, false)).toBe(false)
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

  it('a new row is dirty until saved', () => {
    expect(isDirty({ ...preset }, preset, true)).toBe(true)
    expect(isDirty(null, preset, false)).toBe(false)
  })
})
