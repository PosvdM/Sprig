import { useEffect, useRef, useState, type MouseEvent, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { ArrowDown, ArrowUp, Check, ChevronDown, Lock, Square, X } from 'lucide-react'
import type { Assistant, Engine, Mode, Provider, Topic, ViewProps } from '../contracts'
import type { EffectiveModel } from '../shared/modelChoice'
import { ModelPickerPopover } from '../shared/ModelPickerPopover'
import { ReasoningPicker } from '../shared/ReasoningPicker'
import { moveFocus, useDismissLayer, useFloatingFocus, useFloatingPosition, useViewportSheet } from '../shared/useFloatingPosition'
import { isReady, type Draft, type DraftUpdate } from './draft'
import { AddImages, Thumbs, useImageInput, type Gallery } from './Images'
import { AutoText, Icon, isImeEnter } from './parts'

const modeLabels: Record<Mode, { short: string; long: string; note: string }> = {
  chat: { short: '普通', long: '普通对话', note: '常规多轮对话' },
  gemini: { short: '写作', long: '写作模式', note: '按写作预设分段写入正文' },
}
const modeOrder: Mode[] = ['chat', 'gemini']

/** 点输入框里的空白处也能开始输入。按下时处理，避免文本框先失去焦点。 */
function focusText(e: MouseEvent<HTMLElement>) {
  if ((e.target as Element).closest('textarea, button')) return
  e.preventDefault()
  e.currentTarget.querySelector('textarea')?.focus()
}

/** 输入框，以及下方决定下一条回复怎样生成的选项：模型、思考等级和对话模式。 */
export function Composer({ engine, assistant, topic, providers, model, busy, activeMode, draft, onDraft, gallery, area, onError, onSend, pickerOpen, onPicker, onChanged, away, onBottom, touch, settings }: Pick<ViewProps, 'settings'> & {
  engine: Engine
  assistant: Assistant | undefined
  topic: Topic | undefined
  providers: Provider[]
  model: EffectiveModel
  busy: boolean
  /** 本轮正在生成时的实际模式；后台改动助手模式时仍锁定显示它。 */
  activeMode?: Mode
  draft: Draft
  onDraft: DraftUpdate
  gallery: Gallery
  /** 图片拖到这个范围内就放进输入框。 */
  area: RefObject<HTMLElement | null>
  onError: (reason: string) => void
  onSend: () => void
  pickerOpen: boolean
  onPicker: (open: boolean) => void
  /** 用户改了模型，上一次的发送提示不再适用。 */
  onChanged: () => void
  away: boolean
  onBottom: () => void
  /** 触屏键盘的回车用来换行，发送靠按钮。 */
  touch: boolean
}) {
  const modelRef = useRef<HTMLButtonElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const images = useImageInput({ gallery, area, draft, onDraft, onError })
  const name = model.choice?.model
  const provider = model.provider ? `（${model.provider.name}）` : ''
  const modelTitle = busy ? '正在生成回复，暂不可切换模型'
    : name ? `${model.isOverride ? '话题模型' : '默认模型'}：${name}${provider}` : '选择当前话题的模型'
  const placeholder = !assistant ? '先添加助手'
    : !model.ready ? (model.hasAnyModels ? '可先输入草稿，发送前在下方选择模型' : '可先输入草稿，配置模型后发送')
      : touch ? '输入消息' : '输入消息，Enter 发送，Shift+Enter 换行'

  return (
    <form className="ch-compose" onSubmit={e => { e.preventDefault(); onSend() }}>
      <div ref={boxRef} className={'ch-compose-box' + (images.dropping ? ' is-drop' : '')} onMouseDown={focusText}>
        <Thumbs gallery={gallery} images={draft.images} adding={draft.adding} onRemove={images.remove} />
        <AutoText value={draft.text} onChange={text => onDraft(d => ({ ...d, text }))} disabled={!assistant} placeholder={placeholder} onPaste={images.onPaste}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !isImeEnter(e) && !touch) { e.preventDefault(); onSend() } }} />
        <div className="ch-compose-foot">
          <AddImages disabled={!assistant} onFiles={files => {
            images.add(files)
            // 触屏上获得焦点会弹出键盘。
            if (!touch) boxRef.current?.querySelector('textarea')?.focus()
          }} />
          {away && <Icon className="ch-tobottom" label="回到最新消息" onClick={onBottom}><ArrowDown size={16} /></Icon>}
          {busy ? (
            <button key="stop" type="button" className="ch-send is-stop" aria-label="停止生成" title="停止生成" onClick={() => engine.cancel()}><Square size={13} fill="currentColor" /></button>
          ) : (
            <button key="send" type="submit" className="ch-send" aria-label="发送" title="发送" disabled={!isReady(draft) || !assistant}><ArrowUp size={17} strokeWidth={2.2} /></button>
          )}
        </div>
      </div>
      {assistant && (
        <div className="ch-under">
          <button ref={modelRef} type="button" disabled={busy} aria-haspopup="dialog" aria-expanded={pickerOpen}
            className={'ch-model' + (model.ready ? '' : ' is-setup') + (model.isOverride ? ' is-override' : '')}
            aria-label={name ? `切换模型，当前 ${name}` : '选择模型'} title={modelTitle} onClick={() => onPicker(!pickerOpen)}>
            {model.isOverride && <span className="ch-model-dot" aria-hidden="true" />}
            <span className="ch-model-text"><bdi>{name || '选择模型'}</bdi></span>
            {name && model.provider && <small>({model.provider.name})</small>}
          </button>
          <ReasoningPicker assistant={assistant} topic={topic} model={model} engine={engine} settings={settings} disabled={busy} />
          <span className="ch-grow" />
          <ModePicker
            assistant={assistant}
            activeMode={activeMode}
            busy={busy}
            onSelect={id => { if (assistant.mode !== id) engine.saveAssistant({ ...assistant, mode: id, updated: Date.now() }) }}
          />
        </div>
      )}
      <ModelPickerPopover open={pickerOpen} mode="topic" anchorEl={modelRef.current} triggerRef={modelRef} providers={providers}
        currentChoice={model.choice} defaultChoice={model.defaultChoice} isTopicOverride={model.isOverride} disabled={busy}
        align="start" preferredPlacement="top"
        onSelect={choice => { onChanged(); engine.setTopicModel(choice) }}
        onRestoreDefault={() => { onChanged(); engine.setTopicModel(null) }}
        onOpenSettings={settings} onClose={() => onPicker(false)} />
    </form>
  )
}

function ModePicker({ assistant, activeMode, busy, onSelect }: {
  assistant: Assistant
  activeMode?: Mode
  busy: boolean
  onSelect: (mode: Mode) => void
}) {
  const [open, setOpen] = useState(false)
  const [locked, setLocked] = useState<{ id: string; mode: Mode } | null>(null)
  if (!busy && locked !== null) setLocked(null)
  else if (busy && !activeMode && locked?.id !== assistant.id) setLocked({ id: assistant.id, mode: assistant.mode })

  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const asSheet = useViewportSheet()
  const shown = open && !busy
  const style = useFloatingPosition({ open: shown, anchorEl: triggerRef.current, popoverRef, align: 'end', preferredPlacement: 'top', asSheet })
  const close = () => setOpen(false)
  useDismissLayer({ open: shown, onClose: close, popoverRef, triggerRef })
  useFloatingFocus({ open: shown, popoverRef, anchorEl: triggerRef.current, initial: '[role="menuitemradio"][aria-checked="true"]' })

  useEffect(() => { if (busy) setOpen(false) }, [busy])
  useEffect(() => { setOpen(false) }, [assistant.id])

  const displayMode: Mode = busy ? (activeMode ?? (locked?.id === assistant.id ? locked.mode : assistant.mode)) : assistant.mode
  const current = modeLabels[displayMode]

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={busy}
        aria-haspopup={busy ? undefined : 'dialog'}
        aria-expanded={busy ? undefined : shown}
        aria-label={busy ? `对话模式，当前${current.long}，生成中已锁定` : `对话模式，当前${current.long}`}
        title={busy ? `正在生成回复，本轮为${current.long}` : `对话模式 · ${current.long}`}
        className={'ch-mode' + (displayMode === 'gemini' ? ' is-writing' : '') + (busy ? ' is-locked' : '')}
        onClick={() => { if (!busy) setOpen(o => !o) }}
      >
        <span className="ch-mode-label">{current.short}</span>
        {busy
          ? <Lock size={12} strokeWidth={2} className="ch-mode-lock" aria-hidden="true" />
          : <ChevronDown size={13} strokeWidth={2} className="ch-mode-caret" aria-hidden="true" />}
      </button>
      {shown && createPortal(
        <div className="sp-layer">
          {asSheet && <div className="sp-sheet-scrim" onClick={close} aria-hidden="true" />}
          <div
            ref={popoverRef}
            role="dialog"
            aria-label="对话模式"
            aria-modal={asSheet || undefined}
            className={`sp-pop is-mode${asSheet ? ' is-sheet' : ''}`}
            style={style}
          >
            {asSheet && <div className="sp-sheet-handle" aria-hidden="true" />}
            <div className="sp-pop-head">
              <div className="sp-pop-head-text">
                <span className="sp-pop-title">对话模式</span>
                <span className="sp-pop-sub">作用于当前助手的所有话题</span>
              </div>
              <button type="button" className="sp-pop-close" aria-label="关闭对话模式" onClick={close}><X size={15} /></button>
            </div>
            <div className="sp-pop-body" role="menu" aria-label="可选对话模式" onKeyDown={e => moveFocus(e, '[role="menuitemradio"]') }>
              {modeOrder.map(id => {
                const item = modeLabels[id]
                const selected = assistant.mode === id
                return (
                  <button
                    key={id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    className={`sp-pop-option${selected ? ' is-active' : ''}`}
                    onClick={() => {
                      if (!busy) onSelect(id)
                      close()
                    }}
                  >
                    <span className="ch-mode-option-text">
                      <span className="ch-mode-option-label">{item.long}</span>
                      <span className="ch-mode-option-note">{item.note}</span>
                    </span>
                    <Check size={15} strokeWidth={2.1} aria-hidden="true" />
                  </button>
                )
              })}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}
