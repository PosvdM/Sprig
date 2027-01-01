import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { Assistant, Engine, Mode, ModelListing, Preset, Provider, Row, Snapshot, Tab, Theme } from '../contracts'
import { ArrowLeft, Bot, Cloud, Palette, Plug, ScrollText, X, type LucideIcon } from 'lucide-react'
import { defaultPreset } from '../engine'
import { cleanLevels, effortLabels, isEffort, reasoningOptions } from '../reasoning'
import { content, follow, isDirty, refreshProviderDraft } from './draft'
import { checkAddress, live, originOf, providerNames, uid } from './library'
import { PickModels, type ModelChange } from './PickModels'
import { confirmOpen, useConfirm } from '../shared/ConfirmDialog'
import { useBack } from '../shared/useBack'
import { useMedia } from '../shared/useMedia'
import { chatWidth, prefsStore, type Prefs } from './prefs'
import type { KeySyncState, KeySyncStatus } from '../sync'
import { checkSyncAddress, syncAddressInput, syncDirectory, syncInputFromSaved, syncTarget, syncUrlFromInput, type SyncController, type SyncCredentials, type SyncSettings, type SyncStatus } from './sync'

const keyNotes: Record<KeySyncState, string> = {
  idle: '',
  ok: 'API Key 已用同步密码加密同步。',
  skipped: '未填写同步密码，API Key 没有同步，需在每台设备上分别填写。',
  wrong_passphrase: '同步密码与云端不一致，API Key 没有同步。云端和本机的 Key 都没有改动。',
  error: 'API Key 同步失败，其他数据已同步。',
  conflict: '有服务商在本机和云端保存了不同的 API Key，两边都已保留，没有互相覆盖，其他数据已同步。如需改用云端的 Key，在「模型服务」中点「清除 Key」，再用正确的同步密码同步一次。',
}

/** Shown after a key sync that skipped providers whose key belongs to another address; the names follow. */
const mismatchNote = (names: string[]) =>
  `以下服务商的 API Key 与当前服务地址不匹配，没有同步：${names.join('、')}。本机的 Key 属于原地址时，在「模型服务」中点「清除 Key」，再同步一次即可取回云端为新地址保存的 Key；也可以直接填写新的 Key。`

type Props = {
  tab?: Tab
  editAssistantId?: string
  onTab: (tab?: Tab) => void
  onClose: () => void
  state: Snapshot
  engine: Engine
  sync: SyncController
  status: SyncStatus
  prefs: Prefs
  demo: boolean
}

const tabs: { id: Tab; label: string; note: string; icon: LucideIcon }[] = [
  { id: 'models', label: '模型服务', note: '接口地址、API Key 和可用模型', icon: Plug },
  { id: 'assistants', label: '助手', note: '人设、默认模型和对话模式', icon: Bot },
  { id: 'presets', label: '写作预设', note: '写作模式发给模型的提示词和工具说明', icon: ScrollText },
  { id: 'sync', label: '同步', note: '通过自己的 WebDAV 在设备之间同步', icon: Cloud },
  { id: 'appearance', label: '外观', note: '只影响这台设备', icon: Palette },
]

const modeNames: Record<Mode, string> = { chat: '普通对话', gemini: '写作模式' }

function message(error: unknown) {
  return error instanceof Error && error.message ? error.message : '操作失败'
}

/** 离开没保存的内容前先确认，由各个编辑器共用。 */
type Guard = {
  /** 有没保存的修改时先询问，用户选择放弃才执行 `go`。 */
  leave: (go: () => void) => void
  /** 正在编辑、还没保存的内容，用在询问的文字里，如「通用助手」。没有时为空。 */
  unsaved: RefObject<string>
  /** 正在询问是否放弃修改。 */
  asking: boolean
}

function useGuard() {
  const unsaved = useRef('')
  const { ask, dialog } = useConfirm(null)
  const leave = useCallback(async (go: () => void) => {
    const body = `${unsaved.current}的修改还没有保存，离开后不会保留。`
    if (!unsaved.current || await ask({ title: '放弃没有保存的修改？', body, action: '放弃修改', cancel: '继续编辑' })) go()
  }, [ask])
  const asking = Boolean(dialog)
  return { guard: useMemo<Guard>(() => ({ leave, unsaved, asking }), [leave, asking]), dialog }
}

/** 编辑器用它登记没保存的内容，保存或关闭编辑器后清除。 */
function useUnsaved({ unsaved }: Guard, what: string) {
  useEffect(() => {
    unsaved.current = what
    return () => { unsaved.current = '' }
  }, [unsaved, what])
}

export function Settings({ tab, editAssistantId, onTab, onClose, state, engine, sync, status, prefs, demo }: Props) {
  const { guard, dialog: confirmDialog } = useGuard()
  const { leave } = guard
  const close = () => leave(onClose)
  useEffect(() => {
    // 在捕获阶段处理，避免设置窗口下面的抽屉和分支面板被同一次 Esc 关闭。
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || confirmOpen()) return
      e.preventDefault()
      e.stopPropagation()
      leave(onClose)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [leave, onClose])

  // 手机上分两页：先列出各项，选中后显示内容。
  const narrow = useMedia('(max-width: 760px)')
  const current = tabs.find(t => t.id === tab) ?? (narrow ? undefined : tabs[0])
  const shown = current?.id
  // 手机上的返回键先回到列表，再关闭窗口。
  useBack(true, close)
  useBack(Boolean(current), () => leave(() => onTab()), narrow)
  // 宽屏上总有一项打开着，把它记下来。折叠屏合上后仍停在这一项，没保存的内容不会丢。
  useEffect(() => { if (!narrow && !tab) onTab(tabs[0].id) }, [narrow, tab, onTab])
  // 换页后，刚才点的按钮已不在页面上，焦点放回窗口。窗口变窄时正在输入的，焦点留在原处。
  const dialog = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (narrow && !dialog.current?.contains(document.activeElement)) dialog.current?.focus()
  }, [narrow, shown])
  // 键盘弹出后窗口变矮，把正在输入的框滚到看得见的地方。
  const body = useRef<HTMLElement>(null)
  useEffect(() => {
    const el = body.current
    if (!el) return
    let height = el.clientHeight
    const observer = new ResizeObserver(() => {
      const field = document.activeElement
      if (el.clientHeight < height && el.contains(field) && field?.matches('input, textarea, select')) field.scrollIntoView({ block: 'nearest' })
      height = el.clientHeight
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [shown])
  return (
    <div className="sp-overlay" onMouseDown={e => { if (e.target === e.currentTarget) close() }}>
      <div ref={dialog} className="sp-dialog" role="dialog" aria-modal="true" aria-label="设置" tabIndex={-1}>
        {(!narrow || !current) && (
          <nav className="sp-tabs" role="tablist" aria-label="设置分类">
            {tabs.map(({ id, label, note, icon: TabIcon }) => (
              <button key={id} role="tab" aria-selected={id === shown} className={id === shown ? 'is-on' : ''} onClick={() => { if (id !== shown) leave(() => onTab(id)) }}>
                <TabIcon size={16} aria-hidden="true" /><span>{label}{narrow && <small>{note}</small>}</span>
              </button>
            ))}
          </nav>
        )}
        <header className="sp-head">
          {narrow && current && <button className="sp-icon" onClick={() => leave(() => onTab())} aria-label="返回设置列表"><ArrowLeft size={18} /></button>}
          <div>
            <h2>{current?.label ?? '设置'}</h2>
            {current && <p>{current.note}</p>}
          </div>
          <button className="sp-icon" onClick={close} aria-label="关闭设置"><X size={18} /></button>
        </header>
        {current && (
          <main ref={body} className="sp-body">
            {demo && <p className="sp-banner">演示模式：修改只保存在内存中，刷新页面后还原，不会联网或同步。</p>}
            {shown === 'models' && <Providers state={state} engine={engine} guard={guard} syncAt={status.state === 'ok' ? status.at : undefined} />}
            {shown === 'assistants' && <Assistants state={state} engine={engine} guard={guard} initialId={editAssistantId ?? state.assistantId} />}
            {shown === 'presets' && <Presets state={state} engine={engine} guard={guard} />}
            {shown === 'sync' && <Sync sync={sync} status={status} providers={state.providers} guard={guard} onModels={() => leave(() => onTab('models'))} />}
            {shown === 'appearance' && <Appearance prefs={prefs} />}
          </main>
        )}
      </div>
      {confirmDialog}
    </div>
  )
}

/* ---------- shared pieces ---------- */

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="sp-field" role="group" aria-label={label}>
      <span className="sp-label">{label}</span>
      {children}
      {hint && <span className="sp-hint">{hint}</span>}
    </div>
  )
}

function Layout<T extends { id: string; name: string }>({ items, selected, onSelect, onAdd, addLabel, empty, children, badge }: {
  items: T[]; selected: string | null; onSelect: (id: string) => void; onAdd: () => void; addLabel: string; empty: string; children: ReactNode; badge?: (item: T) => ReactNode
}) {
  return (
    <div className="sp-split">
      <aside className="sp-list">
        <button className="sp-add" onClick={onAdd}>＋ {addLabel}</button>
        {items.map(item => (
          <button key={item.id} className={item.id === selected ? 'is-on' : ''} onClick={() => { if (item.id !== selected) onSelect(item.id) }}>
            <span>{item.name || '未命名'}</span>{badge?.(item)}
          </button>
        ))}
      </aside>
      <section className="sp-editor">{selected ? children : <p className="sp-empty">{empty}</p>}</section>
    </div>
  )
}

function Feedback({ note }: { note: { kind: 'ok' | 'error'; text: string } | null }) {
  if (!note) return null
  return <p className={`sp-note is-${note.kind}`} role={note.kind === 'error' ? 'alert' : 'status'}>{note.text}</p>
}

type Note = { kind: 'ok' | 'error'; text: string } | null

/** 确认框打开期间，后台同步可能改动或删除这一行。只有与用户确认时看到的版本相同才删除。 */
const CHANGED_NOTE: Note = { kind: 'error', text: '内容刚被同步更新，没有删除。请核对后重试。' }
function sameVersion(rows: Row[], source: Row | null): boolean {
  return Boolean(source && rows.some(row => row.id === source.id && !row.deleted && row.updated === source.updated))
}

/**
 * Keeps a local draft of the selected row; `fresh` holds a row that is not saved yet.
 * When the stored row changes (a save, fetched models or a sync), a draft without unsaved
 * edits follows it; a draft with unsaved edits is kept.
 */
function useDraft<T extends { id: string }>(rows: T[], initialId?: string, refreshEdited?: (draft: T, base: T, source: T) => T | null) {
  const [selected, setSelected] = useState<string | null>(() => rows.find(row => row.id === initialId)?.id ?? rows[0]?.id ?? null)
  const [fresh, setFresh] = useState<T | null>(null)
  const [copied, setCopied] = useState(false)
  const [draft, setDraft] = useState<T | null>(null)
  const [note, setNote] = useState<Note>(null)
  const base = useRef<T | null>(null)
  const source = fresh && fresh.id === selected ? fresh : rows.find(r => r.id === selected) ?? null
  const isNew = !!fresh && fresh.id === selected
  useEffect(() => { setDraft(source ? { ...source } : null); base.current = source; setNote(null) }, [selected]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (selected && !source) setSelected(rows[0]?.id ?? null) }, [selected, source, rows])
  useEffect(() => {
    if (!source || !draft || draft.id !== source.id || source === base.current) return
    // 草稿地址与存储地址暂时不同时保留原基准，改回同一地址后再合并模型列表。
    const next = follow(draft, base.current, source) ?? (base.current && refreshEdited?.(draft, base.current, source))
    if (next) { setDraft({ ...next }); base.current = source }
  }, [source, draft, refreshEdited])
  const select = (id: string) => { setFresh(null); setSelected(id) }
  const create = (row: T, copy = false) => { setFresh(row); setCopied(copy); setSelected(row.id); setDraft({ ...row }); base.current = row }
  const saved = () => setFresh(null)
  const dirty = isDirty(draft, source, isNew)
  // 新建后什么都没填，离开时不用确认。复制出来的有内容，要确认。
  const unsaved = isDirty(draft, source, isNew && copied)
  return { selected, select, create, draft, setDraft, isNew, source, saved, note, setNote, dirty, unsaved }
}

const quoted = (row: { name: string }) => `「${row.name.trim() || '未命名'}」`

/* ---------- 模型服务 ---------- */

/** `usable`: a key bound to the current address. `stored`: any key this device keeps for the provider. */
type KeyInfo = { usable: boolean; stored: boolean }
type KeyState = { providerId: string; origin: string | null; info: KeyInfo }

/** Unsaved API Key input isolated to the provider and origin visible when it was entered. */
export type ProviderKeyDraft = { providerId: string; origin: string | null; value: string }

/** Returns the verified origin of a valid provider address, or null when the address is empty or invalid. */
export function providerKeyOrigin(baseUrl: string): string | null {
  return checkAddress(baseUrl) ? null : originOf(baseUrl)
}

/**
 * Evaluates whether an unsaved API Key input still belongs to the visible provider and origin.
 * Only new providers may hold an unsaved Key before the address has a verified origin; existing
 * providers require a non-null origin matching the effective target origin (draft origin when
 * saving dirty edits, or both draft and saved origins when clean).
 */
export function resolveProviderKeyDraft(
  keyDraft: ProviderKeyDraft | null,
  ctx: { providerId: string | null; draftOrigin: string | null; savedOrigin: string | null; isNew: boolean; dirty: boolean },
): { value: string; mismatch: boolean } {
  if (!keyDraft || !ctx.providerId || keyDraft.providerId !== ctx.providerId) return { value: '', mismatch: false }
  if (ctx.isNew) return { value: keyDraft.value, mismatch: false }
  const targetOrigin = ctx.dirty ? ctx.draftOrigin : (ctx.draftOrigin && ctx.draftOrigin === ctx.savedOrigin ? ctx.savedOrigin : null)
  if (!keyDraft.origin || !targetOrigin || keyDraft.origin !== targetOrigin) {
    return { value: '', mismatch: true }
  }
  return { value: keyDraft.value, mismatch: false }
}

/** 选完模型后的说明。 */
function pickedNote({ add, remove }: ModelChange): string {
  const parts = [add.length && `添加 ${add.length} 个`, remove.length && `移除 ${remove.length} 个`].filter(Boolean)
  return parts.length ? `已${parts.join('、')}模型` : '模型列表没有变化'
}

const KEY_ORIGIN_CHANGED_NOTE = '服务地址已变更，已清空尚未保存的 API Key，请重新填写。'

async function readKey(engine: Engine, providerId: string): Promise<KeyInfo> {
  const usable = await engine.hasKey(providerId).catch(() => false)
  if (usable) return { usable, stored: true }
  const stored = await Promise.resolve(engine.hasStoredKey?.(providerId) ?? false).catch(() => false)
  return { usable, stored }
}

function Providers({ state, engine, guard, syncAt }: { state: Snapshot; engine: Engine; guard: Guard; syncAt?: number }) {
  const providers = useMemo(() => live(state.providers), [state.providers])
  const d = useDraft<Provider>(providers, undefined, refreshProviderDraft)
  const { ask, dialog: confirmDialog } = useConfirm(d.selected)
  const [keyDraft, setKeyDraft] = useState<ProviderKeyDraft | null>(null)
  const [keyState, setKeyState] = useState<KeyState | null>(null)
  const [modelInput, setModelInput] = useState('')
  const [listing, setListing] = useState<ModelListing | null>(null)
  const [saving, setSaving] = useState(false)
  const [fetching, setFetching] = useState(false)
  const busy = saving || fetching
  const listId = useId()
  const fetchSeq = useRef(0)
  const keyReadSeq = useRef(0)
  const mountedRef = useRef(true)

  const draft = d.draft
  const savedBaseUrl = d.source && !d.isNew ? d.source.baseUrl : null
  const savedOrigin = savedBaseUrl ? providerKeyOrigin(savedBaseUrl) : null
  const addressProblem = draft ? checkAddress(draft.baseUrl) : null
  const draftOrigin = draft ? providerKeyOrigin(draft.baseUrl) : null
  const dirty = d.dirty
  const keyInputDisabled = !d.isNew && !draftOrigin

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      keyReadSeq.current++
    }
  }, [])

  async function refreshKeyInfo(providerId: string, origin: string | null): Promise<KeyInfo> {
    const seq = ++keyReadSeq.current
    const info = await readKey(engine, providerId)
    if (mountedRef.current && seq === keyReadSeq.current) {
      setKeyState({ providerId, origin, info })
    }
    return info
  }

  // Reset transient inputs only when switching providers or creating a new one;
  // same-origin background updates keep unsaved Key, model input and draft edits intact.
  // A model name typed but not added also survives the first save of a new provider.
  useEffect(() => setModelInput(''), [d.selected])
  useEffect(() => {
    setKeyDraft(null)
    setKeyState(null)
    setListing(null)
    return dropFetch
  }, [d.selected, d.isNew]) // eslint-disable-line react-hooks/exhaustive-deps

  // Refresh key status when selection, saved baseUrl, local keyRevision or sync completion changes.
  // Stale out-of-order reads are ignored via keyReadSeq.
  useEffect(() => {
    if (!d.selected || d.isNew) {
      keyReadSeq.current++
      return
    }
    void refreshKeyInfo(d.selected, savedOrigin)
    return () => { keyReadSeq.current++ }
  }, [d.selected, d.isNew, savedBaseUrl, state.keyRevision, syncAt, engine]) // eslint-disable-line react-hooks/exhaustive-deps

  const { value: key, mismatch: keyOriginMismatch } = resolveProviderKeyDraft(keyDraft, {
    providerId: draft?.id ?? null,
    draftOrigin,
    savedOrigin,
    isNew: d.isNew,
    dirty,
  })

  useUnsaved(guard, draft && (d.unsaved || key.trim() || modelInput.trim()) ? quoted(draft) : '')

  useEffect(() => {
    if (!keyOriginMismatch) return
    const hadValue = !!keyDraft?.value.trim()
    setKeyDraft(null)
    if (hadValue) d.setNote({ kind: 'error', text: KEY_ORIGIN_CHANGED_NOTE })
  }, [keyOriginMismatch, keyDraft]) // eslint-disable-line react-hooks/exhaustive-deps

  // Only a key bound to the current origin is usable; a stale one can be removed but is never sent.
  const keyInfo = keyState && !d.isNew && keyState.providerId === d.selected && keyState.origin === savedOrigin ? keyState.info : null
  const hasKey = keyInfo ? keyInfo.usable : null
  const staleKey = !!keyInfo && !keyInfo.usable && keyInfo.stored
  const originChanged = !!draft && !!d.source && !d.isNew && originOf(draft.baseUrl) !== originOf(d.source.baseUrl)
  const users = draft ? live(state.assistants).filter(a => a.providerId === draft.id) : []

  /** 换了服务商、改了地址或关闭设置窗口后，正在拉取的列表已经用不上，不再等它，也不打开选择窗口。 */
  function dropFetch() {
    fetchSeq.current++
    setFetching(false)
  }

  function update(patch: Partial<Provider>) {
    if (!draft) return
    if (patch.baseUrl !== undefined) dropFetch()
    const next = { ...draft, ...patch }
    if (patch.models || patch.baseUrl !== undefined) {
      next.reasoningLevels = next.baseUrl.trim() === d.source?.baseUrl
        ? cleanLevels(d.source.reasoningLevels, next.models) : undefined
    }
    d.setDraft(next)
  }
  function updateKey(value: string) {
    if (!draft) return
    if (!value) { setKeyDraft(null); return }
    const origin = providerKeyOrigin(draft.baseUrl)
    if (!d.isNew && !origin) {
      setKeyDraft(null)
      return
    }
    setKeyDraft({ providerId: draft.id, origin, value })
  }
  function currentProviderOrigin(providerId: string): string | null {
    const liveProvider = engine.getSnapshot().providers.find(p => p.id === providerId && !p.deleted)
    return liveProvider ? providerKeyOrigin(liveProvider.baseUrl) : null
  }
  function rejectStaleKeyDraft() {
    setKeyDraft(null)
    d.setNote({ kind: 'error', text: KEY_ORIGIN_CHANGED_NOTE })
  }
  function addModel(name: string) {
    const value = name.trim()
    if (!draft || busy || !value || draft.models.includes(value)) return
    update({ models: [...draft.models, value] })
    setModelInput('')
  }

  async function save() {
    if (!draft) return
    if (!draft.name.trim()) return d.setNote({ kind: 'error', text: '请填写名称' })
    if (addressProblem) return d.setNote({ kind: 'error', text: addressProblem })
    const nextBaseUrl = draft.baseUrl.trim()
    const nextOrigin = providerKeyOrigin(nextBaseUrl)
    const liveOrigin = d.isNew ? null : currentProviderOrigin(draft.id)
    const resolvedKey = resolveProviderKeyDraft(keyDraft, {
      providerId: draft.id,
      draftOrigin: nextOrigin,
      savedOrigin: liveOrigin,
      isNew: d.isNew,
      dirty,
    })
    if (resolvedKey.mismatch) {
      if (keyDraft?.value.trim()) {
        rejectStaleKeyDraft()
        return
      }
      setKeyDraft(null)
    }
    const trimmedKey = resolvedKey.value.trim()
    if (!d.isNew && !dirty && !trimmedKey) return
    setSaving(true)
    try {
      if (d.isNew || dirty) {
        const next = { ...draft, name: draft.name.trim(), baseUrl: nextBaseUrl }
        engine.saveProvider(next)
        d.setDraft(next)
      }
      if (trimmedKey) await engine.setKey(draft.id, trimmedKey)
      d.saved(); setKeyDraft(null)
      const info = await refreshKeyInfo(draft.id, nextOrigin)
      d.setNote({ kind: 'ok', text: info.usable ? '已保存' : '已保存。还没有可用的 API Key，请填写后再使用。' })
    } catch (e) {
      d.setNote({ kind: 'error', text: message(e) })
    } finally { setSaving(false) }
  }

  async function clearKey() {
    if (!draft || !await ask({ title: '清除本机的 API Key？', body: '云端加密保存的 Key 不会删除。填写了同步密码时，下次同步会从云端取回。', action: '清除' })) return
    setSaving(true)
    try {
      await engine.setKey(draft.id, '')
      setKeyDraft(null)
      await refreshKeyInfo(draft.id, currentProviderOrigin(draft.id))
      d.setNote({ kind: 'ok', text: '已清除本机的 API Key' })
    } catch (e) { d.setNote({ kind: 'error', text: message(e) }) } finally { setSaving(false) }
  }

  async function saveKey() {
    if (!draft || d.isNew) return
    const liveOrigin = currentProviderOrigin(draft.id)
    const resolvedKey = resolveProviderKeyDraft(keyDraft, {
      providerId: draft.id,
      draftOrigin,
      savedOrigin: liveOrigin,
      isNew: false,
      dirty: false,
    })
    if (resolvedKey.mismatch) {
      if (keyDraft?.value.trim()) rejectStaleKeyDraft()
      else setKeyDraft(null)
      return
    }
    const trimmed = resolvedKey.value.trim()
    if (!trimmed || !liveOrigin || dirty) return
    setSaving(true)
    try {
      await engine.setKey(draft.id, trimmed)
      setKeyDraft(null)
      await refreshKeyInfo(draft.id, liveOrigin)
      d.setNote({ kind: 'ok', text: 'API Key 已保存在本机' })
    } catch (e) { d.setNote({ kind: 'error', text: message(e) }) } finally { setSaving(false) }
  }

  async function fetchModels() {
    if (!draft) return
    const seq = ++fetchSeq.current
    const dropped = () => seq !== fetchSeq.current
    setFetching(true)
    try {
      const next = await engine.fetchModels(draft.id)
      if (dropped()) return
      if (next.models.length) { d.setNote(null); setListing(next) }
      else d.setNote({ kind: 'error', text: '服务商没有列出模型，请手动填写模型名' })
    } catch (e) {
      if (!dropped()) d.setNote({ kind: 'error', text: message(e) })
    } finally { if (!dropped()) setFetching(false) }
  }

  async function pickModels(from: ModelListing, change: ModelChange) {
    if (!d.selected) return
    setSaving(true)
    try {
      await engine.pickModels(d.selected, from, change)
      d.setNote({ kind: 'ok', text: pickedNote(change) })
    } catch (e) { d.setNote({ kind: 'error', text: message(e) }) } finally { setSaving(false) }
  }

  async function remove() {
    if (!draft || d.isNew) { d.select(providers[0]?.id ?? ''); return }
    if (!await ask({ title: `删除服务商「${draft.name}」？`, body: users.length ? `${users.length} 个助手正在使用它，删除后需要重新选择。` : '它的地址和模型列表会一并删除。', action: '删除' })) return
    if (!sameVersion(engine.getSnapshot().providers, d.source)) return d.setNote(CHANGED_NOTE)
    engine.saveProvider({ ...draft, ...d.source, deleted: true })
  }

  return (
    <>
    <Layout items={providers} selected={d.selected} onSelect={id => guard.leave(() => d.select(id))} addLabel="添加服务商" empty="还没有模型服务商。添加一个 OpenAI 兼容的服务，填写地址和 API Key。"
      onAdd={() => guard.leave(() => d.create({ id: uid(), updated: 0, name: '新服务商', baseUrl: 'https://', models: [] }))}>
      {draft && (
        <div className="sp-form">
          <Field label="名称"><input value={draft.name} onChange={e => update({ name: e.target.value })} /></Field>
          <Field label="接口地址" hint={addressProblem ?? (originChanged ? '地址的域名或端口已变更，保存后需要重新填写 API Key。' : '例如 https://api.example.com/v1')}>
            <input value={draft.baseUrl} inputMode="url" spellCheck={false} aria-invalid={!!addressProblem} onChange={e => update({ baseUrl: e.target.value })} />
          </Field>
          <Field label="API Key" hint={d.isNew ? '保存服务商时一并保存。Key 只保存在本机的安全存储中。' : keyInputDisabled ? '请先填写有效的接口地址，再填写 API Key。' : hasKey === null ? '正在检查…' : hasKey ? '已保存在本机。填写新的 Key 可替换。' : staleKey ? '本机保存的 Key 属于原来的服务地址，不会发往当前地址。请填写新的 Key；如需改用云端同步的 Key，点「清除 Key」后再同步一次。' : '未设置，或地址变更后需要重新填写。'}>
            <div className="sp-row">
              <input type="password" autoComplete="off" spellCheck={false} disabled={busy || keyInputDisabled} placeholder={keyInputDisabled ? '请先填写有效的接口地址' : hasKey ? '••••••••（已保存）' : '粘贴 API Key'} value={key} onChange={e => updateKey(e.target.value)} />
              {!d.isNew && <button className="sp-btn" disabled={busy || !key.trim() || dirty || keyInputDisabled} title={keyInputDisabled ? '请先填写有效的接口地址' : dirty ? '请先保存服务商' : undefined} onClick={saveKey}>保存 Key</button>}
              {!d.isNew && (hasKey || staleKey) && <button className="sp-btn" disabled={busy} onClick={clearKey}>清除 Key</button>}
            </div>
          </Field>
          <Field label="模型" hint={d.isNew || dirty ? '保存后可从服务商拉取模型列表，也可以手动填写模型名。' : '拉取服务商的模型列表，勾选要使用的，或手动填写模型名。'}>
            <div className="sp-chips">
              {draft.models.map(m => (
                <span key={m} className="sp-chip">{m}<button aria-label={`移除 ${m}`} disabled={busy} onClick={() => update({ models: draft.models.filter(x => x !== m) })}>×</button></span>
              ))}
              {!draft.models.length && <span className="sp-muted">暂无模型</span>}
            </div>
            <div className="sp-row">
              <input placeholder="手动填写模型名，回车添加" value={modelInput} list={listId} onChange={e => setModelInput(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addModel(modelInput) } }} />
              <button className="sp-btn" disabled={busy || !modelInput.trim()} onClick={() => addModel(modelInput)}>添加</button>
              <button className="sp-btn" disabled={busy || d.isNew || dirty} onClick={fetchModels}>拉取模型</button>
            </div>
          </Field>
          <Feedback note={d.note} />
          <footer className="sp-actions">
            <button className="sp-btn is-danger" onClick={remove}>{d.isNew ? '放弃' : '删除'}</button>
            <button className="sp-btn is-primary" disabled={busy || !dirty && !key.trim()} onClick={save}>保存</button>
          </footer>
        </div>
      )}
    </Layout>
    {confirmDialog}
    {/* 有确认框时先不弹出，否则拉取刚好完成时会盖住它。 */}
    {listing && d.source && !confirmDialog && !guard.asking && <PickModels listing={listing} added={d.source.models} onPick={change => void pickModels(listing, change)} onClose={() => setListing(null)} />}
    </>
  )
}

/* ---------- 助手 ---------- */

function optionalNumber(value: string): number | undefined {
  if (!value.trim()) return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

function Assistants({ state, engine, guard, initialId }: { state: Snapshot; engine: Engine; guard: Guard; initialId: string }) {
  const assistants = useMemo(() => live(state.assistants), [state.assistants])
  const providers = useMemo(() => live(state.providers), [state.providers])
  const presets = useMemo(() => live(state.presets), [state.presets])
  const d = useDraft<Assistant>(assistants, initialId)
  const listId = useId()
  const { ask, dialog: confirmDialog } = useConfirm(d.selected)
  const draft = d.draft
  const provider = providers.find(p => p.id === draft?.providerId)
  const model = draft?.model.trim()
  const options = provider && model ? reasoningOptions(provider, model) : undefined
  const effort = draft?.reasoningEffort && options?.levels.includes(draft.reasoningEffort) ? draft.reasoningEffort : undefined
  const dirty = d.dirty
  useUnsaved(guard, draft && d.unsaved ? quoted(draft) : '')

  function update(patch: Partial<Assistant>) { if (draft) d.setDraft({ ...draft, ...patch }) }

  function blank(): Assistant {
    const p = providers[0]
    return { id: uid(), updated: 0, name: '新助手', system: '', providerId: p?.id ?? '', model: p?.models[0] ?? '', mode: 'chat', presetId: presets[0]?.id ?? '' }
  }

  function save(choose: boolean) {
    if (!draft) return
    if (!draft.name.trim()) return d.setNote({ kind: 'error', text: '请填写名称' })
    const model = draft.model.trim()
    if (model && !draft.providerId) return d.setNote({ kind: 'error', text: '请先在「模型服务」中添加服务商' })
    if (draft.mode === 'gemini' && !draft.presetId) return d.setNote({ kind: 'error', text: '写作模式需要选择预设' })
    try {
      const next = { ...draft, name: draft.name.trim(), model, reasoningEffort: effort }
      engine.saveAssistant(next)
      d.setDraft(next)
      d.saved()
      if (choose) engine.chooseAssistant(draft.id)
      d.setNote({ kind: 'ok', text: choose ? '已保存并切换到该助手' : '已保存' })
    } catch (e) { d.setNote({ kind: 'error', text: message(e) }) }
  }

  async function remove() {
    if (!draft || d.isNew) { d.select(assistants[0]?.id ?? ''); return }
    const isLast = () => live(engine.getSnapshot().assistants).length <= 1
    const lastNote: Note = { kind: 'error', text: '至少保留一个助手' }
    if (isLast()) return d.setNote(lastNote)
    if (!await ask({ title: `删除助手「${draft.name}」？`, body: '它的话题也将无法从列表打开。', action: '删除' })) return
    if (isLast()) return d.setNote(lastNote)
    if (!sameVersion(engine.getSnapshot().assistants, d.source)) return d.setNote(CHANGED_NOTE)
    engine.saveAssistant({ ...draft, ...d.source, deleted: true })
  }

  return (
    <>
    <Layout items={assistants} selected={d.selected} onSelect={id => guard.leave(() => d.select(id))} addLabel="添加助手" empty="还没有助手。" onAdd={() => guard.leave(() => d.create(blank()))}
      badge={a => <>{a.mode === 'gemini' && <em className="sp-tag">写作</em>}{a.id === state.assistantId && <em className="sp-tag is-on">当前</em>}</>}>
      {draft && (
        <div className="sp-form">
          <Field label="名称"><input value={draft.name} onChange={e => update({ name: e.target.value })} /></Field>
          <Field label="模式" hint={draft.mode === 'gemini' ? '写作模式让模型通过工具读写正文，按预设中的模板和工具说明工作。' : '普通的多轮对话。'}>
            <div className="sp-seg" role="radiogroup">
              {(Object.keys(modeNames) as Mode[]).map(m => (
                <button key={m} role="radio" aria-checked={draft.mode === m} className={draft.mode === m ? 'is-on' : ''} onClick={() => update({ mode: m })}>{modeNames[m]}</button>
              ))}
            </div>
          </Field>
          <div className="sp-grid">
            <Field label="默认服务商" hint={!providers.length ? '请先在「模型服务」中添加服务商' : '话题未单独切换模型时使用此服务商。'}>
              <select value={draft.providerId} onChange={e => { const p = providers.find(x => x.id === e.target.value); update({ providerId: e.target.value, reasoningEffort: undefined, model: p ? (p.models.includes(draft.model) ? draft.model : p.models[0] ?? draft.model) : '' }) }}>
                <option value="">{draft.providerId && !provider ? '（已删除的服务商）' : '未指定'}</option>
                {draft.providerId && !provider && <option value={draft.providerId}>（已删除的服务商）</option>}
                {providers.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
            <Field label="默认模型" hint="话题未单独切换模型时使用；留空可在输入框下方直接选。可从列表选择或直接输入。">
              <input value={draft.model} list={listId} spellCheck={false} placeholder="留空则在聊天时选择" onChange={e => update({ model: e.target.value, reasoningEffort: undefined })} />
              <datalist id={listId}>{provider?.models.map(m => <option key={m} value={m} />)}</datalist>
            </Field>
          </div>
          {options && options.levels.length > 0 && (
            <Field label="默认思考等级" hint={options.source === 'compatible'
              ? '服务商未列出可用等级。若接口不支持此参数，请选「由服务商决定」。'
              : '仅用于此助手的默认模型。可在聊天页为当前话题单独选择。'}>
              <select aria-label="默认思考等级" value={effort ?? ''} onChange={e => update({ reasoningEffort: isEffort(e.target.value) ? e.target.value : undefined })}>
                <option value="">由服务商决定</option>
                {options.levels.map(level => <option key={level} value={level}>{effortLabels[level]}（{level}）</option>)}
              </select>
            </Field>
          )}
          {draft.mode === 'gemini' && (
            <Field label="写作预设" hint={!presets.length ? '请先在「写作预设」中添加预设' : undefined}>
              <select value={draft.presetId} onChange={e => update({ presetId: e.target.value })}>
                {!presets.some(p => p.id === draft.presetId) && <option value={draft.presetId}>{draft.presetId ? '（已删除的预设）' : '请选择'}</option>}
                {presets.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
          )}
          <Field
            label="系统提示词"
            hint={draft.mode === 'gemini'
              ? '跟随助手的话题会把这段系统提示词放进本轮文档，写作预设负责工具流程。'
              : '跟随助手的话题每轮都使用这段系统提示词，可留空。'}
          >
            <textarea rows={15} value={draft.system} onChange={e => update({ system: e.target.value })} placeholder="可选" />
          </Field>
          <div className="sp-grid">
            <Field label="温度" hint="留空使用服务商默认值">
              <input type="number" step="0.1" min="0" max="2" value={draft.temperature ?? ''} onChange={e => update({ temperature: optionalNumber(e.target.value) })} />
            </Field>
            <Field label="最大输出 tokens" hint="留空使用服务商默认值">
              <input type="number" step="1" min="1" value={draft.maxTokens ?? ''} onChange={e => update({ maxTokens: optionalNumber(e.target.value) })} />
            </Field>
          </div>
          <Feedback note={d.note} />
          <footer className="sp-actions">
            <button className="sp-btn is-danger" onClick={remove}>{d.isNew ? '放弃' : '删除'}</button>
            {!d.isNew && <button className="sp-btn" onClick={() => d.create({ ...draft, id: uid(), updated: 0, name: `${draft.name} 副本` }, true)}>复制</button>}
            <button className="sp-btn" disabled={!dirty && draft.id === state.assistantId} onClick={() => save(true)}>保存并使用</button>
            <button className="sp-btn is-primary" disabled={!dirty} onClick={() => save(false)}>保存</button>
          </footer>
        </div>
      )}
    </Layout>
    {confirmDialog}
    </>
  )
}

/* ---------- 写作预设 ---------- */

type PresetText = Exclude<keyof Preset, keyof Row | 'name'>
const presetFields: { key: PresetText; label: string; hint: string; rows: number; advanced?: boolean }[] = [
  { key: 'documentPrefix', label: '文档前置提示词', hint: '可选。使用此预设的助手共用这段文字。模型读取文档时会依次看到前置提示词、助手人设和本轮消息。', rows: 5 },
  { key: 'system', label: '系统提示词', hint: '在文档外发送，说明模型应如何调用工具和确认写入。默认要求分段写入，写完一段显示一段。', rows: 6 },
  { key: 'instruction', label: '指令', hint: '每轮附加给模型的工作指令。', rows: 5 },
  { key: 'template', label: '消息模板', hint: '用 {{input}} 代表本轮消息。模板只作用于文档最后的本轮消息。', rows: 5 },
  { key: 'readDescription', label: '读取工具说明', hint: '告诉模型读取正文的工具做什么、何时调用。', rows: 3, advanced: true },
  { key: 'writeDescription', label: '写入工具说明', hint: '告诉模型写入正文的工具做什么、何时调用。', rows: 3, advanced: true },
  { key: 'textDescription', label: '正文参数说明', hint: '写入工具中正文参数的说明。', rows: 3, advanced: true },
  { key: 'expected', label: '期望输出', hint: '正文全部写完后，模型最后应回复的内容。回复里没有它时，已写的正文保留，并提示可能不完整。', rows: 3, advanced: true },
]

function Presets({ state, engine, guard }: { state: Snapshot; engine: Engine; guard: Guard }) {
  const presets = useMemo(() => live(state.presets), [state.presets])
  const d = useDraft<Preset>(presets)
  const { ask, dialog: confirmDialog } = useConfirm(d.selected)
  const draft = d.draft
  const dirty = d.dirty
  useUnsaved(guard, draft && d.unsaved ? quoted(draft) : '')
  const users = draft ? live(state.assistants).filter(a => a.mode === 'gemini' && a.presetId === draft.id) : []

  function update(patch: Partial<Preset>) { if (draft) d.setDraft({ ...draft, ...patch }) }
  const field = (f: typeof presetFields[number]) => draft && (
    <Field key={f.key} label={f.label} hint={f.hint}>
      <textarea rows={f.rows} spellCheck={false} value={draft[f.key] ?? ''} onChange={e => update({ [f.key]: e.target.value } as Partial<Preset>)} />
    </Field>
  )
  function fresh(name: string): Preset { return { ...defaultPreset(), id: uid(), updated: 0, name, deleted: undefined } }

  function save() {
    if (!draft) return
    if (!draft.name.trim()) return d.setNote({ kind: 'error', text: '请填写名称' })
    try {
      const next = { ...draft, name: draft.name.trim() }
      engine.savePreset(next)
      d.setDraft(next)
      d.saved(); d.setNote({ kind: 'ok', text: '已保存' })
    } catch (e) { d.setNote({ kind: 'error', text: message(e) }) }
  }

  async function restore() {
    if (!draft || !await ask({ title: '恢复默认内容？', body: '这个预设的所有字段都会换成默认内容，名称保持不变，保存后生效。', action: '恢复', danger: false })) return
    const base = defaultPreset()
    const patch: Partial<Preset> = {}
    for (const { key } of presetFields) {
      if (key === 'documentPrefix') patch.documentPrefix = base.documentPrefix
      else patch[key] = base[key]
    }
    // 等待确认时草稿可能已随同步更新，补到最新的草稿上。
    d.setDraft(now => (now?.id === draft.id ? { ...now, ...patch } : now))
    d.setNote({ kind: 'ok', text: '已填入默认内容，保存后生效' })
  }

  async function remove() {
    if (!draft || d.isNew) { d.select(presets[0]?.id ?? ''); return }
    if (!await ask({ title: `删除预设「${draft.name}」？`, body: users.length ? `${users.length} 个使用写作模式的助手正在使用它，删除后需要重新选择。` : '删除后无法恢复。', action: '删除' })) return
    if (!sameVersion(engine.getSnapshot().presets, d.source)) return d.setNote(CHANGED_NOTE)
    engine.savePreset({ ...draft, ...d.source, deleted: true })
  }

  return (
    <>
    <Layout items={presets} selected={d.selected} onSelect={id => guard.leave(() => d.select(id))} addLabel="添加预设" empty="还没有写作预设。添加后可为使用写作模式的助手选用。" onAdd={() => guard.leave(() => d.create(fresh('新预设')))}>
      {draft && (
        <div className="sp-form">
          <Field label="名称" hint={users.length ? `${users.length} 个助手正在使用` : undefined}><input value={draft.name} onChange={e => update({ name: e.target.value })} /></Field>
          {presetFields.filter(f => !f.advanced).map(field)}
          <details className="sp-more">
            <summary>工具说明和期望输出</summary>
            {presetFields.filter(f => f.advanced).map(field)}
          </details>
          <Feedback note={d.note} />
          <footer className="sp-actions">
            <button className="sp-btn is-danger" onClick={remove}>{d.isNew ? '放弃' : '删除'}</button>
            <button className="sp-btn" onClick={restore}>恢复默认</button>
            {!d.isNew && <button className="sp-btn" onClick={() => d.create({ ...draft, id: uid(), updated: 0, name: `${draft.name} 副本` }, true)}>复制</button>}
            <button className="sp-btn is-primary" disabled={!dirty} onClick={save}>保存</button>
          </footer>
        </div>
      )}
    </Layout>
    {confirmDialog}
    </>
  )
}

/* ---------- 同步 ---------- */

const statusText: Record<SyncStatus['state'], string> = { off: '未设置', syncing: '正在同步…', ok: '已同步', error: '同步失败' }

/** Form values for saved settings: the address field shows the parent directory, never the added `sprig/`. */
const syncForm = (s: SyncSettings): SyncSettings => ({ ...s, url: syncInputFromSaved(s.url) })

function Sync({ sync, status, providers, guard, onModels }: { sync: SyncController; status: SyncStatus; providers: Provider[]; guard: Guard; onModels: () => void }) {
  // The form waits for a readable load: an unreadable or empty placeholder must never be submitted as turning sync off.
  // `form.url` holds the address as typed; `saved.url` and what `save` receives are the actual sync directory.
  const [form, setForm] = useState<SyncSettings | null>(null)
  const [readError, setReadError] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [saved, setSaved] = useState<SyncSettings>(sync.getSettings())
  const [password, setPassword] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [clearPassphrase, setClearPassphrase] = useState(false)
  const [clearPassword, setClearPassword] = useState(false)
  const [stored, setStored] = useState<SyncCredentials>({ password: false, passphrase: false })
  // `scope` is the saved directory and user name the status was read for; see the effect below.
  const [keyRead, setKeyRead] = useState<{ scope: string; status: KeySyncStatus | null } | null>(null)
  const [note, setNote] = useState<Note>(null)
  const [saving, setSaving] = useState(false)
  // 地址为空时两个密码框都不能用，留在里面的密码保存时也不会用到，不算修改。
  const secrets = !!form?.url.trim() && (!!password || !!passphrase)
  const edited = !!form && (content(form) !== content(syncForm(saved)) || secrets || clearPassword || clearPassphrase)
  useUnsaved(guard, edited ? '同步设置' : '')
  const aliveRef = useRef(true)
  const loadSeqRef = useRef(0)
  const loadingRef = useRef(false)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      loadSeqRef.current++
      loadingRef.current = false
    }
  }, [])

  async function loadForm(manualRetry = false) {
    if (sync.disabled) return
    const seq = ++loadSeqRef.current
    loadingRef.current = true
    if (manualRetry) setRetrying(true)
    try {
      await sync.ready()
      if (!aliveRef.current || seq !== loadSeqRef.current) return
      if (sync.getLoadState() === 'read_error') {
        setForm(null)
        setReadError(true)
        setSaved(sync.getSettings())
        setStored({ password: false, passphrase: false })
        if (manualRetry) setNote({ kind: 'error', text: '重试读取失败，仍无法读取同步设置，本机密码已保留。' })
        return
      }
      const credentials = await sync.credentials().catch((): SyncCredentials => ({ password: false, passphrase: false }))
      if (!aliveRef.current || seq !== loadSeqRef.current) return
      if (sync.getLoadState() === 'read_error') {
        setForm(null)
        setReadError(true)
        setSaved(sync.getSettings())
        setStored({ password: false, passphrase: false })
        if (manualRetry) setNote({ kind: 'error', text: '重试读取失败，仍无法读取同步设置，本机密码已保留。' })
        return
      }
      const next = sync.getSettings()
      setReadError(false)
      setNote(null)
      setPassword(''); setPassphrase(''); setClearPassword(false); setClearPassphrase(false)
      setForm(syncForm(next)); setSaved(next); setStored(credentials)
    } finally {
      if (seq === loadSeqRef.current) {
        loadingRef.current = false
        if (aliveRef.current) setRetrying(false)
      }
    }
  }

  async function reload() {
    const credentials = await sync.credentials().catch((): SyncCredentials => ({ password: false, passphrase: false }))
    if (!aliveRef.current) return credentials
    setSaved(sync.getSettings())
    setStored(credentials)
    return credentials
  }

  useEffect(() => {
    if (sync.disabled) return
    setForm(null)
    setReadError(false)
    setRetrying(false)
    setNote(null)
    void loadForm(false)
    return () => {
      loadSeqRef.current++
      loadingRef.current = false
    }
  }, [sync])

  // If a background read (e.g. sync or credentials check) recovers while the read-error view is open,
  // replace the blocked view with the real saved settings automatically.
  useEffect(() => {
    if (sync.disabled || !readError || loadingRef.current) return
    if (sync.getLoadState() === 'read_error') return
    void loadForm(false)
  }, [sync, readError, status.state, status.error])

  // The key status belongs to the saved directory and user name. Saving another directory on the same
  // origin and account may leave status.state and status.at unchanged, so the saved settings are
  // dependencies too; a read started for the previous directory is dropped and never shown.
  const loaded = !!form && !readError
  const keyScope = `${saved.url}\n${saved.username}`
  useEffect(() => {
    if (sync.disabled || !loaded || status.state === 'syncing') return
    let alive = true
    sync.keyStatus().then(s => { if (alive) setKeyRead({ scope: keyScope, status: s }) }, () => {})
    return () => { alive = false }
  }, [sync, loaded, status.state, status.at, keyScope])
  const keyStatus = keyRead?.scope === keyScope ? keyRead.status : null

  if (sync.disabled) return <p className="sp-empty">演示模式不支持同步。</p>
  if (readError) {
    return (
      <div className="sp-form is-wide">
        <div className={`sp-status is-${status.state}`}>
          <span className="sp-dot" />
          <strong>{statusText[status.state]}</strong>
          {status.waiting && <span>· 等待当前回复生成完毕</span>}
          {status.at && status.state !== 'syncing' && <span>· {new Date(status.at).toLocaleString('zh-CN', { hour12: false })}</span>}
          {status.state === 'error' && status.error && <span className="sp-status-error">{status.error}</span>}
        </div>
        <p className="sp-note is-error" role="status">
          {note?.kind === 'error' ? note.text : '未能读取同步设置，本机密码已保留。读取成功前不能修改或保存，请重试读取。'}
        </p>
        <footer className="sp-actions">
          <button className="sp-btn is-primary" disabled={retrying} onClick={() => void loadForm(true)}>
            {retrying ? '正在重试…' : '重试读取'}
          </button>
        </footer>
      </div>
    )
  }
  if (!form) return <p className="sp-empty">正在读取同步设置…</p>

  const keyState = keyStatus?.state ?? 'idle'
  const conflicted = keyState === 'conflict' ? providerNames(keyStatus?.conflicts, providers) : []
  // Providers deleted since the last key sync are left out; their keys no longer matter.
  const mismatched = keyState === 'ok' || keyState === 'conflict' ? providerNames(keyStatus?.skippedOriginMismatch, providers) : []
  // With skipped providers, the plain success text would claim every key was synced.
  const keyNote = [
    keyState === 'ok' && mismatched.length ? '' : keyNotes[keyState],
    conflicted.length ? `涉及的服务商：${conflicted.join('、')}。` : '',
    mismatched.length ? mismatchNote(mismatched) : '',
  ].join('')
  const keyWarn = keyState !== 'ok' || mismatched.length > 0
  const problem = form.url.trim() ? checkSyncAddress(form.url) : null
  // The directory this form would save; null while the address is empty or invalid.
  const folder = problem ? null : syncUrlFromInput(form.url, saved.url) || null
  const savedTarget = syncTarget(saved)
  const target = problem ? null : syncTarget({ ...form, url: folder ?? '' })
  const anyStored = stored.password || stored.passphrase || !!stored.legacyPassword || !!stored.legacyPassphrase
  const storedPassword = stored.password || !!stored.legacyPassword
  const storedPassphrase = stored.passphrase || !!stored.legacyPassphrase
  const legacyNames = [stored.legacyPassword && 'WebDAV 密码', stored.legacyPassphrase && '同步密码'].filter(Boolean).join('和')
  // Secrets are bound to the WebDAV origin and user name; see syncTarget in src/app/sync.ts.
  const closing = !!savedTarget && !form.url.trim()
  const moved = !!savedTarget && !!form.url.trim() && target !== savedTarget
  const keep = !closing && !moved
  const savedDir = syncDirectory(saved.url)
  const folderMoved = !!savedDir && !!folder && syncDirectory(folder) !== savedDir
  const custom = syncAddressInput(saved.url).kind === 'custom'
  const urlHint = problem
    ?? (closing && anyStored ? '留空保存会关闭同步，并清除本机保存的 WebDAV 密码和同步密码。'
      : moved && anyStored ? '域名、端口或用户名已变更。保存时会清除本机为原地址保存的 WebDAV 密码和同步密码，请重新填写。'
        : !folder ? '填写用来存放同步文件的目录，例如 https://dav.example.com/dav/ ，同步文件保存在其中的 sprig 文件夹。只支持 HTTPS 或本机回环地址的 HTTP。留空则关闭同步。'
          : folderMoved ? `同步目录将改为 ${folder} ，原目录中的数据不会迁移。`
            : custom && savedDir ? `正在使用旧版本设置的同步目录 ${folder} 。地址不变时继续使用该目录；改填其他地址时，同步文件保存在所填目录中的 sprig 文件夹。`
              : `同步文件保存在 ${folder} ，该文件夹不存在时同步会自动创建。`)

  async function save(thenSync: boolean) {
    if (!form || readError || sync.getLoadState() === 'read_error') return
    if (problem) return setNote({ kind: 'error', text: problem })
    setSaving(true)
    const hadPassphrase = storedPassphrase
    try {
      await sync.save({ ...form, url: folder ?? '' }, clearPassword ? null : password || undefined, clearPassphrase ? null : passphrase || undefined)
      setPassword(''); setPassphrase(''); setClearPassword(false); setClearPassphrase(false)
      const next = sync.getSettings()
      setForm(syncForm(next))
      const credentials = await reload()
      if (!next.url) setNote({ kind: 'ok', text: anyStored ? '已关闭同步，并清除了本机保存的 WebDAV 密码和同步密码' : '已关闭同步' })
      else {
        const parts = ['已保存']
        if (credentials.legacyPassword) parts.push('旧版本保存的 WebDAV 密码仍未确认，同步前请重新填写或清除')
        else if (!credentials.password) parts.push('没有保存 WebDAV 密码，服务器需要密码时同步会失败')
        if (moved && hadPassphrase && !credentials.passphrase) parts.push('同步密码已清除，需要同步 API Key 时请重新填写')
        setNote({ kind: 'ok', text: parts.length > 1 ? `${parts.join('。')}。` : parts[0] })
      }
      if (thenSync && next.url) void sync.sync(true)
    } catch (e) {
      if (sync.getLoadState() === 'read_error') {
        setForm(null)
        setReadError(true)
        setStored({ password: false, passphrase: false })
        setNote({ kind: 'error', text: message(e) })
      } else {
        setNote({ kind: 'error', text: message(e) })
        await reload()
      }
    } finally { setSaving(false) }
  }

  return (
    <div className="sp-form is-wide">
      <div className={`sp-status is-${status.state}`}>
        <span className="sp-dot" />
        <strong>{statusText[status.state]}</strong>
        {status.waiting && <span>· 等待当前回复生成完毕</span>}
        {status.at && status.state !== 'syncing' && <span>· {new Date(status.at).toLocaleString('zh-CN', { hour12: false })}</span>}
        {status.state === 'error' && status.error && <span className="sp-status-error">{status.error}</span>}
      </div>
      {keyNote && <p className={`sp-note is-${keyWarn ? 'error' : 'ok'}`} role="status">{keyNote}</p>}
      {mismatched.length > 0 && <div className="sp-row"><button className="sp-btn" onClick={onModels}>打开「模型服务」</button></div>}
      {legacyNames && keep && <p className="sp-note is-error" role="status">本机的{legacyNames}由旧版本保存，没有记录所属的服务器，为避免发往其他服务器暂不使用。请重新填写，或勾选「清除」后保存。</p>}
      <Field label="WebDAV 地址" hint={urlHint}>
        <input value={form.url} inputMode="url" spellCheck={false} aria-invalid={!!problem} onChange={e => setForm({ ...form, url: e.target.value })} />
      </Field>
      <div className="sp-grid">
        <Field label="用户名"><input value={form.username} autoComplete="off" onChange={e => setForm({ ...form, username: e.target.value })} /></Field>
        <Field label="密码" hint="只保存在本机的安全存储中，只用于这个地址和用户名">
          <div className="sp-row">
            <input type="password" autoComplete="off" disabled={clearPassword || !form.url.trim()} placeholder={keep && stored.legacyPassword ? '旧版本保存的密码暂不使用，请重新填写' : keep && stored.password ? '已保存，留空不修改' : moved && storedPassword ? '请重新填写' : ''} value={password} onChange={e => setPassword(e.target.value)} />
            {keep && storedPassword && <label className="sp-check"><input type="checkbox" checked={clearPassword} onChange={e => setClearPassword(e.target.checked)} />清除</label>}
          </div>
        </Field>
      </div>
      <Field label="同步密码（可选）" hint="只用于加密同步的 API Key，与 WebDAV 密码无关，其他数据不加密。各设备填写相同的同步密码；未填写或填错时，其他数据照常同步，API Key 不同步。">
        <div className="sp-row">
          <input type="password" autoComplete="off" disabled={clearPassphrase || !form.url.trim()} placeholder={keep && stored.legacyPassphrase ? '旧版本保存的同步密码暂不使用，请重新填写' : keep && stored.passphrase ? '已保存，留空不修改' : moved && storedPassphrase ? '请重新填写，留空则不同步 API Key' : '不加密'} value={passphrase} onChange={e => setPassphrase(e.target.value)} />
          {keep && storedPassphrase && <label className="sp-check"><input type="checkbox" checked={clearPassphrase} onChange={e => setClearPassphrase(e.target.checked)} />清除</label>}
        </div>
      </Field>
      <label className="sp-switch">
        <input type="checkbox" checked={form.auto} onChange={e => setForm({ ...form, auto: e.target.checked })} />
        <span><strong>自动同步</strong><br /><small>启动、回到前台、回复生成完毕，以及修改设置、话题、消息、分支或 API Key 后自动同步。同步失败后暂停 1 分钟。</small></span>
      </label>
      <div className="sp-info">
        <p>同步内容：模型服务商、助手、写作预设、话题和消息。主题、聊天宽度和同步设置只保存在本机。</p>
        <p>API Key 不随普通数据同步。未设置同步密码时同步会跳过 API Key，需要在每台设备的「模型服务」中手动填写；服务商地址被修改后，也需要重新填写 Key。</p>
      </div>
      <Feedback note={note} />
      <footer className="sp-actions">
        <button className="sp-btn" disabled={saving} onClick={() => save(false)}>保存</button>
        <button className="sp-btn is-primary" disabled={saving || status.state === 'syncing' || !form.url.trim()} onClick={() => save(true)}>保存并立即同步</button>
      </footer>
    </div>
  )
}

/* ---------- 外观 ---------- */

const themeNames: Record<Theme, string> = { light: '浅色', dark: '深色', system: '跟随系统' }

function Appearance({ prefs }: { prefs: Prefs }) {
  return (
    <div className="sp-form is-wide">
      <Field label="主题">
        <div className="sp-seg" role="radiogroup">
          {(Object.keys(themeNames) as Theme[]).map(t => (
            <button key={t} role="radio" aria-checked={prefs.theme === t} className={prefs.theme === t ? 'is-on' : ''} onClick={() => prefsStore.set({ theme: t })}>{themeNames[t]}</button>
          ))}
        </div>
      </Field>
      <Field label="横屏聊天宽度" hint="按聊天区可用宽度计算，消息和输入框一起调整。">
        <div className="sp-row sp-width-control">
          <input type="range" aria-label="横屏聊天宽度" aria-valuetext={prefs.chatWidth + '%'}
            min={chatWidth.min} max={chatWidth.max} value={prefs.chatWidth}
            onChange={e => prefsStore.set({ chatWidth: e.target.valueAsNumber })} />
          <output>{prefs.chatWidth}%</output>
          <button type="button" className="sp-btn" disabled={prefs.chatWidth === chatWidth.initial}
            onClick={() => prefsStore.set({ chatWidth: chatWidth.initial })}>重置</button>
        </div>
      </Field>
    </div>
  )
}
