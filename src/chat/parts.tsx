import { useLayoutEffect, useRef, type ClipboardEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import sprigIcon from '../assets/sprig-app.svg'
import sprigSmallIcon from '../assets/sprig-app-small.svg'

/** Sprig 标识。大尺寸用精细版，小尺寸用线条加粗的版本。 */
export function Sprig({ size = 18 }: { size?: number }) {
  return <img className="ch-sprig" src={size >= 40 ? sprigIcon : sprigSmallIcon} width={size} height={size} alt="" aria-hidden="true" draggable={false} />
}

export function Icon({ label, onClick, children, active, disabled, className }: {
  label: string
  onClick?: (e: MouseEvent<HTMLButtonElement>) => void
  children: ReactNode
  active?: boolean
  disabled?: boolean
  className?: string
}) {
  return (
    <button type="button" className={'ch-icon' + (active ? ' is-on' : '') + (className ? ' ' + className : '')}
      aria-label={label} title={label} onClick={onClick} disabled={disabled}>
      {children}
    </button>
  )
}

/** 输入法组字时的回车用于选字，不能当作发送或保存。 */
export function isImeEnter(e: KeyboardEvent) {
  return e.nativeEvent.isComposing || e.keyCode === 229
}

/** 随内容增高的文本框，超过上限后在框内滚动。 */
export function AutoText({ value, onChange, onKeyDown, onPaste, placeholder, disabled, autoFocus, label = '消息' }: {
  value: string
  onChange: (value: string) => void
  onKeyDown?: (e: KeyboardEvent<HTMLTextAreaElement>) => void
  onPaste?: (e: ClipboardEvent) => void
  placeholder?: string
  disabled?: boolean
  autoFocus?: boolean
  label?: string
}) {
  const ref = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 260) + 'px'
  }, [value])
  return (
    <textarea ref={ref} rows={1} value={value} onChange={e => onChange(e.target.value)} onKeyDown={onKeyDown} onPaste={onPaste}
      placeholder={placeholder} disabled={disabled} autoFocus={autoFocus} aria-label={label} enterKeyHint="enter" />
  )
}
