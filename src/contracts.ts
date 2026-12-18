// Public contract shared by the two views, local engine, platform and sync adapters.
export type Mode = 'chat' | 'gemini'
export type Theme = 'light' | 'dark' | 'system'
// `base`: on a tombstone, the `updated` of the version the deleting device saw. Merging keeps edits newer than it.
export type Row = { id: string; updated: number; deleted?: boolean; base?: number }
export type Provider = Row & { name: string; baseUrl: string; models: string[] }
export type Assistant = Row & { name: string; system: string; providerId: string; model: string; mode: Mode; presetId: string; temperature?: number; maxTokens?: number }
export type Preset = Row & { name: string; system: string; instruction: string; template: string; readDescription: string; writeDescription: string; textDescription: string; expected: string }
export type Topic = Row & { assistantId: string; title: string; leafId: string | null }
export type Message = Row & { topicId: string; parentId: string | null; role: 'user' | 'assistant'; text: string; status: 'pending' | 'done' | 'error' | 'cancelled'; mode: Mode; error?: string; model?: string; trace?: Record<string,unknown>[] }
export type Library = { providers: Provider[]; assistants: Assistant[]; presets: Preset[]; topics: Topic[]; messages: Message[] }
// keyRevision: increases after each API Key write or removal on this device; never stored or synced.
export type Snapshot = Library & { assistantId: string; topicId: string; busy: boolean; error?: string; keyRevision?: number }
export interface Engine {
  getSnapshot(): Snapshot
  subscribe(fn: () => void): () => void
  chooseAssistant(id: string): void
  newTopic(): void
  chooseTopic(id: string): void
  renameTopic(id: string, title: string): void
  deleteTopic(id: string): void
  chooseBranch(messageId: string): void
  send(input: string): Promise<void>
  edit(messageId: string, text: string): Promise<void>
  retry(assistantMessageId: string): Promise<void>
  cancel(): void
  saveAssistant(value: Assistant): void
  saveProvider(value: Provider): void
  savePreset(value: Preset): void
  setKey(providerId: string, key: string): Promise<void>
  /** True when this device has a key bound to the provider's current origin; only such a key is sent. */
  hasKey(providerId: string): Promise<boolean>
  /**
   * True when this device stores any key for the provider, including one bound to an earlier origin.
   * Used only to offer removing it; such a key is never sent.
   */
  hasStoredKey?(providerId: string): Promise<boolean>
  fetchModels(providerId: string): Promise<string[]>
  applyLibrary(incoming: Library): Promise<void>
}
export interface Platform {
  fetch: typeof fetch
  get(name: string): Promise<string | null>
  set(name: string, value: string): Promise<void>
  getSecret(name: string): Promise<string | null>
  setSecret(name: string, value: string | null): Promise<void>
}
export type Dav = { url: string; username: string; password: string; passphrase?: string }
export type Tab = 'models' | 'assistants' | 'presets' | 'sync' | 'appearance'
export interface ViewProps {
  state: Snapshot
  engine: Engine
  theme: 'light' | 'dark'
  settings: (tab?: Tab) => void
  sync: () => void
  syncState: 'off' | 'syncing' | 'ok' | 'error'
}
