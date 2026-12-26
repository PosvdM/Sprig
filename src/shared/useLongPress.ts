import { useCallback, useEffect, useRef } from 'react'
import type { PointerEvent as ReactPointerEvent, TouchEvent as ReactTouchEvent } from 'react'

const LONG_PRESS_MS = 480
const MOVE_TOLERANCE_PX = 10

/**
 * Mobile touch/pen long-press handler that opens a context menu without
 * triggering the element's normal click handler upon finger release.
 */
export function useLongPress<T>(onLongPress: (item: T, point: { x: number; y: number }) => void) {
  const timerRef = useRef<number | null>(null)
  const startRef = useRef<{ x: number; y: number } | null>(null)
  const suppressedIdRef = useRef<string | null>(null)
  const suppressClearTimerRef = useRef<number | null>(null)

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    startRef.current = null
  }, [])

  useEffect(() => {
    return () => {
      clearTimer()
      if (suppressClearTimerRef.current !== null) {
        window.clearTimeout(suppressClearTimerRef.current)
      }
    }
  }, [clearTimer])

  const start = useCallback(
    (id: string, item: T, x: number, y: number) => {
      clearTimer()
      startRef.current = { x, y }
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        startRef.current = null
        suppressedIdRef.current = id
        if (suppressClearTimerRef.current !== null) {
          window.clearTimeout(suppressClearTimerRef.current)
        }
        suppressClearTimerRef.current = window.setTimeout(() => {
          suppressedIdRef.current = null
        }, 800)
        onLongPress(item, { x, y })
      }, LONG_PRESS_MS)
    },
    [clearTimer, onLongPress],
  )

  const checkMove = useCallback(
    (x: number, y: number) => {
      const origin = startRef.current
      if (!origin) return
      if (Math.hypot(x - origin.x, y - origin.y) > MOVE_TOLERANCE_PX) {
        clearTimer()
      }
    },
    [clearTimer],
  )

  const consumeSuppressedClick = useCallback((id: string): boolean => {
    if (suppressedIdRef.current === id) {
      suppressedIdRef.current = null
      return true
    }
    return false
  }, [])

  const bind = useCallback(
    (id: string, item: T) => ({
      onPointerDown: (e: ReactPointerEvent) => {
        if (e.pointerType === 'mouse') return
        start(id, item, e.clientX, e.clientY)
      },
      onPointerMove: (e: ReactPointerEvent) => {
        if (e.pointerType === 'mouse') return
        checkMove(e.clientX, e.clientY)
      },
      onPointerUp: () => clearTimer(),
      onPointerCancel: () => clearTimer(),
      onTouchStart: (e: ReactTouchEvent) => {
        if (timerRef.current !== null || e.touches.length !== 1) return
        const t = e.touches[0]
        start(id, item, t.clientX, t.clientY)
      },
      onTouchMove: (e: ReactTouchEvent) => {
        // Prevented when another gesture, such as dragging the sidebar, has taken over the touch.
        if (e.touches.length !== 1 || e.defaultPrevented) {
          clearTimer()
          return
        }
        const t = e.touches[0]
        checkMove(t.clientX, t.clientY)
      },
      onTouchEnd: () => clearTimer(),
      onTouchCancel: () => clearTimer(),
    }),
    [start, checkMove, clearTimer],
  )

  return { bind, consumeSuppressedClick, cancel: clearTimer }
}
