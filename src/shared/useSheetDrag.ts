import { useEffect, useRef, type RefObject } from 'react'
import { addSample, DECIDE, DECIDE_LATE, FLING, followRemoved, glide, grabAt, isZoomed, speedOf, TEXT_FIELD, type Sample } from './gesture'

/** 手指下的列表还能往上滚。窗口很矮时，确认框（`root` 本身）也会滚动。 */
function scrolled(target: Element, root: Element) {
  for (let el: Element | null = target; el; el = el === root ? null : el.parentElement) if (el.scrollTop > 0) return true
  return false
}

/**
 * 触屏向下拖动关闭底部面板，面板和遮罩跟着手指，从遮罩上往下拖也可以。手指下的列表还能往上滚时先滚列表。
 * 横条（`.sp-sheet-handle`）看得见时才能拖，宽屏上的浮层和确认框没有横条。
 *
 * 在非 passive 的 touchmove 里判断方向并取消移动，原因见 src/chat/useDrawerSwipe.ts。
 */
export function useSheetDrag({ open, panelRef, onClose }: { open: boolean; panelRef: RefObject<HTMLElement | null>; onClose: () => void }) {
  const latest = useRef(onClose)
  useEffect(() => { latest.current = onClose })

  useEffect(() => {
    const panel = panelRef.current
    if (!open || !panel) return
    const layer = panel.closest('.sp-layer')
    const root: HTMLElement = layer instanceof HTMLElement ? layer : panel
    let touch: { id: number; x: number; y: number; from?: number; shift: number; samples: Sample[]; unfollow: () => void } | null = null
    let timer = 0

    const paint = (transition: string, transform: string, opacity: string) => {
      Object.assign(panel.style, { transition, transform })
      const scrim = layer?.querySelector<HTMLElement>('.sp-sheet-scrim')
      if (scrim) Object.assign(scrim.style, { transition, opacity })
    }
    /** 从已拖下去的 `shift` 滑到底或滑回来，滑到底后关闭。 */
    const settle = (shift: number, close: boolean, speed = 0) => {
      const height = panel.offsetHeight
      const { ms, curve } = glide(close ? height - shift : shift, height, speed)
      paint(`transform ${curve}, opacity ${curve}`, `translateY(${close ? height : 0}px)`, close ? '0' : '1')
      timer = window.setTimeout(() => (close ? latest.current() : paint('', '', '')), ms)
    }
    const drop = () => {
      const last = touch
      last?.unfollow()
      touch = null
      return last
    }
    const abandon = () => {
      const last = drop()
      if (last?.from !== undefined) settle(last.shift, false)
    }

    const onStart = (e: TouchEvent) => {
      // 第二根手指，或上一次触摸没有收到结束事件。
      if (touch) return abandon()
      const { target } = e
      const { identifier: id, clientX: x, clientY: y } = e.changedTouches[0]
      if (e.touches.length > 1 || isZoomed() || !(target instanceof Element) || target.closest(TEXT_FIELD)) return
      if (!panel.querySelector('.sp-sheet-handle')?.getClientRects().length) return
      touch = { id, x, y, shift: 0, samples: [{ at: y, t: e.timeStamp }], unfollow: followRemoved(root, target, onMove, onEnd) }
    }
    const pointOf = (e: TouchEvent) => Array.from(e.changedTouches).find(t => t.identifier === touch?.id)
    const onMove = (e: TouchEvent) => {
      const point = pointOf(e)
      if (!touch || !point) return
      if (touch.from === undefined) {
        const dx = point.clientX - touch.x
        const dy = point.clientY - touch.y
        if (Math.hypot(dx, dy) < (e.type === 'touchend' ? DECIDE_LATE : DECIDE)) return
        // 往上或偏横向，或者列表自己要滚动时，这次触摸交还页面。
        if (dy < Math.abs(dx) || !e.cancelable || scrolled(e.target as Element, root)) {
          drop()
          return
        }
        window.clearTimeout(timer)
        // 从面板此刻的位置接着拖，它正在升起、弹回或滑下时按住也不会跳。CSS 动画会盖过这里写的位置，要先停掉。
        const { transform } = getComputedStyle(panel)
        panel.style.animation = 'none'
        touch.from = grabAt(touch.y, point.clientY) - new DOMMatrix(transform).m42
      }
      if (e.cancelable) e.preventDefault()
      touch.shift = Math.max(0, point.clientY - touch.from)
      touch.samples = addSample(touch.samples, point.clientY, e.timeStamp)
      paint('none', `translateY(${touch.shift}px)`, String(1 - touch.shift / panel.offsetHeight))
    }
    const onEnd = (e: TouchEvent) => {
      if (!touch || !pointOf(e)) return
      if (e.type === 'touchend') onMove(e)
      if (touch?.from === undefined || e.type === 'touchcancel') return abandon()
      const speed = speedOf(touch.samples)
      const { shift } = drop()!
      const close = Math.abs(speed) > FLING ? speed > 0 : shift > panel.offsetHeight / 3
      settle(shift, close, close ? speed : -speed)
    }

    root.addEventListener('touchstart', onStart, { passive: true })
    root.addEventListener('touchmove', onMove, { passive: false })
    root.addEventListener('touchend', onEnd)
    root.addEventListener('touchcancel', onEnd)
    return () => {
      root.removeEventListener('touchstart', onStart)
      root.removeEventListener('touchmove', onMove)
      root.removeEventListener('touchend', onEnd)
      root.removeEventListener('touchcancel', onEnd)
      window.clearTimeout(timer)
      drop()
    }
  }, [open, panelRef])
}
