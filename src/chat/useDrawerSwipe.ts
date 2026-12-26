import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { confirmOpen } from '../shared/ConfirmDialog'
import { addSample, DECIDE, DECIDE_LATE, FLING, followRemoved, glide, grabAt, isZoomed, speedOf, TEXT_FIELD, type Sample } from '../shared/gesture'
import { layerOpen } from '../shared/useFloatingPosition'

/** 横向手势允许的最大斜率，约 35°。 */
const MAX_SLOPE = 0.7
/** 从屏幕左缘这个范围内起手，可能是系统的返回手势。多拖 LAG 才露出侧栏，系统接手时不会闪一下。 */
const EDGE = 40
const LAG = 24

/** 已由侧栏接管的拖动。`loose` 表示接管时没能取消触摸，浏览器仍可能滚动页面。 */
type Held = { width: number; origin: number; from: number; shown: number; loose: boolean }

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
 * 尽早判断方向，并取消此后的每次移动。pointer 事件拦不住滚动。页面还在惯性滚动时起手，触摸取消不了，
 * 照样接管，页面真的滚动了再让给它。
 *
 * 不用 `touch-action: pan-y`：Chrome 会把页面没接住的快速横滑仍当成惯性滚动，吃掉紧接着的一次点按。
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
  /** 松手后的动画滑向哪边，以及怎样提前结束。 */
  const settling = useRef<{ to: boolean; stop: () => void } | null>(null)
  useLayoutEffect(() => {
    latest.current = { open, onChange }
    // 动画途中点了遮罩、话题或菜单按钮时，由样式表从当前位置接着走。
    if (settling.current && settling.current.to !== open) settling.current.stop()
  })

  useEffect(() => {
    const root = area.current
    if (!enabled || !root) return
    let touch: { id: number; x: number; y: number; samples: Sample[]; held?: Held; unfollow: () => void } | null = null
    let timer = 0
    let blocked = false

    const paint = (transition: string, transform: string, opacity: string) => {
      const visibility = transform && 'visible'
      if (drawer.current) Object.assign(drawer.current.style, { transition, transform, visibility })
      if (scrim.current) Object.assign(scrim.current.style, { transition, opacity, visibility })
    }
    /** 去掉拖动时写在元素上的样式，交还样式表。 */
    const release = () => {
      window.clearTimeout(timer)
      settling.current = null
      paint('', '', '')
    }
    /** 滑到打开或收起的位置。`speed` 是手指朝这个方向的速度。 */
    const settle = (held: Held, to: boolean, speed = 0) => {
      const { ms, curve } = glide(to ? held.width - held.shown : held.shown, held.width, speed)
      paint(`transform ${curve}, opacity ${curve}`, to ? 'translateX(0)' : 'translateX(-102%)', to ? '1' : '0')
      timer = window.setTimeout(release, ms)
      settling.current = { to, stop: release }
      if (to !== latest.current.open) latest.current.onChange(to)
    }
    /** 不再跟踪这次触摸，返回已接管的拖动。 */
    const drop = () => {
      const held = touch?.held
      touch?.unfollow()
      touch = null
      return held
    }
    const abandon = () => {
      const held = drop()
      if (held) settle(held, latest.current.open)
    }

    // 点菜单以外的地方会在按下时关闭菜单，早于 touchstart，因此抢在它之前判断。这次触摸只用来关闭菜单。
    const onPress = () => { blocked = layerOpen() || confirmOpen() || isZoomed() }
    const onStart = (e: TouchEvent) => {
      // 第二根手指，或上一次触摸没有收到结束事件。
      if (touch) return abandon()
      const { target } = e
      const { identifier: id, clientX: x, clientY: y } = e.changedTouches[0]
      if (blocked || e.touches.length > 1 || !(target instanceof Element) || target.closest(TEXT_FIELD) || scrollsSideways(target, root)) return
      touch = { id, x, y, samples: [{ at: x, t: e.timeStamp }], unfollow: followRemoved(root, target, onMove, onEnd) }
    }
    const pointOf = (e: TouchEvent) => Array.from(e.changedTouches).find(t => t.identifier === touch?.id)
    const onMove = (e: TouchEvent) => {
      const point = pointOf(e)
      if (!touch || !point) return
      if (!touch.held) {
        const dx = point.clientX - touch.x
        const dy = point.clientY - touch.y
        if (Math.hypot(dx, dy) < (e.type === 'touchend' ? DECIDE_LATE : DECIDE)) return
        const box = drawer.current?.getBoundingClientRect()
        const { open } = latest.current
        // 偏纵向、方向不对、正在选字或长按已弹出菜单时，这次触摸交还页面。
        if (!box || Math.abs(dy) > Math.abs(dx) * MAX_SLOPE || dx > 0 === open || getSelection()?.isCollapsed === false || layerOpen()) {
          drop()
          return
        }
        window.clearTimeout(timer)
        settling.current = null
        // 收起键盘，侧栏会盖住输入框。
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
        const origin = Math.min(box.width, Math.max(0, box.right))
        const loose = !e.cancelable
        touch.held = { width: box.width, origin, from: grabAt(touch.x, point.clientX) + (!origin && (loose || touch.x < EDGE) ? LAG : 0), shown: origin, loose }
      }
      if (e.cancelable) e.preventDefault()
      const { held } = touch
      held.shown = Math.min(held.width, Math.max(0, held.origin + point.clientX - held.from))
      touch.samples = addSample(touch.samples, point.clientX, e.timeStamp)
      paint('none', `translateX(${held.shown - held.width}px)`, String(held.shown / held.width))
    }
    const onEnd = (e: TouchEvent) => {
      if (!touch || !pointOf(e)) return
      if (e.type === 'touchend') onMove(e)
      if (!touch?.held || e.type === 'touchcancel') return abandon()
      const speed = speedOf(touch.samples)
      const held = drop()!
      const to = Math.abs(speed) > FLING ? speed > 0 : held.shown > held.width / 2
      settle(held, to, to ? speed : -speed)
    }

    const onScroll = () => { if (touch?.held?.loose) abandon() }

    window.addEventListener('pointerdown', onPress, true)
    root.addEventListener('scroll', onScroll, true)
    root.addEventListener('touchstart', onStart, { passive: true })
    root.addEventListener('touchmove', onMove, { passive: false })
    root.addEventListener('touchend', onEnd)
    root.addEventListener('touchcancel', onEnd)
    return () => {
      window.removeEventListener('pointerdown', onPress, true)
      root.removeEventListener('scroll', onScroll, true)
      root.removeEventListener('touchstart', onStart)
      root.removeEventListener('touchmove', onMove)
      root.removeEventListener('touchend', onEnd)
      root.removeEventListener('touchcancel', onEnd)
      drop()
      release()
    }
  }, [enabled, area, drawer, scrim])
}
