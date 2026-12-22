import { useRef } from 'react'
import { ArrowDown, ArrowUp, ChevronDown, Square } from 'lucide-react'
import type { Assistant, Engine, Mode, Provider, Topic, ViewProps } from '../contracts'
import type { EffectiveModel } from '../shared/modelChoice'
import { ModelPickerPopover } from '../shared/ModelPickerPopover'
import { ReasoningPicker } from '../shared/ReasoningPicker'
import { AutoText, Icon, isImeEnter } from './parts'

const modes: { id: Mode; label: string }[] = [{ id: 'chat', label: '普通' }, { id: 'gemini', label: '涩涩' }]

/** 输入框，以及决定下一条回复怎样生成的全部选项：模型、思考等级和对话模式。 */
export function Composer({ engine, assistant, topic, providers, model, busy, draft, onDraft, onSend, pickerOpen, onPicker, onChanged, away, onBottom, touch, settings }: Pick<ViewProps, 'settings'> & {
  engine: Engine
  assistant: Assistant | undefined
  topic: Topic | undefined
  providers: Provider[]
  model: EffectiveModel
  busy: boolean
  draft: string
  onDraft: (text: string) => void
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
  const name = model.choice?.model
  const provider = model.provider ? `（${model.provider.name}）` : ''
  const modelTitle = busy ? '正在生成回复，暂不可切换模型'
    : name ? `${model.isOverride ? '话题模型' : '默认模型'}：${name}${provider}` : '选择当前话题的模型'
  const placeholder = !assistant ? '先添加助手'
    : !model.ready ? (model.hasAnyModels ? '可先输入草稿，发送前在下方选择模型' : '可先输入草稿，配置模型后发送')
      : touch ? '输入消息' : '输入消息，Enter 发送，Shift+Enter 换行'

  return (
    <form className="ch-compose" onSubmit={e => { e.preventDefault(); onSend() }}>
      <div className="ch-compose-box">
        <AutoText value={draft} onChange={onDraft} disabled={!assistant} placeholder={placeholder}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !isImeEnter(e) && !touch) { e.preventDefault(); onSend() } }} />
        <div className="ch-compose-foot">
          {assistant && (
            <div className="ch-gen">
              <button ref={modelRef} type="button" disabled={busy} aria-haspopup="dialog" aria-expanded={pickerOpen}
                className={'ch-model' + (model.ready ? '' : ' is-setup') + (model.isOverride ? ' is-override' : '')}
                aria-label={name ? `切换模型，当前 ${name}` : '选择模型'} title={modelTitle} onClick={() => onPicker(!pickerOpen)}>
                {model.isOverride && <span className="ch-model-dot" aria-hidden="true" />}
                <span className="ch-model-text"><bdi>{name || '选择模型'}</bdi></span>
                <ChevronDown size={13} aria-hidden="true" />
              </button>
              <ReasoningPicker assistant={assistant} topic={topic} model={model} engine={engine} settings={settings} disabled={busy} />
            </div>
          )}
          {assistant && (
            <div className="ch-mode" role="radiogroup" aria-label="对话模式">
              {modes.map(({ id, label }) => (
                <button key={id} type="button" role="radio" aria-checked={assistant.mode === id} className={assistant.mode === id ? 'is-on' : ''} disabled={busy}
                  onClick={() => { if (assistant.mode !== id) engine.saveAssistant({ ...assistant, mode: id, updated: Date.now() }) }}>
                  {label}
                </button>
              ))}
            </div>
          )}
          <span className="ch-grow" />
          {away && <Icon className="ch-tobottom" label="回到最新消息" onClick={onBottom}><ArrowDown size={16} /></Icon>}
          {busy ? (
            <button key="stop" type="button" className="ch-send is-stop" aria-label="停止生成" title="停止生成" onClick={() => engine.cancel()}><Square size={13} fill="currentColor" /></button>
          ) : (
            <button key="send" type="submit" className="ch-send" aria-label="发送" title="发送" disabled={!draft.trim() || !assistant}><ArrowUp size={17} strokeWidth={2.2} /></button>
          )}
        </div>
      </div>
      <ModelPickerPopover open={pickerOpen} mode="topic" anchorEl={modelRef.current} triggerRef={modelRef} providers={providers}
        currentChoice={model.choice} defaultChoice={model.defaultChoice} isTopicOverride={model.isOverride} disabled={busy}
        align="start" preferredPlacement="top"
        onSelect={choice => { onChanged(); engine.setTopicModel(choice) }}
        onRestoreDefault={() => { onChanged(); engine.setTopicModel(null) }}
        onOpenSettings={settings} onClose={() => onPicker(false)} />
    </form>
  )
}
