import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Cloud,
  CloudAlert,
  CloudOff,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import type { Assistant, Mode, ModelChoice, Topic, ViewProps } from '../contracts'
import { ActionMenuPopover, type ActionMenuItem } from '../shared/ActionMenuPopover'
import { ReasoningPicker } from '../shared/ReasoningPicker'
import { resolveEffectiveModel } from '../shared/modelChoice'
import { useLongPress } from '../shared/useLongPress'
import { BranchTreePanel } from './components/BranchTreePanel'
import { DeleteTopicDialog, RenameTopicDialog } from './components/Dialogs'
import { MessageGroup } from '../shared/MessageActions'
import { MessageItem } from './components/MessageItem'
import { ModelPicker } from './components/ModelPicker'
import { BranchTwigIcon, GeminiSparkIcon, SprigMark } from './icons'
import {
  buildTopicTree,
  formatRelativeTime,
  getActiveAssistant,
  getActiveAssistants,
  getActiveProviders,
  getActiveTopic,
  getAssistantMonogram,
  getSiblings,
  getTopicsForAssistant,
  sanitizeText,
} from './tree'
import './neon.css'

const DESKTOP_SIDEBAR_BP = 960
const DOCKED_TREE_BP = 1180
const MOBILE_CTRL_BP = 680

type AssistantMenuState = { assistant: Assistant; point: { x: number; y: number } } | null

export default function NeonView({
  state,
  engine,
  theme,
  settings,
  sync,
  syncState,
}: ViewProps) {
  const assistants = useMemo(() => getActiveAssistants(state), [state])
  const providers = useMemo(() => getActiveProviders(state), [state])
  const activeAssistant = useMemo(() => getActiveAssistant(state), [state])
  const topics = useMemo(
    () => getTopicsForAssistant(state, activeAssistant?.id ?? null),
    [state, activeAssistant?.id]
  )
  const activeTopic = useMemo(
    () => getActiveTopic(state, activeAssistant?.id ?? null),
    [state, activeAssistant?.id]
  )
  const tree = useMemo(
    () => buildTopicTree(state.messages, activeTopic?.id ?? null, activeTopic?.leafId ?? null),
    [state.messages, activeTopic?.id, activeTopic?.leafId]
  )
  const effectiveModel = useMemo(
    () => resolveEffectiveModel(activeAssistant, activeTopic, providers),
    [activeAssistant, activeTopic, providers]
  )

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [treeOpen, setTreeOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [renameTarget, setRenameTarget] = useState<Topic | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Topic | null>(null)
  const [highlightedId, setHighlightedId] = useState<string | null>(null)
  const [showScrollBottom, setShowScrollBottom] = useState(false)
  const [narrowLayout, setNarrowLayout] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 679px)').matches,
  )
  const [dismissedError, setDismissedError] = useState<string | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)
  const [desktopPickerOpen, setDesktopPickerOpen] = useState(false)
  const [mobilePickerOpen, setMobilePickerOpen] = useState(false)
  const [assistantMenu, setAssistantMenu] = useState<AssistantMenuState>(null)

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  const composingRef = useRef(false)
  const isNearBottomRef = useRef(true)
  const messageRefs = useRef<Map<string, HTMLElement>>(new Map())
  const pendingLocateIdRef = useRef<string | null>(null)
  const highlightTimerRef = useRef<number | null>(null)
  const prevTopicIdRef = useRef<string | null>(null)

  const draftKey = activeTopic
    ? `topic:${activeTopic.id}`
    : activeAssistant
      ? `assistant:${activeAssistant.id}`
      : 'global'
  const currentDraft = drafts[draftKey] ?? ''

  const openTopicModelPicker = useCallback(() => {
    if (typeof window !== 'undefined' && window.innerWidth < MOBILE_CTRL_BP) {
      setMobilePickerOpen(true)
    } else {
      setDesktopPickerOpen(true)
    }
  }, [])

  const filteredTopics = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return topics
    return topics.filter((topic) => topic.title.toLowerCase().includes(q))
  }, [topics, searchQuery])

  const pendingTopicIds = useMemo(
    () =>
      new Set(
        state.messages
          .filter((msg) => !msg.deleted && msg.status === 'pending')
          .map((msg) => msg.topicId)
      ),
    [state.messages]
  )

  const topicBranchCounts = useMemo(() => {
    const counts = new Map<string, number>()
    const byTopic = new Map<string, typeof state.messages>()
    for (const msg of state.messages) {
      if (msg.deleted) continue
      const list = byTopic.get(msg.topicId)
      if (list) list.push(msg)
      else byTopic.set(msg.topicId, [msg])
    }
    for (const [tid, list] of byTopic.entries()) {
      const parentSet = new Set<string>()
      for (const m of list) {
        if (m.parentId) parentSet.add(m.parentId)
      }
      let leaves = 0
      for (const m of list) {
        if (!parentSet.has(m.id)) leaves += 1
      }
      if (leaves > 1) counts.set(tid, leaves)
    }
    return counts
  }, [state.messages])

  const registerMessageRef = useCallback((id: string, el: HTMLElement | null) => {
    if (el) {
      messageRefs.current.set(id, el)
    } else {
      messageRefs.current.delete(id)
    }
  }, [])

  const triggerHighlight = useCallback((id: string) => {
    setHighlightedId(id)
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current)
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedId((curr) => (curr === id ? null : curr))
    }, 1500)
  }, [])

  const scrollToMessage = useCallback(
    (id: string, behavior: ScrollBehavior = 'smooth') => {
      const el = messageRefs.current.get(id)
      if (!el) return false
      el.scrollIntoView({ behavior, block: 'center' })
      triggerHighlight(id)
      return true
    },
    [triggerHighlight]
  )

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const scroller = scrollRef.current
    if (!scroller) return
    scroller.scrollTo({ top: scroller.scrollHeight, behavior })
    isNearBottomRef.current = true
    setShowScrollBottom(false)
  }, [])

  // Reset dismissed error whenever engine surfaces a new error.
  useEffect(() => {
    if (!state.error) {
      setDismissedError(null)
    }
  }, [state.error])

  // Clear highlight timer on unmount.
  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current)
      }
    }
  }, [])

  // Resize composer textarea whenever active draft changes (including topic switch).
  useEffect(() => {
    const el = composerRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 42), 184)}px`
  }, [currentDraft, draftKey])

  // Close transient drawers on Escape.
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 679px)')
    const sync = () => setNarrowLayout(mq.matches)
    sync()
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [])

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (renameTarget || deleteTarget) return
      if (mobileNavOpen) {
        setMobileNavOpen(false)
        return
      }
      if (treeOpen && window.innerWidth < DOCKED_TREE_BP) {
        setTreeOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [mobileNavOpen, treeOpen, renameTarget, deleteTarget])

  // Handle pending scroll-to-node after switching branches.
  useEffect(() => {
    const pendingId = pendingLocateIdRef.current
    if (!pendingId) return
    if (tree.activeIds.has(pendingId)) {
      pendingLocateIdRef.current = null
      window.requestAnimationFrame(() => {
        scrollToMessage(pendingId, 'smooth')
      })
    }
  }, [tree.activeIds, tree.leafId, scrollToMessage])

  // Follow streaming updates or topic switches gently without hijacking manual scroll.
  const lastMsg = tree.activePath[tree.activePath.length - 1]
  const streaming = state.generation && tree.byId.get(state.generation.messageId)
  const lastMsgSignature = lastMsg ? `${lastMsg.id}:${lastMsg.text.length}:${lastMsg.status}` : ''

  const syncNearBottom = useCallback(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    const distance = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
    const near = distance < 96
    isNearBottomRef.current = near
    setShowScrollBottom(!near && tree.activePath.length > 0)
  }, [tree.activePath.length])

  useEffect(() => {
    const currTopicId = activeTopic?.id ?? null
    if (prevTopicIdRef.current !== currTopicId) {
      prevTopicIdRef.current = currTopicId
      isNearBottomRef.current = true
      setShowScrollBottom(false)
      if (!pendingLocateIdRef.current) {
        window.requestAnimationFrame(() => scrollToBottom('auto'))
      }
      return
    }
    if (!pendingLocateIdRef.current && isNearBottomRef.current) {
      scrollToBottom('auto')
    }
  }, [activeTopic?.id, tree.activePath.length, lastMsgSignature, streaming?.text, scrollToBottom])

  // Recompute bottom distance when same-topic content changes while not following,
  // since shrinking content at scrollTop = 0 does not emit a scroll event.
  useEffect(() => {
    if (pendingLocateIdRef.current || isNearBottomRef.current) return
    syncNearBottom()
  }, [activeTopic?.id, tree, streaming?.text, syncNearBottom])

  function handleStreamScroll() {
    syncNearBottom()
  }

  function updateDraft(next: string) {
    setDrafts((prev) => ({ ...prev, [draftKey]: next }))
  }

  async function handleSend() {
    const trimmed = currentDraft.trim()
    if (!trimmed || state.busy || !activeAssistant) return
    if (!effectiveModel.ready) {
      if (effectiveModel.hasAnyModels) {
        setLocalError('请先选择当前话题的模型，草稿已保留')
        openTopicModelPicker()
      } else {
        setLocalError('还没有可用模型，草稿已保留，请先在「设置 → 模型服务」中添加模型')
      }
      return
    }
    const keySnapshot = draftKey
    setLocalError(null)
    setDrafts((prev) => ({ ...prev, [keySnapshot]: '' }))
    isNearBottomRef.current = true
    try {
      await engine.send(trimmed)
      window.requestAnimationFrame(() => scrollToBottom('smooth'))
    } catch (err) {
      const msg = err instanceof Error ? sanitizeText(err.message, 400) : '发送失败，请稍后重试。'
      setLocalError(msg)
      setDrafts((prev) => (prev[keySnapshot] ? prev : { ...prev, [keySnapshot]: trimmed }))
    }
  }

  function handleComposerKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== 'Enter' || e.shiftKey) return
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return
    e.preventDefault()
    void handleSend()
  }

  function handleSelectAssistant(id: string) {
    setSearchQuery('')
    engine.chooseAssistant(id)
  }

  const handleEditAssistant = useCallback(
    (assistantId: string) => {
      setAssistantMenu(null)
      settings('assistants', assistantId)
    },
    [settings]
  )

  const openAssistantContext = useCallback((assistant: Assistant, point: { x: number; y: number }) => {
    setAssistantMenu({ assistant, point })
  }, [])

  const assistantLongPress = useLongPress<Assistant>(openAssistantContext)

  function handleSelectTopic(id: string) {
    engine.chooseTopic(id)
    setMobileNavOpen(false)
  }

  function handleNewTopic() {
    engine.newTopic()
    setMobileNavOpen(false)
    window.requestAnimationFrame(() => composerRef.current?.focus())
  }

  function handleSelectTopicModel(choice: ModelChoice) {
    if (state.busy) return
    setLocalError(null)
    engine.setTopicModel(choice)
  }

  function handleRestoreTopicModel() {
    if (state.busy) return
    setLocalError(null)
    engine.setTopicModel(null)
  }

  function handleModeChange(mode: Mode) {
    if (!activeAssistant || activeAssistant.mode === mode || state.busy) return
    engine.saveAssistant({
      ...activeAssistant,
      mode,
      updated: Date.now(),
    })
  }

  function handleToggleSidebar() {
    if (window.innerWidth < DESKTOP_SIDEBAR_BP) {
      setMobileNavOpen((v) => !v)
    } else {
      setSidebarCollapsed((v) => !v)
    }
  }

  function handleChooseBranch(messageId: string) {
    if (state.busy) return
    engine.chooseBranch(messageId)
  }

  function handleSelectTreeNode(messageId: string, isOnActivePath: boolean) {
    if (isOnActivePath) {
      scrollToMessage(messageId, 'smooth')
    } else {
      if (state.busy) return
      pendingLocateIdRef.current = messageId
      engine.chooseBranch(messageId)
    }
    if (window.innerWidth < DOCKED_TREE_BP) {
      setTreeOpen(false)
    }
  }

  function handleLocateActiveLeaf() {
    if (!tree.leafId) return
    scrollToMessage(tree.leafId, 'smooth')
  }

  async function handleEditMessage(messageId: string, text: string) {
    if (state.busy) return
    setLocalError(null)
    try {
      await engine.edit(messageId, text)
    } catch (err) {
      setLocalError(err instanceof Error ? sanitizeText(err.message, 400) : '编辑保存失败。')
    }
  }

  async function handleRetryMessage(messageId: string, choice?: ModelChoice) {
    if (state.busy) return
    if (tree.byId.get(messageId)?.role === 'user') {
      isNearBottomRef.current = true
    }
    setLocalError(null)
    try {
      await engine.retry(messageId, choice)
    } catch (err) {
      setLocalError(err instanceof Error ? sanitizeText(err.message, 400) : '重新生成失败。')
    }
  }

  function handleForkTopic(messageId: string) {
    if (state.busy) return
    setLocalError(null)
    const fork = engine.forkTopic(messageId)
    if (fork?.draft !== undefined) {
      const { topicId, draft } = fork
      setDrafts(prev => ({ ...prev, [`topic:${topicId}`]: draft }))
    }
  }

  const rawVisibleError =
    (state.error && state.error !== dismissedError ? state.error : null) || localError
  const visibleError = rawVisibleError ? sanitizeText(rawVisibleError, 400) : null

  const syncMeta = useMemo(() => {
    switch (syncState) {
      case 'syncing':
        return { label: '正在同步…', title: '正在同步', cls: 'is-syncing' }
      case 'ok':
        return { label: '已同步', title: '已同步，点击再次同步', cls: 'is-ok' }
      case 'error':
        return { label: '同步异常', title: '同步失败，点击重试', cls: 'is-error' }
      default:
        return { label: '同步未开启', title: '点击同步或前往同步设置', cls: 'is-off' }
    }
  }, [syncState])

  const assistantMenuItems = useMemo<ActionMenuItem[]>(() => {
    if (!assistantMenu) return []
    return [
      {
        id: 'edit-assistant',
        label: '编辑助手',
        icon: <Pencil size={14} />,
        onSelect: () => handleEditAssistant(assistantMenu.assistant.id),
      },
    ]
  }, [assistantMenu, handleEditAssistant])

  const reasoningPicker = (
    <ReasoningPicker ui="neon" theme={theme} assistant={activeAssistant} topic={activeTopic} model={effectiveModel}
      engine={engine} settings={settings} disabled={state.busy} />
  )

  const modeSwitcher = (
    <div className="sn-mode-switch" role="group" aria-label="对话模式">
      <button
        type="button"
        className={`sn-mode-btn${activeAssistant?.mode !== 'gemini' ? ' is-active' : ''}`}
        disabled={!activeAssistant || state.busy}
        aria-pressed={activeAssistant?.mode !== 'gemini'}
        onClick={() => handleModeChange('chat')}
      >
        普通
      </button>
      <button
        type="button"
        className={`sn-mode-btn is-gemini${activeAssistant?.mode === 'gemini' ? ' is-active' : ''}`}
        disabled={!activeAssistant || state.busy}
        aria-pressed={activeAssistant?.mode === 'gemini'}
        onClick={() => handleModeChange('gemini')}
      >
        <GeminiSparkIcon width={12} height={12} />
        <span>涩涩</span>
      </button>
    </div>
  )

  const syncIcon =
    syncState === 'syncing' ? (
      <RefreshCw size={17} strokeWidth={1.75} className="sn-spin" />
    ) : syncState === 'error' ? (
      <CloudAlert size={17} strokeWidth={1.75} />
    ) : syncState === 'ok' ? (
      <Cloud size={17} strokeWidth={1.75} />
    ) : (
      <CloudOff size={17} strokeWidth={1.75} />
    )

  const hasMultiBranch = tree.branchCount > 1

  return (
    <div
      className={`sprig-neon${sidebarCollapsed ? ' is-sidebar-collapsed' : ''}${
        mobileNavOpen ? ' is-mobile-nav-open' : ''
      }`}
      data-theme={theme}
    >
      {/* Mobile navigation backdrop */}
      {mobileNavOpen && (
        <div
          className="sn-drawer-backdrop sn-nav-backdrop"
          onClick={() => setMobileNavOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Left navigation shell: Assistant Rail + Topic Sidebar */}
      <div className="sn-nav-shell">
        <nav className="sn-rail" aria-label="助手与全局功能">
          <div className="sn-rail-brand" title="Sprig 小枝">
            <SprigMark width={36} height={36} alt="Sprig" />
          </div>

          <div className="sn-rail-assistants" role="tablist" aria-label="助手列表">
            {assistants.map((assistant) => {
              const selected = activeAssistant?.id === assistant.id
              const name = assistant.name || '未命名助手'
              const lp = assistantLongPress.bind(assistant.id, assistant)
              return (
                <div
                  key={assistant.id}
                  className={`sn-rail-entry${selected ? ' is-active' : ''}`}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    openAssistantContext(assistant, { x: e.clientX, y: e.clientY })
                  }}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={`sn-rail-item${selected ? ' is-active' : ''}`}
                    onClick={() => {
                      if (assistantLongPress.consumeSuppressedClick(assistant.id)) return
                      handleSelectAssistant(assistant.id)
                    }}
                    {...lp}
                    title={name}
                    aria-label={name}
                  >
                    <span className="sn-rail-indicator" aria-hidden="true" />
                    <span className="sn-rail-avatar">{getAssistantMonogram(name)}</span>
                  </button>
                  <button
                    type="button"
                    className="sn-rail-edit-btn"
                    onClick={(e) => {
                      e.stopPropagation()
                      handleEditAssistant(assistant.id)
                    }}
                    title={`编辑助手 ${name}`}
                    aria-label={`编辑助手 ${name}`}
                  >
                    <Pencil size={10} strokeWidth={2.1} aria-hidden="true" />
                  </button>
                </div>
              )
            })}

            <button
              type="button"
              className="sn-rail-add"
              onClick={() => {
                setMobileNavOpen(false)
                settings('assistants')
              }}
              title="管理助手"
              aria-label="管理助手"
            >
              <Plus size={16} strokeWidth={1.8} />
            </button>
          </div>

          <div className="sn-rail-footer">
            <button
              type="button"
              className={`sn-rail-util ${syncMeta.cls}`}
              onClick={() => sync()}
              title={syncMeta.title}
              aria-label={syncMeta.title}
            >
              {syncIcon}
              <span className="sn-sync-dot" aria-hidden="true" />
            </button>

            <button
              type="button"
              className="sn-rail-util"
              onClick={() => {
                setMobileNavOpen(false)
                settings()
              }}
              title="设置"
              aria-label="打开设置"
            >
              <Settings size={17} strokeWidth={1.7} />
            </button>
          </div>
        </nav>

        <aside className="sn-sidebar" aria-label="话题列表">
          <div className="sn-sidebar-head">
            <div className="sn-sidebar-assistant">
              <span className="sn-sidebar-assistant-name">
                {activeAssistant ? activeAssistant.name : '未选择助手'}
              </span>
            </div>
            <div className="sn-sidebar-head-actions">
              <button
                type="button"
                className="sn-new-topic-btn"
                onClick={handleNewTopic}
                disabled={!activeAssistant}
                title="新建话题"
                aria-label="新建话题"
              >
                <Plus size={16} strokeWidth={1.9} />
              </button>
              <button
                type="button"
                className="sn-icon-btn sn-mobile-only"
                onClick={() => setMobileNavOpen(false)}
                aria-label="关闭侧栏"
              >
                <X size={16} strokeWidth={1.75} />
              </button>
            </div>
          </div>

          <div className="sn-search-wrap">
            <Search size={14} strokeWidth={1.75} className="sn-search-icon" aria-hidden="true" />
            <input
              type="search"
              className="sn-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索话题"
              aria-label="搜索话题"
            />
            {searchQuery && (
              <button
                type="button"
                className="sn-search-clear"
                onClick={() => setSearchQuery('')}
                aria-label="清空搜索"
              >
                <X size={13} strokeWidth={1.8} />
              </button>
            )}
          </div>

          <div className="sn-topic-list" role="listbox" aria-label="当前助手的话题">
            {!activeAssistant ? (
              <div className="sn-sidebar-empty">
                <p>暂无可用助手</p>
                <button
                  type="button"
                  className="sn-btn sn-btn-ghost sn-btn-sm"
                  onClick={() => {
                    setMobileNavOpen(false)
                    settings('assistants')
                  }}
                >
                  配置助手
                </button>
              </div>
            ) : filteredTopics.length === 0 ? (
              <div className="sn-sidebar-empty">
                {searchQuery.trim() ? '未找到匹配的话题' : '暂无话题，点击右上角新建'}
              </div>
            ) : (
              filteredTopics.map((topic) => {
                const selected = activeTopic?.id === topic.id
                const branches = topicBranchCounts.get(topic.id) ?? 0
                return (
                  <div
                    key={topic.id}
                    className={`sn-topic-item${selected ? ' is-active' : ''}`}
                    role="option"
                    aria-selected={selected}
                  >
                    <button
                      type="button"
                      className="sn-topic-select"
                      onClick={() => handleSelectTopic(topic.id)}
                    >
                      <span className="sn-topic-title">{topic.title || '未命名话题'}</span>
                      <span className="sn-topic-meta">
                        <span>{formatRelativeTime(topic.updated)}</span>
                        {branches > 1 && (
                          <span className="sn-topic-branch-tag" title={`${branches} 条分支`}>
                            <BranchTwigIcon width={11} height={11} />
                            <span>{branches}</span>
                          </span>
                        )}
                      </span>
                    </button>
                    <div className="sn-topic-actions">
                      <button
                        type="button"
                        className="sn-topic-act-btn"
                        onClick={() => setRenameTarget(topic)}
                        title="重命名话题"
                        aria-label={`重命名 ${topic.title}`}
                      >
                        <Pencil size={13} strokeWidth={1.75} />
                      </button>
                      <button
                        type="button"
                        className="sn-topic-act-btn is-danger"
                        disabled={state.busy && pendingTopicIds.has(topic.id)}
                        onClick={() => {
                          if (state.busy && pendingTopicIds.has(topic.id)) return
                          setDeleteTarget(topic)
                        }}
                        title={
                          state.busy && pendingTopicIds.has(topic.id)
                            ? '正在生成回复，请先停止'
                            : '删除话题'
                        }
                        aria-label={`删除 ${topic.title}`}
                      >
                        <Trash2 size={13} strokeWidth={1.75} />
                      </button>
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </aside>
      </div>

      {/* Main workspace column */}
      <div className="sn-workspace">
        <header className="sn-header">
          <div className="sn-header-left">
            <button
              type="button"
              className="sn-icon-btn sn-sidebar-toggle"
              onClick={handleToggleSidebar}
              title="切换话题栏"
              aria-label="切换话题栏"
            >
              <Menu size={18} strokeWidth={1.75} className="sn-mobile-only" />
              <span className="sn-desktop-only">
                {sidebarCollapsed ? (
                  <PanelLeftOpen size={17} strokeWidth={1.7} />
                ) : (
                  <PanelLeftClose size={17} strokeWidth={1.7} />
                )}
              </span>
            </button>

            <div className="sn-header-title-group">
              <h1 className="sn-header-title">
                {activeTopic ? activeTopic.title || '未命名话题' : activeAssistant ? '新对话' : 'Sprig'}
              </h1>
              {activeTopic && (
                <button
                  type="button"
                  className="sn-header-rename-btn"
                  onClick={() => setRenameTarget(activeTopic)}
                  title="重命名当前话题"
                  aria-label="重命名当前话题"
                >
                  <Pencil size={13} strokeWidth={1.7} />
                </button>
              )}
            </div>
          </div>

          <div className="sn-header-right">
            <div className="sn-header-controls">
              <ModelPicker
                theme={theme}
                assistant={activeAssistant}
                providers={providers}
                effectiveModel={effectiveModel}
                disabled={state.busy}
                open={desktopPickerOpen}
                onOpenChange={setDesktopPickerOpen}
                align="end"
                preferredPlacement="bottom"
                onSelectModel={handleSelectTopicModel}
                onRestoreDefault={handleRestoreTopicModel}
                onOpenSettings={settings}
              />
              {reasoningPicker}
              {modeSwitcher}
            </div>

            <button
              type="button"
              className={`sn-tree-toggle-btn${treeOpen ? ' is-open' : ''}${
                hasMultiBranch ? ' has-branches' : ''
              }`}
              onClick={() => setTreeOpen((v) => !v)}
              aria-expanded={treeOpen}
              title={treeOpen ? '收起分支树' : '查看分支树'}
            >
              <BranchTwigIcon width={15} height={15} />
              <span className="sn-tree-toggle-label">分支树</span>
              {hasMultiBranch && <span className="sn-tree-badge">{tree.branchCount}</span>}
            </button>
          </div>
        </header>

        {visibleError && (
          <div className="sn-error-banner" role="alert">
            <AlertTriangle size={15} strokeWidth={1.8} className="sn-error-banner-icon" />
            <span className="sn-error-banner-text">{visibleError}</span>
            <button
              type="button"
              className="sn-icon-btn sn-error-dismiss"
              onClick={() => {
                if (state.error) setDismissedError(state.error)
                setLocalError(null)
              }}
              aria-label="关闭错误提示"
            >
              <X size={14} strokeWidth={1.8} />
            </button>
          </div>
        )}

        <div className="sn-content-row">
          <div className="sn-stage">
            <div
              ref={scrollRef}
              className="sn-stream"
              onScroll={handleStreamScroll}
              role="log"
              aria-live="polite"
            >
              <div className="sn-stream-inner">
                {!activeAssistant ? (
                  <div className="sn-empty-stage">
                    <div className="sn-empty-mark">
                      <SprigMark width={52} height={52} />
                    </div>
                    <p className="sn-empty-heading">尚未配置助手</p>
                    <p className="sn-empty-sub">添加服务商和助手后即可开始对话。</p>
                    <button
                      type="button"
                      className="sn-btn sn-btn-primary"
                      onClick={() => settings('assistants')}
                    >
                      前往助手设置
                    </button>
                  </div>
                ) : tree.activePath.length === 0 ? (
                  <div className="sn-empty-stage">
                    <div className="sn-empty-mark">
                      <SprigMark width={52} height={52} />
                    </div>
                    <p className="sn-empty-heading">{activeAssistant.name}</p>
                    {!effectiveModel.ready ? (
                      effectiveModel.hasAnyModels ? (
                        <>
                          <p className="sn-empty-sub">
                            当前话题尚未选择模型，可直接选用，也可以先在下方输入草稿。
                          </p>
                          <div className="sn-empty-actions">
                            <button
                              type="button"
                              className="sn-btn sn-btn-primary"
                              onClick={openTopicModelPicker}
                            >
                              选择模型
                            </button>
                            <button
                              type="button"
                              className="sn-btn sn-btn-ghost"
                              onClick={() => settings('assistants')}
                            >
                              助手设置
                            </button>
                          </div>
                        </>
                      ) : (
                        <>
                          <p className="sn-empty-sub">
                            还没有可用模型，可先在下方输入草稿，再前往设置添加模型服务。
                          </p>
                          <button
                            type="button"
                            className="sn-btn sn-btn-primary"
                            onClick={() => settings('models')}
                          >
                            前往模型服务设置
                          </button>
                        </>
                      )
                    ) : (
                      <p className="sn-empty-sub">
                        {effectiveModel.choice?.model}
                        {effectiveModel.provider ? `（${effectiveModel.provider.name}）` : ''}
                      </p>
                    )}
                  </div>
                ) : (
                  tree.activePath.map((active, idx) => (
                    <MessageGroup
                      key={active.role === 'assistant' ? 'reply:' + (active.parentId ?? active.id) : active.id}
                      active={active}
                      siblings={getSiblings(tree, active.id).siblings}
                      ui="neon"
                      theme={theme}
                      providers={providers}
                      busy={state.busy}
                      onSelectVersion={handleChooseBranch}
                      onOpenBranchTree={() => setTreeOpen(true)}
                    >
                      {(msg, siblings, selected, meta) => (
                        <MessageItem
                          key={msg.id}
                          engine={engine}
                          selected={selected}
                          activeId={meta.activeId}
                          inCompare={meta.compare}
                          theme={theme}
                          message={msg}
                          siblings={siblings}
                          siblingIndex={siblings.indexOf(msg)}
                          isLast={idx === tree.activePath.length - 1}
                          canRetryUser={
                            msg.role === 'user' &&
                            selected &&
                            idx === tree.activePath.length - 1 &&
                            tree.leafId === msg.id &&
                            (tree.childrenByParent.get(msg.id)?.length ?? 0) === 0
                          }
                          busy={state.busy}
                          highlighted={highlightedId === msg.id}
                          providers={providers}
                          effectiveModelChoice={effectiveModel.choice}
                          defaultModelChoice={effectiveModel.defaultChoice}
                          generationStartedAt={state.generation?.messageId === msg.id ? state.generation.startedAt : undefined}
                          onChooseBranch={handleChooseBranch}
                          onEdit={handleEditMessage}
                          onRetry={handleRetryMessage}
                          onForkTopic={handleForkTopic}
                          onCancel={() => engine.cancel()}
                          onOpenBranchTree={() => setTreeOpen(true)}
                          onOpenSettings={settings}
                          registerRef={registerMessageRef}
                        />
                      )}
                    </MessageGroup>
                  ))
                )}
              </div>
            </div>

            <div className="sn-composer-region">
              {showScrollBottom && tree.activePath.length > 0 && !narrowLayout && (
                <button
                  type="button"
                  className="sn-scroll-bottom"
                  onClick={() => scrollToBottom('smooth')}
                  aria-label="回到底部"
                  title="回到底部"
                >
                  <ArrowDown size={15} strokeWidth={1.9} />
                  <span>回到底部</span>
                </button>
              )}

              <div className="sn-composer-mobile-bar">
                <ModelPicker
                  theme={theme}
                  assistant={activeAssistant}
                  providers={providers}
                  effectiveModel={effectiveModel}
                  disabled={state.busy}
                  open={mobilePickerOpen}
                  onOpenChange={setMobilePickerOpen}
                  align="start"
                  preferredPlacement="top"
                  onSelectModel={handleSelectTopicModel}
                  onRestoreDefault={handleRestoreTopicModel}
                  onOpenSettings={settings}
                />
                {reasoningPicker}
                {modeSwitcher}
              </div>

              <div className={`sn-composer${state.busy ? ' is-busy' : ''}`}>
                <textarea
                  ref={composerRef}
                  className="sn-composer-input"
                  rows={1}
                  value={currentDraft}
                  disabled={!activeAssistant}
                  placeholder={
                    !activeAssistant
                      ? '请先在设置中配置助手'
                      : !effectiveModel.ready
                        ? effectiveModel.hasAnyModels
                          ? '可先输入草稿，发送前在上方选择模型…'
                          : '可先输入草稿，配置模型后发送…'
                        : `向 ${activeAssistant.name} 提问或继续写作…`
                  }
                  aria-label="输入消息"
                  onChange={(e) => updateDraft(e.target.value)}
                  onCompositionStart={() => {
                    composingRef.current = true
                  }}
                  onCompositionEnd={() => {
                    composingRef.current = false
                  }}
                  onKeyDown={handleComposerKeyDown}
                />

                <div className="sn-composer-foot">
                  <div className="sn-composer-meta">
                    <span className="sn-composer-hint">Enter 发送 · Shift+Enter 换行</span>
                    {showScrollBottom && tree.activePath.length > 0 && narrowLayout && (
                      <button
                        type="button"
                        className="sn-scroll-bottom-inline"
                        onClick={() => scrollToBottom('smooth')}
                        aria-label="回到底部"
                        title="回到底部"
                      >
                        <ArrowDown size={14} strokeWidth={1.9} />
                        <span>回到底部</span>
                      </button>
                    )}
                  </div>

                  <div className="sn-composer-actions">
                    {state.busy ? (
                      <button
                        key="stop"
                        type="button"
                        className="sn-stop-btn"
                        onClick={() => engine.cancel()}
                        aria-label="停止生成"
                        title="停止生成"
                      >
                        <Square size={12} fill="currentColor" strokeWidth={0} />
                        <span>停止</span>
                      </button>
                    ) : (
                      <button
                        key="send"
                        type="button"
                        className="sn-send-btn"
                        disabled={!activeAssistant || !currentDraft.trim()}
                        onClick={() => void handleSend()}
                        aria-label="发送消息"
                        title="发送消息"
                      >
                        <ArrowUp size={16} strokeWidth={2.2} />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>

          <BranchTreePanel
            open={treeOpen}
            busy={state.busy}
            tree={tree}
            onClose={() => setTreeOpen(false)}
            onSelectNode={handleSelectTreeNode}
            onLocateActiveLeaf={handleLocateActiveLeaf}
          />
        </div>
      </div>

      <ActionMenuPopover
        open={Boolean(assistantMenu)}
        ui="neon"
        theme={theme}
        label="助手操作菜单"
        header={assistantMenu ? `助手 · ${assistantMenu.assistant.name || '未命名助手'}` : undefined}
        anchorPoint={assistantMenu?.point ?? null}
        align="start"
        preferredPlacement="bottom"
        items={assistantMenuItems}
        onClose={() => setAssistantMenu(null)}
      />

      {renameTarget && (
        <RenameTopicDialog
          initialTitle={renameTarget.title}
          onCancel={() => setRenameTarget(null)}
          onConfirm={(nextTitle) => {
            engine.renameTopic(renameTarget.id, nextTitle)
            setRenameTarget(null)
          }}
        />
      )}

      {deleteTarget && (
        <DeleteTopicDialog
          topicTitle={deleteTarget.title}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={() => {
            if (state.busy && pendingTopicIds.has(deleteTarget.id)) {
              setDeleteTarget(null)
              return
            }
            engine.deleteTopic(deleteTarget.id)
            setDeleteTarget(null)
          }}
        />
      )}
    </div>
  )
}
