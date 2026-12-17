import type { Assistant, Message, Provider, Snapshot, Topic } from '../contracts'

export interface TopicTree {
  byId: Map<string, Message>
  childrenByParent: Map<string | null, Message[]>
  activePath: Message[]
  activeIds: Set<string>
  leafId: string | null
  totalMessages: number
  branchCount: number
}

export interface TreeNodeRow {
  message: Message
  lane: number
  parentLane: number | null
  isActive: boolean
  isActiveLeaf: boolean
  siblingIndex: number
  siblingCount: number
  isLastChild: boolean
  activeLanesBefore: { lane: number; active: boolean }[]
  activeLanesAfter: { lane: number; active: boolean }[]
}

export function getActiveAssistants(state: Snapshot): Assistant[] {
  return state.assistants.filter((item) => !item.deleted)
}

export function getActiveProviders(state: Snapshot): Provider[] {
  return state.providers.filter((item) => !item.deleted)
}

export function getActiveAssistant(state: Snapshot): Assistant | null {
  const list = getActiveAssistants(state)
  if (list.length === 0) return null
  return list.find((item) => item.id === state.assistantId) ?? list[0]
}

export function getTopicsForAssistant(state: Snapshot, assistantId: string | null): Topic[] {
  if (!assistantId) return []
  return state.topics
    .filter((topic) => !topic.deleted && topic.assistantId === assistantId)
    .sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id))
}

export function getActiveTopic(state: Snapshot, assistantId: string | null): Topic | null {
  if (!state.topicId) return null
  const found = state.topics.find((topic) => !topic.deleted && topic.id === state.topicId)
  if (!found) return null
  if (assistantId && found.assistantId !== assistantId) return null
  return found
}

function compareMessages(a: Message, b: Message): number {
  return a.updated - b.updated || a.id.localeCompare(b.id)
}

export function buildTopicTree(
  messages: Message[],
  topicId: string | null,
  leafId: string | null
): TopicTree {
  const byId = new Map<string, Message>()
  const childrenByParent = new Map<string | null, Message[]>()

  if (!topicId) {
    return {
      byId,
      childrenByParent,
      activePath: [],
      activeIds: new Set(),
      leafId: null,
      totalMessages: 0,
      branchCount: 0,
    }
  }

  const scoped = messages.filter((msg) => !msg.deleted && msg.topicId === topicId)
  for (const msg of scoped) {
    byId.set(msg.id, msg)
  }

  for (const msg of scoped) {
    const effectiveParent = msg.parentId !== null && byId.has(msg.parentId) ? msg.parentId : null
    const list = childrenByParent.get(effectiveParent)
    if (list) {
      list.push(msg)
    } else {
      childrenByParent.set(effectiveParent, [msg])
    }
  }

  for (const list of childrenByParent.values()) {
    list.sort(compareMessages)
  }

  // Strictly trace upward from topic.leafId through parentId so unrelated branches never mix in.
  const activePath: Message[] = []
  const visited = new Set<string>()
  let cursor: Message | undefined = leafId ? byId.get(leafId) : undefined
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id)
    activePath.push(cursor)
    cursor = cursor.parentId !== null ? byId.get(cursor.parentId) : undefined
  }
  activePath.reverse()

  const activeIds = new Set(activePath.map((msg) => msg.id))

  let branchCount = 0
  for (const msg of scoped) {
    const kids = childrenByParent.get(msg.id)
    if (!kids || kids.length === 0) {
      branchCount += 1
    }
  }

  return {
    byId,
    childrenByParent,
    activePath,
    activeIds,
    leafId: leafId && byId.has(leafId) ? leafId : null,
    totalMessages: scoped.length,
    branchCount,
  }
}

export function getSiblings(tree: TopicTree, messageId: string): { siblings: Message[]; index: number } {
  const msg = tree.byId.get(messageId)
  if (!msg) return { siblings: [], index: -1 }
  const parentKey = msg.parentId !== null && tree.byId.has(msg.parentId) ? msg.parentId : null
  const siblings = tree.childrenByParent.get(parentKey) ?? [msg]
  const index = siblings.findIndex((item) => item.id === messageId)
  return { siblings, index }
}

const MAX_VISUAL_LANE = 4

export function flattenTreeRows(tree: TopicTree): TreeNodeRow[] {
  const rows: TreeNodeRow[] = []
  const visited = new Set<string>()
  const roots = tree.childrenByParent.get(null) ?? []

  function subtreeContainsActive(msgId: string, seen = new Set<string>()): boolean {
    if (tree.activeIds.has(msgId)) return true
    if (seen.has(msgId)) return false
    seen.add(msgId)
    const kids = tree.childrenByParent.get(msgId) ?? []
    return kids.some((kid) => subtreeContainsActive(kid.id, seen))
  }

  function walk(
    nodes: Message[],
    parentLane: number | null,
    openGuides: Map<number, boolean>
  ) {
    const forks = nodes.length > 1
    const baseLane = parentLane === null ? 0 : forks ? Math.min(parentLane + 1, MAX_VISUAL_LANE) : parentLane

    nodes.forEach((msg, idx) => {
      if (visited.has(msg.id)) return
      visited.add(msg.id)

      const isLast = idx === nodes.length - 1
      const isActive = tree.activeIds.has(msg.id)
      const isActiveLeaf = tree.leafId === msg.id
      const remainingSiblings = nodes.slice(idx + 1)
      const remainingHasActive = remainingSiblings.some((s) => subtreeContainsActive(s.id))

      const guidesBeforeMap = new Map(openGuides)
      if (parentLane !== null && forks) {
        const parentLineActive =
          (guidesBeforeMap.get(parentLane) ?? false) ||
          subtreeContainsActive(msg.id) ||
          remainingHasActive
        guidesBeforeMap.set(parentLane, parentLineActive)
      }
      const guidesBefore = Array.from(guidesBeforeMap.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([lane, active]) => ({ lane, active }))

      const nextGuides = new Map(openGuides)
      if (parentLane !== null && forks && !isLast) {
        nextGuides.set(parentLane, (nextGuides.get(parentLane) ?? false) || remainingHasActive)
      }

      const kids = tree.childrenByParent.get(msg.id) ?? []
      const hasActiveChild = kids.some((kid) => subtreeContainsActive(kid.id))
      const guidesAfterMap = new Map(nextGuides)
      if (kids.length > 0) {
        guidesAfterMap.set(baseLane, (guidesAfterMap.get(baseLane) ?? false) || hasActiveChild)
      }

      const guidesAfter = Array.from(guidesAfterMap.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([lane, active]) => ({ lane, active }))

      rows.push({
        message: msg,
        lane: baseLane,
        parentLane,
        isActive,
        isActiveLeaf,
        siblingIndex: idx,
        siblingCount: nodes.length,
        isLastChild: isLast,
        activeLanesBefore: guidesBefore,
        activeLanesAfter: guidesAfter,
      })

      if (kids.length > 0) {
        walk(kids, baseLane, new Map(nextGuides))
      }
    })
  }

  walk(roots, null, new Map())
  return rows
}

export function formatRelativeTime(timestamp: number, now = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return ''
  const diff = now - timestamp
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  const days = Math.floor(diff / 86_400_000)
  if (days === 1) return '昨天'
  if (days < 7) return `${days} 天前`
  const date = new Date(timestamp)
  const month = date.getMonth() + 1
  const day = date.getDate()
  return `${month}月${day}日`
}

export function summarizeText(text: string, maxLength = 64): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return '（空内容）'
  if (clean.length <= maxLength) return clean
  return `${clean.slice(0, maxLength - 1)}…`
}

export function getAssistantMonogram(name: string): string {
  const clean = name.trim()
  if (!clean) return '枝'
  return Array.from(clean)[0] ?? '枝'
}

export function getSafeHref(rawHref?: string): string | null {
  if (!rawHref) return null
  const trimmed = rawHref.trim()
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null
  if (!/^(https?:\/\/|mailto:)/i.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:') {
      return parsed.href
    }
    return null
  } catch {
    return null
  }
}

const SENSITIVE_KEY_RE =
  /^(authorization|proxy[-_]?authorization|api[-_]?key|x[-_]?api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|token|secret|client[-_]?secret|password|passwd|passphrase|cookie|set[-_]?cookie|credential|credentials|auth|headers|raw[-_]?headers|request[-_]?headers|response[-_]?headers|session[-_]?id|private[-_]?key|signature|bearer)$/i

const SECRET_SUBKEY_RE = /(secret|token|password|passwd|passphrase|cookie|api[-_]?key|auth|credential)/i

function redactString(input: string): string {
  let out = input
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[已隐藏]')
    .replace(/(Basic\s+)[A-Za-z0-9+/=]{6,}/gi, '$1[已隐藏]')
    .replace(/((?:https?|wss?):\/\/)([^/@\s]+@)/gi, '$1[已隐藏]@')
    .replace(/\b(sk-[A-Za-z0-9_-]{10,}|AIza[A-Za-z0-9_-]{14,}|gh[pousr]_[A-Za-z0-9]{14,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, '[已隐藏密钥]')

  if (out.length > 2000) {
    out = `${out.slice(0, 2000)}…（已截断，共 ${input.length} 字符）`
  }
  return out
}

export function sanitizeTraceValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[嵌套层级过深]'
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return redactString(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeTraceValue(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(key) || SECRET_SUBKEY_RE.test(key)) {
        out[key] = '[已隐藏]'
      } else {
        out[key] = sanitizeTraceValue(val, depth + 1)
      }
    }
    return out
  }
  return String(value)
}

export interface SanitizedTraceEntry {
  index: number
  title: string
  status?: string
  summary?: string
  details: Record<string, unknown>
}

export function normalizeTrace(trace: Record<string, unknown>[] | undefined): SanitizedTraceEntry[] {
  if (!Array.isArray(trace) || trace.length === 0) return []
  return trace.map((raw, index) => {
    const safe = (sanitizeTraceValue(raw) ?? {}) as Record<string, unknown>
    const rawName =
      (typeof safe.tool === 'string' && safe.tool) ||
      (typeof safe.name === 'string' && safe.name) ||
      (typeof safe.action === 'string' && safe.action) ||
      (typeof safe.type === 'string' && safe.type) ||
      `步骤 ${index + 1}`

    const status = typeof safe.status === 'string' ? safe.status : undefined
    const summaryCandidate =
      (typeof safe.summary === 'string' && safe.summary) ||
      (typeof safe.message === 'string' && safe.message) ||
      (typeof safe.path === 'string' && safe.path) ||
      (typeof safe.query === 'string' && safe.query) ||
      undefined

    const details: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(safe)) {
      if (k === 'tool' || k === 'name' || k === 'action' || k === 'type' || k === 'status') {
        if (v === rawName || v === status) continue
      }
      details[k] = v
    }

    return {
      index,
      title: rawName,
      status,
      summary: summaryCandidate ? summarizeText(summaryCandidate, 80) : undefined,
      details,
    }
  })
}
