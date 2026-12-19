import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  CopyPlus,
  GitBranch,
  Layers,
  MoreHorizontal,
  Pencil,
  RotateCcw,
  Sparkles,
} from 'lucide-react'
import type { Engine, Message, ModelChoice, Provider, Tab } from '../../contracts'
import { ActionMenuPopover, type ActionMenuItem } from '../../shared/ActionMenuPopover'
import { ContextButton, DeleteMessage, MessageTime, replyError, RetryQuestionButton, UnansweredQuestionHint } from '../../shared/MessageActions'
import { providerNameFor } from '../../shared/modelChoice'
import { ModelPickerPopover } from '../../shared/ModelPickerPopover'
import { PendingState } from '../../shared/PendingState'
import { VersionListPopover } from '../../shared/VersionListPopover'
import { SprigMark } from '../icons'
import { sanitizeText } from '../tree'
import { MarkdownView } from './MarkdownView'

interface MessageItemProps {
  engine: Engine
  selected: boolean
  activeId: string
  inCompare?: boolean
  theme: 'light' | 'dark'
  message: Message
  siblings: Message[]
  siblingIndex: number
  isLast: boolean
  canRetryUser?: boolean
  busy: boolean
  highlighted: boolean
  providers: Provider[]
  effectiveModelChoice: ModelChoice | null
  defaultModelChoice: ModelChoice | null
  generationStartedAt?: number
  onChooseBranch: (messageId: string) => void
  onEdit: (messageId: string, text: string) => Promise<void>
  onRetry: (messageId: string, choice?: ModelChoice) => Promise<void>
  onForkTopic: (messageId: string) => void
  onCancel: () => void
  onOpenBranchTree: () => void
  onOpenSettings: (tab?: Tab) => void
  registerRef: (id: string, el: HTMLElement | null) => void
}

export function MessageItem({
  engine,
  selected,
  activeId,
  inCompare = false,
  theme,
  message,
  siblings,
  siblingIndex,
  isLast,
  canRetryUser = false,
  busy,
  highlighted,
  providers,
  effectiveModelChoice,
  defaultModelChoice,
  generationStartedAt,
  onChooseBranch,
  onEdit,
  onRetry,
  onForkTopic,
  onCancel,
  onOpenBranchTree,
  onOpenSettings,
  registerRef,
}: MessageItemProps) {
  const [copied, setCopied] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(message.text)
  const [submittingEdit, setSubmittingEdit] = useState(false)
  const [versionOpen, setVersionOpen] = useState(false)
  const [retryPickerOpen, setRetryPickerOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const composingRef = useRef(false)
  const versionTriggerRef = useRef<HTMLButtonElement>(null)
  const retryTriggerRef = useRef<HTMLButtonElement>(null)
  const moreTriggerRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!editing) {
      setDraft(message.text)
    }
  }, [message.text, editing])

  useEffect(() => {
    if (busy) {
      setRetryPickerOpen(false)
    }
  }, [busy])

  useEffect(() => {
    if (editing && textareaRef.current) {
      const el = textareaRef.current
      el.focus()
      el.style.height = 'auto'
      el.style.height = `${Math.min(el.scrollHeight, 320)}px`
      el.setSelectionRange(el.value.length, el.value.length)
    }
  }, [editing])

  const hasBranches = siblings.length > 1
  const canPrev = hasBranches && siblingIndex > 0
  const canNext = hasBranches && siblingIndex < siblings.length - 1
  const hasText = Boolean(message.text.trim())
  const isPending = message.status === 'pending'

  async function handleCopy() {
    if (!hasText) return
    try {
      await navigator.clipboard.writeText(message.text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  async function handleSaveEdit() {
    const next = draft.trim()
    if (!next || busy || submittingEdit) return
    setSubmittingEdit(true)
    try {
      setEditing(false)
      await onEdit(message.id, next)
    } finally {
      setSubmittingEdit(false)
    }
  }

  function handleEditKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Escape') {
      e.preventDefault()
      setEditing(false)
      setDraft(message.text)
      return
    }
    if (
      e.key === 'Enter' &&
      (e.ctrlKey || e.metaKey) &&
      !composingRef.current &&
      !e.nativeEvent.isComposing &&
      e.keyCode !== 229
    ) {
      e.preventDefault()
      void handleSaveEdit()
    }
  }

  const messageChoice = useMemo<ModelChoice | null>(() => {
    const pid = message.providerId
    const model = message.model?.trim() || ''
    if (!pid || !model) return null
    return { providerId: pid, model }
  }, [message])

  const moreMenuItems = useMemo<ActionMenuItem[]>(() => {
    const items: ActionMenuItem[] = []
    if (message.role === 'user') {
      if (canRetryUser) {
        items.push({
          id: 'retry',
          label: '重新回答',
          icon: <RotateCcw size={14} />,
          disabled: busy,
          onSelect: () => void onRetry(message.id),
        })
        items.push({
          id: 'switch-retry',
          label: '切换模型回答',
          icon: <Sparkles size={14} />,
          disabled: busy,
          onSelect: () => setRetryPickerOpen(true),
        })
      }
      items.push({
        id: 'edit',
        label: '编辑并分叉',
        icon: <Pencil size={14} />,
        disabled: busy,
        onSelect: () => setEditing(true),
      })
      if (hasText) {
        items.push({
          id: 'copy',
          label: '复制内容',
          icon: <Copy size={14} />,
          onSelect: () => void handleCopy(),
        })
      }
    } else {
      if (hasText) {
        items.push({
          id: 'edit',
          label: '编辑',
          icon: <Pencil size={14} />,
          disabled: busy,
          onSelect: () => setEditing(true),
        })
        items.push({
          id: 'copy',
          label: '复制内容',
          icon: <Copy size={14} />,
          onSelect: () => void handleCopy(),
        })
      }
      items.push({
        id: 'retry',
        label: '用当前模型重试',
        icon: <RotateCcw size={14} />,
        disabled: busy,
        onSelect: () => void onRetry(message.id),
      })
      items.push({
        id: 'switch-retry',
        label: '切换模型回答',
        icon: <Sparkles size={14} />,
        disabled: busy,
        onSelect: () => setRetryPickerOpen(true),
      })
    }

    items.push({ kind: 'separator', id: 'sep-branch' })
    items.push({
      id: 'fork-topic',
      label: '复制至新话题',
      icon: <CopyPlus size={14} />,
      disabled: busy,
      onSelect: () => onForkTopic(message.id),
    })
    items.push({
      id: 'tree',
      label: '在分支树中查看',
      icon: <GitBranch size={14} />,
      onSelect: () => onOpenBranchTree(),
    })
    if (hasBranches) {
      items.push({
        id: 'versions',
        label: `查看全部版本（${siblings.length}）`,
        icon: <Layers size={14} />,
        onSelect: () => setVersionOpen(true),
      })
    }
    return items
  }, [message.id, message.role, canRetryUser, busy, hasText, hasBranches, siblings.length, onRetry, onForkTopic, onOpenBranchTree])

  const branchPager =
    !inCompare && selected && hasBranches ? (
      <div className="sn-branch-pager" role="group" aria-label="同级分支版本切换">
        <button
          type="button"
          className="sn-pager-btn"
          disabled={!canPrev || busy}
          onClick={() => !busy && canPrev && onChooseBranch(siblings[siblingIndex - 1].id)}
          aria-label="上一分支版本"
          title={busy ? '正在生成回复，暂不可切换版本' : '上一版本'}
        >
          <ChevronLeft size={14} strokeWidth={1.85} />
        </button>
        <button
          ref={versionTriggerRef}
          type="button"
          className="sn-pager-count"
          aria-haspopup="dialog"
          aria-expanded={versionOpen}
          aria-label={`第 ${siblingIndex + 1} 个版本，共 ${siblings.length} 个，打开版本列表`}
          title="打开同级版本列表"
          onClick={() => setVersionOpen((v) => !v)}
        >
          {siblingIndex + 1} / {siblings.length}
        </button>
        <button
          type="button"
          className="sn-pager-btn"
          disabled={!canNext || busy}
          onClick={() => !busy && canNext && onChooseBranch(siblings[siblingIndex + 1].id)}
          aria-label="下一分支版本"
          title={busy ? '正在生成回复，暂不可切换版本' : '下一版本'}
        >
          <ChevronRight size={14} strokeWidth={1.85} />
        </button>
      </div>
    ) : null

  const editBox = (
    <div className="sn-edit-box">
      <textarea
        ref={textareaRef}
        className="sn-edit-textarea"
        value={draft}
        rows={3}
        aria-label={message.role === 'assistant' ? '编辑回复内容' : '编辑提问内容'}
        onChange={(e) => {
          setDraft(e.target.value)
          e.target.style.height = 'auto'
          e.target.style.height = `${Math.min(e.target.scrollHeight, 320)}px`
        }}
        onCompositionStart={() => {
          composingRef.current = true
        }}
        onCompositionEnd={() => {
          composingRef.current = false
        }}
        onKeyDown={handleEditKeyDown}
      />
      <div className="sn-edit-actions">
        <span className="sn-edit-hint">
          {message.role === 'assistant'
            ? '保存为同级新版本，不重新请求 · Ctrl/⌘ + Enter 保存'
            : '编辑后将生成新的分支 · Ctrl/⌘ + Enter 发送'}
        </span>
        <div className="sn-edit-buttons">
          <button
            type="button"
            className="sn-btn sn-btn-ghost sn-btn-sm"
            onClick={() => {
              setEditing(false)
              setDraft(message.text)
            }}
          >
            取消
          </button>
          <button
            type="button"
            className="sn-btn sn-btn-primary sn-btn-sm"
            disabled={busy || submittingEdit || !draft.trim()}
            onClick={() => void handleSaveEdit()}
          >
            {message.role === 'assistant' ? '保存为新版本' : '保存并发送'}
          </button>
        </div>
      </div>
    </div>
  )

  const sharedPopovers = (
    <>
      <VersionListPopover
        open={versionOpen}
        ui="neon"
        theme={theme}
        anchorEl={versionTriggerRef.current || moreTriggerRef.current}
        triggerRef={versionTriggerRef.current ? versionTriggerRef : moreTriggerRef}
        siblings={siblings}
        activeId={activeId}
        providers={providers}
        busy={busy}
        align={message.role === 'user' ? 'end' : 'start'}
        onSelectVersion={onChooseBranch}
        onOpenBranchTree={onOpenBranchTree}
        onClose={() => setVersionOpen(false)}
      />

      <ModelPickerPopover
        open={retryPickerOpen}
        ui="neon"
        theme={theme}
        mode="retry"
        anchorEl={retryTriggerRef.current || moreTriggerRef.current}
        triggerRef={retryTriggerRef.current ? retryTriggerRef : moreTriggerRef}
        providers={providers}
        currentChoice={effectiveModelChoice}
        defaultChoice={defaultModelChoice}
        messageChoice={messageChoice}
        disabled={busy}
        align={message.role === 'user' ? 'end' : 'start'}
        preferredPlacement="top"
        onSelect={(choice) => void onRetry(message.id, choice)}
        onOpenSettings={onOpenSettings}
        onClose={() => setRetryPickerOpen(false)}
      />

      <ActionMenuPopover
        open={moreOpen}
        ui="neon"
        theme={theme}
        label="消息更多操作"
        anchorEl={moreTriggerRef.current}
        triggerRef={moreTriggerRef}
        align={message.role === 'user' ? 'end' : 'start'}
        preferredPlacement="top"
        items={moreMenuItems}
        onClose={() => setMoreOpen(false)}
      />
    </>
  )

  if (message.role === 'user') {
    return (
      <article
        ref={(el) => registerRef(message.id, el)}
        data-message-id={message.id}
        className={`sn-msg sn-msg-user${highlighted ? ' is-highlighted' : ''}${
          editing ? ' is-editing' : ''
        }`}
      >
        <div className="sn-user-col">
          <MessageTime message={message} />
          {editing ? editBox : <div className="sn-user-bubble">{message.text}</div>}

          {!editing && (
            <div className={`sn-msg-toolbar sn-msg-toolbar-user${hasBranches || moreOpen || canRetryUser || retryPickerOpen ? ' is-pinned' : ''}`}>
              {hasText && (
                <button
                  type="button"
                  className="sn-action-btn"
                  onClick={() => void handleCopy()}
                  title="复制"
                  aria-label="复制消息"
                >
                  {copied ? <Check size={13} strokeWidth={1.85} /> : <Copy size={13} strokeWidth={1.7} />}
                  <span>{copied ? '已复制' : '复制'}</span>
                </button>
              )}
              {canRetryUser && (
                <RetryQuestionButton busy={busy} onRetry={() => void onRetry(message.id)} />
              )}
              <button
                type="button"
                className="sn-action-btn"
                disabled={busy}
                onClick={() => setEditing(true)}
                title="编辑并从此处分叉"
                aria-label="编辑消息"
              >
                <Pencil size={13} strokeWidth={1.7} />
                <span>编辑</span>
              </button>
              <DeleteMessage
                engine={engine}
                message={message}
                busy={busy}
                className="sn-action-btn sn-action-icon"
              />
              <button
                ref={moreTriggerRef}
                type="button"
                className={`sn-action-btn sn-action-icon${moreOpen ? ' is-open' : ''}`}
                onClick={() => setMoreOpen((v) => !v)}
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                aria-label="更多操作"
                title="更多操作"
              >
                <MoreHorizontal size={14} strokeWidth={1.8} />
              </button>
              {branchPager}
            </div>
          )}
          {!editing && canRetryUser && <UnansweredQuestionHint />}
        </div>
        {sharedPopovers}
      </article>
    )
  }

  const isError = message.status === 'error'
  const isCancelled = message.status === 'cancelled'
  const msgProviderName = providerNameFor(providers, message.providerId)
  const modelLabel = message.model || effectiveModelChoice?.model || '助手'
  const showToolbar = !editing && (!isPending || Boolean(branchPager))

  return (
    <article
      ref={(el) => registerRef(message.id, el)}
      data-message-id={message.id}
      className={`sn-msg sn-msg-assistant${highlighted ? ' is-highlighted' : ''}${
        editing ? ' is-editing' : ''
      }${isPending ? ' is-pending' : ''}`}
    >
      <div className="sn-assistant-head">
        <span className="sn-assistant-id">
          <span className="sn-assistant-glyph" aria-hidden="true">
            <SprigMark width={24} height={24} />
          </span>
          <span className="sn-assistant-model" title={modelLabel}>{modelLabel}</span>
        </span>
        {msgProviderName && (
          <span className="sn-assistant-provider" title={msgProviderName}>{msgProviderName}</span>
        )}
        <MessageTime message={message} />
      </div>

      <div className="sn-assistant-body">
        <div className="sn-assistant-content">
          {editing ? (
            editBox
          ) : message.text ? (
            <MarkdownView text={message.text} streaming={isPending} />
          ) : isPending ? (
            <PendingState
              ui="neon"
              theme={theme}
              startedAt={generationStartedAt}
              onCancel={onCancel}
              className="sn-streaming-empty"
            />
          ) : !isError ? (
            <div className="sn-empty-reply">（无文本输出）</div>
          ) : null}

          {isCancelled && <div className="sn-status-note">已停止生成</div>}

          {isError && (
            <div className="sn-msg-error" role="alert">
              <AlertCircle size={15} strokeWidth={1.8} className="sn-msg-error-icon" />
              <span className="sn-msg-error-text">{sanitizeText(replyError(message), 400)}</span>
              <button
                type="button"
                className="sn-msg-error-retry"
                disabled={busy}
                onClick={() => void onRetry(message.id)}
              >
                重试
              </button>
            </div>
          )}
        </div>

        {showToolbar && (
          <div
            className={`sn-msg-toolbar sn-msg-toolbar-assistant${
              isLast || hasBranches || isError || moreOpen || retryPickerOpen ? ' is-pinned' : ''
            }`}
          >
            {!isPending && hasText && (
              <button
                type="button"
                className="sn-action-btn"
                onClick={() => void handleCopy()}
                title="复制回复"
                aria-label="复制回复"
              >
                {copied ? <Check size={13} strokeWidth={1.85} /> : <Copy size={13} strokeWidth={1.7} />}
                <span>{copied ? '已复制' : '复制'}</span>
              </button>
            )}
            {!isPending && (
              <>
                <button
                  type="button"
                  className="sn-action-btn"
                  disabled={busy}
                  onClick={() => void onRetry(message.id)}
                  title="重新生成新分支"
                  aria-label="重试生成"
                >
                  <RotateCcw size={13} strokeWidth={1.7} />
                  <span>重试</span>
                </button>
                <button
                  ref={retryTriggerRef}
                  type="button"
                  className={`sn-action-btn${retryPickerOpen ? ' is-open' : ''}`}
                  disabled={busy}
                  onClick={() => setRetryPickerOpen((v) => !v)}
                  aria-haspopup="dialog"
                  aria-expanded={retryPickerOpen}
                  aria-label="切换模型回答"
                  title="切换模型重新回答（仅本次生效）"
                >
                  <Sparkles size={13} strokeWidth={1.7} />
                  <span>切换模型回答</span>
                </button>
              </>
            )}
            {message.status === 'done' && hasBranches && (
              <ContextButton selected={selected} busy={busy} onSelect={() => onChooseBranch(message.id)} />
            )}
            {!isPending && hasText && (
              <button
                type="button"
                className="sn-action-btn"
                disabled={busy}
                onClick={() => setEditing(true)}
                title="编辑并保存为新版本"
                aria-label="编辑回复"
              >
                <Pencil size={13} strokeWidth={1.7} />
                <span>编辑</span>
              </button>
            )}
            {!isPending && (
              <DeleteMessage
                engine={engine}
                message={message}
                busy={busy}
                className="sn-action-btn sn-action-icon"
              />
            )}
            {!isPending && (
              <button
                ref={moreTriggerRef}
                type="button"
                className={`sn-action-btn sn-action-icon${moreOpen ? ' is-open' : ''}`}
                onClick={() => setMoreOpen((v) => !v)}
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                aria-label="更多操作"
                title="更多操作"
              >
                <MoreHorizontal size={14} strokeWidth={1.8} />
              </button>
            )}
            {branchPager}
          </div>
        )}
      </div>

      {sharedPopovers}
    </article>
  )
}
