import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronLeft, ChevronRight, ThumbsUp, Trash2 } from 'lucide-react'
import type { Engine, Message } from '../contracts'
import { subtreeIds } from '../engine/messageTree'
import './messages.css'

const INTERNAL_GEMINI_ERROR = /文档|工具|read_document|write_document|写入正文|正文保存失败|模型最后的回复|超出轮次/

export type CacheUsage = { promptTokens: number; cachedTokens: number }
export type MessageWithCacheUsage = Message & { cacheUsage?: CacheUsage }

export type FormattedCacheRate = {
  text: string
  title: string
  state: 'value' | 'none'
}

function isValidCacheUsage(usage: unknown): usage is CacheUsage {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return false
  const { promptTokens, cachedTokens } = usage as Record<string, unknown>
  return (
    typeof promptTokens === 'number' &&
    typeof cachedTokens === 'number' &&
    Number.isSafeInteger(promptTokens) &&
    Number.isSafeInteger(cachedTokens) &&
    promptTokens > 0 &&
    cachedTokens >= 0 &&
    cachedTokens <= promptTokens
  )
}

function formatCachePercent(cachedTokens: number, promptTokens: number): string {
  if (cachedTokens === 0) return '0%'
  if (cachedTokens === promptTokens) return '100%'
  const tenths = Math.round((cachedTokens / promptTokens) * 1000)
  if (tenths <= 0) return '<0.1%'
  if (tenths >= 1000) return '>99.9%'
  return tenths % 10 === 0 ? `${tenths / 10}%` : `${(tenths / 10).toFixed(1)}%`
}

export function formatCacheUsage(
  message: Pick<Message, 'role' | 'status'> & { cacheUsage?: CacheUsage },
): FormattedCacheRate | null {
  if (message.role !== 'assistant') return null
  if (message.status === 'done' && isValidCacheUsage(message.cacheUsage)) {
    const { cachedTokens, promptTokens } = message.cacheUsage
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

export function MessageTime({ message }: { message: MessageWithCacheUsage }) {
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
export function replyError(message: Pick<Message, 'mode' | 'error'>): string {
  if (message.mode === 'gemini' && INTERNAL_GEMINI_ERROR.test(message.error ?? '')) {
    return '回复未完成，请重试。'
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
  children,
}: {
  active: Message
  siblings: Message[]
  children: (message: Message, versions: Message[], selected: boolean, meta: MessageGroupMeta) => ReactNode
}) {
  const rail = useRef<HTMLDivElement>(null)
  const versions = siblings.filter((m) => m.role === active.role && m.parentId === active.parentId)
  const compare = active.role === 'assistant' && Boolean(active.parentId) && versions.length > 1
  const pending = versions.find((m) => m.status === 'pending')
  const focusId = pending?.id ?? active.id
  const contextKey = `${active.topicId}:${active.parentId ?? ''}`
  const lastContext = useRef<string>(contextKey)
  const lastPending = useRef<string | undefined>(undefined)

  const [navState, setNavState] = useState({ overflow: false, canLeft: false, canRight: false })

  const updateNavState = useCallback(() => {
    const row = rail.current
    if (!row) {
      setNavState((prev) =>
        prev.overflow || prev.canLeft || prev.canRight
          ? { overflow: false, canLeft: false, canRight: false }
          : prev,
      )
      return
    }
    const maxScroll = Math.max(0, row.scrollWidth - row.clientWidth)
    const overflow = maxScroll > 4
    const canLeft = overflow && row.scrollLeft > 4
    const canRight = overflow && row.scrollLeft < maxScroll - 4
    setNavState((prev) =>
      prev.overflow === overflow && prev.canLeft === canLeft && prev.canRight === canRight
        ? prev
        : { overflow, canLeft, canRight },
    )
  }, [])

  useLayoutEffect(() => {
    if (lastContext.current !== contextKey) {
      lastContext.current = contextKey
      lastPending.current = undefined
    }
    // Keep a freshly completed answer in view even when the original remains selected.
    const completed = Boolean(lastPending.current) && !pending
    lastPending.current = pending?.id
    const row = rail.current
    if (!row) return
    if (!completed) {
      const card = row.querySelector<HTMLElement>(pending ? '.is-pending' : '.is-context')
      if (card) scrollCardIntoRail(row, card, 'auto')
    }
    updateNavState()
  }, [contextKey, focusId, pending?.id, versions.length, compare, updateNavState])

  useEffect(() => {
    const row = rail.current
    if (!compare || !row) return
    updateNavState()
    const onScroll = () => updateNavState()
    row.addEventListener('scroll', onScroll, { passive: true })
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateNavState) : null
    ro?.observe(row)
    return () => {
      row.removeEventListener('scroll', onScroll)
      ro?.disconnect()
    }
  }, [compare, versions.length, updateNavState])

  const scrollToCardIndex = (index: number) => {
    const row = rail.current
    if (!row) return
    const card = row.children.item(index) as HTMLElement | null
    if (!card) return
    const targetLeft = card.offsetLeft - row.offsetLeft
    row.scrollTo({ left: Math.max(0, targetLeft), behavior: 'smooth' })
  }

  const stepRail = (dir: -1 | 1) => {
    const row = rail.current
    if (!row) return
    const firstCard = row.querySelector<HTMLElement>('.sp-version')
    const step = firstCard ? firstCard.getBoundingClientRect().width + 14 : row.clientWidth * 0.85
    row.scrollBy({ left: dir * step, behavior: 'smooth' })
  }

  if (!compare) {
    return children(active, versions, true, { activeId: active.id, compare: false, index: Math.max(0, versions.findIndex((v) => v.id === active.id)) })
  }

  return (
    <div className="sp-compare-wrap">
      <div className="sp-compare-head">
        <span className="sp-compare-label">对比回答（{versions.length}）</span>
        <div className="sp-compare-pills" role="group" aria-label="定位回答版本">
          {versions.map((v, i) => {
            const isCtx = v.id === active.id
            const isPend = v.status === 'pending'
            const modelHint = v.model ? ` · ${v.model}` : ''
            const stateHint = isPend ? '（生成中）' : isCtx ? '（当前上下文）' : ''
            return (
              <button
                key={v.id}
                type="button"
                className={'sp-compare-pill' + (isCtx ? ' is-context' : '') + (isPend ? ' is-pending' : '')}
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
        {navState.overflow && (
          <div className="sp-compare-nav" role="group" aria-label="横向滚动对比回答">
            <button
              type="button"
              className="sp-compare-arrow"
              disabled={!navState.canLeft}
              aria-label="查看左侧回答"
              title="查看左侧回答"
              onClick={() => stepRail(-1)}
            >
              <ChevronLeft size={14} />
            </button>
            <button
              type="button"
              className="sp-compare-arrow"
              disabled={!navState.canRight}
              aria-label="查看右侧回答"
              title="查看右侧回答"
              onClick={() => stepRail(1)}
            >
              <ChevronRight size={14} />
            </button>
          </div>
        )}
      </div>
      <div className={'sp-compare' + (versions.length > 2 ? ' has-more' : '')} ref={rail} role="group" aria-label="对比回答">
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
    </div>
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
