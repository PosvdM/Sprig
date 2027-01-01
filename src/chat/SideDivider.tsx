import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'

/** 侧栏宽度的范围，与 chat.css 中 `.ch-side` 的相同。窗口较窄时上限更小，由样式限制。 */
const MIN = 200
const MAX = 480
const STEP = 8
/** 移动超过这个距离（px）才算拖动，点按和双击时的抖动不改变宽度。 */
const SLACK = 3
/** 触屏上两次点按的间隔不超过它（毫秒）算双击。 */
const DOUBLE_TAP = 400

/**
 * 侧栏右缘的分隔条：拖动或用方向键调整宽度，双击恢复默认。
 *
 * 拖动时只改侧栏的 `--side-width`，松手才保存，聊天记录不用每次移动都重新渲染。保存的是侧栏的实际宽度。
 * 实际宽度没变时不保存，窗口较窄时碰到上限，不会丢掉原来更大的宽度。
 */
export function SideDivider({ width, onChange }: {
  /** 用户选择的宽度，省略时使用默认宽度。 */
  width?: number
  onChange: (width?: number) => void
}) {
  const handle = useRef<HTMLDivElement>(null)
  const [shown, setShown] = useState(0)
  const [dragging, setDragging] = useState(false)
  const drag = useRef<{ id: number; x: number; from: number; moved: boolean } | null>(null)
  const tapped = useRef(-Infinity)

  // 首次显示前父组件的 ref 还没有值，从分隔条找到侧栏。
  const side = () => handle.current?.parentElement
  const measure = () => Math.round(side()?.getBoundingClientRect().width ?? 0)
  const apply = (value?: number) => side()?.style.setProperty('--side-width', value === undefined ? '' : `${value}px`)
  const save = (from: number) => {
    const now = measure()
    if (now === from) apply(width)
    else onChange(now)
  }

  useLayoutEffect(() => {
    apply(width)
    // 拖动途中变成窄屏时，分隔条随即移除，不留下没保存的宽度。
    return () => { apply(width) }
  }, [width])
  useEffect(() => {
    const el = side()
    if (!el) return
    const observer = new ResizeObserver(() => setShown(measure()))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  /** 结束拖动。被打断时回到拖动前的宽度。 */
  const finish = (keep: boolean) => {
    const held = drag.current
    drag.current = null
    setDragging(false)
    if (!held?.moved) return
    if (keep) save(held.from)
    else apply(width)
  }
  useEffect(() => {
    if (!dragging) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopImmediatePropagation()
      finish(false)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  })

  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    if (e.button || !e.isPrimary) return
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { id: e.pointerId, x: e.clientX, from: measure(), moved: false }
    setDragging(true)
  }
  const onPointerMove = (e: PointerEvent) => {
    const held = drag.current
    if (held?.id !== e.pointerId) return
    const dx = e.clientX - held.x
    if (!held.moved && Math.abs(dx) < SLACK) return
    held.moved = true
    apply(Math.round(held.from + dx))
  }
  const onPointerUp = (e: PointerEvent) => {
    const held = drag.current
    if (held?.id !== e.pointerId) return
    onPointerMove(e)
    finish(true)
    // 触屏上不一定有 dblclick。
    if (e.pointerType === 'mouse') return
    if (!held.moved && e.timeStamp - tapped.current < DOUBLE_TAP) onChange(undefined)
    tapped.current = held.moved ? -Infinity : e.timeStamp
  }
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return
    const from = measure()
    const to = { ArrowLeft: from - STEP, ArrowRight: from + STEP, Home: MIN, End: MAX }[e.key]
    if (to === undefined) return
    e.preventDefault()
    apply(to)
    save(from)
  }

  return (
    <div ref={handle} className={'ch-side-divider' + (dragging ? ' is-dragging' : '')} role="separator" tabIndex={0} title="拖动调整宽度，双击恢复默认"
      aria-label="侧栏宽度" aria-orientation="vertical" aria-valuemin={MIN} aria-valuemax={MAX} aria-valuenow={shown} aria-valuetext={`${shown} 像素`}
      // 不选中文字，也不让输入框失去焦点。
      onMouseDown={e => e.preventDefault()}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp}
      onPointerCancel={() => finish(false)} onLostPointerCapture={() => finish(false)}
      onDoubleClick={() => onChange(undefined)} onKeyDown={onKeyDown} />
  )
}
