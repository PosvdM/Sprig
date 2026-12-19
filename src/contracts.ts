// Public contract shared by the two views, local engine, platform and sync adapters.
export type Mode = 'chat' | 'gemini'
export type Theme = 'light' | 'dark' | 'system'
// `base`: on a tombstone, the `updated` of the version the deleting device saw. Merging keeps edits newer than it.
export type Row = { id: string; updated: number; deleted?: boolean; base?: number }
export type Provider = Row & { name: string; baseUrl: string; models: string[] }
export type Assistant = Row & { name: string; system: string; providerId: string; model: string; mode: Mode; presetId: string; temperature?: number; maxTokens?: number }
// `documentPrefix`: text placed before the assistant setting and the input in each read_document result; absent means none.
export type Preset = Row & { name: string; system: string; instruction: string; template: string; readDescription: string; writeDescription: string; textDescription: string; expected: string; documentPrefix?: string }
/** A model of one provider; `model` may be any ID the user typed, not only one in `Provider.models`. */
export type ModelChoice = { providerId: string; model: string }
// `modelOverride`: the model this topic uses instead of its assistant's; absent means the topic follows the assistant.
export type Topic = Row & { assistantId: string; title: string; leafId: string | null; modelOverride?: ModelChoice }
// `model` and `providerId` on a reply: the model and provider its request was sent to.
// sentAt stays fixed during streaming and sync. Older messages fall back to updated.
export type Message = Row & { sentAt?: number; topicId: string; parentId: string | null; role: 'user' | 'assistant'; text: string; status: 'pending' | 'done' | 'error' | 'cancelled'; mode: Mode; error?: string; model?: string; providerId?: string; trace?: Record<string,unknown>[] }
export type Library = { providers: Provider[]; assistants: Assistant[]; presets: Preset[]; topics: Topic[]; messages: Message[] }
// keyRevision: increases after each API Key write or removal on this device; never stored or synced.
// generation: while busy, the reply being generated and when it started (`Date.now()`); never stored or synced.
export type Snapshot = Library & { assistantId: string; topicId: string; busy: boolean; error?: string; keyRevision?: number; generation?: { messageId: string; startedAt: number } }
export interface Engine {
  getSnapshot(): Snapshot
  subscribe(fn: () => void): () => void
  chooseAssistant(id: string): void
  newTopic(): void
  chooseTopic(id: string): void
  renameTopic(id: string, title: string): void
  deleteTopic(id: string): void
  /**
   * Deletes the message and all its descendants, keeping its siblings. `expectedIds` is the set the
   * user confirmed (see `subtreeIds` in src/engine/messageTree.ts); when the subtree differs now,
   * nothing is deleted and `Snapshot.error` asks for a new confirmation. A selection inside the
   * subtree moves to a remaining sibling's latest continuation, else to the parent.
   */
  deleteMessage(id: string, expectedIds: ReadonlySet<string>): void
  /** Selects the message and its most recently updated continuation as the topic's context. */
  chooseBranch(messageId: string): void
  send(input: string): Promise<void>
  edit(messageId: string, text: string): Promise<void>
  /**
   * Sets the model of the selected topic, or with null makes it follow its assistant again.
   * The provider must exist and the model must not be blank; otherwise nothing changes.
   */
  setTopicModel(choice: ModelChoice | null): void
  /**
   * Generates a new sibling of the reply. `choice` applies to this request only and changes
   * neither the topic nor the assistant; an invalid choice is rejected without a request.
   * The new reply becomes the selection only when the question ends the selected path or its
   * selected reply is the failed last turn; otherwise the selection stays until `chooseBranch`.
   */
  retry(assistantMessageId: string, choice?: ModelChoice): Promise<void>
  /** Copies the path and selects the new topic. A final question becomes an unsent draft. */
  forkTopic(messageId: string): { topicId: string; draft?: string } | void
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
  /** Opens the settings window; `editAssistantId` selects that assistant on the `assistants` tab. */
  settings: (tab?: Tab, editAssistantId?: string) => void
  sync: () => void
  syncState: 'off' | 'syncing' | 'ok' | 'error'
}
