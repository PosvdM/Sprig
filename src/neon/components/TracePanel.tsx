import { useState } from 'react'
import { ChevronDown, ChevronRight, Wrench } from 'lucide-react'
import { normalizeTrace } from '../tree'

interface TracePanelProps {
  trace?: Record<string, unknown>[]
  isGeminiMode: boolean
}

export function TracePanel({ trace, isGeminiMode }: TracePanelProps) {
  const entries = normalizeTrace(trace)
  const [open, setOpen] = useState(false)
  const [expandedSteps, setExpandedSteps] = useState<Record<number, boolean>>({})

  if (entries.length === 0) return null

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
          {isGeminiMode ? 'Gemini 模式工具明细' : '工具明细'} · {entries.length} 步
        </span>
      </button>

      {open && (
        <div className="sn-trace-list">
          {entries.map((entry) => {
            const hasDetails = Object.keys(entry.details).length > 0
            const stepOpen = Boolean(expandedSteps[entry.index])
            return (
              <div key={entry.index} className="sn-trace-item">
                <button
                  type="button"
                  className="sn-trace-step-head"
                  onClick={() => hasDetails && toggleStep(entry.index)}
                  aria-expanded={hasDetails ? stepOpen : undefined}
                  disabled={!hasDetails}
                >
                  <span className="sn-trace-step-idx">{entry.index + 1}</span>
                  <span className="sn-trace-step-title">{entry.title}</span>
                  {entry.status && <span className="sn-trace-step-status">{entry.status}</span>}
                  {entry.summary && <span className="sn-trace-step-summary">{entry.summary}</span>}
                  {hasDetails && (
                    <span className="sn-trace-step-caret" aria-hidden="true">
                      {stepOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    </span>
                  )}
                </button>
                {hasDetails && stepOpen && (
                  <pre className="sn-trace-step-json">
                    {JSON.stringify(entry.details, null, 2)}
                  </pre>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
