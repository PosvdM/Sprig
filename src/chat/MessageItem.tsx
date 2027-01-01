import { useRef, useState, type ReactNode } from 'react'
import { Check, Copy, MoreHorizontal, Pencil, RotateCcw, Shuffle } from 'lucide-react'
import type { Message, Snapshot } from '../contracts'
import { ContextButton, EffortTag, MessageTime, replyError, ReplyInfo, RetryQuestionButton, TurnHint, type MessageGroupMeta } from '../shared/MessageActions'
import { PendingState } from '../shared/PendingState'
import { isReady, type Draft } from './draft'
import { AddImages, Thumbs, useImageInput, type Gallery } from './Images'
import { Markdown } from './Markdown'
import { AutoText, Icon, isImeEnter } from './parts'
import { redactText } from './tree'

export type MessageActions = {
  copy: (m: Message) => void
  /** 针对这条提问，或这个回答所属的提问，生成一个新回答。 */
  retry: (m: Message) => void
  switchModel: (m: Message, anchorEl: HTMLElement) => void
  edit: (id: string | null) => void
  save: (m: Message, text: string, images: string[]) => void
  more: (m: Message, anchorEl: HTMLElement) => void
  /** 设为后续对话的上下文。 */
  choose: (m: Message) => void
  cancel: () => void
  /** 在输入框上方显示出错原因。 */
  fail: (reason: string) => void
}

export function MessageItem({ message: m, selected, meta, model, provider, busy, editing, copied, menuOpen, generation, left, retryable, switcher, gallery, on }: {
  message: Message
  selected: boolean
  meta: MessageGroupMeta
  /** 生成这条回复的模型名。 */
  model: string
  provider?: string
  busy: boolean
  editing: boolean
  copied: boolean
  menuOpen: boolean
  /** 正在生成的是这条回复时，引擎记录的开始时间和当前阶段。 */
  generation?: Snapshot['generation']
  /** 这一轮不会发给模型时的说明，`end` 表示末尾的提问还没有回答。 */
  left?: 'end' | 'middle'
  /** 引擎是否受理重答。有的旧提问没有回答，又不在末尾，不能重答。 */
  retryable: boolean
  /** 有多个版本时，操作栏末尾的切换器。对比卡片的切换器在整组下方。 */
  switcher?: ReactNode
  gallery: Gallery
  on: MessageActions
}) {
  const reply = m.role === 'assistant'
  const unanswered = !reply && left === 'end'
  const pending = m.status === 'pending'
  const hasText = Boolean(m.text.trim())
  const error = m.status === 'error' ? replyError(m) : undefined
  // 正在出字时只显示光标，等待时说明在等什么。
  const progress = pending && (hasText && !generation?.stage
    ? <span className="ch-caret" aria-hidden="true" />
    : <PendingState startedAt={generation?.startedAt} stage={generation?.stage} text={m.text} onCancel={on.cancel} />)

  const retry = retryable && <Icon label="重试" disabled={busy} onClick={() => on.retry(m)}><RotateCcw size={15} /></Icon>

  return (
    <article id={'ch-m-' + m.id} className={'ch-msg is-' + m.role + (pending ? ' is-pending' : '') + (editing ? ' is-editing' : '')}>
      {meta.compare && (
        <div className="ch-meta">
          <span className="ch-meta-no">#{meta.index + 1}</span>
          <span className="ch-meta-model" title={provider ? `${model} · ${provider}` : model}>{model}</span>
          <EffortTag message={m} />
          {!pending && (selected || hasText) && <ContextButton selected={selected} busy={busy} onSelect={() => on.choose(m)} />}
        </div>
      )}

      {editing ? (
        <EditBox message={m} disabled={busy} gallery={gallery} on={on} />
      ) : reply ? (
        <div className="ch-md">
          {hasText ? <Markdown text={m.text} /> : !pending && m.status !== 'error' && <p className="ch-muted">（没有内容）</p>}
          {progress}
        </div>
      ) : (
        <div className="ch-bubble">
          {m.images && <Thumbs gallery={gallery} images={m.images} />}
          {hasText && <div className="ch-user-text">{m.text}</div>}
          <MessageTime message={m} />
        </div>
      )}

      {error && <p className="ch-msg-err">{redactText(error.text, Infinity)}</p>}
      {error?.said && <blockquote className="ch-said">{redactText(error.said, Infinity)}</blockquote>}
      {m.status === 'cancelled' && <p className="ch-stopped">已停止</p>}

      {!editing && (!pending || switcher) && (
        <div className="ch-tools">
          {!pending && <>
            {!reply && (unanswered ? <RetryQuestionButton busy={busy} onRetry={() => on.retry(m)} /> : retry)}
            {hasText && <Icon label={copied ? '已复制' : '复制'} onClick={() => on.copy(m)}>{copied ? <Check size={15} /> : <Copy size={15} />}</Icon>}
            {reply && retry}
            {(reply || unanswered) && <Icon label="切换模型回答" disabled={busy} onClick={e => on.switchModel(m, e.currentTarget)}><Shuffle size={15} /></Icon>}
            {(hasText || m.images) && <Icon label="编辑" disabled={busy} onClick={() => on.edit(m.id)}><Pencil size={15} /></Icon>}
            <Icon label="更多操作" active={menuOpen} onClick={e => on.more(m, e.currentTarget)}><MoreHorizontal size={15} /></Icon>
          </>}
          {switcher}
          {reply && !pending && <ReplyInfo message={m} model={meta.compare ? undefined : model} provider={provider} />}
        </div>
      )}
      {!editing && left && <TurnHint at={left} />}
    </article>
  )
}

function EditBox({ message, disabled, gallery, on }: { message: Message; disabled: boolean; gallery: Gallery; on: MessageActions }) {
  const isReply = message.role === 'assistant'
  const box = useRef<HTMLDivElement>(null)
  const [draft, setDraft] = useState<Draft>({ text: message.text, images: message.images ?? [], adding: 0 })
  const images = useImageInput({ gallery, area: box, draft, onDraft: setDraft, onError: on.fail })
  const ready = isReady(draft) && !disabled
  // 回复开头的缩进和空行属于正文，去掉后会和已写入的各段对不上。
  const save = () => on.save(message, isReply ? draft.text.trimEnd() : draft.text.trim(), draft.images)
  return (
    <div ref={box} className={'ch-edit' + (images.dropping ? ' is-drop' : '')} data-drop={isReply ? undefined : ''}>
      <Thumbs gallery={gallery} images={draft.images} adding={draft.adding} onRemove={images.remove} />
      <AutoText value={draft.text} onChange={text => setDraft(d => ({ ...d, text }))} autoFocus label={isReply ? '编辑回复' : '编辑提问'} onPaste={isReply ? undefined : images.onPaste}
        onKeyDown={e => {
          if (e.key === 'Escape') { e.stopPropagation(); on.edit(null) }
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !isImeEnter(e) && ready) { e.preventDefault(); save() }
        }} />
      <div className="ch-edit-act">
        {!isReply && <AddImages onFiles={images.add} />}
        <span>{isReply ? '保存为同级新版本，不重新请求' : '保存后生成新的分支并发送'}</span>
        <button type="button" className="sp-btn" onClick={() => on.edit(null)}>取消</button>
        <button type="button" className="sp-btn is-primary" disabled={!ready} onClick={save}>{isReply ? '保存为新版本' : '保存并发送'}</button>
      </div>
    </div>
  )
}
