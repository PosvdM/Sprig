import { memo, useEffect, useState } from 'react'
import { Square } from 'lucide-react'
import type { Mode } from '../contracts'
import { elapsedSeconds, resolvePendingStage } from './pending'
import './shared.css'

/**
 * Isolated leaf counter so whole-second updates never re-render the surrounding chat thread
 * and never trigger per-second screen-reader announcements.
 */
const ElapsedSeconds = memo(function ElapsedSeconds({ startedAt }: { startedAt: number }) {
  const [seconds, setSeconds] = useState(() => elapsedSeconds(startedAt))

  useEffect(() => {
    let timer: number | null = null
    let alive = true

    const scheduleNext = () => {
      if (!alive) return
      const now = Date.now()
      const current = elapsedSeconds(startedAt, now)
      setSeconds(current)
      const remainder = now >= startedAt ? (now - startedAt) % 1000 : 0
      const delay = Math.max(50, 1000 - remainder)
      timer = window.setTimeout(scheduleNext, delay)
    }

    const resync = () => {
      if (timer !== null) {
        window.clearTimeout(timer)
        timer = null
      }
      scheduleNext()
    }

    scheduleNext()
    document.addEventListener('visibilitychange', resync)
    window.addEventListener('focus', resync)

    return () => {
      alive = false
      if (timer !== null) window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', resync)
      window.removeEventListener('focus', resync)
    }
  }, [startedAt])

  return (
    <span className="sp-pending-elapsed" aria-hidden="true">
      {' · '}
      {seconds} 秒
    </span>
  )
})

export interface PendingStateProps {
  ui: 'opus' | 'neon'
  theme: 'light' | 'dark'
  mode: Mode
  trace?: Record<string, unknown>[]
  hasText?: boolean
  /** Engine-recorded `Snapshot.generation.startedAt` when matched by message ID. */
  startedAt?: number
  /** Compact inline style when text has already appeared (e.g. Gemini final confirmation). */
  inline?: boolean
  /** Optional cancel handler for stopping directly from the waiting indicator. */
  onCancel?: () => void
  className?: string
}

export const PendingState = memo(function PendingState({
  ui,
  theme,
  mode,
  trace,
  hasText = false,
  startedAt,
  inline = false,
  onCancel,
  className,
}: PendingStateProps) {
  const stage = resolvePendingStage(mode, trace, hasText)
  const hasTimer = startedAt !== undefined

  return (
    <div
      className={`sp-pending${inline ? ' is-inline' : ''}${className ? ` ${className}` : ''}`}
      data-sp-ui={ui}
      data-sp-theme={theme}
      data-pending-phase={stage.phase}
    >
      <span className="sp-pending-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>

      <span className="sp-pending-text">
        <span className="sp-pending-label" role="status" aria-live="polite" aria-atomic="true">
          {stage.label}
          {!hasTimer ? '…' : ''}
        </span>
        {hasTimer && <ElapsedSeconds startedAt={startedAt} />}
      </span>

      {'step' in stage && (
        <span className="sp-pending-step" aria-hidden="true">
          {stage.step}/{stage.total}
        </span>
      )}

      {onCancel && (
        <button
          type="button"
          className="sp-pending-stop"
          onClick={onCancel}
          aria-label="停止本次等待"
        >
          <Square size={10} fill="currentColor" strokeWidth={0} aria-hidden="true" />
          <span>停止</span>
        </button>
      )}
    </div>
  )
})
