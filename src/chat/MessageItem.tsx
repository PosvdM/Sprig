import { useState, type ReactNode } from 'react'
import { Check, Copy, MoreHorizontal, Pencil, RotateCcw, Shuffle } from 'lucide-react'
import type { Message, Snapshot } from '../contracts'
import { ContextButton, EffortTag, MessageTime, replyError, ReplyInfo, RetryQuestionButton, TurnHint, type MessageGroupMeta } from '../shared/MessageActions'
import { PendingState } from '../shared/PendingState'
import { Markdown } from './Markdown'
import { AutoText, Icon, isImeEnter } from './parts'
import { redactText } from './tree'

export type MessageActions = {
  copy: (m: Message) => void
  retry: (m: Message) => void
  switchModel: (m: Message, anchorEl: HTMLElement) => void
  edit: (id: string | null) => void
  save: (m: Message, text: string) => void
  more: (m: Message, anchorEl: HTMLElement) => void
  /** 设为后续对话的上下文。 */
  choose: (m: Message) => void
  cancel: () => void
}

export function MessageItem({ message: m, selected, meta, model, provider, busy, editing, copied, menuOpen, generation, left, switcher, on }: {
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
  /** 有多个版本时，操作栏末尾的切换器。对比卡片的切换器在整组下方。 */
  switcher?: ReactNode
  on: MessageActions
}) {
  const reply = m.role === 'assistant'
  const unanswered = !reply && left === 'end'
  const pending = m.status === 'pending'
  const hasText = Boolean(m.text.trim())
  // 正在出字时只显示光标，等待时说明在等什么。
  const progress = pending && (hasText && !generation?.stage
    ? <span className="ch-caret" aria-hidden="true" />
    : <PendingState startedAt={generation?.startedAt} stage={generation?.stage} onCancel={on.cancel} />)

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
        <EditBox isReply={reply} initial={m.text} disabled={busy} onCancel={() => on.edit(null)} onSave={text => on.save(m, text)} />
      ) : reply ? (
        <div className="ch-md">
          {hasText ? <Markdown text={m.text} /> : !pending && m.status !== 'error' && <p className="ch-muted">（没有内容）</p>}
          {progress}
        </div>
      ) : <div className="ch-bubble"><div className="ch-user-text">{m.text}</div><MessageTime message={m} /></div>}

      {m.status === 'error' && <p className="ch-msg-err">{redactText(replyError(m), 400)}</p>}
      {m.status === 'cancelled' && <p className="ch-stopped">已停止</p>}

      {!editing && (!pending || switcher) && (
        <div className="ch-tools">
          {!pending && <>
            {hasText && <Icon label={copied ? '已复制' : '复制'} onClick={() => on.copy(m)}>{copied ? <Check size={15} /> : <Copy size={15} />}</Icon>}
            {unanswered && <RetryQuestionButton busy={busy} onRetry={() => on.retry(m)} />}
            {reply && <Icon label="重试" disabled={busy} onClick={() => on.retry(m)}><RotateCcw size={15} /></Icon>}
            {(reply || unanswered) && <Icon label="切换模型回答" disabled={busy} onClick={e => on.switchModel(m, e.currentTarget)}><Shuffle size={15} /></Icon>}
            {hasText && <Icon label="编辑" disabled={busy} onClick={() => on.edit(m.id)}><Pencil size={15} /></Icon>}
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

function EditBox({ initial, isReply, disabled, onSave, onCancel }: { initial: string; isReply: boolean; disabled: boolean; onSave: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState(initial)
  const ready = Boolean(text.trim()) && !disabled
  // 回复开头的缩进和空行属于正文，去掉后会和已写入的各段对不上。
  const save = () => onSave(isReply ? text.trimEnd() : text.trim())
  return (
    <div className="ch-edit">
      <AutoText value={text} onChange={setText} autoFocus label={isReply ? '编辑回复' : '编辑提问'}
        onKeyDown={e => {
          if (e.key === 'Escape') { e.stopPropagation(); onCancel() }
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !isImeEnter(e) && ready) { e.preventDefault(); save() }
        }} />
      <div className="ch-edit-act">
        <span>{isReply ? '保存为同级新版本，不重新请求' : '保存后生成新的分支并发送'}</span>
        <button type="button" className="sp-btn" onClick={onCancel}>取消</button>
        <button type="button" className="sp-btn is-primary" disabled={!ready} onClick={save}>{isReply ? '保存为新版本' : '保存并发送'}</button>
      </div>
    </div>
  )
}
