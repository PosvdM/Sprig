/** Computes elapsed whole seconds from an engine-recorded `startedAt` timestamp (never negative). */
export function elapsedSeconds(startedAt: number, now = Date.now()): number {
  if (!Number.isFinite(startedAt) || !Number.isFinite(now)) return 0
  return Math.max(0, Math.floor((now - startedAt) / 1000))
}
