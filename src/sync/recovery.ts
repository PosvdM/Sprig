// Merge core shared by sync (`mergeLibraries`) and the engine (`mergeLibrary`).
// Rows are merged by id with one deterministic winner rule. A recovery pass then keeps
// content that a deletion on another device never saw, as labeled rows the user can find:
// - a live message under a deleted topic is moved into a recovery topic, and a later message
//   written under a moved message follows it there;
// - a topic with new messages under an assistant deleted on the other side is moved to a
//   recovery copy of that assistant;
// - an edit of a provider, assistant or preset that a deletion never saw becomes a conflict copy.
// Copies get new ids derived from the original id, so no API key (stored per provider id) and
// no topic or assistant reference follows them automatically.
import type { Assistant, Library, Message, Preset, Row, Topic } from '../contracts'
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

function isTopicRow(row: Row): row is Topic {
  return 'leafId' in row && 'assistantId' in row
}

function isPresetRow(row: Row): row is Preset {
  return 'template' in row && 'instruction' in row
}

/**
 * 旧版同步时会忽略这些字段，同时保留原来的 updated。
 */
export function legacyDroppedFields(row: Row): readonly string[] {
  if (isMessageRow(row)) return ['providerId', 'sentAt', 'finishedAt', 'cacheUsage', 'reasoningEffort', 'images']
  if (isTopicRow(row)) return ['modelOverride', 'branchChoices', 'reasoningOverrides', 'systemOverride']
  if ('models' in row) return ['reasoningLevels']
  if ('presetId' in row) return ['reasoningEffort']
  if (isPresetRow(row)) return ['documentPrefix']
  return []
}

function withoutLegacyFields(row: Row): Row {
  const fields = legacyDroppedFields(row)
  if (!fields.length) return row
  const out = { ...row } as Record<string, unknown>
  for (const field of fields) delete out[field]
  return out as Row
}

function legacyFieldCount(row: Row): number {
  const record = row as unknown as Record<string, unknown>
  return legacyDroppedFields(row).filter((field) => record[field] !== undefined).length
}

/**
 * Picks the surviving version of one row: the newer `updated`; on a tie a tombstone, then a
 * settled message over a pending one, then the larger canonical JSON without the fields in
 * `legacyDroppedFields`, then the version that has more of those fields, then the larger full
 * canonical JSON. A version an older device synced is equal to the original up to those fields,
 * so the original keeps them; clearing them locally always writes a newer `updated`. Each step
 * compares a key of each row on its own, so the order is total: it does not depend on argument
 * order and is transitive, and both merge entry points and all devices choose the same version.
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
  const aCore = canonicalJson(withoutLegacyFields(a))
  const bCore = canonicalJson(withoutLegacyFields(b))
  if (aCore !== bCore) return aCore > bCore ? a : b
  const aCount = legacyFieldCount(a)
  const bCount = legacyFieldCount(b)
  if (aCount !== bCount) return aCount > bCount ? a : b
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

/** Whether `id` is `topicId` followed by one or more recovery suffixes. */
function isRecoveryOf(id: string, topicId: string): boolean {
  const extra = id.length - topicId.length
  if (extra <= 0 || extra > MAX_CHAIN * RECOVERY_SUFFIX.length || !id.startsWith(topicId)) return false
  for (let i = topicId.length; i < id.length; i += RECOVERY_SUFFIX.length) if (!id.startsWith(RECOVERY_SUFFIX, i)) return false
  return true
}

function newest<T extends Row>(rows: T[]): T | undefined {
  let best: T | undefined
  for (const row of rows) if (!best || byTimeThenId(best, row) < 0) best = row
  return best
}

/**
 * Moves messages so that a conversation a deletion interrupted stays in one topic.
 *
 * - A live message of a deleted topic moves into the topic's recovery topic. Deleting a topic
 *   writes a tombstone for every message the deleting device has, so a live message there is one
 *   it never saw.
 * - A live message whose parent was moved to a recovery topic of the message's own topic follows
 *   the parent there. This happens when a device keeps writing in a topic whose earlier, unseen
 *   turns an earlier merge already moved, and its writes make the topic newer than the deletion.
 *
 * A message keeps a parent in another topic only when that topic is a recovery topic of the
 * message's topic and an input had the parent in the message's topic, so an id that merely looks
 * like a recovery id does not join unrelated conversations. Deleted ancestors are not linked back.
 * A topic that receives messages below its selected message selects the one the source topic had
 * selected, else the newest of them; a selection on another branch is kept. A topic the second
 * rule empties stays deleted when an input deleted it; one left with other messages selects the
 * newest of those when its selected message moved away.
 * Moved rows get `updated + 1`, once per merge that moves them, so the moved version wins later
 * merges. Returns the ids of topics that received messages.
 */
function recoverMessages(out: RowMaps, sides: RowMaps[]): Set<string> {
  const topics = out.topics as Map<string, Topic>
  const messages = out.messages as Map<string, Message>
  const usable = (m: Message | undefined): m is Message => !!m && !m.deleted && m.status !== 'pending'
  const orphans: Message[] = []
  const strays: string[] = []
  for (const m of messages.values()) {
    if (!usable(m)) continue
    if (topics.get(m.topicId)?.deleted) orphans.push(m)
    else if (m.parentId && messages.get(m.parentId)?.topicId !== m.topicId) strays.push(m.id)
  }
  const touched = new Set<string>()
  if (!orphans.length && !strays.length) return touched
  orphans.sort(byTimeThenId)

  // Versions before this merge moved them, and the topics they passed through in this merge.
  const original = new Map<string, Message>()
  const passed = new Map<string, Set<string>>()
  const into = new Map<string, Set<string>>()
  const wasIn = (id: string, topicId: string) =>
    !!passed.get(id)?.has(topicId) || sides.some((side) => (side.messages.get(id) as Message | undefined)?.topicId === topicId)
  const move = (m: Message, to: string, parentId: string | null) => {
    const first = original.get(m.id) ?? m
    original.set(m.id, first)
    const seen = passed.get(m.id) ?? new Set<string>()
    seen.add(m.topicId)
    passed.set(m.id, seen)
    into.get(m.topicId)?.delete(m.id)
    messages.set(m.id, { ...strip(first), topicId: to, parentId, updated: first.updated + 1 })
    const set = into.get(to) ?? new Set<string>()
    set.add(m.id)
    into.set(to, set)
    touched.add(to)
  }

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

  const created = new Map<string, Topic>()
  for (const m of orphans) {
    const to = movedTo.get(m.id)!
    const parent = m.parentId ? messages.get(m.parentId) : undefined
    const keepParent = !!parent && !parent.deleted && (movedTo.get(parent.id) ?? parent.topicId) === to && wasIn(parent.id, m.topicId)
    if (!topics.has(to) && !created.has(to)) created.set(to, topics.get(m.topicId)!)
    move(m, to, keepParent ? m.parentId : null)
  }

  // Live children by parent, for following moved parents and for finding moved descendants.
  const children = new Map<string, string[]>()
  for (const m of messages.values()) {
    if (!usable(m) || !m.parentId) continue
    const list = children.get(m.parentId) ?? []
    list.push(m.id)
    children.set(m.parentId, list)
  }
  const liveTopic = (id: string) => created.has(id) || (topics.has(id) && !topics.get(id)!.deleted)
  const followedFrom = new Set<string>()
  const queue = strays.sort()
  for (let i = 0; i < queue.length; i++) {
    const m = messages.get(queue[i])!
    const parent = m.parentId ? messages.get(m.parentId) : undefined
    if (!usable(m) || !parent || parent.deleted || parent.topicId === m.topicId) continue
    if (!isRecoveryOf(parent.topicId, m.topicId) || !liveTopic(parent.topicId) || !wasIn(parent.id, m.topicId)) continue
    followedFrom.add((original.get(m.id) ?? m).topicId)
    move(m, parent.topicId, parent.id)
    for (const child of children.get(m.id) ?? []) queue.push(child)
  }

  const inTopic = (id: string | null, topicId: string) => {
    const m = id ? messages.get(id) : undefined
    return !!m && !m.deleted && m.topicId === topicId
  }
  /** The newest of `rows` without a child among them, falling back to the newest row. */
  const newestLeaf = (rows: Message[]) => {
    const ids = new Set(rows.map((r) => r.id))
    return newest(rows.filter((r) => !(children.get(r.id) ?? []).some((c) => ids.has(c)))) ?? newest(rows)
  }

  for (const to of [...into.keys()].sort()) {
    const ids = into.get(to)!
    if (!ids.size) continue
    const source = created.get(to)
    if (source) {
      const leaf = newest([...ids].map((id) => messages.get(id)!))!
      // 优先沿用离线续写端的提示词。删除端看到的版本可能更早。
      const live = sides.map(side => side.topics.get(source.id) as Topic | undefined).find(t => t && !t.deleted)
      const prompt = (live ?? source).systemOverride
      topics.set(to, {
        id: to, updated: leaf.updated, assistantId: source.assistantId, title: label(source.title, RECOVERED_LABEL), leafId: leaf.id,
        ...(prompt && { systemOverride: { ...prompt } }),
      })
      continue
    }
    const t = topics.get(to)!
    let found: Message[] = []
    if (inTopic(t.leafId, to)) {
      // Only messages below the selected one are shown by selecting them; other branches stay.
      const stack = [t.leafId!]
      const seen = new Set(stack)
      while (stack.length) {
        for (const child of children.get(stack.pop()!) ?? []) {
          if (seen.has(child) || !inTopic(child, to)) continue
          seen.add(child)
          stack.push(child)
          if (ids.has(child)) found.push(messages.get(child)!)
        }
      }
    } else found = [...ids].map((id) => messages.get(id)!)
    if (!found.length) continue
    // Prefer the message the source topic had selected, so the writer's chosen branch stays chosen.
    const chosen = found.filter((m) => topics.get(original.get(m.id)!.topicId)?.leafId === m.id)
    const leaf = newest(chosen) ?? newestLeaf(found)!
    topics.set(to, { ...t, leafId: leaf.id, updated: Math.max(t.updated + 1, leaf.updated) })
  }

  // Topics whose messages all followed their parents: stay deleted when an input deleted them.
  if (!followedFrom.size) return touched
  const remaining = new Map<string, Message[]>()
  for (const m of messages.values()) {
    if (m.deleted || !followedFrom.has(m.topicId)) continue
    const list = remaining.get(m.topicId) ?? []
    list.push(m)
    remaining.set(m.topicId, list)
  }
  for (const from of [...followedFrom].sort()) {
    const t = topics.get(from)
    if (!t || t.deleted) continue
    const left = remaining.get(from) ?? []
    if (!left.length) {
      if (sides.some((side) => side.topics.get(from)?.deleted)) topics.set(from, { ...t, deleted: true, base: t.updated })
    } else if (t.leafId && !inTopic(t.leafId, from)) {
      const leaf = newestLeaf(left.filter(usable))
      topics.set(from, { ...t, leafId: leaf?.id ?? null, updated: t.updated + 1 })
    }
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
  recoverAssistantTopics(out, sides, recoverMessages(out, sides))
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
