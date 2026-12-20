import { useEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type { Assistant, ModelChoice, Provider, Tab } from '../../contracts'
import type { EffectiveModel } from '../../shared/modelChoice'
import { ModelPickerPopover } from '../../shared/ModelPickerPopover'

interface ModelPickerProps {
  ui?: 'neon'
  theme: 'light' | 'dark'
  assistant: Assistant | null
  providers: Provider[]
  effectiveModel: EffectiveModel
  disabled?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  align?: 'start' | 'end'
  preferredPlacement?: 'bottom' | 'top'
  onSelectModel: (choice: ModelChoice) => void
  onRestoreDefault: () => void
  onOpenSettings: (tab?: Tab) => void
}

export function ModelPicker({
  theme,
  assistant,
  providers,
  effectiveModel,
  disabled,
  open: controlledOpen,
  onOpenChange,
  align = 'end',
  preferredPlacement = 'bottom',
  onSelectModel,
  onRestoreDefault,
  onOpenSettings,
}: ModelPickerProps) {
  const [internalOpen, setInternalOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)

  const open = controlledOpen ?? internalOpen
  const setOpen = (next: boolean) => {
    if (onOpenChange) onOpenChange(next)
    else setInternalOpen(next)
  }

  useEffect(() => {
    if (disabled && open) setOpen(false)
  }, [disabled, open])

  const currentLabel = effectiveModel.choice?.model || '选择模型'
  const title = !assistant
    ? '暂无可用助手'
    : disabled
      ? '正在生成回复，暂不可切换模型'
      : effectiveModel.choice
        ? `${effectiveModel.isOverride ? '话题模型' : '默认模型'}：${effectiveModel.choice.model}${
            effectiveModel.provider ? `（${effectiveModel.provider.name}）` : ''
          }`
        : '点击为当前话题选择模型'

  return (
    <div className="sn-model-picker">
      <button
        ref={triggerRef}
        type="button"
        className={`sn-model-trigger${open ? ' is-open' : ''}${
          !effectiveModel.ready ? ' is-setup' : ''
        }${effectiveModel.isOverride ? ' is-override' : ''}`}
        onClick={() => setOpen(!open)}
        disabled={disabled || !assistant}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={effectiveModel.choice ? `切换模型，当前 ${currentLabel}` : '选择模型'}
        title={title}
      >
        <span
          className={`sn-model-dot${effectiveModel.isOverride ? ' is-override' : ''}${
            !effectiveModel.ready ? ' is-empty' : ''
          }`}
          aria-hidden="true"
        />
        <span className="sn-model-label"><bdi>{currentLabel}</bdi></span>
        <ChevronDown size={14} strokeWidth={1.8} className="sn-model-chevron" />
      </button>

      <ModelPickerPopover
        open={open}
        ui="neon"
        theme={theme}
        mode="topic"
        anchorEl={triggerRef.current}
        triggerRef={triggerRef}
        providers={providers}
        currentChoice={effectiveModel.choice}
        defaultChoice={effectiveModel.defaultChoice}
        isTopicOverride={effectiveModel.isOverride}
        disabled={disabled}
        align={align}
        preferredPlacement={preferredPlacement}
        onSelect={onSelectModel}
        onRestoreDefault={onRestoreDefault}
        onOpenSettings={onOpenSettings}
        onClose={() => setOpen(false)}
      />
    </div>
  )
}
