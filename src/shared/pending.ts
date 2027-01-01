import type { GenerationStage } from '../contracts'

/** Characters in `text` without white space; a character outside the BMP counts once. */
export function countChars(text: string): number {
  let count = 0
  for (const ch of text) if (ch.trim()) count++
  return count
}

/** What a generating reply is waiting for. `received`: the characters it already has. */
export function pendingLabel(stage: GenerationStage | undefined, received: number): string {
  switch (stage) {
    case 'thinking': return '模型正在思考'
    case 'reconnecting': return '连接中断，正在重试'
    case 'read': return '已读取要求，等待正文'
    case 'more': return `已收到 ${received} 字，等待后续回复`
    default: return '等待模型响应'
  }
}

/** Computes elapsed whole seconds from an engine-recorded `startedAt` timestamp (never negative). */
export function elapsedSeconds(startedAt: number, now = Date.now()): number {
  if (!Number.isFinite(startedAt) || !Number.isFinite(now)) return 0
  return Math.max(0, Math.floor((now - startedAt) / 1000))
}
