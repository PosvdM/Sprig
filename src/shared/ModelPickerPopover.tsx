import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { Check, RotateCcw, Search, Settings2, X } from 'lucide-react'
import type { ModelChoice, Provider, Tab } from '../contracts'
import { modelChoiceEquals } from './modelChoice'
import { useDismissLayer, useFloatingPosition, useViewportSheet } from './useFloatingPosition'
import './shared.css'

export interface ModelPickerPopoverProps {
  open: boolean
  ui: 'opus' | 'neon'
  theme: 'light' | 'dark'
  mode: 'topic' | 'retry'
  anchorEl: HTMLElement | null
  triggerRef?: React.RefObject<HTMLElement | null>
  providers: Provider[]
  /** Currently active model choice (for topic mode, effective model; for retry mode, topic model). */
  currentChoice: ModelChoice | null
  /** Assistant's default model choice, used to badge "默认" and show restore label. */
  defaultChoice?: ModelChoice | null
  /** For retry mode: the model that produced the message being retried. */
  messageChoice?: ModelChoice | null
  /** True in topic mode when topic has an explicit model override. */
  isTopicOverride?: boolean
  disabled?: boolean
  align?: 'start' | 'end'
  preferredPlacement?: 'bottom' | 'top'
  onSelect: (choice: ModelChoice) => void
  onRestoreDefault?: () => void
  onOpenSettings: (tab?: Tab) => void
  onClose: () => void
}

type ProviderGroup = {
  id: string
  name: string
  models: { model: string; custom?: boolean }[]
}

export function ModelPickerPopover({
  open,
  ui,
  theme,
  mode,
  anchorEl,
  triggerRef,
  providers,
  currentChoice,
  defaultChoice = null,
  messageChoice = null,
  isTopicOverride = false,
  disabled = false,
  align = 'end',
  preferredPlacement = 'bottom',
  onSelect,
  onRestoreDefault,
  onOpenSettings,
  onClose,
}: ModelPickerPopoverProps) {
  const [query, setQuery] = useState('')
  const popoverRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const asSheet = useViewportSheet(open)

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
  })

  useEffect(() => {
    if (!open) {
      setQuery('')
      return
    }
    if (!asSheet) {
      const raf = window.requestAnimationFrame(() => searchRef.current?.focus())
      return () => window.cancelAnimationFrame(raf)
    }
  }, [open, asSheet])

  const liveProviders = useMemo(() => providers.filter((p) => !p.deleted), [providers])

  const groups = useMemo<ProviderGroup[]>(() => {
    const q = query.trim().toLowerCase()
    const result: ProviderGroup[] = []

    const specialChoices = [currentChoice, defaultChoice].filter(
      (c): c is ModelChoice => Boolean(c && c.providerId && c.model),
    )

    for (const p of liveProviders) {
      const uniqueModels = Array.from(new Set(p.models.map((m) => m.trim()).filter(Boolean)))
      const entries: { model: string; custom?: boolean }[] = uniqueModels.map((model) => ({ model }))

      for (const sc of specialChoices) {
        if (sc.providerId === p.id && !entries.some(entry => entry.model === sc.model)) {
          entries.unshift({ model: sc.model, custom: true })
        }
      }

      if (entries.length === 0) continue

      if (!q) {
        result.push({ id: p.id, name: p.name || '未命名服务商', models: entries })
      } else {
        const providerMatch = (p.name || '').toLowerCase().includes(q)
        const matched = providerMatch
          ? entries
          : entries.filter((item) => item.model.toLowerCase().includes(q))
        if (matched.length > 0) {
          result.push({ id: p.id, name: p.name || '未命名服务商', models: matched })
        }
      }
    }

    return result
  }, [liveProviders, query, currentChoice, defaultChoice])

  const totalConfigured = useMemo(
    () => liveProviders.reduce((acc, p) => acc + p.models.filter((m) => m.trim()).length, 0),
    [liveProviders],
  )

  const defaultProviderName = useMemo(() => {
    if (!defaultChoice) return undefined
    return liveProviders.find((p) => p.id === defaultChoice.providerId)?.name
  }, [liveProviders, defaultChoice])

  function navigate(e: KeyboardEvent<HTMLDivElement>) {
    if (disabled || e.nativeEvent.isComposing || e.keyCode === 229) return
    const search = e.target === searchRef.current
    const keys = search ? ['ArrowDown', 'ArrowUp', 'Enter'] : ['ArrowDown', 'ArrowUp', 'Home', 'End']
    if (!keys.includes(e.key)) return
    const options = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="option"]'))
    const i = options.indexOf(e.target as HTMLButtonElement)
    if (!options.length || (!search && i < 0)) return
    e.preventDefault()
    if (e.key === 'Enter') {
      // 只在搜索结果唯一时直接选用，避免误发重答。
      if (query.trim() && options.length === 1) options[0].click()
      return
    }
    const last = options.length - 1
    if (e.key === 'ArrowUp' && i === 0) searchRef.current?.focus()
    else if (e.key === 'Home') options[0].focus()
    else if (e.key === 'End' || (e.key === 'ArrowUp' && search)) options[last].focus()
    else options[Math.min(last, i + (e.key === 'ArrowDown' ? 1 : -1))].focus()
  }

  if (!open) return null

  const title = mode === 'retry' ? '切换模型重新回答' : '选择当前话题模型'
  const subtitle =
    mode === 'retry'
      ? '仅对本次重答生效，不改变助手默认和当前话题模型'
      : '跨服务商选用模型，仅作用于当前话题'

  const content = (
    <div className="sp-layer" data-sp-ui={ui} data-sp-theme={theme}>
      {asSheet && <div className="sp-sheet-scrim" onClick={onClose} aria-hidden="true" />}
      <div
        ref={popoverRef}
        className={`sp-pop is-model-picker${asSheet ? ' is-sheet' : ''}`}
        style={posStyle}
        role="dialog"
        aria-modal={asSheet ? 'true' : undefined}
        aria-label={title}
        onKeyDown={navigate}
      >
        {asSheet && <div className="sp-sheet-handle" aria-hidden="true" />}

        <div className="sp-pop-head">
          <div className="sp-pop-head-text">
            <span className="sp-pop-title">{title}</span>
            <span className="sp-pop-sub">{subtitle}</span>
          </div>
          <button type="button" className="sp-pop-close" onClick={onClose} aria-label="关闭模型选择">
            <X size={15} strokeWidth={1.85} />
          </button>
        </div>

        <label className="sp-pop-search">
          <Search size={14} strokeWidth={1.8} className="sp-pop-search-icon" aria-hidden="true" />
          <input
            ref={searchRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索模型或服务商…"
            aria-label="搜索模型或服务商"
          />
          {query && (
            <button
              type="button"
              className="sp-pop-search-clear"
              onClick={() => setQuery('')}
              aria-label="清除模型搜索"
            >
              <X size={12} strokeWidth={1.9} />
            </button>
          )}
        </label>

        {mode === 'topic' && isTopicOverride && onRestoreDefault && (
          <div className="sp-pop-restore">
            <div className="sp-pop-restore-info">
              <span className="sp-pop-restore-label">当前话题已单独指定模型</span>
              <span className="sp-pop-restore-meta">
                {defaultChoice
                  ? `助手默认：${defaultChoice.model}${defaultProviderName ? `（${defaultProviderName}）` : ''}`
                  : '助手未设默认模型'}
              </span>
            </div>
            <button
              type="button"
              className="sp-pop-restore-btn"
              disabled={disabled}
              onClick={() => {
                if (disabled) return
                onRestoreDefault()
                onClose()
              }}
            >
              <RotateCcw size={12} strokeWidth={1.9} aria-hidden="true" />
              <span>恢复默认</span>
            </button>
          </div>
        )}

        <div className="sp-pop-body" role="listbox" aria-label="可用模型列表">
          {groups.length === 0 ? (
            <div className="sp-pop-empty">
              {totalConfigured === 0
                ? '还没有可用的模型，请先在设置中为服务商添加模型。'
                : '没有匹配的模型或服务商。'}
            </div>
          ) : (
            groups.map((group) => (
              <div key={group.id} className="sp-pop-group" role="group" aria-label={group.name}>
                <div className="sp-pop-group-head">
                  <span className="sp-pop-group-title">{group.name}</span>
                  <span className="sp-pop-group-count">{group.models.length}</span>
                </div>
                {group.models.map(({ model, custom }) => {
                  const itemChoice: ModelChoice = { providerId: group.id, model }
                  const isCurrent = modelChoiceEquals(currentChoice, itemChoice)
                  const isDefault = modelChoiceEquals(defaultChoice, itemChoice)
                  const isMessageModel = mode === 'retry' && modelChoiceEquals(messageChoice, itemChoice)
                  const highlighted = mode === 'topic' ? isCurrent : isMessageModel

                  return (
                    <button
                      key={`${group.id}:${model}`}
                      type="button"
                      role="option"
                      aria-selected={highlighted}
                      disabled={disabled}
                      className={`sp-pop-option${highlighted ? ' is-active' : ''}`}
                      onClick={() => {
                        if (disabled) return
                        onSelect(itemChoice)
                        onClose()
                      }}
                    >
                      <span className="sp-pop-option-main">
                        <span className="sp-pop-option-name">{model}</span>
                      </span>
                      <span className="sp-pop-badges">
                        {custom && <span className="sp-pop-badge">自定义</span>}
                        {mode === 'topic' && isDefault && !isCurrent && (
                          <span className="sp-pop-badge">默认</span>
                        )}
                        {mode === 'topic' && isCurrent && (
                          <span className="sp-pop-badge is-accent">
                            {isTopicOverride ? '话题' : '当前'}
                          </span>
                        )}
                        {mode === 'retry' && isMessageModel && (
                          <span className="sp-pop-badge is-accent">本条</span>
                        )}
                        {mode === 'retry' && isCurrent && !isMessageModel && (
                          <span className="sp-pop-badge">当前</span>
                        )}
                        {highlighted && <Check size={14} strokeWidth={2.1} aria-hidden="true" />}
                      </span>
                    </button>
                  )
                })}
              </div>
            ))
          )}
        </div>

        <div className="sp-pop-foot">
          <button
            type="button"
            className="sp-pop-foot-btn"
            onClick={() => {
              onClose()
              onOpenSettings('models')
            }}
          >
            <Settings2 size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>配置模型与服务商</span>
          </button>
        </div>
      </div>
    </div>
  )

  return createPortal(content, document.body)
}
