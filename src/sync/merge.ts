import type { Library, Message, Row } from '../contracts'
import { canonicalJson, sanitizeLibraryLenient } from './schema'

function isMessageRow(row: Row): row is Message {
  return 'status' in row && 'topicId' in row
}

function pickRowWinner<T extends Row>(a: T, b: T): T {
  if (a.updated !== b.updated) {
    return a.updated > b.updated ? a : b
  }

  const aDeleted = a.deleted === true
  const bDeleted = b.deleted === true
  if (aDeleted !== bDeleted) {
    return aDeleted ? a : b
  }

  if (isMessageRow(a) && isMessageRow(b)) {
    const aPending = a.status === 'pending'
    const bPending = b.status === 'pending'
    if (aPending !== bPending) {
      return aPending ? b : a
    }
  }

  return canonicalJson(a) >= canonicalJson(b) ? a : b
}

function mergeRows<T extends Row>(left: T[], right: T[]): T[] {
  const byId = new Map<string, T>()

  const ingest = (rows: T[]) => {
    for (const row of rows) {
      const existing = byId.get(row.id)
      if (!existing) {
        byId.set(row.id, row)
      } else {
        byId.set(row.id, pickRowWinner(existing, row))
      }
    }
  }

  ingest(left)
  ingest(right)

  return Array.from(byId.values()).sort((x, y) =>
    x.id < y.id ? -1 : x.id > y.id ? 1 : 0,
  )
}

/**
 * Deterministically merge two Library snapshots while preserving distinct IDs
 * (such as concurrent message branches), newer tombstones, and only validated fields.
 */
export function mergeLibraries(a: Library, b: Library): Library {
  const cleanA = sanitizeLibraryLenient(a)
  const cleanB = sanitizeLibraryLenient(b)

  return {
    providers: mergeRows(cleanA.providers, cleanB.providers),
    assistants: mergeRows(cleanA.assistants, cleanB.assistants),
    presets: mergeRows(cleanA.presets, cleanB.presets),
    topics: mergeRows(cleanA.topics, cleanB.topics),
    messages: mergeRows(cleanA.messages, cleanB.messages),
  }
}
