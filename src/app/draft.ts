// Draft rules shared by the settings editors for providers, assistants and presets.

/** Row content without `updated`, which the engine refreshes on every save. Key order does not matter. */
export function content(row: object) {
  return JSON.stringify(Object.entries(row).filter(([k, v]) => k !== 'updated' && v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)))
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

/** True when the draft differs from the stored row, ignoring `updated`. */
export function isDirty<T extends object>(draft: T | null, source: T | null, isNew: boolean) {
  return !!draft && (isNew || !source || content(draft) !== content(source))
}
