import { useSyncExternalStore } from 'react'

const listeners = new Set<() => void>()
let timer = 0
const tick = () => listeners.forEach(fn => fn())

function subscribe(fn: () => void) {
  if (!listeners.size) {
    timer = window.setInterval(tick, 20_000)
    // 窗口在后台时计时会变慢，回到前台后立即更新。
    document.addEventListener('visibilitychange', tick)
  }
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
    if (listeners.size) return
    window.clearInterval(timer)
    document.removeEventListener('visibilitychange', tick)
  }
}

const minute = () => Math.floor(Date.now() / 60_000) * 60_000
const today = () => new Date().setHours(0, 0, 0, 0)

/** 当前这一分钟的开始时刻，每分钟更新一次。 */
export const useMinute = () => useSyncExternalStore(subscribe, minute, minute)

/** 今天零点，过了零点后更新。 */
export const useToday = () => useSyncExternalStore(subscribe, today, today)
