import { useRef } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { moveFocus, useDismissLayer, useFloatingFocus, useFloatingPosition, useViewportSheet } from './useFloatingPosition'
import './shared.css'

export type ActionMenuItem =
  | {
      kind?: 'item'
      id: string
      label: string
      icon?: ReactNode
      disabled?: boolean
      danger?: boolean
      onSelect: () => void
    }
  | {
      kind: 'separator'
      id: string
    }

export interface ActionMenuPopoverProps {
  open: boolean
  label: string
  header?: string
  anchorEl?: HTMLElement | null
  anchorPoint?: { x: number; y: number } | null
  triggerRef?: React.RefObject<HTMLElement | null>
  align?: 'start' | 'end'
  preferredPlacement?: 'bottom' | 'top'
  items: ActionMenuItem[]
  onClose: () => void
}

export function ActionMenuPopover({
  open,
  label,
  header,
  anchorEl,
  anchorPoint,
  triggerRef,
  align = 'end',
  preferredPlacement = 'bottom',
  items,
  onClose,
}: ActionMenuPopoverProps) {
  const popoverRef = useRef<HTMLDivElement>(null)
  const asSheet = useViewportSheet()

  const posStyle = useFloatingPosition({
    open,
    anchorEl,
    anchorPoint,
    popoverRef,
    align,
    preferredPlacement,
    offset: anchorPoint ? 2 : 6,
    asSheet,
  })

  useDismissLayer({
    open,
    onClose,
    popoverRef,
    triggerRef,
    anchorEl,
  })

  useFloatingFocus({ open, popoverRef, anchorEl, initial: '[role="menuitem"]:not(:disabled)' })

  if (!open || items.length === 0) return null

  const content = (
    <div className="sp-layer">
      {asSheet && <div className="sp-sheet-scrim" onClick={onClose} aria-hidden="true" />}
      <div
        ref={popoverRef}
        className={`sp-pop is-action-menu${asSheet ? ' is-sheet' : ''}`}
        style={posStyle}
        role="menu"
        aria-label={label}
        onKeyDown={(e) => moveFocus(e, '[role="menuitem"]')}
      >
        {asSheet && <div className="sp-sheet-handle" aria-hidden="true" />}
        {header && <div className="sp-menu-head">{header}</div>}
        <div className="sp-menu-list">
          {items.map((item) => {
            if (item.kind === 'separator') {
              return <div key={item.id} className="sp-menu-sep" role="separator" />
            }
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                className={`sp-menu-item${item.danger ? ' is-danger' : ''}`}
                onClick={() => {
                  if (item.disabled) return
                  onClose()
                  item.onSelect()
                }}
              >
                {item.icon && (
                  <span className="sp-menu-item-icon" aria-hidden="true">
                    {item.icon}
                  </span>
                )}
                <span className="sp-menu-item-label">{item.label}</span>
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )

  return createPortal(content, document.body)
}
