import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Settings2 } from 'lucide-react'
import type { Assistant, Provider, Tab } from '../../contracts'

interface ModelPickerProps {
  assistant: Assistant | null
  providers: Provider[]
  disabled?: boolean
  onSelectModel: (providerId: string, model: string) => void
  onOpenSettings: (tab?: Tab) => void
}

export function ModelPicker({
  assistant,
  providers,
  disabled,
  onSelectModel,
  onOpenSettings,
}: ModelPickerProps) {
  const [open, setOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])

  useEffect(() => {
    if (!open) return
    function handleOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', handleOutside)
    window.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('mousedown', handleOutside)
      window.removeEventListener('keydown', handleKey)
    }
  }, [open])

  const currentLabel = assistant?.model?.trim() || '选择模型'
  const providersWithModels = providers.filter((p) => p.models.length > 0)

  return (
    <div className="sn-model-picker" ref={containerRef}>
      <button
        type="button"
        className={`sn-model-trigger${open ? ' is-open' : ''}`}
        onClick={() => setOpen((v) => !v)}
        disabled={disabled || !assistant}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={assistant ? `当前模型：${currentLabel}` : '暂无可用助手'}
      >
        <span className="sn-model-dot" aria-hidden="true" />
        <span className="sn-model-label">{currentLabel}</span>
        <ChevronDown size={14} strokeWidth={1.8} className="sn-model-chevron" />
      </button>

      {open && (
        <div className="sn-popover sn-model-menu" role="listbox" aria-label="选择模型">
          {providersWithModels.length === 0 ? (
            <div className="sn-model-empty">暂无可用模型，请先在设置中添加服务商。</div>
          ) : (
            <div className="sn-model-groups">
              {providersWithModels.map((provider) => (
                <div key={provider.id} className="sn-model-group">
                  <div className="sn-model-group-title">{provider.name}</div>
                  {provider.models.map((model) => {
                    const selected =
                      assistant?.providerId === provider.id && assistant?.model === model
                    return (
                      <button
                        key={`${provider.id}:${model}`}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className={`sn-model-option${selected ? ' is-selected' : ''}`}
                        onClick={() => {
                          if (disabled) return
                          onSelectModel(provider.id, model)
                          setOpen(false)
                        }}
                      >
                        <span className="sn-model-option-name">{model}</span>
                        {selected && <Check size={14} strokeWidth={2} className="sn-model-check" />}
                      </button>
                    )
                  })}
                </div>
              ))}
            </div>
          )}
          <div className="sn-model-footer">
            <button
              type="button"
              className="sn-model-settings-btn"
              onClick={() => {
                setOpen(false)
                onOpenSettings('models')
              }}
            >
              <Settings2 size={13} strokeWidth={1.7} />
              <span>管理模型与服务商</span>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
