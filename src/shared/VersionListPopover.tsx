import { useRef } from 'react'
import { createPortal } from 'react-dom'
import { Check, GitBranch, X } from 'lucide-react'
import { redactText } from '../chat/tree'
import type { Message, Provider } from '../contracts'
import { effortLabels } from '../reasoning'
import { providerNameFor } from './modelChoice'
import { replyError } from './MessageActions'
import { messageText } from './messageText'
import { moveFocus, useDismissLayer, useFloatingFocus, useFloatingPosition, useViewportSheet } from './useFloatingPosition'
import './shared.css'

export interface VersionListPopoverProps {
  open: boolean
  anchorEl: HTMLElement | null
  triggerRef?: React.RefObject<HTMLElement | null>
  siblings: Message[]
  activeId: string
  providers: Provider[]
  busy?: boolean
  align?: 'start' | 'end'
  preferredPlacement?: 'bottom' | 'top'
  onSelectVersion: (messageId: string) => void
  onOpenBranchTree: () => void
  onClose: () => void
}

/** 消息的开头，没有正文时说明状态。 */
export function summarizePreview(message: Message): string {
  const clean = messageText(message)
  if (clean) return clean.length > 96 ? `${clean.slice(0, 96)}…` : clean
  if (message.status === 'pending') return '正在生成回复…'
  if (message.status === 'error') {
    const { text, said } = replyError(message)
    // 先脱敏再截断，截断后的半个密钥可能认不出来。
    const err = redactText(said ?? text, Infinity).replace(/\s+/g, ' ').trim()
    return `${said ? '出错，模型回复：' : '出错：'}${err.length > 72 ? `${err.slice(0, 72)}…` : err}`
  }
  if (message.status === 'cancelled') return '已停止生成'
  return '（无内容）'
}

export function VersionListPopover({
  open,
  anchorEl,
  triggerRef,
  siblings,
  activeId,
  providers,
  busy = false,
  align = 'start',
  preferredPlacement = 'top',
  onSelectVersion,
  onOpenBranchTree,
  onClose,
}: VersionListPopoverProps) {
  const popoverRef = useRef<HTMLDivElement>(null)
  const asSheet = useViewportSheet()

  const posStyle = useFloatingPosition({
    open,
    anchorEl,
    popoverRef,
    align,
    preferredPlacement,
    asSheet,
  })

  useDismissLayer({
    open,
    onClose,
    popoverRef,
    triggerRef,
    anchorEl,
  })

  useFloatingFocus({ open, popoverRef, anchorEl, initial: '[aria-selected="true"]' })

  if (!open || siblings.length === 0) return null

  const content = (
    <div className="sp-layer">
      {asSheet && <div className="sp-sheet-scrim" onClick={onClose} aria-hidden="true" />}
      <div
        ref={popoverRef}
        className={`sp-pop is-version-list${asSheet ? ' is-sheet' : ''}`}
        style={posStyle}
        role="dialog"
        aria-modal={asSheet ? 'true' : undefined}
        aria-label={`同级版本列表，共 ${siblings.length} 个`}
      >
        {asSheet && <div className="sp-sheet-handle" aria-hidden="true" />}

        <div className="sp-pop-head">
          <div className="sp-pop-head-text">
            <span className="sp-pop-title">版本列表（共 {siblings.length} 个）</span>
            <span className="sp-pop-sub">点选任意版本一键切换当前分支</span>
          </div>
          <button type="button" className="sp-pop-close" onClick={onClose} aria-label="关闭版本列表">
            <X size={15} strokeWidth={1.85} />
          </button>
        </div>

        <div className="sp-pop-body" role="listbox" aria-label="同级版本" onKeyDown={(e) => moveFocus(e, '[role="option"]')}>
          <div className="sp-ver-list">
            {siblings.map((sib, index) => {
              const active = sib.id === activeId
              const providerName = providerNameFor(providers, sib.providerId)
              const statusLabel =
                sib.status === 'pending'
                  ? '生成中'
                  : sib.status === 'error'
                    ? '出错'
                    : sib.status === 'cancelled'
                      ? '已停止'
                      : null

              return (
                <button
                  key={sib.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  disabled={busy && !active}
                  className={`sp-ver-card${active ? ' is-active' : ''}`}
                  onClick={() => {
                    if (busy && !active) return
                    if (!active) onSelectVersion(sib.id)
                    onClose()
                  }}
                >
                  <div className="sp-ver-card-head">
                    <span className="sp-ver-idx">
                      版本 {index + 1} / {siblings.length}
                    </span>
                    {sib.role === 'assistant' && sib.model && (
                      <span className="sp-ver-model" title={providerName ? `${sib.model} · ${providerName}` : sib.model}>
                        {sib.model}
                        {providerName ? ` · ${providerName}` : ''}
                      </span>
                    )}
                    {sib.reasoningEffort && <span className="sp-pop-badge">思考 · {effortLabels[sib.reasoningEffort]}</span>}
                    {statusLabel && (
                      <span className={`sp-pop-badge${sib.status === 'error' ? ' is-danger' : ''}`}>
                        {statusLabel}
                      </span>
                    )}
                    {active && (
                      <span className="sp-pop-badge is-accent">
                        <Check size={10} strokeWidth={2.3} aria-hidden="true" /> 当前
                      </span>
                    )}
                  </div>
                  <div className="sp-ver-preview">{summarizePreview(sib)}</div>
                </button>
              )
            })}
          </div>
        </div>

        <div className="sp-pop-foot">
          <button
            type="button"
            className="sp-pop-foot-btn"
            onClick={() => {
              onClose()
              onOpenBranchTree()
            }}
          >
            <GitBranch size={14} strokeWidth={1.8} aria-hidden="true" />
            <span>在分支树中查看</span>
          </button>
        </div>
      </div>
    </div>
  )

  return createPortal(content, document.body)
}
