import { memo, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Wrench } from 'lucide-react'
import { hasTraceIssue, normalizeTrace, traceSignature } from '../tree'

interface TracePanelProps {
  trace?: Record<string, unknown>[]
  traceSig?: string
  isGeminiMode: boolean
  hasError?: boolean
}

export const TracePanel = memo(function TracePanel({
  trace,
  traceSig,
  isGeminiMode,
  hasError,
}: TracePanelProps) {
  const [open, setOpen] = useState(false)
  const [expandedSteps, setExpandedSteps] = useState<Record<number, boolean>>({})

  const count = Array.isArray(trace) ? trace.length : 0
  const sig = traceSig ?? traceSignature(trace)

  const hasIssue = useMemo(
    () => (count > 0 ? Boolean(hasError) || hasTraceIssue(trace) : false),
    [count, hasError, sig, trace]
  )

  const entries = useMemo(
    () => (open && count > 0 ? normalizeTrace(trace) : []),
    [open, count, sig, trace]
  )

  if (count === 0) return null

  function toggleStep(index: number) {
    setExpandedSteps((prev) => ({ ...prev, [index]: !prev[index] }))
  }

  return (
    <div className={`sn-trace${open ? ' is-open' : ''}`}>
      <button
        type="button"
        className="sn-trace-toggle"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        {open ? (
          <ChevronDown size={14} strokeWidth={1.8} />
        ) : (
          <ChevronRight size={14} strokeWidth={1.8} />
        )}
        <Wrench size={13} strokeWidth={1.7} />
        <span>
          {isGeminiMode ? '涩涩模式工具明细' : '工具明细'} · {count} 项
        </span>
        {hasIssue && <span className="sn-trace-flag is-error">有异常</span>}
      </button>

      {open && (
        <div className="sn-trace-list">
          {entries.map((entry) => {
            const hasDetails = Object.keys(entry.details).length > 0
            const expandable = Boolean(entry.body || hasDetails)
            const stepOpen = Boolean(expandedSteps[entry.index])
            return (
              <div key={entry.index} className={`sn-trace-item is-${entry.tone}`}>
                <button
                  type="button"
                  className="sn-trace-step-head"
                  onClick={() => expandable && toggleStep(entry.index)}
                  aria-expanded={expandable ? stepOpen : undefined}
                  disabled={!expandable}
                >
                  <span className="sn-trace-step-idx">{entry.index + 1}</span>
                  <span className="sn-trace-step-title">{entry.title}</span>
                  {entry.status && (
                    <span className={`sn-trace-step-status is-${entry.tone}`}>{entry.status}</span>
                  )}
                  {entry.summary && <span className="sn-trace-step-summary">{entry.summary}</span>}
                  {expandable && (
                    <span className="sn-trace-step-caret" aria-hidden="true">
                      {stepOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    </span>
                  )}
                </button>
                {expandable && stepOpen && (
                  <div className="sn-trace-step-content">
                    {entry.body && (
                      <div className="sn-trace-step-body-wrap">
                        {entry.bodyLabel && (
                          <div className="sn-trace-step-body-label">{entry.bodyLabel}</div>
                        )}
                        <div className="sn-trace-step-body">{entry.body}</div>
                      </div>
                    )}
                    {hasDetails && (
                      <pre className="sn-trace-step-json">
                        {JSON.stringify(entry.details, null, 2)}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
})
