import type { Library } from '../contracts'
import { canonicalizeBuiltins } from '../engine/library'
import { mergeRowMaps, sortedLibrary } from './recovery'
import { sanitizeLibraryLenient } from './schema'

/**
 * Deterministically merge two Library snapshots while preserving distinct IDs
 * (such as concurrent message branches), newer tombstones, and only validated fields.
 * Content a deletion never saw is kept as labeled recovery rows (see ./recovery.ts).
 * The result does not depend on argument order and merging it again changes nothing.
 */
export function mergeLibraries(a: Library, b: Library): Library {
  const cleanA = canonicalizeBuiltins(sanitizeLibraryLenient(a))
  const cleanB = canonicalizeBuiltins(sanitizeLibraryLenient(b))
  return sortedLibrary(mergeRowMaps(cleanA, cleanB))
}
