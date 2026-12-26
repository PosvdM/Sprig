/** 触屏拖动共用的判断，用于侧栏（src/chat/useDrawerSwipe.ts）和底部面板（useSheetDrag.ts）。 */

/** 移动超过这个距离（px）后判断方向。 */
export const DECIDE = 6
/**
 * 画面卡顿时，最后几次移动可能没有送到，松手的位置以 touchend 为准。到松手才发现有移动时，要超过这个距离（px）
 * 才算拖动，再近就是一次点按，手指略有移动也不拦下它的点击。
 */
export const DECIDE_LATE = 24
/** 松手时的速度（px/ms）超过它就按方向开合，否则看拖了多远。 */
export const FLING = 0.3

const SLACK = 24
/**
 * 接管拖动时从哪里算起。这时手指通常已移动十几像素，从手指的位置算起，元素不会跳一下。画面卡顿时
 * 浏览器把几次移动并成一次，第一次移动可能已经很远，超出 SLACK 的部分照样算数。
 */
export const grabAt = (start: number, now: number) => start + Math.max(-SLACK, Math.min(SLACK, now - start))

/** 手指在某一时刻的位置。 */
export type Sample = { at: number; t: number }
/** 按最近这段时间（毫秒）计算速度。 */
const RECENT = 100
/** 记下位置。这段时间内没有别的位置时留下最近的一个，丢了几次移动也能算出速度，停住再松手则没有速度。 */
export function addSample(samples: Sample[], at: number, t: number): Sample[] {
  const kept = samples.filter(s => t - s.t <= RECENT)
  return [...(kept.length ? kept : samples.slice(-1)), { at, t }]
}
export function speedOf(samples: Sample[]) {
  const first = samples[0]
  const last = samples[samples.length - 1]
  return last.t > first.t ? (last.at - first.at) / (last.t - first.t) : 0
}

/**
 * 松手后滑完剩下 `rest` 的动画，`full` 是全程。曲线起点的斜率是 4，时长为 4 × 距离 ÷ 速度时，动画从手指朝这个
 * 方向的速度 `speed` 接着走。
 */
export function glide(rest: number, full: number, speed: number) {
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const ms = still ? 0 : Math.round(Math.max(120, Math.min(120 + 200 * rest / full, speed > 0 ? 4 * rest / speed : Infinity)))
  return { ms, curve: `${ms}ms cubic-bezier(.2, .8, .4, 1)` }
}

/** 输入框里的拖动用来移动光标和选字。 */
export const TEXT_FIELD = 'input, textarea, select, [contenteditable="true"]'

/** 页面已用双指放大，这时一根手指用来移动画面。 */
export const isZoomed = () => Math.abs((window.visualViewport?.scale ?? 1) - 1) > 0.01

/**
 * 手指下的元素可能在拖动途中被换掉。之后的触摸事件仍发给它，但不再冒泡到 `root`，改为在它身上接着听。
 * 返回停止监听的函数。
 */
export function followRemoved(root: Element, target: Element, onMove: (e: TouchEvent) => void, onEnd: (e: TouchEvent) => void) {
  const stop = new AbortController()
  const listen = (type: 'touchmove' | 'touchend' | 'touchcancel', run: (e: TouchEvent) => void) =>
    target.addEventListener(type, e => { if (!root.contains(target)) run(e as TouchEvent) }, { passive: false, signal: stop.signal })
  listen('touchmove', onMove)
  listen('touchend', onEnd)
  listen('touchcancel', onEnd)
  return () => stop.abort()
}
