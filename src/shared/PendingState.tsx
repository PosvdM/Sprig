import { memo, useEffect, useState } from 'react'
import { Square } from 'lucide-react'
import type { GenerationStage } from '../contracts'
import { elapsedSeconds } from './pending'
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

const stageLabels: Record<GenerationStage, string> = { thinking: '正在思考', reconnecting: '连接中断，正在重试', more: '正在等待后面的内容' }

export interface PendingStateProps {
  /** Engine-recorded `Snapshot.generation.startedAt` when matched by message ID. */
  startedAt?: number
  /** `Snapshot.generation.stage` of the same generation. */
  stage?: GenerationStage
  /** Optional cancel handler for stopping directly from the waiting indicator. */
  onCancel?: () => void
  className?: string
}

export const PendingState = memo(function PendingState({
  startedAt,
  stage,
  onCancel,
  className,
}: PendingStateProps) {
  const hasTimer = startedAt !== undefined

  return (
    <div
      className={`sp-pending${className ? ` ${className}` : ''}`}
    >
      <span className="sp-pending-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>

      <span className="sp-pending-text">
        <span className="sp-pending-label" role="status" aria-live="polite" aria-atomic="true">
          {stage ? stageLabels[stage] : '正在等待回复'}
          {!hasTimer ? '…' : ''}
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
