import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { confirmOpen } from '../shared/ConfirmDialog'
import { layerOpen } from '../shared/useFloatingPosition'

/** 移动超过这个距离（px）后判断方向。 */
const DECIDE = 6
/** 横向手势允许的最大斜率，约 35°。 */
const MAX_SLOPE = 0.7
/** 从屏幕左缘这个范围内起手，可能是系统的返回手势。多拖 LAG 才露出侧栏，系统接手时不会闪一下。 */
const EDGE = 40
const LAG = 24
/** 松手前 RECENT 毫秒内的速度（px/ms）超过 FLING 时按方向开合，否则看露出的部分是否过半。 */
const RECENT = 100
const FLING = 0.3

/** 输入框里横向拖动用来移动光标和选字。 */
const TEXT_FIELD = 'input, textarea, select, [contenteditable="true"]'

/** 页面已用双指放大，这时一根手指用来移动画面。 */
export const isZoomed = () => Math.abs((window.visualViewport?.scale ?? 1) - 1) > 0.01

/** 已由侧栏接管的拖动。`loose` 表示接管时没能取消触摸，浏览器仍可能滚动页面。 */
type Held = { width: number; origin: number; from: number; shown: number; loose: boolean; samples: { x: number; t: number }[] }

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
    let touch: { id: number; x: number; y: number; held?: Held; stray: AbortController } | null = null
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
      const rest = to ? held.width - held.shown : held.shown
      // 曲线起点的斜率是 4，时长为 4 × 距离 ÷ 速度时，动画从手指的速度接着走。
      const ms = Math.round(Math.max(120, Math.min(120 + 200 * rest / held.width, speed > 0 ? 4 * rest / speed : Infinity)))
      const curve = `${ms}ms cubic-bezier(.2, .8, .4, 1)`
      paint(`transform ${curve}, opacity ${curve}`, to ? 'translateX(0)' : 'translateX(-102%)', to ? '1' : '0')
      timer = window.setTimeout(release, ms)
      settling.current = { to, stop: release }
      if (to !== latest.current.open) latest.current.onChange(to)
    }
    /** 不再跟踪这次触摸，返回已接管的拖动。 */
    const drop = () => {
      const held = touch?.held
      touch?.stray.abort()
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
      touch = { id, x, y, stray: new AbortController() }
      // 手指下的元素可能在拖动途中被换掉。之后的触摸事件仍发给它，但不再冒泡到 root。
      const { signal } = touch.stray
      const onStray = (event: Event) => { if (!root.contains(target)) (event.type === 'touchmove' ? onMove : onEnd)(event as TouchEvent) }
      for (const type of ['touchmove', 'touchend', 'touchcancel']) target.addEventListener(type, onStray, { passive: false, signal })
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
        touch.held = { width: box.width, origin, from: point.clientX + (!origin && (loose || touch.x < EDGE) ? LAG : 0), shown: origin, loose, samples: [] }
      }
      if (e.cancelable) e.preventDefault()
      const { held } = touch
      held.shown = Math.min(held.width, Math.max(0, held.origin + point.clientX - held.from))
      held.samples = [...held.samples.filter(s => e.timeStamp - s.t <= RECENT), { x: point.clientX, t: e.timeStamp }]
      paint('none', `translateX(${held.shown - held.width}px)`, String(held.shown / held.width))
    }
    const onEnd = (e: TouchEvent) => {
      if (!touch || !Array.from(e.changedTouches).some(t => t.identifier === touch?.id)) return
      if (!touch.held || e.type === 'touchcancel') return abandon()
      const held = drop()!
      const recent = held.samples.filter(s => e.timeStamp - s.t <= RECENT)
      const first = recent[0]
      const last = recent[recent.length - 1]
      const speed = last && last.t > first.t ? (last.x - first.x) / (last.t - first.t) : 0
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
