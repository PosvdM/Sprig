import { useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Pencil,
  RotateCcw,
} from 'lucide-react'
import type { Message } from '../../contracts'
import { BranchTwigIcon, GeminiSparkIcon, SprigMark } from '../icons'
import { formatRelativeTime, sanitizeText, traceSignature } from '../tree'
import { MarkdownView } from './MarkdownView'
import { TracePanel } from './TracePanel'

interface MessageItemProps {
  message: Message
  siblings: Message[]
  siblingIndex: number
  isLast: boolean
  busy: boolean
  highlighted: boolean
  onChooseBranch: (messageId: string) => void
  onEdit: (messageId: string, text: string) => Promise<void>
  onRetry: (messageId: string) => Promise<void>
  onOpenBranchTree: () => void
  registerRef: (id: string, el: HTMLElement | null) => void
}

export function MessageItem({
  message,
  siblings,
  siblingIndex,
  isLast,
  busy,
  highlighted,
  onChooseBranch,
  onEdit,
  onRetry,
  onOpenBranchTree,
  registerRef,
}: MessageItemProps) {
  const [copied, setCopied] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(message.text)
  const [submittingEdit, setSubmittingEdit] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const composingRef = useRef(false)

  useEffect(() => {
    if (!editing) {
      setDraft(message.text)
    }
  }, [message.text, editing])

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

  async function handleCopy() {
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

  const branchPager = hasBranches ? (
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
      <span className="sn-pager-count">
        {siblingIndex + 1} / {siblings.length}
      </span>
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
          {editing ? (
            <div className="sn-edit-box">
              <textarea
                ref={textareaRef}
                className="sn-edit-textarea"
                value={draft}
                rows={3}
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
                aria-label="编辑消息内容"
              />
              <div className="sn-edit-actions">
                <span className="sn-edit-hint">Ctrl+Enter 发送新分支 · Esc 取消</span>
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
                    disabled={!draft.trim() || busy || submittingEdit}
                    onClick={() => void handleSaveEdit()}
                  >
                    保存并发送
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="sn-user-bubble">{message.text}</div>
          )}

          {!editing && (
            <div className={`sn-msg-toolbar sn-msg-toolbar-user${hasBranches ? ' is-pinned' : ''}`}>
              {branchPager}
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
            </div>
          )}
        </div>
      </article>
    )
  }

  const isPending = message.status === 'pending'
  const isError = message.status === 'error'
  const isCancelled = message.status === 'cancelled'
  const isGeminiMode = message.mode === 'gemini'
  const timeLabel = formatRelativeTime(message.updated)

  return (
    <article
      ref={(el) => registerRef(message.id, el)}
      data-message-id={message.id}
      className={`sn-msg sn-msg-assistant${highlighted ? ' is-highlighted' : ''}`}
    >
      <div className="sn-assistant-head">
        <span className="sn-assistant-glyph" aria-hidden="true">
          <SprigMark width={16} height={16} />
        </span>
        <span className="sn-assistant-model">{message.model || '助手'}</span>
        {isGeminiMode && (
          <span className="sn-mode-pill" title="使用涩涩模式生成">
            <GeminiSparkIcon width={11} height={11} />
            <span>涩涩</span>
          </span>
        )}
        {timeLabel && <span className="sn-assistant-time">{timeLabel}</span>}
      </div>

      <div className="sn-assistant-body">
        <TracePanel
          trace={message.trace}
          traceSig={traceSignature(message.trace)}
          isGeminiMode={isGeminiMode}
          hasError={isError}
        />

        {message.text ? (
          <MarkdownView text={message.text} streaming={isPending} />
        ) : isPending ? (
          <div className="sn-streaming-empty" aria-live="polite">
            <span className="sn-pulse-dot" />
            <span>正在生成回复…</span>
          </div>
        ) : !isError ? (
          <div className="sn-empty-reply">（无文本输出）</div>
        ) : null}

        {isCancelled && (
          <div className="sn-status-note">已停止生成</div>
        )}

        {isError && (
          <div className="sn-msg-error" role="alert">
            <AlertCircle size={15} strokeWidth={1.8} className="sn-msg-error-icon" />
            <span className="sn-msg-error-text">
              {message.error ? sanitizeText(message.error, 400) : '回复生成失败，请重试。'}
            </span>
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

        <div
          className={`sn-msg-toolbar sn-msg-toolbar-assistant${
            isLast || hasBranches || isError ? ' is-pinned' : ''
          }`}
        >
          {branchPager}
          {hasBranches && (
            <button
              type="button"
              className="sn-action-btn"
              onClick={onOpenBranchTree}
              title="在分支树中查看全部版本"
            >
              <BranchTwigIcon width={14} height={14} />
              <span>分支树</span>
            </button>
          )}
          {message.text && (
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
        </div>
      </div>
    </article>
  )
}
