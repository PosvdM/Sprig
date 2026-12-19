import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Check, ThumbsUp, Trash2 } from 'lucide-react'
import type { Engine, Message } from '../contracts'
import { subtreeIds } from '../engine/messageTree'
import './messages.css'

export function MessageTime({ message }: { message: Message }) {
  const date = new Date(message.sentAt ?? message.updated)
  if (!Number.isFinite(date.getTime())) return null
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    <time className="sp-message-time" dateTime={date.toISOString()} title={date.toLocaleString()}>
      {pad(date.getMonth() + 1)}/{pad(date.getDate())} {pad(date.getHours())}:{pad(date.getMinutes())}
    </time>
  )
}

// Old errors can include protocol details or the preset's final acknowledgement.
export function replyError(message: Message) {
  if (message.mode === 'gemini' && /文档|工具|write_document|模型最后的回复/.test(message.error ?? '')) {
    return '回复未完成，请重试。'
  }
  return message.error || '回复生成失败，请重试。'
}

export function MessageGroup({ active, siblings, children }: {
  active: Message
  siblings: Message[]
  children: (message: Message, versions: Message[], selected: boolean) => ReactNode
}) {
  const rail = useRef<HTMLDivElement>(null)
  const versions = siblings.filter(m => m.role === active.role && m.parentId === active.parentId)
  const compare = active.role === 'assistant' && active.parentId && versions.length > 1
  const pending = versions.find(m => m.status === 'pending')
  const focusId = pending?.id ?? active.id
  const lastPending = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    // Keep a freshly completed answer in view even when the original remains selected.
    const completed = lastPending.current && !pending
    lastPending.current = pending?.id
    const row = rail.current
    if (!row || completed) return
    const card = row.querySelector<HTMLElement>(pending ? '.is-pending' : '.is-context')
    if (!card) return
    const { left, right } = card.getBoundingClientRect()
    const bounds = row.getBoundingClientRect()
    if (left < bounds.left) row.scrollLeft += left - bounds.left
    else if (right > bounds.right) row.scrollLeft += right - bounds.right
  }, [focusId, pending?.id, versions.length])

  if (!compare) return children(active, versions, true)
  return (
    <div className="sp-compare" ref={rail} role="group" aria-label="对比回答">
      {versions.map(m => (
        <div key={m.id} className={'sp-version' + (m.id === active.id ? ' is-context' : '') + (m.status === 'pending' ? ' is-pending' : '')}>
          {children(m, versions, m.id === active.id)}
        </div>
      ))}
    </div>
  )
}

export function ContextButton({ selected, busy, onSelect }: { selected: boolean; busy: boolean; onSelect: () => void }) {
  const label = selected ? '当前上下文' : '设为上下文'
  return (
    <button type="button" className="sp-set-context" title={label} aria-label={label} aria-pressed={selected}
      disabled={busy || selected} onClick={onSelect}>
      {selected ? <Check size={14} /> : <ThumbsUp size={14} />}
      <span>{label}</span>
    </button>
  )
}

export function DeleteMessage({ engine, message, busy, className }: {
  engine: Engine; message: Message; busy: boolean; className: string
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const [ids, setIds] = useState<Set<string> | null>(null)
  const isUser = message.role === 'user'
  return (
    <>
      <button type="button" title="删除消息" aria-label="删除消息" className={className + ' sp-delete-message'} disabled={busy}
        onClick={() => {
          setIds(subtreeIds(engine.getSnapshot().messages, message))
          dialog.current?.showModal()
        }}>
        <Trash2 size={14} />
      </button>
      <dialog className="sp-delete-dialog" ref={dialog} aria-labelledby={titleId} onClose={() => setIds(null)}>
        <h2 id={titleId}>{isUser ? '删除这条提问？' : '删除这个回答？'}</h2>
        <p>{ids && ids.size > 1
          ? (isUser ? '这条提问、所有回答及后续对话' : '这个回答及其后续对话') + '共 ' + ids.size + ' 条消息将被删除。'
          : '将删除这 1 条消息。'}此操作无法撤销。</p>
        <div>
          <button type="button" onClick={() => dialog.current?.close()}>取消</button>
          <button type="button" disabled={busy || !ids} onClick={() => {
            dialog.current?.close()
            if (ids) engine.deleteMessage(message.id, ids)
          }}>删除</button>
        </div>
      </dialog>
    </>
  )
}
