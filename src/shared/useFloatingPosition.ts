import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react'
import { visibleSpan } from './keyboard'
import { useBack } from './useBack'
import { useMedia } from './useMedia'
import { useSheetDrag } from './useSheetDrag'

export type AnchorRect = {
  top: number
  bottom: number
  left: number
  right: number
  width: number
  height: number
}

export function rectFromElement(el: HTMLElement | null): AnchorRect | null {
  if (!el) return null
  const r = el.getBoundingClientRect()
  return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }
}

export function rectFromPoint(x: number, y: number): AnchorRect {
  return { top: y, bottom: y, left: x, right: x, width: 0, height: 0 }
}

/** 手机布局里，浮层都显示为底部面板。 */
export const useViewportSheet = () => useMedia('(max-width: 760px)')

/**
 * Computes fixed viewport-clamped coordinates for a floating popover/menu.
 * Flips upward when insufficient space remains below the anchor, and keeps
 * horizontal bounds inside the viewport margin.
 */
export function useFloatingPosition({
  open,
  anchorEl,
  anchorPoint,
  popoverRef,
  align = 'start',
  preferredPlacement = 'bottom',
  offset = 6,
  margin = 10,
  asSheet = false,
}: {
  open: boolean
  anchorEl?: HTMLElement | null
  anchorPoint?: { x: number; y: number } | null
  popoverRef: RefObject<HTMLElement | null>
  align?: 'start' | 'end'
  preferredPlacement?: 'bottom' | 'top'
  offset?: number
  margin?: number
  asSheet?: boolean
}): CSSProperties {
  const [style, setStyle] = useState<CSSProperties>(() => ({
    position: 'fixed',
    top: -9999,
    left: -9999,
    visibility: 'hidden',
  }))

  useLayoutEffect(() => {
    if (!open || asSheet) return

    let shown: AnchorRect | undefined
    const update = () => {
      const pop = popoverRef.current
      let rect = anchorPoint ? rectFromPoint(anchorPoint.x, anchorPoint.y) : rectFromElement(anchorEl ?? null)
      if (!pop || !rect) return
      // 键盘弹出时会收起输入框下的一行，其中的按钮量不到位置，沿用收起前的。
      if (!anchorPoint && !rect.width && !rect.height) rect = shown ?? rect
      shown = rect

      const vw = window.innerWidth
      const { top: upper, bottom: lower } = visibleSpan()
      const pw = Math.min(pop.offsetWidth || 280, vw - margin * 2)
      const ph = pop.offsetHeight || 220

      let left = align === 'end' ? rect.right - pw : rect.left
      if (left + pw > vw - margin) left = vw - margin - pw
      if (left < margin) left = margin

      const spaceBelow = lower - rect.bottom - margin
      const spaceAbove = rect.top - upper - margin

      let top: number
      if (preferredPlacement === 'top') {
        top = spaceAbove >= ph + offset || spaceAbove >= spaceBelow ? rect.top - ph - offset : rect.bottom + offset
      } else {
        top = spaceBelow >= ph + offset || spaceBelow >= spaceAbove ? rect.bottom + offset : rect.top - ph - offset
      }

      if (top + ph > lower - margin) top = lower - margin - ph
      if (top < upper + margin) top = upper + margin

      setStyle({
        position: 'fixed',
        top: Math.round(top),
        left: Math.round(left),
        visibility: 'visible',
      })
    }

    update()
    const raf = window.requestAnimationFrame(update)
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    window.addEventListener('sprig:keyboard', update)
    const vv = window.visualViewport
    vv?.addEventListener('resize', update)
    vv?.addEventListener('scroll', update)
    return () => {
      window.cancelAnimationFrame(raf)
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
      window.removeEventListener('sprig:keyboard', update)
      vv?.removeEventListener('resize', update)
      vv?.removeEventListener('scroll', update)
    }
  }, [open, anchorEl, anchorPoint?.x, anchorPoint?.y, popoverRef, align, preferredPlacement, offset, margin, asSheet])

  if (asSheet) return {}
  return style
}

/** 打开中的浮层，后打开的在末尾。 */
const layers: object[] = []
export const layerOpen = () => layers.length > 0

/** 吃掉这次按下随后产生的点击。没有产生点击时（如滑动或右键），下一次按下前失效，不影响键盘触发的点击。 */
function swallowClick() {
  const onClick = (e: MouseEvent) => {
    stop()
    if (e.detail === 0) return
    e.preventDefault()
    e.stopPropagation()
  }
  const stop = () => {
    window.removeEventListener('click', onClick, true)
    window.removeEventListener('pointerdown', stop, true)
  }
  window.addEventListener('click', onClick, true)
  window.addEventListener('pointerdown', stop, true)
}

/** 正在处理的点击：位置，和当时已经在的遮罩。处理完就清空。 */
let currentClick: { x: number; y: number; scrims: Element[] } | undefined
globalThis.addEventListener?.('click', (e) => {
  if (!e.detail) return
  const click = { x: e.clientX, y: e.clientY, scrims: [...document.querySelectorAll('.sp-sheet-scrim, .ch-scrim')] }
  currentClick = click
  setTimeout(() => { if (currentClick === click) currentClick = undefined })
}, true)

/**
 * 底部面板、确认框和侧栏弹出或关闭后，手指下的内容换了。连点两下时，第二下会点中换上来的按钮，比如点「删除消息」时
 * 直接点中确认框里的「删除」。弹出和关闭时各调用一次，要在处理这次点击的同一个任务里。新内容显示出来的 400ms 内，又点
 * 在同一处的不算，按到的输入框也不获得焦点。一直连点就一直不算，停够 400ms 再点才算。
 *
 * 不是点出来的（长按、右键、返回键、往下拖）不处理。关闭后落在原来就有的遮罩上的照常，连点遮罩可以关闭叠着的两层。
 *
 * 只看点击自己的时间和位置，不和按下配对。画面卡住时，几次触摸先一起送到，点击随后才来，后几下的 `pointerdown` 可能
 * 早于弹出。
 */
export function ignoreSecondTap(closing = false) {
  const click = currentClick
  if (!click) return
  // 第二个 requestAnimationFrame 执行时，新内容已经画出来。
  let until = Infinity
  requestAnimationFrame(() => requestAnimationFrame(() => { until = performance.now() + 400 }))
  const onMouse = (e: MouseEvent) => {
    const again = e.detail > 0 && e.timeStamp < until && Math.hypot(e.clientX - click.x, e.clientY - click.y) < 40
    if (!again) {
      window.removeEventListener('mousedown', onMouse, true)
      window.removeEventListener('click', onMouse, true)
    } else if (!closing || !click.scrims.includes(e.target as Element)) {
      e.preventDefault()
      e.stopPropagation()
      until = Math.max(until, e.timeStamp + 400)
    }
  }
  window.addEventListener('mousedown', onMouse, true)
  window.addEventListener('click', onMouse, true)
}

/**
 * Dismisses a floating popover on Escape (capturing before outer drawers/modals)
 * and pointerdown outside both the popover and optional trigger element.
 *
 * 浮层叠放时只有最上层响应，一次 Esc 或点击只关闭一层。`anchorEl` 与 `triggerRef` 相同，点击它时由按钮自己的
 * click 关闭浮层，否则按下时关闭、松开后又会重新打开。
 *
 * 底部面板的遮罩由自己的 click 关闭。按下时就关闭会让遮罩先消失，随后的点击落到下面的内容上。面板也可以往下拖
 * 来关闭。
 *
 * 长按弹出浮层时手指还没抬起，松手产生的点击会落到遮罩或菜单项上。按下时浮层还没打开的点击一律不算。
 */
export function useDismissLayer({
  open,
  onClose,
  popoverRef,
  triggerRef,
  anchorEl,
}: {
  open: boolean
  onClose: () => void
  popoverRef: RefObject<HTMLElement | null>
  triggerRef?: RefObject<HTMLElement | null>
  anchorEl?: HTMLElement | null
}) {
  useBack(open, onClose)
  useSheetDrag({ open, panelRef: popoverRef, onClose })

  const pressed = useRef(false)
  // 只随 open 登记，重新渲染时不改变叠放顺序。
  useEffect(() => {
    if (!open) return
    pressed.current = false
    layers.push(popoverRef)
    const asSheet = Boolean(popoverRef.current?.parentElement?.querySelector('.sp-sheet-scrim'))
    if (asSheet) ignoreSecondTap()
    return () => {
      layers.splice(layers.indexOf(popoverRef), 1)
      if (asSheet) ignoreSecondTap(true)
    }
  }, [open, popoverRef])

  useEffect(() => {
    if (!open) return
    const onTop = () => layers[layers.length - 1] === popoverRef

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && onTop()) {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }

    const inLayer = (target: EventTarget | null) => target instanceof Node && Boolean(popoverRef.current?.parentElement?.contains(target))
    const onClick = (e: MouseEvent) => {
      // 键盘触发的点击没有按下，`detail` 为 0。
      if (pressed.current || e.detail === 0 || !inLayer(e.target)) return
      e.preventDefault()
      e.stopPropagation()
    }

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null
      if (inLayer(target)) pressed.current = true
      if (!target || !onTop()) return
      const popover = popoverRef.current
      if (popover?.contains(target)) return
      if (target.classList.contains('sp-sheet-scrim') && target.parentElement === popover?.parentElement) return
      if (anchorEl?.contains(target)) return
      if (triggerRef?.current?.contains(target)) return
      // 下面还有浮层时，这次点击只用来关闭最上层。
      if (layers.length > 1) swallowClick()
      onClose()
    }

    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('click', onClick, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('click', onClick, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [open, onClose, popoverRef, triggerRef, anchorEl])
}

/**
 * 浮层在 body 末尾，打开时把焦点移到 `initial` 匹配的第一个元素，也可以是浮层本身，关闭时还给触发按钮。
 * 关闭时焦点已移到别处（如确认框或重命名输入框）则不抢回。
 */
export function useFloatingFocus({ open, popoverRef, anchorEl, initial }: {
  open: boolean
  popoverRef: RefObject<HTMLElement | null>
  anchorEl?: HTMLElement | null
  /** 省略时不移动焦点，只负责归还。 */
  initial?: string
}) {
  const anchor = useRef(anchorEl)
  if (open) anchor.current = anchorEl
  useEffect(() => {
    if (!open) return
    const before = document.activeElement
    const panel = popoverRef.current
    const raf = initial ? window.requestAnimationFrame(() => {
      const target = popoverRef.current?.matches(initial) ? popoverRef.current : popoverRef.current?.querySelector<HTMLElement>(initial)
      target?.focus({ preventScroll: true })
    }) : 0
    return () => {
      window.cancelAnimationFrame(raf)
      const active = document.activeElement
      if (active && active !== document.body && !panel?.contains(active)) return
      const target = anchor.current ?? before
      if (target instanceof HTMLElement && target.isConnected) target.focus({ preventScroll: true })
    }
  }, [open, popoverRef, initial])
}

/** 用上下方向键、Home 和 End 在 `selector` 匹配的可用元素之间循环移动焦点。 */
export function moveFocus(e: ReactKeyboardEvent<HTMLElement>, selector: string) {
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(selector)).filter(el => !el.matches(':disabled'))
  const i = items.indexOf(document.activeElement as HTMLElement)
  const next = { ArrowDown: i + 1, ArrowUp: i < 0 ? -1 : i - 1, Home: 0, End: items.length - 1 }[e.key]
  if (next === undefined || !items.length) return
  e.preventDefault()
  items[(next + items.length) % items.length].focus()
}
