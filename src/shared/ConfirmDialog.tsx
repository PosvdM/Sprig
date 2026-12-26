import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useBack } from './useBack'
import { ignoreSecondTap } from './useFloatingPosition'
import { useSheetDrag } from './useSheetDrag'
import './shared.css'

/** 有确认框打开时，外层窗口不处理 Esc。部分浏览器的焦点不在确认框内，只拦截冒泡不够。 */
export const confirmOpen = () => Boolean(document.querySelector('dialog.sp-confirm[open]'))

export type ConfirmRequest = { title: string; body: ReactNode; action: string; danger?: boolean }

/** 应用内的确认框，手机布局里是底部面板。打开后焦点在「取消」上，Esc、点击框外和往下拖都视为取消。 */
export function ConfirmDialog({ title, body, action, danger = true, disabled, onConfirm, onClose }: ConfirmRequest & {
  disabled?: boolean
  onConfirm: () => void
  onClose: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  useEffect(() => {
    const dialog = ref.current
    if (dialog && !dialog.open) dialog.showModal()
    ignoreSecondTap()
  }, [])
  const close = () => {
    ref.current?.close()
    ignoreSecondTap(true)
  }
  useBack(true, close)
  useSheetDrag({ open: true, panelRef: ref, onClose: close })
  return (
    <dialog ref={ref} className="sp-confirm" aria-labelledby={id + 't'} aria-describedby={id + 'b'}
      onClose={onClose}
      onKeyDown={e => { if (e.key === 'Escape') e.stopPropagation() }}
      onClick={e => { if (e.target === ref.current) close() }}>
      <div className="sp-confirm-body">
        <div className="sp-sheet-handle" aria-hidden="true" />
        <h2 id={id + 't'}>{title}</h2>
        <p id={id + 'b'}>{body}</p>
        <div className="sp-confirm-actions">
          <button type="button" className="sp-btn" autoFocus onClick={close}>取消</button>
          <button type="button" className={'sp-btn is-solid' + (danger ? ' is-danger' : '')} disabled={disabled}
            onClick={() => { onConfirm(); close() }}>{action}</button>
        </div>
      </div>
    </dialog>
  )
}

/**
 * `ask` 打开确认框，用户确认时得到 true，取消时得到 false。`target` 是确认针对的对象，它变化或组件卸载时
 * 自动取消。`dialog` 要渲染在不随对象消失的位置，否则对象被同步删除后，确认框会在选中下一个对象时重新出现。
 */
export function useConfirm(target: string | null): { ask: (request: ConfirmRequest) => Promise<boolean>; dialog: ReactNode } {
  const [request, setRequest] = useState<ConfirmRequest | null>(null)
  const settle = useRef<((ok: boolean) => void) | null>(null)
  const finish = useCallback((ok: boolean) => {
    settle.current?.(ok)
    settle.current = null
    setRequest(null)
  }, [])
  useEffect(() => () => finish(false), [target, finish])
  const ask = useCallback((next: ConfirmRequest) => new Promise<boolean>(resolve => {
    settle.current?.(false)
    settle.current = resolve
    setRequest(next)
  }), [])
  return {
    ask,
    dialog: request && <ConfirmDialog {...request} onConfirm={() => finish(true)} onClose={() => finish(false)} />,
  }
}
