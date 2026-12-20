import { useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent as ReactFocusEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { Brain, Check, ChevronLeft, ChevronRight, RotateCcw, ThumbsUp, Trash2 } from 'lucide-react'
import type { Engine, Message, Provider } from '../contracts'
import { effortLabels } from '../reasoning'
import { subtreeIds } from '../engine/messageTree'
import { messageCacheUsage } from '../sync/schema'
import { VersionListPopover } from './VersionListPopover'
import './messages.css'

const INTERNAL_GEMINI_ERROR = /文档|工具|read_document|write_document|写入正文|正文保存失败|模型最后的回复|超出轮次/

function EffortTag({ message }: { message: Message }) {
  const effort = message.reasoningEffort
  if (message.role !== 'assistant' || !effort) return null
  return <span className="sp-effort-tag" title={`请求的思考等级 · ${effortLabels[effort]}（${effort}）`}>
    <Brain size={13} aria-hidden="true" />{effortLabels[effort]}
  </span>
}

export type FormattedCacheRate = {
  text: string
  title: string
  state: 'value' | 'none'
}

function formatCachePercent(cachedTokens: number, promptTokens: number): string {
  if (cachedTokens === 0) return '0%'
  if (cachedTokens === promptTokens) return '100%'
  const tenths = Math.round((cachedTokens / promptTokens) * 1000)
  if (tenths <= 0) return '<0.1%'
  if (tenths >= 1000) return '>99.9%'
  return tenths % 10 === 0 ? `${tenths / 10}%` : `${(tenths / 10).toFixed(1)}%`
}

/**
 * The cache hit rate shown beside an assistant reply's time, or null for a user message. Only a
 * done reply with a valid `cacheUsage` gets a number; any other reply shows a dash.
 */
export function formatCacheUsage(message: Pick<Message, 'role' | 'status'> & { cacheUsage?: unknown }): FormattedCacheRate | null {
  if (message.role !== 'assistant') return null
  const usage = messageCacheUsage(message)
  if (usage) {
    const { cachedTokens, promptTokens } = usage
    return {
      text: `缓存 ${formatCachePercent(cachedTokens, promptTokens)}`,
      title: `缓存命中 ${cachedTokens.toLocaleString('en-US')} / ${promptTokens.toLocaleString('en-US')} tokens`,
      state: 'value',
    }
  }
  const title =
    message.status === 'pending'
      ? '生成完成后显示缓存命中率'
      : message.status === 'error' || message.status === 'cancelled'
        ? '回复未完成，无缓存命中统计'
        : '暂无可靠的缓存命中统计'
  return {
    text: '缓存 —',
    title,
    state: 'none',
  }
}

export function formatMessageTime(message: Pick<Message, 'sentAt' | 'updated'>): {
  text: string
  iso: string
  title: string
} | null {
  const stamp = message.sentAt ?? message.updated
  const date = new Date(stamp)
  if (!Number.isFinite(date.getTime())) return null
  const pad = (n: number) => String(n).padStart(2, '0')
  return {
    text: `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`,
    iso: date.toISOString(),
    title: date.toLocaleString(),
  }
}

export function MessageTime({ message }: { message: Message }) {
  const formatted = formatMessageTime(message)
  const cache = formatCacheUsage(message)
  if (!formatted && !cache) return null
  if (!cache) {
    return (
      <time className="sp-message-time" dateTime={formatted!.iso} title={formatted!.title}>
        {formatted!.text}
      </time>
    )
  }
  return (
    <span className="sp-message-stamp">
      <EffortTag message={message} />
      {formatted && (
        <time className="sp-message-time" dateTime={formatted.iso} title={formatted.title}>
          {formatted.text}
        </time>
      )}
      <span className="sp-message-cache" title={cache.title} data-cache-state={cache.state}>
        {cache.text}
      </span>
    </span>
  )
}

/** Hide internal tool-protocol wording on Gemini-mode replies while keeping actionable errors. */
export function replyError(message: Pick<Message, 'mode' | 'error' | 'reasoningEffort'>): string {
  if (message.mode === 'gemini' && INTERNAL_GEMINI_ERROR.test(message.error ?? '')) {
    return '回复未完成，请重试。'
  }
  if (message.reasoningEffort && /^请求失败（HTTP (400|422)）$/.test(message.error ?? '')) {
    return message.error + '。若服务商不支持所选思考等级，请改回默认后重试。'
  }
  return message.error || '回复生成失败，请重试。'
}

export type MessageGroupMeta = {
  activeId: string
  compare: boolean
  index: number
}

function scrollCardIntoRail(rail: HTMLDivElement, card: HTMLElement, behavior: ScrollBehavior = 'auto') {
  const { left, right } = card.getBoundingClientRect()
  const bounds = rail.getBoundingClientRect()
  let nextLeft = rail.scrollLeft
  if (left < bounds.left) nextLeft += left - bounds.left - 2
  else if (right > bounds.right) nextLeft += right - bounds.right + 2
  else return
  rail.scrollTo({ left: Math.max(0, nextLeft), behavior })
}

export function MessageGroup({
  active,
  siblings,
  ui,
  theme,
  providers,
  busy,
  onSelectVersion,
  onOpenBranchTree,
  children,
}: {
  active: Message
  siblings: Message[]
  ui: 'opus' | 'neon'
  theme: 'light' | 'dark'
  providers: Provider[]
  busy: boolean
  onSelectVersion: (messageId: string) => void
  onOpenBranchTree: (messageId: string) => void
  children: (message: Message, versions: Message[], selected: boolean, meta: MessageGroupMeta) => ReactNode
}) {
  const rail = useRef<HTMLDivElement>(null)
  const pillsRef = useRef<HTMLDivElement>(null)
  const versionTriggerRef = useRef<HTMLButtonElement>(null)
  const [versionOpen, setVersionOpen] = useState(false)
  const versions = siblings.filter((m) => m.role === active.role && m.parentId === active.parentId)
  const compare = active.role === 'assistant' && Boolean(active.parentId) && versions.length > 1
  const activeIndex = Math.max(0, versions.findIndex((v) => v.id === active.id))
  const pending = versions.find((m) => m.status === 'pending')
  const focusId = pending?.id ?? active.id
  const contextKey = `${active.topicId}:${active.parentId ?? ''}`
  const lastContext = useRef<string>(contextKey)
  const lastPending = useRef<string | undefined>(undefined)

  useEffect(() => {
    if (!compare) setVersionOpen(false)
  }, [compare])

  useLayoutEffect(() => {
    if (lastContext.current !== contextKey) {
      lastContext.current = contextKey
      lastPending.current = undefined
    }
    // Keep a freshly completed answer in view even when the original remains selected.
    const completed = Boolean(lastPending.current) && !pending
    lastPending.current = pending?.id
    const row = rail.current
    if (row && !completed) {
      const card = row.querySelector<HTMLElement>(pending ? '.is-pending' : '.is-context')
      if (card) scrollCardIntoRail(row, card, 'auto')
    }
    const pills = pillsRef.current
    if (pills) {
      const activePill = pills.querySelector<HTMLElement>('.is-context')
      if (activePill) scrollCardIntoRail(pills, activePill, 'auto')
    }
  }, [contextKey, focusId, pending?.id, active.id, versions.length, compare])

  const scrollToCardIndex = (index: number) => {
    const row = rail.current
    if (!row) return
    const card = row.children.item(index) as HTMLElement | null
    if (!card) return
    const targetLeft = row.scrollLeft + card.getBoundingClientRect().left - row.getBoundingClientRect().left
    row.scrollTo({ left: Math.max(0, targetLeft), behavior: 'smooth' })
    const pills = pillsRef.current
    const pill = pills?.children.item(index) as HTMLElement | null
    if (pills && pill) scrollCardIntoRail(pills, pill, 'smooth')
  }

  const stepRail = (dir: -1 | 1) => {
    const row = rail.current
    if (!row) return
    const firstCard = row.querySelector<HTMLElement>('.sp-version')
    const gap = Number.parseFloat(getComputedStyle(row).columnGap || '14') || 14
    const step = firstCard ? firstCard.getBoundingClientRect().width + gap : row.clientWidth * 0.85
    row.scrollBy({ left: dir * step, behavior: 'smooth' })
  }

  const onRailKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.target !== rail.current) return
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      stepRail(-1)
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      stepRail(1)
    } else if (e.key === 'Home') {
      e.preventDefault()
      scrollToCardIndex(0)
    } else if (e.key === 'End') {
      e.preventDefault()
      scrollToCardIndex(versions.length - 1)
    }
  }

  const onRailFocusCapture = (e: ReactFocusEvent<HTMLDivElement>) => {
    const row = rail.current
    const target = e.target as HTMLElement | null
    if (!row || !target || target === row) return
    if (!target.matches(':focus-visible')) return
    const card = target.closest<HTMLElement>('.sp-version')
    if (card) scrollCardIntoRail(row, card, 'auto')
  }

  if (!compare) {
    return children(active, versions, true, { activeId: active.id, compare: false, index: activeIndex })
  }

  const canPrev = activeIndex > 0
  const canNext = activeIndex < versions.length - 1

  return (
    <div className="sp-compare-wrap">
      <div className="sp-compare-head">
        <span className="sp-compare-label">
          对比<span className="sp-compare-label-extra">回答（{versions.length}）</span>
        </span>
        <div ref={pillsRef} className="sp-compare-pills" role="group" aria-label="定位回答版本">
          {versions.map((v, i) => {
            const isCtx = v.id === active.id
            const isPend = v.status === 'pending'
            const isErr = v.status === 'error'
            const modelHint = (v.model ? ` · ${v.model}` : '') + (v.reasoningEffort ? ` · 思考${effortLabels[v.reasoningEffort]}` : '')
            const stateHint = isPend ? '（生成中）' : isErr ? '（出错）' : isCtx ? '（当前上下文）' : ''
            return (
              <button
                key={v.id}
                type="button"
                className={
                  'sp-compare-pill' +
                  (isCtx ? ' is-context' : '') +
                  (isPend ? ' is-pending' : '') +
                  (isErr ? ' is-error' : '')
                }
                aria-current={isCtx ? 'true' : undefined}
                title={`定位到第 ${i + 1} 个回答${modelHint}${stateHint}`}
                onClick={() => scrollToCardIndex(i)}
              >
                <span>#{i + 1}</span>
                {isPend && <i className="sp-compare-dot" aria-hidden="true" />}
              </button>
            )
          })}
        </div>
        <div
          className="sp-compare-context"
          role="group"
          aria-label={`当前上下文版本 ${activeIndex + 1}/${versions.length}`}
        >
          <span className="sp-compare-context-label">上下文</span>
          <button
            type="button"
            className="sp-compare-pager-btn"
            aria-label="上一上下文版本"
            title={busy ? '正在生成回复，暂不可切换上下文' : '切换上一版本为上下文'}
            disabled={busy || !canPrev}
            onClick={() => !busy && canPrev && onSelectVersion(versions[activeIndex - 1].id)}
          >
            <ChevronLeft size={14} strokeWidth={1.85} />
          </button>
          <button
            ref={versionTriggerRef}
            type="button"
            className="sp-compare-pager-num"
            title="打开同级版本列表"
            aria-haspopup="dialog"
            aria-expanded={versionOpen}
            aria-label={`当前上下文第 ${activeIndex + 1} 个版本，共 ${versions.length} 个，打开版本列表`}
            onClick={() => setVersionOpen((v) => !v)}
          >
            {activeIndex + 1}/{versions.length}
          </button>
          <button
            type="button"
            className="sp-compare-pager-btn"
            aria-label="下一上下文版本"
            title={busy ? '正在生成回复，暂不可切换上下文' : '切换下一版本为上下文'}
            disabled={busy || !canNext}
            onClick={() => !busy && canNext && onSelectVersion(versions[activeIndex + 1].id)}
          >
            <ChevronRight size={14} strokeWidth={1.85} />
          </button>
        </div>
      </div>
      <div
        className={'sp-compare' + (versions.length > 2 ? ' has-more' : '')}
        ref={rail}
        tabIndex={0}
        role="region"
        aria-label="对比回答列表，可用左右方向键横向浏览"
        onKeyDown={onRailKeyDown}
        onFocusCapture={onRailFocusCapture}
      >
        {versions.map((m, index) => (
          <div
            key={m.id}
            data-version-index={index + 1}
            className={'sp-version' + (m.id === active.id ? ' is-context' : '') + (m.status === 'pending' ? ' is-pending' : '')}
          >
            {children(m, versions, m.id === active.id, { activeId: active.id, compare: true, index })}
          </div>
        ))}
      </div>
      <VersionListPopover
        open={versionOpen}
        ui={ui}
        theme={theme}
        anchorEl={versionTriggerRef.current}
        triggerRef={versionTriggerRef}
        siblings={versions}
        activeId={active.id}
        providers={providers}
        busy={busy}
        align="end"
        preferredPlacement="bottom"
        onSelectVersion={(id) => {
          if (!busy) onSelectVersion(id)
        }}
        onOpenBranchTree={() => onOpenBranchTree(active.id)}
        onClose={() => setVersionOpen(false)}
      />
    </div>
  )
}

export const UNANSWERED_QUESTION_HINT = '发送新提问会另建一个版本，保留这条提问。'

export function RetryQuestionButton({ busy, onRetry }: { busy: boolean; onRetry: () => void }) {
  return (
    <button
      type="button"
      className="sp-retry-question"
      disabled={busy}
      title={busy ? '正在生成回复，请稍候或先停止' : '针对这条提问重新生成回答'}
      aria-label="重新回答"
      onClick={onRetry}
    >
      <RotateCcw size={13} strokeWidth={1.85} aria-hidden="true" />
      <span>重新回答</span>
    </button>
  )
}

export function UnansweredQuestionHint() {
  return (
    <p className="sp-unanswered-hint" role="note">
      {UNANSWERED_QUESTION_HINT}
    </p>
  )
}

export function ContextButton({ selected, busy, onSelect }: { selected: boolean; busy: boolean; onSelect: () => void }) {
  const label = selected ? '当前上下文' : '设为上下文'
  return (
    <button
      type="button"
      className={'sp-set-context' + (selected ? ' is-selected' : '')}
      title={selected ? '当前已作为后续对话的上下文' : '将此回答设为后续对话的上下文'}
      aria-label={label}
      aria-pressed={selected}
      disabled={busy || selected}
      onClick={onSelect}
    >
      {selected ? <Check size={13} strokeWidth={2.2} aria-hidden="true" /> : <ThumbsUp size={13} strokeWidth={1.85} aria-hidden="true" />}
      <span>{label}</span>
    </button>
  )
}

export function DeleteMessage({
  engine,
  message,
  busy,
  className,
}: {
  engine: Engine
  message: Message
  busy: boolean
  className: string
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const cancelBtn = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const descId = useId()
  const [ids, setIds] = useState<Set<string> | null>(null)
  const isUser = message.role === 'user'

  const openConfirm = () => {
    setIds(subtreeIds(engine.getSnapshot().messages, message))
    dialog.current?.showModal()
    window.requestAnimationFrame(() => cancelBtn.current?.focus())
  }

  return (
    <>
      <button
        type="button"
        title="删除消息"
        aria-label="删除消息"
        className={className + ' sp-delete-message'}
        disabled={busy}
        onClick={openConfirm}
      >
        <Trash2 size={14} />
      </button>
      <dialog
        className="sp-delete-dialog"
        ref={dialog}
        aria-labelledby={titleId}
        aria-describedby={descId}
        onClose={() => setIds(null)}
        onClick={(e) => {
          if (e.target === dialog.current) dialog.current?.close()
        }}
      >
        <h2 id={titleId}>{isUser ? '删除这条提问？' : '删除这个回答？'}</h2>
        <p id={descId}>
          {ids && ids.size > 1
            ? `${isUser ? '这条提问、所有回答及后续对话' : '这个回答及其后续对话'}共 ${ids.size} 条消息将被删除。`
            : '将删除这 1 条消息。'}
          此操作无法撤销。
        </p>
        <div className="sp-delete-actions">
          <button ref={cancelBtn} type="button" className="sp-delete-cancel" onClick={() => dialog.current?.close()}>
            取消
          </button>
          <button
            type="button"
            className="sp-delete-confirm"
            disabled={busy || !ids}
            onClick={() => {
              const expected = ids
              dialog.current?.close()
              if (expected) engine.deleteMessage(message.id, expected)
            }}
          >
            删除
          </button>
        </div>
      </dialog>
    </>
  )
}
