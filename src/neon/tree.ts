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

function redactString(input: string, maxLength = 2000): string {
  let out = input
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[已隐藏]')
    .replace(/(Basic\s+)[A-Za-z0-9+/=]{6,}/gi, '$1[已隐藏]')
    .replace(/((?:https?|wss?):\/\/)([^/@\s]+@)/gi, '$1[已隐藏]@')
    .replace(
      /\b(sk-[A-Za-z0-9_-]{10,}|AIza[A-Za-z0-9_-]{14,}|gh[pousr]_[A-Za-z0-9]{14,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
      '[已隐藏密钥]'
    )
    .replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'<>|]+/gi, '[已隐藏本机路径]')
    .replace(/\/(?:Users|home)\/[^/\s"'<>|]+/g, '[已隐藏本机路径]')

  if (out.length > maxLength) {
    out = `${out.slice(0, maxLength)}…（已截断，共 ${input.length} 字符）`
  }
  return out
}

export function sanitizeText(input: string, maxLength = 2000): string {
  return redactString(input, maxLength)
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

export type TraceTone = 'normal' | 'ok' | 'warn' | 'error'

export interface SanitizedTraceEntry {
  index: number
  title: string
  status?: string
  tone: TraceTone
  summary?: string
  bodyLabel?: string
  body?: string
  details: Record<string, unknown>
}

interface RawToolCall {
  id?: string
  type?: string
  function?: { name?: string; arguments?: string }
}

const TRACE_BODY_LIMIT = 50_000

function tryParseJson(raw: unknown): { ok: true; value: unknown } | { ok: false } {
  if (typeof raw !== 'string') return { ok: false }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false }
  try {
    return { ok: true, value: JSON.parse(trimmed) }
  } catch {
    return { ok: false }
  }
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null
}

function getToolCalls(entry: Record<string, unknown>): RawToolCall[] {
  return Array.isArray(entry.tool_calls)
    ? (entry.tool_calls.filter((c) => c && typeof c === 'object') as RawToolCall[])
    : []
}

function formatToolTitle(name: string): string {
  if (name === 'read_document') return '读取文档 · read_document'
  if (name === 'write_document') return '写入正文 · write_document'
  return name ? `工具调用 · ${name}` : '工具调用'
}

export function normalizeTrace(trace: Record<string, unknown>[] | undefined): SanitizedTraceEntry[] {
  if (!Array.isArray(trace) || trace.length === 0) return []
  const callNames = new Map<string, string>()
  let sawWrite = false
  let sawWriteResult = false

  return trace.map((raw, index): SanitizedTraceEntry => {
    const entry = asRecord(raw) ?? {}
    const role = entry.role

    if (role === 'user') {
      const content = typeof entry.content === 'string' ? entry.content : ''
      const body = content ? redactString(content, TRACE_BODY_LIMIT) : undefined
      return {
        index,
        title: '轮次指令',
        tone: 'normal',
        summary: content ? summarizeText(redactString(content, 200), 80) : undefined,
        bodyLabel: body ? '本轮指令' : undefined,
        body,
        details: {},
      }
    }

    if (role === 'assistant') {
      const calls = getToolCalls(entry)
      const content = typeof entry.content === 'string' ? entry.content : ''
      const cleanContent = content.trim() ? redactString(content, TRACE_BODY_LIMIT) : ''

      if (calls.length > 0) {
        const extraRound = sawWriteResult
        for (const call of calls) {
          if (typeof call.id === 'string' && call.id && typeof call.function?.name === 'string') {
            callNames.set(call.id, call.function.name)
          }
        }

        if (calls.length === 1) {
          const call = calls[0]
          const name = typeof call.function?.name === 'string' ? call.function.name : ''
          const rawArgs = typeof call.function?.arguments === 'string' ? call.function.arguments : ''
          const parsedArgs = tryParseJson(rawArgs)
          const argsObj = parsedArgs.ok ? asRecord(parsedArgs.value) : null

          if (name === 'read_document') {
            const details: Record<string, unknown> = { tool: 'read_document' }
            if (call.id) details.callId = call.id
            if (parsedArgs.ok) details.arguments = sanitizeTraceValue(parsedArgs.value)
            else if (rawArgs) details.rawArguments = redactString(rawArgs)
            if (cleanContent) details.content = redactString(content)
            return {
              index,
              title: '读取文档 · read_document',
              status: extraRound ? '超出轮次' : '调用',
              tone: extraRound ? 'error' : 'normal',
              summary: cleanContent ? summarizeText(cleanContent, 80) : '读取本轮创作要求',
              bodyLabel: cleanContent ? '附带说明' : undefined,
              body: cleanContent || undefined,
              details,
            }
          }

          if (name === 'write_document') {
            sawWrite = true
            const rawText = argsObj && typeof argsObj.text === 'string' ? argsObj.text : undefined
            const hasText = typeof rawText === 'string' && rawText.trim().length > 0
            if (hasText) {
              const safeBody = redactString(rawText, TRACE_BODY_LIMIT)
              const restArgs: Record<string, unknown> = {}
              for (const [k, v] of Object.entries(argsObj!)) {
                if (k !== 'text') restArgs[k] = sanitizeTraceValue(v)
              }
              const details: Record<string, unknown> = { tool: 'write_document', characters: rawText.length }
              if (call.id) details.callId = call.id
              if (Object.keys(restArgs).length > 0) details.extraArguments = restArgs
              if (cleanContent) details.content = redactString(content)
              return {
                index,
                title: '写入正文 · write_document',
                status: extraRound ? '超出轮次' : '写入',
                tone: extraRound ? 'error' : 'normal',
                summary: `${rawText.length} 字 · ${summarizeText(safeBody, 64)}`,
                bodyLabel: '写入的正文',
                body: safeBody,
                details,
              }
            }
            const details: Record<string, unknown> = { tool: 'write_document' }
            if (call.id) details.callId = call.id
            if (parsedArgs.ok) details.arguments = sanitizeTraceValue(parsedArgs.value)
            else if (rawArgs) details.rawArguments = redactString(rawArgs)
            if (cleanContent) details.content = redactString(content)
            return {
              index,
              title: '写入正文 · write_document',
              status: parsedArgs.ok ? '正文为空' : '参数不完整',
              tone: 'error',
              summary: parsedArgs.ok ? 'text 参数缺失或为空' : '工具参数不是完整 JSON',
              bodyLabel: !parsedArgs.ok && rawArgs ? '原始参数' : undefined,
              body: !parsedArgs.ok && rawArgs ? redactString(rawArgs, TRACE_BODY_LIMIT) : undefined,
              details,
            }
          }

          const details: Record<string, unknown> = { tool: name || 'unknown' }
          if (call.id) details.callId = call.id
          if (parsedArgs.ok) details.arguments = sanitizeTraceValue(parsedArgs.value)
          else if (rawArgs) details.rawArguments = redactString(rawArgs)
          if (cleanContent) details.content = redactString(content)
          return {
            index,
            title: formatToolTitle(name),
            status: extraRound ? '超出轮次' : '调用',
            tone: extraRound ? 'error' : 'warn',
            summary: rawArgs ? summarizeText(redactString(rawArgs, 200), 80) : undefined,
            details,
          }
        }

        let extractedBody: string | undefined
        const callList = calls.map((call) => {
          const name = typeof call.function?.name === 'string' ? call.function.name : '未知'
          const rawArgs = typeof call.function?.arguments === 'string' ? call.function.arguments : ''
          const parsed = tryParseJson(rawArgs)
          const obj = parsed.ok ? asRecord(parsed.value) : null
          if (name === 'write_document' && obj && typeof obj.text === 'string' && obj.text.trim()) {
            sawWrite = true
            extractedBody = redactString(obj.text, TRACE_BODY_LIMIT)
          }
          return {
            ...(call.id ? { callId: call.id } : {}),
            tool: name,
            ...(parsed.ok
              ? { arguments: sanitizeTraceValue(parsed.value) }
              : rawArgs
                ? { rawArguments: redactString(rawArgs) }
                : {}),
          }
        })
        const names = calls.map((c) => c.function?.name || '未知')
        return {
          index,
          title: `工具调用 · ${names.join(' + ')}`,
          status: extraRound ? '超出轮次' : '多工具调用',
          tone: 'error',
          summary: `一次调用了 ${calls.length} 个工具`,
          bodyLabel: extractedBody ? '写入的正文' : undefined,
          body: extractedBody,
          details: { toolCalls: callList, ...(cleanContent ? { content: redactString(content) } : {}) },
        }
      }

      if (sawWrite) {
        return {
          index,
          title: '最终回复',
          status: cleanContent ? '已回复' : '空回复',
          tone: cleanContent ? 'ok' : 'error',
          summary: cleanContent ? summarizeText(cleanContent, 80) : '未返回文本',
          bodyLabel: cleanContent ? '最终回复内容' : undefined,
          body: cleanContent || undefined,
          details: {},
        }
      }
      return {
        index,
        title: '最终回复',
        status: cleanContent ? '未调工具' : '空回复',
        tone: 'error',
        summary: cleanContent ? summarizeText(cleanContent, 80) : '未调用工具且无输出',
        bodyLabel: cleanContent ? '模型直接回复' : undefined,
        body: cleanContent || undefined,
        details: {},
      }
    }

    if (role === 'tool') {
      const callId = typeof entry.tool_call_id === 'string' ? entry.tool_call_id : undefined
      const matched = callId ? callNames.get(callId) : undefined
      const rawContent = typeof entry.content === 'string' ? entry.content : ''
      const parsed = tryParseJson(rawContent)
      const obj = parsed.ok ? asRecord(parsed.value) : null
      const safeParsed = parsed.ok ? sanitizeTraceValue(parsed.value) : undefined

      const isRead = matched === 'read_document' || (!matched && obj !== null && typeof obj.request === 'string')
      if (isRead) {
        const req = obj && typeof obj.request === 'string' ? obj.request : undefined
        const safeReq = req ? redactString(req, TRACE_BODY_LIMIT) : undefined
        const details: Record<string, unknown> = {}
        if (callId) details.callId = callId
        if (obj) {
          for (const [k, v] of Object.entries(obj)) {
            if (k !== 'request') details[k] = sanitizeTraceValue(v)
          }
        } else if (rawContent) {
          details.content = redactString(rawContent)
        }
        return {
          index,
          title: '工具结果 · 读取文档',
          status: '已返回',
          tone: 'ok',
          summary: safeReq
            ? summarizeText(safeReq, 80)
            : rawContent
              ? summarizeText(redactString(rawContent, 200), 80)
              : undefined,
          bodyLabel: safeReq ? '读取到的创作要求' : rawContent ? '返回内容' : undefined,
          body: safeReq ?? (rawContent ? redactString(rawContent, TRACE_BODY_LIMIT) : undefined),
          details,
        }
      }

      const isWrite = matched === 'write_document' || (!matched && obj !== null && typeof obj.saved === 'boolean')
      if (isWrite) {
        sawWriteResult = true
        const saved = obj && typeof obj.saved === 'boolean' ? obj.saved : undefined
        const chars = obj && typeof obj.characters === 'number' ? obj.characters : undefined
        const details: Record<string, unknown> = {}
        if (callId) details.callId = callId
        if (safeParsed !== undefined) details.result = safeParsed
        else if (rawContent) details.content = redactString(rawContent)
        return {
          index,
          title: '工具结果 · 写入正文',
          status: saved === true ? '已保存' : saved === false ? '保存失败' : '已返回',
          tone: saved === true ? 'ok' : saved === false ? 'error' : 'normal',
          summary:
            saved === true
              ? chars !== undefined
                ? `已保存正文（${chars} 字）`
                : '已保存正文'
              : saved === false
                ? '正文未能保存到本地'
                : rawContent
                  ? summarizeText(redactString(rawContent, 200), 80)
                  : undefined,
          details,
        }
      }

      const failed = Boolean(obj && (obj.saved === false || obj.error))
      const details: Record<string, unknown> = {}
      if (callId) details.callId = callId
      if (safeParsed !== undefined) details.result = safeParsed
      else if (rawContent) details.content = redactString(rawContent)
      return {
        index,
        title: matched ? `工具结果 · ${matched}` : '工具结果',
        status: failed ? '失败' : '已返回',
        tone: failed ? 'error' : 'normal',
        summary: rawContent ? summarizeText(redactString(rawContent, 200), 80) : undefined,
        details,
      }
    }

    // Legacy trace format fallback.
    const safe = (sanitizeTraceValue(raw) ?? {}) as Record<string, unknown>
    const rawName =
      (typeof safe.tool === 'string' && safe.tool) ||
      (typeof safe.name === 'string' && safe.name) ||
      (typeof safe.action === 'string' && safe.action) ||
      (typeof safe.type === 'string' && safe.type) ||
      (typeof safe.kind === 'string' && safe.kind) ||
      `步骤 ${index + 1}`

    const status = typeof safe.status === 'string' ? safe.status : undefined
    const tone: TraceTone =
      status && /err|fail|abort/i.test(status)
        ? 'error'
        : status && /ok|done|saved|success/i.test(status)
          ? 'ok'
          : 'normal'
    const summaryCandidate =
      (typeof safe.summary === 'string' && safe.summary) ||
      (typeof safe.message === 'string' && safe.message) ||
      (typeof safe.path === 'string' && safe.path) ||
      (typeof safe.query === 'string' && safe.query) ||
      undefined

    const rawText = typeof entry.text === 'string' && entry.text.trim() ? redactString(entry.text, TRACE_BODY_LIMIT) : undefined

    const details: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(safe)) {
      if (k === 'tool' || k === 'name' || k === 'action' || k === 'type' || k === 'kind' || k === 'status') {
        if (v === rawName || v === status) continue
      }
      details[k] = v
    }

    return {
      index,
      title: rawName,
      status,
      tone,
      summary: summaryCandidate ? summarizeText(summaryCandidate, 80) : undefined,
      bodyLabel: rawText ? '正文' : undefined,
      body: rawText,
      details,
    }
  })
}
