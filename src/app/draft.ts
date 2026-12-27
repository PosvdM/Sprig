// Draft rules shared by the settings editors for providers, assistants and presets.
import type { Provider } from '../contracts'
import { cleanLevels } from '../reasoning'

/** Row content without `updated`, which the engine refreshes on every save. Key order does not matter, and an empty text equals an absent one. */
export function content(row: object) {
  return JSON.stringify(Object.entries(row).filter(([k, v]) => k !== 'updated' && v !== undefined && v !== '').sort(([a], [b]) => (a < b ? -1 : 1)))
}

/**
 * Decides what to do when the stored row changes under an open draft (a save, fetched
 * models or a sync). Returns the row the draft should take, or null to keep the draft.
 * A draft without unsaved edits follows the stored row, and so does a draft whose edits
 * were just saved; a draft with other unsaved edits is kept.
 */
export function follow<T extends object>(draft: T, base: T | null, source: T): T | null {
  const edited = !base || content(draft) !== content(base)
  return !edited || content(draft) === content(source) ? source : null
}

/** 同一地址拉取或同步模型时保留用户刚刚增删的模型，能力只取最新的服务商记录。 */
export function refreshProviderDraft(draft: Provider, base: Provider, source: Provider): Provider | null {
  if (draft.id !== source.id || base.id !== source.id || draft.baseUrl.trim() !== source.baseUrl || base.baseUrl !== source.baseUrl) return null
  const original = new Set(base.models)
  const edited = new Set(draft.models)
  const models = [...new Set([
    ...source.models.filter(id => !original.has(id) || edited.has(id)),
    ...draft.models.filter(id => !original.has(id)),
  ])]
  return { ...draft, models, reasoningLevels: cleanLevels(source.reasoningLevels, models) }
}

/** True when the draft differs from the stored row, ignoring `updated`. */
export function isDirty<T extends object>(draft: T | null, source: T | null, isNew: boolean) {
  return !!draft && (isNew || !source || content(draft) !== content(source))
}
