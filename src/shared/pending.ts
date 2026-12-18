import type { Mode } from '../contracts'

export type PendingStage =
  | { phase: 'chat-waiting'; label: string }
  | { phase: 'gemini-read'; label: string; step: 1; total: 3 }
  | { phase: 'gemini-write'; label: string; step: 2; total: 3 }
  | { phase: 'gemini-confirm'; label: string; step: 3; total: 3 }

function traceHasToolCall(trace: Record<string, unknown>[] | undefined, name: string): boolean {
  if (!Array.isArray(trace) || trace.length === 0) return false
  for (const entry of trace) {
    if (!entry || typeof entry !== 'object') continue
    if (entry.role !== 'assistant') continue
    const calls = entry.tool_calls
    if (!Array.isArray(calls)) continue
    for (const call of calls) {
      const fnName = (call as { function?: { name?: unknown } } | null)?.function?.name
      if (fnName === name) return true
    }
  }
  return false
}

/**
 * Resolves a concise pending status description from the current dialogue mode and real trace.
 * Chat mode shows a lightweight waiting stage before first token; Gemini mode tracks
 * read_document → write_document → final confirmation.
 */
export function resolvePendingStage(
  mode: Mode,
  trace?: Record<string, unknown>[],
  hasText?: boolean,
): PendingStage {
  if (mode !== 'gemini') {
    return { phase: 'chat-waiting', label: '正在等待回复' }
  }
  if (hasText || traceHasToolCall(trace, 'write_document')) {
    return { phase: 'gemini-confirm', label: '正在确认完成', step: 3, total: 3 }
  }
  if (traceHasToolCall(trace, 'read_document')) {
    return { phase: 'gemini-write', label: '正在生成正文', step: 2, total: 3 }
  }
  return { phase: 'gemini-read', label: '正在读取文档', step: 1, total: 3 }
}

/** Computes elapsed whole seconds from an engine-recorded `startedAt` timestamp (never negative). */
export function elapsedSeconds(startedAt: number, now = Date.now()): number {
  if (!Number.isFinite(startedAt) || !Number.isFinite(now)) return 0
  return Math.max(0, Math.floor((now - startedAt) / 1000))
}
