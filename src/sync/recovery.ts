// Merge core shared by sync (`mergeLibraries`) and the engine (`mergeLibrary`).
// Rows are merged by id with one deterministic winner rule. A recovery pass then keeps
// content that a deletion on another device never saw, as labeled rows the user can find:
// - a live message under a deleted topic is moved into a recovery topic;
// - a topic with new messages under an assistant deleted on the other side is moved to a
//   recovery copy of that assistant;
// - an edit of a provider, assistant or preset that a deletion never saw becomes a conflict copy.
// Copies get new ids derived from the original id, so no API key (stored per provider id) and
// no topic or assistant reference follows them automatically.
import type { Assistant, Library, Message, Row, Topic } from '../contracts'
import { canonicalJson } from './schema'

export const TABLES = ['providers', 'assistants', 'presets', 'topics', 'messages'] as const
export type Table = (typeof TABLES)[number]
type RowMap = Map<string, Row>
export type RowMaps = Record<Table, RowMap>

/** Appended to an id to form the id of its recovery row; repeated when that row is also deleted. */
export const RECOVERY_SUFFIX = '~r'
export const RECOVERED_LABEL = '（已恢复）'
export const CONFLICT_LABEL = '（冲突）'

const CONFIG_TABLES = ['providers', 'assistants', 'presets'] as const
const MAX_CHAIN = 16
const META_KEYS = new Set(['id', 'updated', 'deleted', 'base'])

function isMessageRow(row: Row): row is Message {
  return 'status' in row && 'topicId' in row
}

/**
 * Picks the surviving version of one row: the newer `updated`; on a tie a tombstone, then a
 * settled message over a pending one, then the larger canonical JSON. The order does not depend
 * on argument order, so both merge entry points and both devices choose the same version.
 */
export function pickRowWinner<T extends Row>(a: T, b: T): T {
  if (a.updated !== b.updated) return a.updated > b.updated ? a : b
  const aDeleted = a.deleted === true
  const bDeleted = b.deleted === true
  if (aDeleted !== bDeleted) return aDeleted ? a : b
  if (isMessageRow(a) && isMessageRow(b)) {
    const aPending = a.status === 'pending'
    const bPending = b.status === 'pending'
    if (aPending !== bPending) return aPending ? b : a
  }
  return canonicalJson(a) >= canonicalJson(b) ? a : b
}

/** The row's own fields, without id, timestamps and deletion state. */
function contentKey(row: Row): string {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row)) if (!META_KEYS.has(key)) out[key] = value
  return canonicalJson(out)
}

function baseOf(row: Row): number | undefined {
  const base = row.base
  return typeof base === 'number' && Number.isFinite(base) && base >= 0 && base <= row.updated ? base : undefined
}

/**
 * Whether the deletion `tomb` already accounts for the live version `live`: the content is the
 * same, or the tombstone's `base` shows the deleting device saw this version or a newer one.
 * A tombstone without `base` (written by older versions) cannot tell, so a different content
 * counts as unseen and is kept as a copy.
 */
export function deletionCovers(live: Row, tomb: Row): boolean {
  if (contentKey(live) === contentKey(tomb)) return true
  const base = baseOf(tomb)
  return base !== undefined && live.updated <= base
}

function strip<T extends Row>(row: T): T {
  const out = { ...row }
  delete out.deleted
  delete out.base
  return out
}

function label(text: string, mark: string): string {
  return text.endsWith(mark) ? text : text + mark
}

function byTimeThenId(a: Row, b: Row): number {
  return a.updated - b.updated || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

function sortedIds(map: RowMap): string[] {
  return [...map.keys()].sort()
}

function toMaps(lib: Library): RowMaps {
  const out = {} as RowMaps
  for (const table of TABLES) {
    const map: RowMap = new Map()
    for (const row of lib[table] as Row[]) {
      const have = map.get(row.id)
      map.set(row.id, have ? pickRowWinner(have, row) : row)
    }
    out[table] = map
  }
  return out
}

/**
 * Places a labeled copy of a provider, assistant or preset under the derived id. An existing live
 * copy is kept (`needLive`) or merged with the new version. A deleted copy stays deleted when it
 * covers this version; otherwise, or when a live row is needed, the next id in the chain is used.
 * Returns the id of the live copy, or null when none is needed.
 */
function placeCopy(map: RowMap, source: Row & { name: string }, mark: string, needLive: boolean): string | null {
  let id = source.id + RECOVERY_SUFFIX
  for (let i = 0; i < MAX_CHAIN; i++, id += RECOVERY_SUFFIX) {
    const copy = { ...strip(source), id, name: label(source.name, mark) } as Row
    const have = map.get(id)
    if (!have) {
      map.set(id, copy)
      return id
    }
    if (!have.deleted) {
      if (!needLive) map.set(id, pickRowWinner(have, copy))
      return id
    }
    if (pickRowWinner(have, copy) === copy) {
      map.set(id, copy)
      return id
    }
    if (!needLive && deletionCovers(copy, have)) return null
  }
  return null
}

/** Provider, assistant and preset edits that lost to a deletion which never saw them. */
function recoverConfigEdits(out: RowMaps, sides: RowMaps[]) {
  for (const table of CONFIG_TABLES) {
    const map = out[table]
    for (const id of sortedIds(map)) {
      const winner = map.get(id)!
      if (!winner.deleted) continue
      let source: Row | undefined
      for (const side of sides) {
        const version = side[table].get(id)
        if (version && !version.deleted && !deletionCovers(version, winner)) source = source ? pickRowWinner(source, version) : version
      }
      if (source) placeCopy(map, source as Row & { name: string }, CONFLICT_LABEL, false)
    }
  }
}

/**
 * Moves live messages of deleted topics into recovery topics. Deleting a topic writes a tombstone
 * for every message the deleting device has, so a live message there is one it never saw.
 * A moved message keeps its parent only when the parent is live in the same recovery topic;
 * deleted ancestors are not linked back. Returns the ids of topics that received messages.
 */
function recoverOrphanMessages(out: RowMaps): Set<string> {
  const topics = out.topics as Map<string, Topic>
  const messages = out.messages as Map<string, Message>
  const orphans: Message[] = []
  for (const m of messages.values()) {
    if (m.deleted || m.status === 'pending') continue
    if (topics.get(m.topicId)?.deleted) orphans.push(m)
  }
  const touched = new Set<string>()
  if (!orphans.length) return touched
  orphans.sort(byTimeThenId)

  const destCache = new Map<string, string>()
  const destOf = (topicId: string) => {
    let dest = destCache.get(topicId)
    if (dest) return dest
    dest = topicId + RECOVERY_SUFFIX
    for (let i = 1; i < MAX_CHAIN && topics.get(dest)?.deleted; i++) dest += RECOVERY_SUFFIX
    destCache.set(topicId, dest)
    return dest
  }
  const movedTo = new Map<string, string>()
  for (const m of orphans) movedTo.set(m.id, destOf(m.topicId))

  const created = new Map<string, { source: Topic; rows: Message[] }>()
  for (const m of orphans) {
    const to = movedTo.get(m.id)!
    const parent = m.parentId ? messages.get(m.parentId) : undefined
    const keepParent = !!parent && !parent.deleted && (movedTo.get(parent.id) ?? parent.topicId) === to
    const row: Message = { ...strip(m), topicId: to, parentId: keepParent ? m.parentId : null, updated: m.updated + 1 }
    messages.set(m.id, row)
    touched.add(to)
    if (!topics.has(to)) {
      const entry = created.get(to) ?? { source: topics.get(m.topicId)!, rows: [] }
      entry.rows.push(row)
      created.set(to, entry)
    }
  }
  for (const to of [...created.keys()].sort()) {
    const { source, rows } = created.get(to)!
    const leaf = [...rows].sort(byTimeThenId)[rows.length - 1]
    topics.set(to, { id: to, updated: leaf.updated, assistantId: source.assistantId, title: label(source.title, RECOVERED_LABEL), leafId: leaf.id })
  }
  return touched
}

/**
 * Moves topics with messages the assistant's deleting device never saw to a recovery copy of the
 * assistant. Deleting an assistant keeps its topics as hidden rows, so only messages missing from
 * (or older on) the side that holds the tombstone, while the other side still has the assistant,
 * count as new. Topics that received recovered messages always count.
 */
function recoverAssistantTopics(out: RowMaps, sides: RowMaps[], recoveredTopics: Set<string>) {
  const assistants = out.assistants as Map<string, Assistant>
  const topics = out.topics as Map<string, Topic>
  const byTopic = new Map<string, Message[]>()
  for (const m of (out.messages as Map<string, Message>).values()) {
    if (m.deleted || m.status === 'pending') continue
    const list = byTopic.get(m.topicId) ?? []
    list.push(m)
    byTopic.set(m.topicId, list)
  }
  const topicsOf = new Map<string, Topic[]>()
  for (const t of topics.values()) {
    if (t.deleted || !assistants.get(t.assistantId)?.deleted) continue
    const list = topicsOf.get(t.assistantId) ?? []
    list.push(t)
    topicsOf.set(t.assistantId, list)
  }

  for (const assistantId of [...topicsOf.keys()].sort()) {
    const candidates = topicsOf.get(assistantId)!
    const needy = new Set(candidates.filter((t) => recoveredTopics.has(t.id)).map((t) => t.id))
    let source: Assistant | undefined
    sides.forEach((live, index) => {
      const other = sides[1 - index]
      const mine = live.assistants.get(assistantId)
      const theirs = other.assistants.get(assistantId)
      if (!mine || mine.deleted || !theirs?.deleted) return
      source = mine as Assistant
      for (const t of candidates) {
        const unseen = (byTopic.get(t.id) ?? []).some((m) => {
          const ours = live.messages.get(m.id)
          if (!ours || ours.deleted || (ours as Message).status === 'pending') return false
          const known = other.messages.get(m.id)
          return !known || known.updated < ours.updated
        })
        if (unseen) needy.add(t.id)
      }
    })
    if (!needy.size) continue
    const to = placeCopy(assistants, source ?? assistants.get(assistantId)!, RECOVERED_LABEL, true)
    if (!to) continue
    for (const id of [...needy].sort()) {
      const t = topics.get(id)!
      topics.set(id, { ...t, assistantId: to, updated: t.updated + 1 })
    }
  }
}

/** Merges two libraries row by row and runs the recovery pass. Inputs are not mutated. */
export function mergeRowMaps(a: Library, b: Library): RowMaps {
  const sides = [toMaps(a), toMaps(b)]
  const out = {} as RowMaps
  for (const table of TABLES) {
    const map: RowMap = new Map()
    for (const side of sides) {
      for (const [id, row] of side[table]) {
        const have = map.get(id)
        map.set(id, have ? pickRowWinner(have, row) : row)
      }
    }
    out[table] = map
  }
  recoverConfigEdits(out, sides)
  recoverAssistantTopics(out, sides, recoverOrphanMessages(out))
  return out
}

/** Rows of every table sorted by id. */
export function sortedLibrary(maps: RowMaps): Library {
  const out = {} as Record<Table, Row[]>
  for (const table of TABLES) out[table] = sortedIds(maps[table]).map((id) => maps[table].get(id)!)
  return out as unknown as Library
}

/** Rows in the order they appear in `order` (earlier libraries first), then new rows sorted by id. */
export function orderedLibrary(maps: RowMaps, order: Library[]): Library {
  const out = {} as Record<Table, Row[]>
  for (const table of TABLES) {
    const ids = new Set<string>()
    for (const lib of order) for (const row of lib[table] as Row[]) if (maps[table].has(row.id)) ids.add(row.id)
    for (const id of sortedIds(maps[table])) ids.add(id)
    out[table] = [...ids].map((id) => maps[table].get(id)!)
  }
  return out as unknown as Library
}
