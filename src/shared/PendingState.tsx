import { memo, useEffect, useMemo, useState } from 'react'
import { Square } from 'lucide-react'
import type { GenerationStage } from '../contracts'
import { durationText } from './MessageActions'
import { countChars, elapsedSeconds, pendingLabel } from './pending'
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
      {'\u00a0· '}
      <span>共 {durationText(seconds)}</span>
    </span>
  )
})

export interface PendingStateProps {
  /** Engine-recorded `Snapshot.generation.startedAt` when matched by message ID. */
  startedAt?: number
  /** `Snapshot.generation.stage` of the same generation. */
  stage?: GenerationStage
  /** The text the reply already has; its length is shown in the `more` stage. */
  text?: string
  /** Optional cancel handler for stopping directly from the waiting indicator. */
  onCancel?: () => void
  className?: string
}

export const PendingState = memo(function PendingState({
  startedAt,
  stage,
  text = '',
  onCancel,
  className,
}: PendingStateProps) {
  const hasTimer = startedAt !== undefined
  // The text does not change during this stage, so a long reply is counted once.
  const received = useMemo(() => (stage === 'more' ? countChars(text) : 0), [stage, text])
  const label = pendingLabel(stage, received)

  return (
    <div
      className={`sp-pending${className ? ` ${className}` : ''}`}
      data-stage={stage}
    >
      <span className="sp-pending-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>

      <span className="sp-pending-text">
        <span className="sp-pending-label" role="status" aria-live="polite" aria-atomic="true">
          {/* The key replays the entrance animation; the live region around it stays. */}
          <span key={stage ?? 'waiting'} className="sp-pending-step">{label}{hasTimer ? '' : '…'}</span>
        </span>
        {hasTimer && <ElapsedSeconds startedAt={startedAt} />}
      </span>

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
