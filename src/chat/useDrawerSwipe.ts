import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'

/** 移动超过这个距离（px）后判断方向。 */
const DECIDE = 6
/** 横向手势允许的最大斜率，约 35°。 */
const MAX_SLOPE = 0.7
/** 从屏幕左缘这个范围内起手，可能是系统的返回手势。多拖 EDGE_LAG 才露出侧栏，系统接手时不会闪一下。 */
const EDGE = 40
const EDGE_LAG = 24
/** 松手前 RECENT 毫秒内的速度（px/ms）超过 FLING 时按方向开合，否则看露出的部分是否过半。 */
const RECENT = 100
const FLING = 0.3

/** 输入框里横向拖动用来移动光标和选字。 */
const TEXT_FIELD = 'input, textarea, select, [contenteditable="true"]'

/** 已由侧栏接管的拖动。 */
type Held = { width: number; origin: number; from: number; shown: number; samples: { x: number; t: number }[] }

/** 代码块、并排卡片等可以横向滚动的地方，横向拖动留给它们自己。 */
function scrollsSideways(target: Element, area: Element) {
  for (let el: Element | null = target; el && el !== area; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true
  }
  return false
}

/**
 * 触屏拖动开合侧栏：收起时在 `area` 内右滑拉出，打开时左滑收回，侧栏和遮罩跟着手指移动。
 *
 * 浏览器在第一次移动后决定是否滚动页面，之后就不能再阻止，因此要在非 passive 的 touchmove 里
 * 尽早判断方向，并取消此后的每次移动。pointer 事件拦不住滚动。
 */
export function useDrawerSwipe({ enabled, open, onChange, area, drawer, scrim }: {
  enabled: boolean
  open: boolean
  onChange: (open: boolean) => void
  area: RefObject<HTMLElement | null>
  drawer: RefObject<HTMLElement | null>
  scrim: RefObject<HTMLElement | null>
}) {
  const latest = useRef({ open, onChange })
  useLayoutEffect(() => { latest.current = { open, onChange } })

  useEffect(() => {
    const root = area.current
    if (!enabled || !root) return
    let touch: { id: number; x: number; y: number; held?: Held } | null = null
    let timer = 0

    const paint = (transition: string, transform: string, opacity: string) => {
      const visibility = transform && 'visible'
      if (drawer.current) Object.assign(drawer.current.style, { transition, transform, visibility })
      if (scrim.current) Object.assign(scrim.current.style, { transition, opacity, visibility })
    }
    /** 去掉拖动时写在元素上的样式，交还样式表。 */
    const release = () => {
      window.clearTimeout(timer)
      paint('', '', '')
    }
    /** 滑到打开或收起的位置。`speed` 是手指朝这个方向的速度。 */
    const settle = (held: Held, to: boolean, speed = 0) => {
      const rest = to ? held.width - held.shown : held.shown
      // 曲线起点的斜率是 4，时长为 4 × 距离 ÷ 速度时，动画从手指的速度接着走。
      const ms = Math.round(Math.max(120, Math.min(120 + 200 * rest / held.width, speed > 0 ? 4 * rest / speed : Infinity)))
      const curve = `${ms}ms cubic-bezier(.2, .8, .4, 1)`
      paint(`transform ${curve}, opacity ${curve}`, to ? 'translateX(0)' : 'translateX(-102%)', to ? '1' : '0')
      timer = window.setTimeout(release, ms)
      if (to !== latest.current.open) latest.current.onChange(to)
    }
    const abandon = () => {
      const held = touch?.held
      touch = null
      if (held) settle(held, latest.current.open)
    }

    const onStart = (e: TouchEvent) => {
      // 第二根手指，或上一次触摸没有收到结束事件。
      if (touch) return abandon()
      const { target } = e
      const { identifier: id, clientX: x, clientY: y } = e.changedTouches[0]
      if (e.touches.length > 1 || !(target instanceof Element) || target.closest(TEXT_FIELD) || scrollsSideways(target, root)) return
      touch = { id, x, y }
    }
    const onMove = (e: TouchEvent) => {
      const point = Array.from(e.changedTouches).find(t => t.identifier === touch?.id)
      if (!touch || !point) return
      if (!touch.held) {
        const dx = point.clientX - touch.x
        const dy = point.clientY - touch.y
        if (Math.hypot(dx, dy) < DECIDE) return
        const box = drawer.current?.getBoundingClientRect()
        const { open } = latest.current
        // 偏纵向、方向不对、浏览器已开始滚动或正在选字时，这次触摸交还页面。
        if (!box || Math.abs(dy) > Math.abs(dx) * MAX_SLOPE || dx > 0 === open || !e.cancelable || getSelection()?.isCollapsed === false) {
          touch = null
          return
        }
        window.clearTimeout(timer)
        // 收起键盘，侧栏会盖住输入框。
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
        const origin = Math.min(box.width, Math.max(0, box.right))
        touch.held = { width: box.width, origin, from: point.clientX + (!open && touch.x < EDGE ? EDGE_LAG : 0), shown: origin, samples: [] }
      }
      e.preventDefault()
      const { held } = touch
      held.shown = Math.min(held.width, Math.max(0, held.origin + point.clientX - held.from))
      held.samples = [...held.samples.filter(s => e.timeStamp - s.t <= RECENT), { x: point.clientX, t: e.timeStamp }]
      paint('none', `translateX(${held.shown - held.width}px)`, String(held.shown / held.width))
    }
    const onEnd = (e: TouchEvent) => {
      if (!touch || !Array.from(e.changedTouches).some(t => t.identifier === touch?.id)) return
      const { held } = touch
      if (!held || e.type === 'touchcancel') return abandon()
      touch = null
      const recent = held.samples.filter(s => e.timeStamp - s.t <= RECENT)
      const first = recent[0]
      const last = recent[recent.length - 1]
      const speed = last && last.t > first.t ? (last.x - first.x) / (last.t - first.t) : 0
      const to = Math.abs(speed) > FLING ? speed > 0 : held.shown > held.width / 2
      settle(held, to, to ? speed : -speed)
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
      release()
    }
  }, [enabled, area, drawer, scrim])
}
