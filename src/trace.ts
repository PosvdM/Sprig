// Shared tool-trace redaction, lightweight issue detection, and structured parsing for Opus and Neon views.

export type TraceTone = 'normal' | 'ok' | 'warn' | 'error'

export interface TraceEntry {
  index: number
  title: string
  status?: string
  tone: TraceTone
  summary?: string
  bodyLabel?: string
  body?: string
  details: Record<string, unknown>
}

export interface RedactOptions {
  fieldMask?: string
  credentialMask?: string
  keyMask?: string
  pathMask?: string
  depthLimitMask?: string
  maxLength?: number
  maxArrayLength?: number
  truncateSuffix?: (originalLength: number) => string
}

export interface ParseTraceOptions {
  redact?: RedactOptions
  summaryLength?: number
  writeSummaryLength?: number
  legacyTitle?: (raw: Record<string, unknown>, safe: Record<string, unknown>, index: number) => string
  compactLegacyDetails?: boolean
}

interface RawToolCall {
  id?: string
  type?: string
  function?: { name?: string; arguments?: string }
}

const SENSITIVE_KEY_RE =
  /^(authorization|proxy[-_]?authorization|api[-_]?key|x[-_]?api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|token|secret|client[-_]?secret|password|passwd|passphrase|cookie|set[-_]?cookie|credential|credentials|auth|headers|raw[-_]?headers|request[-_]?headers|response[-_]?headers|session[-_]?id|private[-_]?key|signature|bearer)$/i

const SENSITIVE_SUBKEY_RE = /(key|token|secret|auth|password|passwd|passphrase|cookie|session|credential|signature|header|bearer)/i

const TRACE_BODY_LIMIT = 50_000

const DEFAULT_REDACT: Required<RedactOptions> = {
  fieldMask: '[已隐藏]',
  credentialMask: '[已隐藏]',
  keyMask: '[已隐藏密钥]',
  pathMask: '[已隐藏本机路径]',
  depthLimitMask: '[嵌套层级过深]',
  maxLength: 2000,
  maxArrayLength: 50,
  truncateSuffix: (len) => `…（已截断，共 ${len} 字符）`,
}

function resolveRedact(options?: RedactOptions): Required<RedactOptions> {
  return options ? { ...DEFAULT_REDACT, ...options } : DEFAULT_REDACT
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key) || SENSITIVE_SUBKEY_RE.test(key)
}

/** 隐藏字符串中的鉴权头、带凭据 URL、常见 API Key 和本机用户目录，并按需截断。 */
export function redactTraceString(input: string, options?: RedactOptions, maxLengthOverride?: number): string {
  const cfg = resolveRedact(options)
  const limit = maxLengthOverride ?? cfg.maxLength
  const cleaned = input
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, `$1${cfg.credentialMask}`)
    .replace(/(Basic\s+)[A-Za-z0-9+/=]{6,}/gi, `$1${cfg.credentialMask}`)
    .replace(/((?:https?|wss?):\/\/)([^/@\s]+@)/gi, `$1${cfg.credentialMask}@`)
    .replace(
      /\b(sk-[A-Za-z0-9_-]{10,}|AIza[A-Za-z0-9_-]{14,}|gh[pousr]_[A-Za-z0-9]{14,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
      cfg.keyMask
    )
    .replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'<>|]+/gi, cfg.pathMask)
    .replace(/\/(?:Users|home)\/[^/\s"'<>|]+/g, cfg.pathMask)

  if (cleaned.length <= limit) return cleaned
  return `${cleaned.slice(0, limit)}${cfg.truncateSuffix(input.length)}`
}

/** 递归隐藏工具明细中的敏感字段与传输凭据，防止过深嵌套或超长数组拖慢界面。 */
export function redactTraceValue(value: unknown, options?: RedactOptions, depth = 0): unknown {
  const cfg = resolveRedact(options)
  if (depth > 6) return cfg.depthLimitMask
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return redactTraceString(value, cfg)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) {
    return value.slice(0, cfg.maxArrayLength).map((item) => redactTraceValue(item, cfg, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveKey(key) ? cfg.fieldMask : redactTraceValue(val, cfg, depth + 1)
    }
    return out
  }
  return String(value)
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null
}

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

function getToolCalls(entry: Record<string, unknown>): RawToolCall[] {
  return Array.isArray(entry.tool_calls)
    ? (entry.tool_calls.filter((c) => c && typeof c === 'object') as RawToolCall[])
    : []
}

function clipPreview(text: string, maxLength: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return '（空）'
  if (clean.length <= maxLength) return clean
  return `${clean.slice(0, maxLength)}…`
}

function formatToolTitle(name: string): string {
  if (name === 'read_document') return '读取文档 · read_document'
  if (name === 'write_document') return '写入正文 · write_document'
  return name ? `工具调用 · ${name}` : '工具调用'
}

/** 识别单条记录的标题（兼容真实 OpenAI wire trace 与历史旧格式）。 */
export function labelTraceEntry(
  entry: Record<string, unknown>,
  legacyFallback?: (entry: Record<string, unknown>) => string
): string {
  const role = entry.role
  if (role === 'user') return '轮次指令'
  if (role === 'assistant') {
    const calls = getToolCalls(entry)
    if (calls.length === 1) return formatToolTitle(String(calls[0].function?.name ?? ''))
    if (calls.length > 1) return `工具调用 · ${calls.map((c) => c.function?.name || '未知').join(' + ')}`
    return '最终回复'
  }
  if (role === 'tool') {
    const parsed = tryParseJson(entry.content)
    const obj = parsed.ok ? asRecord(parsed.value) : null
    if (obj && typeof obj.request === 'string') return '工具结果 · 读取文档'
    if (obj && typeof obj.saved === 'boolean') return '工具结果 · 写入正文'
    return '工具结果'
  }
  if (legacyFallback) return legacyFallback(entry)
  const raw = [entry.tool, entry.name, entry.action, entry.type, entry.kind].find(
    (v) => typeof v === 'string' && v.trim()
  ) as string | undefined
  return raw ? (raw.length > 40 ? `${raw.slice(0, 40)}…` : raw) : '工具调用'
}

function stringFingerprint(val: unknown): string {
  if (typeof val !== 'string') return ''
  if (val.length <= 64) return `${val.length}:${val}`
  return `${val.length}:${val.slice(0, 16)}..${val.slice(-16)}`
}

/**
 * 轻量结构签名：用于配合 React memo / useMemo 感知数组长度、元素替换或原地修改，
 * 避免流式期间对未变更的历史 trace 重复解析和大段脱敏。
 */
export function traceSignature(trace: Record<string, unknown>[] | undefined): string {
  if (!Array.isArray(trace) || trace.length === 0) return ''
  let sig = `${trace.length}:`
  for (let i = 0; i < trace.length; i++) {
    const entry = asRecord(trace[i])
    if (!entry) {
      sig += 'x;'
      continue
    }
    const role = typeof entry.role === 'string' ? entry.role : ''
    const contentFp = stringFingerprint(entry.content)
    const calls = getToolCalls(entry)
    let callSig = ''
    for (let j = 0; j < calls.length; j++) {
      const fn = calls[j].function
      const name = typeof fn?.name === 'string' ? fn.name : ''
      const argFp = stringFingerprint(fn?.arguments)
      callSig += `${calls[j].id ?? ''}:${name}:${argFp},`
    }
    const legacy =
      typeof entry.tool === 'string'
        ? entry.tool
        : typeof entry.name === 'string'
          ? entry.name
          : typeof entry.action === 'string'
            ? entry.action
            : ''
    const status = typeof entry.status === 'string' ? entry.status : ''
    const textFp = stringFingerprint(entry.text)
    sig += `${role}|${contentFp}|${calls.length}|${callSig}|${legacy}|${status}|${textFp};`
  }
  return sig
}

/**
 * 折叠态使用的轻量异常判断：不执行全文脱敏正则，且在已有写入保存成功结果时跳过大段正文 JSON 解析。
 */
export function hasTraceIssue(trace: Record<string, unknown>[] | undefined): boolean {
  if (!Array.isArray(trace) || trace.length === 0) return false
  const callNames = new Map<string, string>()
  const savedWriteIds = new Set<string>()

  // 预先记录哪些 write_document 已明确收到 saved:true 的结果，避免重复解析大段正文。
  for (const raw of trace) {
    const entry = asRecord(raw)
    if (!entry) continue
    if (entry.role === 'assistant') {
      for (const call of getToolCalls(entry)) {
        if (typeof call.id === 'string' && call.id && typeof call.function?.name === 'string') {
          callNames.set(call.id, call.function.name)
        }
      }
    } else if (entry.role === 'tool') {
      const callId = typeof entry.tool_call_id === 'string' ? entry.tool_call_id : undefined
      const content = typeof entry.content === 'string' ? entry.content : ''
      if (content.length <= 512 && content.includes('saved')) {
        const parsed = tryParseJson(content)
        const obj = parsed.ok ? asRecord(parsed.value) : null
        if (obj?.saved === true && callId) savedWriteIds.add(callId)
      }
    }
  }

  let sawWrite = false
  let sawWriteResult = false

  for (const raw of trace) {
    const entry = asRecord(raw)
    if (!entry) continue
    const role = entry.role

    if (role === 'assistant') {
      const calls = getToolCalls(entry)
      if (calls.length > 0) {
        if (sawWriteResult || calls.length > 1) return true
        const call = calls[0]
        const name = typeof call.function?.name === 'string' ? call.function.name : ''
        if (name === 'write_document') {
          sawWrite = true
          if (!call.id || !savedWriteIds.has(call.id)) {
            const parsed = tryParseJson(call.function?.arguments)
            const obj = parsed.ok ? asRecord(parsed.value) : null
            if (!obj || typeof obj.text !== 'string' || !obj.text.trim()) return true
          }
        }
        continue
      }
      const content = typeof entry.content === 'string' ? entry.content.trim() : ''
      if (!sawWrite || !content) return true
      continue
    }

    if (role === 'tool') {
      const callId = typeof entry.tool_call_id === 'string' ? entry.tool_call_id : undefined
      const matched = callId ? callNames.get(callId) : undefined
      const content = typeof entry.content === 'string' ? entry.content : ''
      if (matched === 'write_document' || (content.length <= 512 && content.includes('saved'))) {
        const parsed = tryParseJson(content)
        const obj = parsed.ok ? asRecord(parsed.value) : null
        if (matched === 'write_document' || (obj && typeof obj.saved === 'boolean')) {
          sawWriteResult = true
          if (obj?.saved === false) return true
        } else if (obj?.error) {
          return true
        }
      } else if (content.length <= 512 && content.includes('error')) {
        const parsed = tryParseJson(content)
        const obj = parsed.ok ? asRecord(parsed.value) : null
        if (obj && (obj.saved === false || obj.error)) return true
      }
      continue
    }

    if (role !== 'user') {
      const status = typeof entry.status === 'string' ? entry.status : ''
      if (/err|fail|abort/i.test(status)) return true
    }
  }

  return false
}

/** 将真实引擎的 OpenAI wire trace 与历史旧格式统一整理为可阅读、已脱敏的步骤列表。 */
export function parseSharedTrace(
  trace: Record<string, unknown>[] | undefined,
  options?: ParseTraceOptions
): TraceEntry[] {
  if (!Array.isArray(trace) || trace.length === 0) return []
  const redactCfg = resolveRedact(options?.redact)
  const summaryLen = options?.summaryLength ?? 64
  const writeSummaryLen = options?.writeSummaryLength ?? 48
  const callNames = new Map<string, string>()
  let sawWrite = false
  let sawWriteResult = false

  return trace.map((raw, index): TraceEntry => {
    const entry = asRecord(raw) ?? {}
    const role = entry.role

    if (role === 'user') {
      const content = typeof entry.content === 'string' ? entry.content : ''
      const body = content ? redactTraceString(content, redactCfg, TRACE_BODY_LIMIT) : undefined
      return {
        index,
        title: '轮次指令',
        tone: 'normal',
        summary: content ? clipPreview(redactTraceString(content, redactCfg, 200), summaryLen) : undefined,
        bodyLabel: body ? '本轮指令' : undefined,
        body,
        details: {},
      }
    }

    if (role === 'assistant') {
      const calls = getToolCalls(entry)
      const content = typeof entry.content === 'string' ? entry.content : ''
      const cleanContent = content.trim() ? redactTraceString(content, redactCfg, TRACE_BODY_LIMIT) : ''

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
            if (parsedArgs.ok) details.arguments = redactTraceValue(parsedArgs.value, redactCfg)
            else if (rawArgs) details.rawArguments = redactTraceString(rawArgs, redactCfg)
            if (cleanContent) details.content = redactTraceString(content, redactCfg)
            return {
              index,
              title: '读取文档 · read_document',
              status: extraRound ? '超出轮次' : '调用',
              tone: extraRound ? 'error' : 'normal',
              summary: cleanContent ? clipPreview(cleanContent, summaryLen) : '读取本轮创作要求',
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
              const safeBody = redactTraceString(rawText, redactCfg, TRACE_BODY_LIMIT)
              const restArgs: Record<string, unknown> = {}
              for (const [k, v] of Object.entries(argsObj!)) {
                if (k !== 'text') restArgs[k] = redactTraceValue(v, redactCfg)
              }
              const details: Record<string, unknown> = { tool: 'write_document', characters: rawText.length }
              if (call.id) details.callId = call.id
              if (Object.keys(restArgs).length > 0) details.extraArguments = restArgs
              if (cleanContent) details.content = redactTraceString(content, redactCfg)
              return {
                index,
                title: '写入正文 · write_document',
                status: extraRound ? '超出轮次' : '写入',
                tone: extraRound ? 'error' : 'normal',
                summary: `${rawText.length} 字 · ${clipPreview(safeBody, writeSummaryLen)}`,
                bodyLabel: '写入的正文',
                body: safeBody,
                details,
              }
            }
            const details: Record<string, unknown> = { tool: 'write_document' }
            if (call.id) details.callId = call.id
            if (parsedArgs.ok) details.arguments = redactTraceValue(parsedArgs.value, redactCfg)
            else if (rawArgs) details.rawArguments = redactTraceString(rawArgs, redactCfg)
            if (cleanContent) details.content = redactTraceString(content, redactCfg)
            return {
              index,
              title: '写入正文 · write_document',
              status: parsedArgs.ok ? '正文为空' : '参数不完整',
              tone: 'error',
              summary: parsedArgs.ok ? 'text 参数缺失或为空' : '工具参数不是完整 JSON',
              bodyLabel: !parsedArgs.ok && rawArgs ? '原始参数' : undefined,
              body: !parsedArgs.ok && rawArgs ? redactTraceString(rawArgs, redactCfg, TRACE_BODY_LIMIT) : undefined,
              details,
            }
          }

          const details: Record<string, unknown> = { tool: name || 'unknown' }
          if (call.id) details.callId = call.id
          if (parsedArgs.ok) details.arguments = redactTraceValue(parsedArgs.value, redactCfg)
          else if (rawArgs) details.rawArguments = redactTraceString(rawArgs, redactCfg)
          if (cleanContent) details.content = redactTraceString(content, redactCfg)
          return {
            index,
            title: formatToolTitle(name),
            status: extraRound ? '超出轮次' : '调用',
            tone: extraRound ? 'error' : 'warn',
            summary: rawArgs ? clipPreview(redactTraceString(rawArgs, redactCfg, 200), summaryLen) : undefined,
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
            extractedBody = redactTraceString(obj.text, redactCfg, TRACE_BODY_LIMIT)
          }
          return {
            ...(call.id ? { callId: call.id } : {}),
            tool: name,
            ...(parsed.ok
              ? { arguments: redactTraceValue(parsed.value, redactCfg) }
              : rawArgs
                ? { rawArguments: redactTraceString(rawArgs, redactCfg) }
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
          details: { toolCalls: callList, ...(cleanContent ? { content: redactTraceString(content, redactCfg) } : {}) },
        }
      }

      if (sawWrite) {
        return {
          index,
          title: '最终回复',
          status: cleanContent ? '已回复' : '空回复',
          tone: cleanContent ? 'ok' : 'error',
          summary: cleanContent ? clipPreview(cleanContent, summaryLen) : '未返回文本',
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
        summary: cleanContent ? clipPreview(cleanContent, summaryLen) : '未调用工具且无输出',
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
      const safeParsed = parsed.ok ? redactTraceValue(parsed.value, redactCfg) : undefined

      const isRead = matched === 'read_document' || (!matched && obj !== null && typeof obj.request === 'string')
      if (isRead) {
        const req = obj && typeof obj.request === 'string' ? obj.request : undefined
        const safeReq = req ? redactTraceString(req, redactCfg, TRACE_BODY_LIMIT) : undefined
        const details: Record<string, unknown> = {}
        if (callId) details.callId = callId
        if (obj) {
          for (const [k, v] of Object.entries(obj)) {
            if (k !== 'request') details[k] = redactTraceValue(v, redactCfg)
          }
        } else if (rawContent) {
          details.content = redactTraceString(rawContent, redactCfg)
        }
        return {
          index,
          title: '工具结果 · 读取文档',
          status: '已返回',
          tone: 'ok',
          summary: safeReq
            ? clipPreview(safeReq, summaryLen)
            : rawContent
              ? clipPreview(redactTraceString(rawContent, redactCfg, 200), summaryLen)
              : undefined,
          bodyLabel: safeReq ? '读取到的创作要求' : rawContent ? '返回内容' : undefined,
          body: safeReq ?? (rawContent ? redactTraceString(rawContent, redactCfg, TRACE_BODY_LIMIT) : undefined),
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
        else if (rawContent) details.content = redactTraceString(rawContent, redactCfg)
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
                  ? clipPreview(redactTraceString(rawContent, redactCfg, 200), summaryLen)
                  : undefined,
          details,
        }
      }

      const failed = Boolean(obj && (obj.saved === false || obj.error))
      const details: Record<string, unknown> = {}
      if (callId) details.callId = callId
      if (safeParsed !== undefined) details.result = safeParsed
      else if (rawContent) details.content = redactTraceString(rawContent, redactCfg)
      return {
        index,
        title: matched ? `工具结果 · ${matched}` : '工具结果',
        status: failed ? '失败' : '已返回',
        tone: failed ? 'error' : 'normal',
        summary: rawContent ? clipPreview(redactTraceString(rawContent, redactCfg, 200), summaryLen) : undefined,
        details,
      }
    }

    // 历史旧格式兼容：保留原有字段解析与脱敏结构。
    const safe = (redactTraceValue(entry, redactCfg) ?? {}) as Record<string, unknown>
    const title = options?.legacyTitle
      ? options.legacyTitle(entry, safe, index)
      : (typeof safe.tool === 'string' && safe.tool) ||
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
    const summaryCandidate = [safe.summary, safe.message, safe.path, safe.query].find(
      (v) => typeof v === 'string' && v.trim()
    ) as string | undefined
    const rawText =
      typeof entry.text === 'string' && entry.text.trim()
        ? redactTraceString(entry.text, redactCfg, TRACE_BODY_LIMIT)
        : undefined

    let details: Record<string, unknown>
    if (options?.compactLegacyDetails) {
      details = {}
      for (const [k, v] of Object.entries(safe)) {
        if (k === 'tool' || k === 'name' || k === 'action' || k === 'type' || k === 'kind' || k === 'status') {
          if (v === title || v === status) continue
        }
        details[k] = v
      }
    } else {
      details = safe
    }

    return {
      index,
      title,
      status,
      tone,
      summary: summaryCandidate ? clipPreview(summaryCandidate, summaryLen) : undefined,
      bodyLabel: rawText ? '正文' : undefined,
      body: rawText,
      details,
    }
  })
}
