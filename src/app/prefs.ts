import type { Theme } from '../contracts'

export type Ui = 'opus' | 'neon'
export type Prefs = { ui: Ui; theme: Theme; chatWidth: number }
export const chatWidth = { min: 50, max: 100, initial: 90 } as const

function parseWidth(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(chatWidth.max, Math.max(chatWidth.min, Math.round(value)))
    : chatWidth.initial
}

// Visual names shown in settings. `opus` / `neon` stay as code and URL identifiers.
export const uiNames: Record<Ui, { name: string; note: string }> = {
  opus: { name: 'Opus', note: '纸面质感，留白宽松，适合长时间阅读' },
  neon: { name: 'Neon', note: '深色霓虹，信息紧凑，适合夜间写作' },
}

const KEY = 'sprig:prefs'
const defaults: Prefs = { ui: 'opus', theme: 'system', chatWidth: chatWidth.initial }

export function parseUi(value: string | null | undefined): Ui | null {
  return value === 'opus' || value === 'neon' ? value : null
}

function parseTheme(value: unknown): Theme {
  return value === 'light' || value === 'dark' || value === 'system' ? value : defaults.theme
}

function storage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage } catch { return null }
}

function read(): Prefs {
  try {
    const raw = JSON.parse(storage()?.getItem(KEY) ?? 'null') as Partial<Prefs> | null
    return { ui: parseUi(raw?.ui) ?? defaults.ui, theme: parseTheme(raw?.theme), chatWidth: parseWidth(raw?.chatWidth) }
  } catch {
    return { ...defaults }
  }
}

function urlUi(): Ui | null {
  if (typeof location === 'undefined') return null
  return parseUi(new URLSearchParams(location.search).get('ui'))
}

// Device-local preferences. They live in localStorage and never enter the synced Library.
// `?ui=opus|neon` overrides the saved choice for the current page load only.
let saved = read()
let override = urlUi()
let current: Prefs = { ...saved, ui: override ?? saved.ui }
const listeners = new Set<() => void>()

function publish() {
  current = { ...saved, ui: override ?? saved.ui }
  listeners.forEach(fn => fn())
}

export const prefsStore = {
  get: (): Prefs => current,
  subscribe(fn: () => void) {
    listeners.add(fn)
    return () => { listeners.delete(fn) }
  },
  set(patch: Partial<Prefs>) {
    saved = { ...saved, ...patch, chatWidth: parseWidth(patch.chatWidth ?? saved.chatWidth) }
    if (patch.ui) override = null
    try { storage()?.setItem(KEY, JSON.stringify(saved)) } catch { /* storage full or blocked: keep in memory */ }
    publish()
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
