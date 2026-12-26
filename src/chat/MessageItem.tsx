import { useState } from 'react'
import { Check, ChevronLeft, ChevronRight, Copy, MoreHorizontal, Pencil, RotateCcw, Shuffle } from 'lucide-react'
import type { Message, Snapshot } from '../contracts'
import { ContextButton, MessageTime, replyError, RetryQuestionButton, UnansweredQuestionHint, type MessageGroupMeta } from '../shared/MessageActions'
import { PendingState } from '../shared/PendingState'
import { Markdown } from './Markdown'
import { AutoText, Icon, isImeEnter, Sprig } from './parts'
import { redactText } from './tree'

export type MessageActions = {
  copy: (m: Message) => void
  retry: (m: Message) => void
  switchModel: (m: Message, anchorEl: HTMLElement) => void
  edit: (id: string | null) => void
  save: (m: Message, text: string) => void
  more: (m: Message, anchorEl: HTMLElement) => void
  versions: (m: Message, siblings: Message[], anchorEl: HTMLElement) => void
  choose: (id: string) => void
  cancel: () => void
}

export function MessageItem({ message: m, siblings, selected, meta, model, provider, busy, editing, copied, menuOpen, generation, unanswered, on }: {
  message: Message
  siblings: Message[]
  selected: boolean
  meta: MessageGroupMeta
  /** 回复上方显示的模型名。 */
  model: string
  provider?: string
  busy: boolean
  editing: boolean
  copied: boolean
  menuOpen: boolean
  /** 正在生成的是这条回复时，引擎记录的开始时间和当前阶段。 */
  generation?: Snapshot['generation']
  /** 当前路径末尾还没有回答的提问。 */
  unanswered: boolean
  on: MessageActions
}) {
  const reply = m.role === 'assistant'
  const pending = m.status === 'pending'
  const hasText = Boolean(m.text.trim())
  const pager = !meta.compare && selected && siblings.length > 1
  const index = siblings.findIndex(s => s.id === m.id)

  return (
    <article id={'ch-m-' + m.id} className={'ch-msg is-' + m.role + (pending ? ' is-pending' : '') + (editing ? ' is-editing' : '')}>
      {reply ? (
        <div className="ch-meta">
          <span className="ch-meta-id">
            {meta.compare ? <span className="ch-meta-no">#{meta.index + 1}</span> : <Sprig size={20} />}
            <span className="ch-meta-model" title={model}>{model}</span>
          </span>
          {meta.compare && !pending && (selected || hasText) && <ContextButton selected={selected} busy={busy} onSelect={() => on.choose(m.id)} />}
          <span className="ch-meta-sub">
            {provider && <span className="ch-meta-provider" title={provider}>{provider}</span>}
            <MessageTime message={m} generating={Boolean(generation)} />
          </span>
        </div>
      ) : <MessageTime message={m} />}

      {editing ? (
        <EditBox isReply={reply} initial={m.text} disabled={busy} onCancel={() => on.edit(null)} onSave={text => on.save(m, text)} />
      ) : reply ? (
        <div className="ch-md">
          {hasText ? <><Markdown text={m.text} />{pending && <span className="ch-caret" aria-hidden="true" />}</>
            : pending ? <PendingState startedAt={generation?.startedAt} stage={generation?.stage} onCancel={on.cancel} />
              : m.status !== 'error' && <p className="ch-muted">（没有内容）</p>}
        </div>
      ) : <div className="ch-user-text">{m.text}</div>}

      {m.status === 'error' && <p className="ch-msg-err">{redactText(replyError(m), 400)}</p>}
      {m.status === 'cancelled' && <p className="ch-stopped">已停止</p>}

      {!editing && (!pending || pager) && (
        <div className="ch-tools">
          {!pending && <>
            {hasText && <Icon label={copied ? '已复制' : '复制'} onClick={() => on.copy(m)}>{copied ? <Check size={15} /> : <Copy size={15} />}</Icon>}
            {unanswered && <RetryQuestionButton busy={busy} onRetry={() => on.retry(m)} />}
            {reply && <Icon label="重试" disabled={busy} onClick={() => on.retry(m)}><RotateCcw size={15} /></Icon>}
            {(reply || unanswered) && <Icon label="切换模型回答" disabled={busy} onClick={e => on.switchModel(m, e.currentTarget)}><Shuffle size={15} /></Icon>}
            {hasText && <Icon label="编辑" disabled={busy} onClick={() => on.edit(m.id)}><Pencil size={15} /></Icon>}
            <Icon label="更多操作" active={menuOpen} onClick={e => on.more(m, e.currentTarget)}><MoreHorizontal size={15} /></Icon>
          </>}
          {pager && (
            <span className="ch-ver" role="group" aria-label={`版本 ${index + 1}/${siblings.length}`}>
              <button type="button" aria-label="上一版本" title="上一版本" disabled={index <= 0 || busy} onClick={() => on.choose(siblings[index - 1].id)}><ChevronLeft size={14} /></button>
              <button type="button" className="ch-ver-num" title="打开同级版本列表" aria-haspopup="dialog"
                aria-label={`第 ${index + 1} 个版本，共 ${siblings.length} 个，打开版本列表`} onClick={e => on.versions(m, siblings, e.currentTarget)}>
                {index + 1} / {siblings.length}
              </button>
              <button type="button" aria-label="下一版本" title="下一版本" disabled={index >= siblings.length - 1 || busy} onClick={() => on.choose(siblings[index + 1].id)}><ChevronRight size={14} /></button>
            </span>
          )}
        </div>
      )}
      {!editing && unanswered && <UnansweredQuestionHint />}
    </article>
  )
}

function EditBox({ initial, isReply, disabled, onSave, onCancel }: { initial: string; isReply: boolean; disabled: boolean; onSave: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState(initial)
  const ready = Boolean(text.trim()) && !disabled
  return (
    <div className="ch-edit">
      <AutoText value={text} onChange={setText} autoFocus label={isReply ? '编辑回复' : '编辑提问'}
        onKeyDown={e => {
          if (e.key === 'Escape') { e.stopPropagation(); onCancel() }
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !isImeEnter(e) && ready) { e.preventDefault(); onSave(text.trim()) }
        }} />
      <div className="ch-edit-act">
        <span>{isReply ? '保存为同级新版本，不重新请求' : '保存后生成新的分支并发送'}</span>
        <button type="button" className="sp-btn" onClick={onCancel}>取消</button>
        <button type="button" className="sp-btn is-primary" disabled={!ready} onClick={() => onSave(text.trim())}>{isReply ? '保存为新版本' : '保存并发送'}</button>
      </div>
    </div>
  )
}
