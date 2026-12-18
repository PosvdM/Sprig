import type { Message, Snapshot, Topic } from '../contracts'

export type TreeNode = { message: Message; children: TreeNode[] }
export type Conversation = {
  topic: Topic | undefined
  path: Message[]
  onPath: Set<string>
  siblings: (m: Message) => Message[]
  roots: TreeNode[]
  count: number
}

const byTime = (a: Message, b: Message) => a.updated - b.updated || a.id.localeCompare(b.id)

/** 只取当前话题的未删除消息，从 topic.leafId 沿 parentId 回溯得到显示路径。 */
export function conversation(state: Snapshot): Conversation {
  const topic = state.topics.find(t => t.id === state.topicId && !t.deleted)
  const messages = topic ? state.messages.filter(m => !m.deleted && m.topicId === topic.id) : []
  const byId = new Map(messages.map(m => [m.id, m]))
  const kids = new Map<string | null, Message[]>()
  for (const m of messages) {
    const parent = m.parentId && byId.has(m.parentId) ? m.parentId : null
    const list = kids.get(parent) ?? []
    list.push(m)
    kids.set(parent, list)
  }
  for (const list of kids.values()) list.sort(byTime)
  const path: Message[] = []
  const seen = new Set<string>()
  let id = topic?.leafId ?? null
  while (id && byId.has(id) && !seen.has(id)) {
    seen.add(id)
    const m = byId.get(id)!
    path.push(m)
    id = m.parentId
  }
  path.reverse()
  // 逐层链接而不递归，几百轮的长对话也不会被截断；成环的数据从根部不可达，自然不会出现在树里。
  const nodes = new Map(messages.map(m => [m.id, { message: m, children: [] as TreeNode[] }]))
  for (const [parent, list] of kids) if (parent !== null) nodes.get(parent)!.children = list.map(m => nodes.get(m.id)!)
  return {
    topic,
    path,
    onPath: seen,
    siblings: m => kids.get(m.parentId && byId.has(m.parentId) ? m.parentId : null) ?? [m],
    roots: (kids.get(null) ?? []).map(m => nodes.get(m.id)!),
    count: messages.length,
  }
}

/** 分支树中的一行：一条消息，或折叠起来的一段单线消息。 */
export type BranchRow =
  | { kind: 'node'; message: Message; onPath: boolean; leaf: boolean; forks: number }
  | { kind: 'gap'; key: string; ids: string[]; onPath: boolean }

/** 从分叉点长出的一条分支：开头消息、其后不分叉的一段，以及末端的下一层分叉。 */
export type Branch = {
  id: string
  index: number
  total: number
  onPath: boolean
  rows: BranchRow[]
  fork: Branch[]
}

/** 单线超过这个长度时折叠中间部分，只留两头，让分叉点保持在视野里。 */
export const RUN_LIMIT = 6
const KEEP_HEAD = 2
const KEEP_TAIL = 2

/**
 * 把消息树整理成按分叉嵌套的分支。分支只在有多个子消息处产生，单线不嵌套，
 * 因此长对话不会因为层数增加而向右偏移；连线由嵌套结构决定，不会接错父节点。
 * expanded 里是已展开的折叠段的 key（取折叠段第一条消息的 id）。
 */
export function layout(conv: Conversation, expanded: ReadonlySet<string> = new Set()): Branch[] {
  const leafId = conv.topic?.leafId ?? null
  const children = new Map<string, TreeNode[]>()
  const seen = new Set<string>()
  const branch = (nodes: TreeNode[], depth: number): Branch[] =>
    depth > 200 ? [] : nodes.filter(n => !seen.has(n.message.id)).map((head, index, list) => {
      const run: TreeNode[] = []
      let cur: TreeNode | undefined = head
      while (cur && !seen.has(cur.message.id)) {
        seen.add(cur.message.id)
        run.push(cur)
        children.set(cur.message.id, cur.children)
        cur = cur.children.length === 1 ? cur.children[0] : undefined
      }
      const tail = run[run.length - 1]
      const node = (n: TreeNode): BranchRow => ({
        kind: 'node',
        message: n.message,
        onPath: conv.onPath.has(n.message.id),
        leaf: n.message.id === leafId,
        forks: n.children.length > 1 ? n.children.length : 0,
      })
      let rows: BranchRow[] = run.map(node)
      const hidden = run.slice(KEEP_HEAD, run.length - KEEP_TAIL)
      if (run.length > RUN_LIMIT && !expanded.has(hidden[0].message.id) && !hidden.some(n => n.message.id === leafId)) {
        rows = [
          ...run.slice(0, KEEP_HEAD).map(node),
          { kind: 'gap', key: hidden[0].message.id, ids: hidden.map(n => n.message.id), onPath: conv.onPath.has(hidden[0].message.id) },
          ...run.slice(run.length - KEEP_TAIL).map(node),
        ]
      }
      return {
        id: head.message.id,
        index,
        total: list.length,
        onPath: conv.onPath.has(head.message.id),
        rows,
        fork: tail.children.length > 1 ? branch(tail.children, depth + 1) : [],
      }
    })
  return branch(conv.roots, 0)
}

/** 分支数，即没有后续消息的末端数。 */
export function leafCount(conv: Conversation): number {
  let n = 0
  const stack = [...conv.roots]
  const seen = new Set<string>()
  while (stack.length) {
    const x = stack.pop()!
    if (seen.has(x.message.id)) continue
    seen.add(x.message.id)
    if (x.children.length) stack.push(...x.children)
    else n++
  }
  return n
}

const SENSITIVE = /key|token|secret|auth|password|passwd|passphrase|cookie|session|credential|signature|header|bearer/i

/** 隐藏字符串中可能出现的密钥、鉴权头、带凭据地址和本机用户目录，并限制显示长度。 */
export function redactText(input: string, maxLength = 4000): string {
  const cleaned = input
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1••••')
    .replace(/(Basic\s+)[A-Za-z0-9+/=]{6,}/gi, '$1••••')
    .replace(/((?:https?|wss?):\/\/)([^/@\s]+@)/gi, '$1••••@')
    .replace(/\b(sk-[A-Za-z0-9_-]{10,}|AIza[A-Za-z0-9_-]{14,}|gh[pousr]_[A-Za-z0-9]{14,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g, '••••')
    .replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'<>|]+/gi, '[本机目录]')
    .replace(/\/(?:Users|home)\/[^/\s"'<>|]+/g, '[本机目录]')
  if (cleaned.length <= maxLength) return cleaned
  return `${cleaned.slice(0, maxLength)} …（已截断，共 ${input.length} 字）`
}

/** 递归隐藏工具明细中的密钥、请求头等传输信息，并截断过长字符串。 */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '…'
  if (typeof value === 'string') return redactText(value)
  if (Array.isArray(value)) return value.slice(0, 200).map(v => redact(v, depth + 1))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = SENSITIVE.test(k) ? '••••' : redact(v, depth + 1)
    return out
  }
  return value
}

export type TraceTone = 'normal' | 'ok' | 'warn' | 'error'

export type TraceItem = {
  index: number
  title: string
  status?: string
  tone: TraceTone
  summary?: string
  bodyLabel?: string
  body?: string
  details: Record<string, unknown>
}

type RawToolCall = {
  id?: string
  type?: string
  function?: { name?: string; arguments?: string }
}

const TRACE_BODY_LIMIT = 50_000

function parseJson(raw: unknown): { ok: true; value: unknown } | { ok: false } {
  if (typeof raw !== 'string') return { ok: false }
  const s = raw.trim()
  if (!s) return { ok: false }
  try {
    return { ok: true, value: JSON.parse(s) }
  } catch {
    return { ok: false }
  }
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function toolCallsOf(entry: Record<string, unknown>): RawToolCall[] {
  return Array.isArray(entry.tool_calls) ? entry.tool_calls.filter(c => c && typeof c === 'object') as RawToolCall[] : []
}

function toolDisplayName(name: string): string {
  if (name === 'read_document') return '读取文档 · read_document'
  if (name === 'write_document') return '写入正文 · write_document'
  return name ? `工具调用 · ${name}` : '工具调用'
}

export function traceLabel(entry: Record<string, unknown>): string {
  const role = entry.role
  if (role === 'user') return '轮次指令'
  if (role === 'assistant') {
    const calls = toolCallsOf(entry)
    if (calls.length === 1) return toolDisplayName(String(calls[0].function?.name ?? ''))
    if (calls.length > 1) return `工具调用 · ${calls.map(c => c.function?.name || '未知').join(' + ')}`
    return '最终回复'
  }
  if (role === 'tool') {
    const parsed = parseJson(entry.content)
    const obj = parsed.ok ? asRecord(parsed.value) : null
    if (obj && typeof obj.request === 'string') return '工具结果 · 读取文档'
    if (obj && typeof obj.saved === 'boolean') return '工具结果 · 写入正文'
    return '工具结果'
  }
  const raw = [entry.name, entry.tool, entry.type, entry.kind, entry.action].find(v => typeof v === 'string') as string | undefined
  if (!raw) return '工具调用'
  if (/write|save|put/i.test(raw)) return '涩涩模式 · 写入'
  if (/read|get|load|fetch/i.test(raw)) return '涩涩模式 · 读取'
  return raw.length > 40 ? raw.slice(0, 40) + '…' : raw
}

/** 将真实引擎的 OpenAI wire trace 以及历史旧格式统一整理为可阅读、已脱敏的步骤列表。 */
export function parseTrace(trace: Record<string, unknown>[] | undefined): TraceItem[] {
  if (!Array.isArray(trace) || trace.length === 0) return []
  const callNames = new Map<string, string>()
  let sawWrite = false
  let sawWriteResult = false

  return trace.map((raw, index): TraceItem => {
    const entry = asRecord(raw) ?? {}
    const role = entry.role

    if (role === 'user') {
      const content = typeof entry.content === 'string' ? entry.content : ''
      const body = content ? redactText(content, TRACE_BODY_LIMIT) : undefined
      return {
        index,
        title: '轮次指令',
        tone: 'normal',
        summary: content ? preview(redactText(content, 200), 48) : undefined,
        bodyLabel: body ? '本轮指令' : undefined,
        body,
        details: {},
      }
    }

    if (role === 'assistant') {
      const calls = toolCallsOf(entry)
      const content = typeof entry.content === 'string' ? entry.content : ''
      const cleanContent = content.trim() ? redactText(content, TRACE_BODY_LIMIT) : ''

      if (calls.length > 0) {
        const extraRound = sawWriteResult
        for (const c of calls) {
          if (typeof c.id === 'string' && c.id && typeof c.function?.name === 'string') {
            callNames.set(c.id, c.function.name)
          }
        }

        if (calls.length === 1) {
          const call = calls[0]
          const name = typeof call.function?.name === 'string' ? call.function.name : ''
          const rawArgs = typeof call.function?.arguments === 'string' ? call.function.arguments : ''
          const parsedArgs = parseJson(rawArgs)
          const argsObj = parsedArgs.ok ? asRecord(parsedArgs.value) : null

          if (name === 'read_document') {
            const details: Record<string, unknown> = { tool: 'read_document' }
            if (call.id) details.callId = call.id
            if (parsedArgs.ok) details.arguments = redact(parsedArgs.value)
            else if (rawArgs) details.rawArguments = redactText(rawArgs)
            if (cleanContent) details.content = redactText(content)
            return {
              index,
              title: '读取文档 · read_document',
              status: extraRound ? '超出轮次' : '调用',
              tone: extraRound ? 'error' : 'normal',
              summary: cleanContent ? preview(cleanContent, 48) : '读取本轮创作要求',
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
              const safeBody = redactText(rawText, TRACE_BODY_LIMIT)
              const restArgs: Record<string, unknown> = {}
              for (const [k, v] of Object.entries(argsObj!)) {
                if (k !== 'text') restArgs[k] = redact(v)
              }
              const details: Record<string, unknown> = { tool: 'write_document', characters: rawText.length }
              if (call.id) details.callId = call.id
              if (Object.keys(restArgs).length > 0) details.extraArguments = restArgs
              if (cleanContent) details.content = redactText(content)
              return {
                index,
                title: '写入正文 · write_document',
                status: extraRound ? '超出轮次' : '写入',
                tone: extraRound ? 'error' : 'normal',
                summary: `${rawText.length} 字 · ${preview(safeBody, 38)}`,
                bodyLabel: '写入的正文',
                body: safeBody,
                details,
              }
            }
            const details: Record<string, unknown> = { tool: 'write_document' }
            if (call.id) details.callId = call.id
            if (parsedArgs.ok) details.arguments = redact(parsedArgs.value)
            else if (rawArgs) details.rawArguments = redactText(rawArgs)
            if (cleanContent) details.content = redactText(content)
            return {
              index,
              title: '写入正文 · write_document',
              status: parsedArgs.ok ? '正文为空' : '参数不完整',
              tone: 'error',
              summary: parsedArgs.ok ? 'text 参数缺失或为空' : '工具参数不是完整 JSON',
              bodyLabel: !parsedArgs.ok && rawArgs ? '原始参数' : undefined,
              body: !parsedArgs.ok && rawArgs ? redactText(rawArgs, TRACE_BODY_LIMIT) : undefined,
              details,
            }
          }

          const details: Record<string, unknown> = { tool: name || 'unknown' }
          if (call.id) details.callId = call.id
          if (parsedArgs.ok) details.arguments = redact(parsedArgs.value)
          else if (rawArgs) details.rawArguments = redactText(rawArgs)
          if (cleanContent) details.content = redactText(content)
          return {
            index,
            title: toolDisplayName(name),
            status: extraRound ? '超出轮次' : '调用',
            tone: extraRound ? 'error' : 'warn',
            summary: rawArgs ? preview(redactText(rawArgs, 200), 48) : undefined,
            details,
          }
        }

        // 一次返回多个工具调用（部分失败记录）。
        let extractedBody: string | undefined
        const callList = calls.map(c => {
          const name = typeof c.function?.name === 'string' ? c.function.name : '未知'
          const rawArgs = typeof c.function?.arguments === 'string' ? c.function.arguments : ''
          const parsed = parseJson(rawArgs)
          const obj = parsed.ok ? asRecord(parsed.value) : null
          if (name === 'write_document' && obj && typeof obj.text === 'string' && obj.text.trim()) {
            sawWrite = true
            extractedBody = redactText(obj.text, TRACE_BODY_LIMIT)
          }
          return {
            ...(c.id ? { callId: c.id } : {}),
            tool: name,
            ...(parsed.ok ? { arguments: redact(parsed.value) } : rawArgs ? { rawArguments: redactText(rawArgs) } : {}),
          }
        })
        const names = calls.map(c => c.function?.name || '未知')
        return {
          index,
          title: `工具调用 · ${names.join(' + ')}`,
          status: extraRound ? '超出轮次' : '多工具调用',
          tone: 'error',
          summary: `一次调用了 ${calls.length} 个工具`,
          bodyLabel: extractedBody ? '写入的正文' : undefined,
          body: extractedBody,
          details: { toolCalls: callList, ...(cleanContent ? { content: redactText(content) } : {}) },
        }
      }

      // 无 tool_calls 的 assistant 回复：区分已完成写入后的最终回复与跳过工具的直接回复。
      if (sawWrite) {
        return {
          index,
          title: '最终回复',
          status: cleanContent ? '已回复' : '空回复',
          tone: cleanContent ? 'ok' : 'error',
          summary: cleanContent ? preview(cleanContent, 48) : '未返回文本',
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
        summary: cleanContent ? preview(cleanContent, 48) : '未调用工具且无输出',
        bodyLabel: cleanContent ? '模型直接回复' : undefined,
        body: cleanContent || undefined,
        details: {},
      }
    }

    if (role === 'tool') {
      const callId = typeof entry.tool_call_id === 'string' ? entry.tool_call_id : undefined
      const matched = callId ? callNames.get(callId) : undefined
      const rawContent = typeof entry.content === 'string' ? entry.content : ''
      const parsed = parseJson(rawContent)
      const obj = parsed.ok ? asRecord(parsed.value) : null
      const safeParsed = parsed.ok ? redact(parsed.value) : undefined

      const isRead = matched === 'read_document' || (!matched && obj !== null && typeof obj.request === 'string')
      if (isRead) {
        const req = obj && typeof obj.request === 'string' ? obj.request : undefined
        const safeReq = req ? redactText(req, TRACE_BODY_LIMIT) : undefined
        const details: Record<string, unknown> = {}
        if (callId) details.callId = callId
        if (obj) {
          for (const [k, v] of Object.entries(obj)) if (k !== 'request') details[k] = redact(v)
        } else if (rawContent) {
          details.content = redactText(rawContent)
        }
        return {
          index,
          title: '工具结果 · 读取文档',
          status: '已返回',
          tone: 'ok',
          summary: safeReq ? preview(safeReq, 48) : rawContent ? preview(redactText(rawContent, 200), 48) : undefined,
          bodyLabel: safeReq ? '读取到的创作要求' : rawContent ? '返回内容' : undefined,
          body: safeReq ?? (rawContent ? redactText(rawContent, TRACE_BODY_LIMIT) : undefined),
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
        else if (rawContent) details.content = redactText(rawContent)
        return {
          index,
          title: '工具结果 · 写入正文',
          status: saved === true ? '已保存' : saved === false ? '保存失败' : '已返回',
          tone: saved === true ? 'ok' : saved === false ? 'error' : 'normal',
          summary: saved === true
            ? (chars !== undefined ? `已保存正文（${chars} 字）` : '已保存正文')
            : saved === false
              ? '正文未能保存到本地'
              : (rawContent ? preview(redactText(rawContent, 200), 48) : undefined),
          details,
        }
      }

      const failed = Boolean(obj && (obj.saved === false || obj.error))
      const details: Record<string, unknown> = {}
      if (callId) details.callId = callId
      if (safeParsed !== undefined) details.result = safeParsed
      else if (rawContent) details.content = redactText(rawContent)
      return {
        index,
        title: matched ? `工具结果 · ${matched}` : '工具结果',
        status: failed ? '失败' : '已返回',
        tone: failed ? 'error' : 'normal',
        summary: rawContent ? preview(redactText(rawContent, 200), 48) : undefined,
        details,
      }
    }

    // 历史旧格式兼容：保留原有字段解析与脱敏结构。
    const safe = (redact(entry) ?? {}) as Record<string, unknown>
    const status = typeof safe.status === 'string' ? safe.status : undefined
    const tone: TraceTone = status && /err|fail|abort/i.test(status)
      ? 'error'
      : status && /ok|done|saved|success/i.test(status)
        ? 'ok'
        : 'normal'
    const summaryCandidate = [safe.summary, safe.message, safe.path, safe.query].find(v => typeof v === 'string' && v.trim()) as string | undefined
    const rawText = typeof entry.text === 'string' && entry.text.trim() ? redactText(entry.text, TRACE_BODY_LIMIT) : undefined
    return {
      index,
      title: traceLabel(entry),
      status,
      tone,
      summary: summaryCandidate ? preview(summaryCandidate, 48) : undefined,
      bodyLabel: rawText ? '正文' : undefined,
      body: rawText,
      details: safe,
    }
  })
}

export function preview(text: string, n = 22): string {
  const s = text.replace(/\s+/g, ' ').trim()
  return s ? (s.length > n ? s.slice(0, n) + '…' : s) : '（空）'
}
