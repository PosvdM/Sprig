import type { AnswerView, Theme } from '../contracts'

/** `sideWidth`: the sidebar width in pixels the user chose; absent for the default. The style sheet limits it. */
export type Prefs = { theme: Theme; chatWidth: number; answers: AnswerView; sideWidth?: number }
export const chatWidth = { min: 50, max: 100, initial: 90 } as const

function parseWidth(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(chatWidth.max, Math.max(chatWidth.min, Math.round(value)))
    : chatWidth.initial
}

function parseSideWidth(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined
}

const KEY = 'sprig:prefs'
const defaults: Prefs = { theme: 'system', chatWidth: chatWidth.initial, answers: 'single' }

function parseTheme(value: unknown): Theme {
  return value === 'light' || value === 'dark' || value === 'system' ? value : defaults.theme
}

function storage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage } catch { return null }
}

function read(): Prefs {
  try {
    const raw = JSON.parse(storage()?.getItem(KEY) ?? 'null') as Partial<Prefs> | null
    return { theme: parseTheme(raw?.theme), chatWidth: parseWidth(raw?.chatWidth), answers: raw?.answers === 'side' ? 'side' : defaults.answers, sideWidth: parseSideWidth(raw?.sideWidth) }
  } catch {
    return { ...defaults }
  }
}

// Device-local preferences. They live in localStorage and never enter the synced Library.
let current = read()
const listeners = new Set<() => void>()

export const prefsStore = {
  get: (): Prefs => current,
  subscribe(fn: () => void) {
    listeners.add(fn)
    return () => { listeners.delete(fn) }
  },
  set(patch: Partial<Prefs>) {
    current = { ...current, ...patch, chatWidth: parseWidth(patch.chatWidth ?? current.chatWidth) }
    try { storage()?.setItem(KEY, JSON.stringify(current)) } catch { /* storage full or blocked: keep in memory */ }
    listeners.forEach(fn => fn())
  },
}

const darkQuery = '(prefers-color-scheme: dark)'

export function subscribeDark(fn: () => void) {
  if (typeof matchMedia === 'undefined') return () => {}
  const media = matchMedia(darkQuery)
  media.addEventListener('change', fn)
  return () => media.removeEventListener('change', fn)
}

export function systemDark() {
  return typeof matchMedia !== 'undefined' && matchMedia(darkQuery).matches
}

export function resolveTheme(theme: Theme, dark: boolean): 'light' | 'dark' {
  return theme === 'system' ? (dark ? 'dark' : 'light') : theme
}
