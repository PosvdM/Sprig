import type { Library, Provider, Row } from '../contracts'

// Copies only the five synced Library fields, dropping Snapshot-only state such as
// assistantId, topicId, busy and error.
export function pickLibrary(source: Library): Library {
  const { providers, assistants, presets, topics, messages } = source
  return { providers, assistants, presets, topics, messages }
}

export function live<T extends Row>(rows: T[]): T[] {
  return rows.filter(row => !row.deleted)
}

/** Names of the live providers among `ids`. Unknown ids and unnamed providers are left out, so no id reaches the screen. */
export function providerNames(ids: string[] | undefined, providers: Provider[]): string[] {
  return (ids ?? []).map(id => providers.find(p => p.id === id && !p.deleted)?.name.trim()).filter((name): name is string => !!name)
}

export function uid() {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2) + Date.now().toString(36)
}

// Same rule as src/platform/net.ts and the native HTTP scope in src-tauri/capabilities/default.json.
export function isLoopback(hostname: string) {
  const host = hostname.toLowerCase()
  return host === 'localhost' || host === '127.0.0.1'
}

// Returns an error message, or null when the address is HTTPS or loopback HTTP.
export function checkAddress(value: string): string | null {
  let url: URL
  try { url = new URL(value.trim()) } catch { return '地址格式不正确' }
  if (url.username || url.password) return '地址中不能包含用户名或密码'
  if (url.protocol === 'https:') return null
  if (url.protocol === 'http:' && isLoopback(url.hostname)) return null
  return '只支持 HTTPS 地址，或本机回环地址的 HTTP'
}

export function originOf(value: string): string | null {
  try { return new URL(value.trim()).origin } catch { return null }
}
