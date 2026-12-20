import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { Brain, Check, ChevronDown, Settings2, X } from 'lucide-react'
import type { Assistant, ReasoningOverride, Topic, ViewProps } from '../contracts'
import { effortLabels, resolveReasoning } from '../reasoning'
import { modelChoiceEquals, type EffectiveModel } from './modelChoice'
import { useDismissLayer, useFloatingPosition, useViewportSheet } from './useFloatingPosition'
import './shared.css'

type Props = Pick<ViewProps, 'engine' | 'theme' | 'settings'> & {
  ui: 'opus' | 'neon'
  assistant: Assistant | null | undefined
  topic: Topic | null | undefined
  model: EffectiveModel
  disabled: boolean
}

export function ReasoningPicker({ assistant, topic, model, ...props }: Props) {
  const { choice, provider } = model
  if (!assistant || !topic || !choice || !provider) return null
  const resolved = resolveReasoning(assistant, topic, provider, choice)
  if (!resolved.levels.length) return null
  return <Menu {...props} key={JSON.stringify([topic.id, provider.id, choice.model])}
    modelName={choice.model} resolved={resolved}
    assistantId={modelChoiceEquals(choice, model.defaultChoice) ? assistant.id : undefined} />
}

type Selection = ReasoningOverride['effort'] | null

function Menu({ engine, theme, ui, disabled, settings, assistantId, modelName, resolved }:
  Omit<Props, 'assistant' | 'topic' | 'model'> & {
    assistantId?: string
    modelName: string
    resolved: ReturnType<typeof resolveReasoning>
  }) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const asSheet = useViewportSheet(open)
  const style = useFloatingPosition({ open, anchorEl: triggerRef.current, popoverRef, asSheet, align: 'end' })
  const close = () => {
    setOpen(false)
    triggerRef.current?.focus({ preventScroll: true })
  }
  useDismissLayer({ open, onClose: close, popoverRef, triggerRef })
  useEffect(() => {
    if (disabled) setOpen(false)
    if (!open || disabled) return
    const raf = requestAnimationFrame(() => popoverRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus())
    return () => cancelAnimationFrame(raf)
  }, [open, disabled])

  const { effort, inherited, override, levels, source } = resolved
  const current = effort ? effortLabels[effort] : '默认'
  const options: { value: Selection; label: string; note: string }[] = []
  const canInherit = assistantId && (inherited || override === 'default')
  if (canInherit) options.push({ value: null, label: '跟随助手', note: inherited ? effortLabels[inherited] : '默认' })
  options.push({ value: canInherit ? 'default' : null, label: '默认', note: '由服务商决定' })
  for (const level of levels) options.push({ value: level, label: effortLabels[level], note: level })
  const selected = !canInherit && override === 'default' ? null : override ?? null

  function navigate(e: KeyboardEvent<HTMLDivElement>) {
    const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]'))
    const i = buttons.indexOf(e.target as HTMLButtonElement)
    if (i === -1) return
    const next = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: buttons.length - 1 }[e.key]
    if (next === undefined) return
    e.preventDefault()
    buttons[(next + buttons.length) % buttons.length].focus()
  }

  return <>
    <button ref={triggerRef} type="button" disabled={disabled} aria-haspopup="dialog" aria-expanded={open}
      aria-label={`思考等级，当前${current}`} title={disabled ? '正在生成回复，暂不可切换思考等级' : `思考等级 · ${current}`}
      className={`sp-effort${effort ? ' is-set' : ''}`} onClick={() => setOpen(!open)}>
      <Brain size={15} strokeWidth={1.8} aria-hidden="true" />
      <span>{effort ? <><span className="sp-effort-prefix">思考 · </span>{current}</> : '思考'}</span>
      <ChevronDown className="sp-effort-chevron" size={13} aria-hidden="true" />
    </button>
    {open && createPortal(
      <div className="sp-layer" data-sp-ui={ui} data-sp-theme={theme}>
        {asSheet && <div className="sp-sheet-scrim" aria-hidden="true" />}
        <div ref={popoverRef} role="dialog" aria-label="思考等级" aria-modal={asSheet || undefined}
          className={`sp-pop is-effort${asSheet ? ' is-sheet' : ''}`} style={style}>
          {asSheet && <div className="sp-sheet-handle" aria-hidden="true" />}
          <div className="sp-pop-head">
            <div className="sp-pop-head-text">
              <span className="sp-pop-title">思考等级</span>
              <span className="sp-pop-sub" title={modelName}>当前话题 · {modelName}</span>
            </div>
            <button type="button" className="sp-pop-close" aria-label="关闭思考等级" onClick={close}><X size={15} /></button>
          </div>
          <div className="sp-pop-body" role="menu" aria-label="可选等级" onKeyDown={navigate}>
            {options.map(({ value, label, note }) => (
              <button key={value ?? 'inherit'} type="button" role="menuitemradio" aria-checked={selected === value}
                className={`sp-pop-option${selected === value ? ' is-active' : ''}`}
                onClick={() => {
                  // 服务商收窄可选等级时，菜单选中项可能与已保存的值不同。
                  if (!disabled && value !== (resolved.stored ?? null)) engine.setReasoningEffort(value)
                  close()
                }}>
                <span>{label}</span>
                <span className="sp-effort-note">{note}</span>
                <Check size={15} strokeWidth={2.1} aria-hidden="true" />
              </button>
            ))}
            {source === 'compatible' && <div className="sp-effort-hint">服务商未列出可用等级。若请求失败，可改回默认。</div>}
          </div>
          {assistantId && <div className="sp-pop-foot">
            <button type="button" className="sp-pop-foot-btn" onClick={() => { close(); settings('assistants', assistantId) }}>
              <Settings2 size={14} /> 设置助手默认等级
            </button>
          </div>}
        </div>
      </div>, document.body,
    )}
  </>
}
