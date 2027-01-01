// Network helpers for OpenAI-compatible endpoints: address checks, streaming parse and safe error text.
import type { CacheUsage } from '../contracts'
import { isCacheUsage } from '../sync/schema'

export type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } }
/**
 * `usage`: the prompt cache use from the last usage object the response reported; null when that
 * object lacks a usable prompt or cached token count, absent when the response reported none.
 * `thinking`: the last part of the response was the model's reasoning. Its text is not kept.
 * `cut`: the service ended the response before the model did, at its output limit or by filtering it.
 */
export type Reply = { content: string; toolCalls: ToolCall[]; finished: boolean; thinking?: boolean; cut?: 'length' | 'content_filter'; usage?: CacheUsage | null }

/**
 * The prompt cache use in an OpenAI-compatible `usage` object, or null. The cached count is
 * `prompt_tokens_details.cached_tokens`, or `prompt_cache_hit_tokens` when the former is absent.
 * A missing count is never taken as 0.
 */
export function reportedUsage(usage: unknown): CacheUsage | null {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null
  const u = usage as Record<string, any>
  const details = u.prompt_tokens_details
  const fromDetails = details && typeof details === 'object' ? details.cached_tokens : undefined
  const cached = fromDetails ?? u.prompt_cache_hit_tokens
  const out = { promptTokens: u.prompt_tokens, cachedTokens: cached }
  return isCacheUsage(out) ? out : null
}

/** Largest error body, in bytes, that `rejectsUsageOption` reads; a longer one is not examined. */
export const ERROR_BODY_LIMIT = 16 * 1024

const FIELD = String.raw`(?:stream_options(?:\.include_usage)?|include_usage)`
const Q = String.raw`[\x60'"]?`
const REFUSAL = String.raw`(?:unrecognized|unrecognised|unknown|unsupported|unexpected|extra)`
const NOT_ACCEPTED = String.raw`(?:not\s+(?:supported|allowed|permitted|recognized|recognised|accepted)|unsupported|unrecognized|unrecognised|unknown|extra\s+(?:inputs?|fields?)\s+(?:are\s+)?not\s+permitted)`
/**
 * Messages that say the field itself is not accepted, with the refusal right next to the field
 * name: "Unrecognized request argument supplied: stream_options", "unknown field `stream_options`",
 * "stream_options is not supported", "stream_options: Extra inputs are not permitted", a
 * Pydantic error list turned into text, and the Google API form `Unknown name "stream_options":
 * Cannot find field.`, optionally with a location such as `at 'generation_config'`. A message that
 * only contains the name, such as an echo of the request, does not match.
 */
const REJECTION = [
  /\bunknown\s+name\s+"stream_options"(?:\s+at\s+'[\w.\[\]]+')?\s*:\s*cannot\s+find\s+field\b/i,
  new RegExp(String.raw`\b${REFUSAL}\s+(?:request\s+|body\s+)?(?:argument|parameter|param|field|key|property|option|input)s?(?:\s+(?:supplied|provided|found))?\s*[:\uff1a]?\s*${Q}${FIELD}\b`, 'i'),
  new RegExp(String.raw`(?:^|[^\w.])${Q}${FIELD}${Q}\s*(?:[:\uff1a]\s*)?(?:is\s+|are\s+)?${NOT_ACCEPTED}`, 'i'),
  new RegExp(String.raw`[(\[,]\s*['"]${FIELD}['"]\s*[)\]]\s*,\s*['"]msg['"]\s*:\s*['"]extra\s+(?:inputs|fields)\s+(?:are\s+)?not\s+permitted`, 'i'),
]
const REFUSAL_WORD = new RegExp(String.raw`${REFUSAL}|${NOT_ACCEPTED}`, 'i')
const FIELD_ONLY = new RegExp(String.raw`^${FIELD}$`)
const EXTRA_TYPES = new Set(['extra_forbidden', 'value_error.extra'])

const rejects = (text: unknown) => typeof text === 'string' && REJECTION.some((re) => re.test(text))

/**
 * True when a parsed error body says that `stream_options` is not accepted:
 * - `error.message`, `error` as text, `message` or `detail` as text matches `REJECTION`;
 * - `error.param` is the field and `error.message` or `error.code` contains a refusal word;
 * - a FastAPI validation item has its `loc` ending at the field, and the type `extra_forbidden`
 *   or `value_error.extra` or a refusal word in `msg`.
 * Other fields are not read, as some servers echo the whole request there. An array holding exactly
 * one such object, as some Google endpoints return, is read as that object.
 */
function bodyRejects(body: any): boolean {
  if (Array.isArray(body) && body.length === 1) body = body[0]
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const error = body.error
  if (error && typeof error === 'object') {
    if (rejects(error.message)) return true
    const refused = [error.message, error.code].some((p) => typeof p === 'string' && REFUSAL_WORD.test(p))
    if (typeof error.param === 'string' && FIELD_ONLY.test(error.param) && refused) return true
  } else if (rejects(error)) return true
  if (rejects(body.message)) return true
  const detail = body.detail
  if (!Array.isArray(detail)) return rejects(detail)
  return detail.some((item: any) => {
    const loc = Array.isArray(item?.loc) ? item.loc : []
    const last = loc[loc.length - 1]
    const atField = last === 'stream_options' || (last === 'include_usage' && loc[loc.length - 2] === 'stream_options')
    return atField && (EXTRA_TYPES.has(item.type) || (typeof item.msg === 'string' && REFUSAL_WORD.test(item.msg)))
  })
}

/**
 * True when a 400 or 422 error body says that `stream_options` is not accepted, so the request
 * can be sent again without it. Reads at most `ERROR_BODY_LIMIT` bytes: a longer body, a body
 * that is not valid UTF-8, JSON that cannot be parsed (such as a cut-off body), a read error and
 * a stop through `signal` all count as false. Text that is not JSON must match `REJECTION`.
 * The text is never shown.
 */
export async function rejectsUsageOption(res: Response, signal?: AbortSignal): Promise<boolean> {
  if (!res.body || signal?.aborted) return false
  const reader = res.body.getReader()
  // Cancelling makes a pending read end as if the body ended, so the abort is checked afterwards.
  const stop = () => void reader.cancel().catch(() => undefined)
  signal?.addEventListener('abort', stop)
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > ERROR_BODY_LIMIT) return false
      chunks.push(chunk.value)
    }
  } catch {
    return false
  } finally {
    signal?.removeEventListener('abort', stop)
    stop()
  }
  if (signal?.aborted) return false
  const bytes = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    bytes.set(c, at)
    at += c.byteLength
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return false
  }
  const start = text.trimStart()[0]
  const type = res.headers.get('content-type') ?? ''
  if (start === '{' || start === '[' || /json/i.test(type)) {
    try {
      return bodyRejects(JSON.parse(text))
    } catch {
      return false
    }
  }
  return rejects(text)
}

/** Thrown for failures whose message is safe to show to the user. */
export class SafeError extends Error {}

/** The service could not be reached, or the response broke off before it was complete. */
export class ConnectionError extends SafeError {}

/** Returns the API root ending in /v1, accepting a base URL with or without /v1. */
export function apiRoot(baseUrl: string): string {
  const url = checkUrl(baseUrl)
  let path = url.pathname.replace(/\/+$/, '')
  if (!/\/v1$/.test(path)) path += '/v1'
  return url.origin + path
}

/**
 * Allows HTTPS, and plain HTTP only for loopback hosts. Addresses with a user name or password
 * are refused, as in src/platform/net.ts and the WebDAV checks: the request URL is built from the
 * origin, which would drop them silently.
 */
export function checkUrl(baseUrl: string): URL {
  let url: URL
  try {
    url = new URL(baseUrl.trim())
  } catch {
    throw new SafeError('服务地址无效')
  }
  if (url.username || url.password) throw new SafeError('服务地址中不能包含用户名或密码')
  // Same rule as src/platform/net.ts; the native HTTP scope cannot express IPv6 loopback.
  const loopback = ['localhost', '127.0.0.1'].includes(url.hostname)
  if (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) return url
  throw new SafeError('服务地址只能使用 HTTPS，或本机回环地址的 HTTP')
}

export function originOf(baseUrl: string): string {
  return checkUrl(baseUrl).origin
}

const STATUS_HINT: Record<number, string> = { 401: 'API Key 无效', 403: '没有访问权限', 404: '接口或模型不存在', 413: '内容太长', 429: '请求过多或额度不足' }
/** A model without image input is reported with any of 400, 404, 415 and 422, depending on the service. */
const IMAGE_HINT: Record<number, string> = { 400: '模型可能不支持图片', 404: '接口或模型不存在，或模型不支持图片', 413: '图片太大或太多', 415: '模型可能不支持图片', 422: '模型可能不支持图片' }

/**
 * Error text built from the HTTP status only, so server messages that echo keys never reach the UI.
 * `images`: the request had images.
 */
export function httpError(status: number, images = false): SafeError {
  const hint = (images && IMAGE_HINT[status]) || STATUS_HINT[status] || (status >= 500 ? '服务端错误' : '')
  return new SafeError(`请求失败（HTTP ${status}${hint && `，${hint}`}）`)
}

/**
 * Reads a chat/completions response. Parses SSE across chunk boundaries and falls back to a
 * plain JSON body. `onDelta` receives the accumulated reply after each update; `reply` keeps
 * the data received so far when the stream fails.
 */
export async function readReply(res: Response, reply: Reply, onDelta: () => void): Promise<void> {
  if (!res.body) throw new SafeError('服务端没有返回内容')
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let mode: 'sse' | 'json' | null = null
  let done = false
  const calls: { id: string; name: string; args: string }[] = []
  // The call that further chunks with the same index belong to.
  const slots = new Map<number, (typeof calls)[number]>()
  // Some services send no id, or one id for all calls of a response. Each call gets its own here,
  // since the result that answers a call refers to it by id.
  const sync = () => {
    const ids = new Set<string>()
    reply.toolCalls = calls.map((c, i) => {
      let id = c.id || `call_${i}`
      while (ids.has(id)) id += `_${i}`
      ids.add(id)
      return { id, type: 'function', function: { name: c.name, arguments: c.args } }
    })
  }
  const applyChoice = (choice: any, full: boolean) => {
    if (!choice) return
    const part = full ? choice.message : choice.delta
    if (part && typeof part.content === 'string') reply.content = full ? part.content : reply.content + part.content
    if (part?.content || part?.tool_calls?.length) reply.thinking = false
    else if (part?.reasoning_content || part?.reasoning) reply.thinking = true
    const seen = new Set<number>()
    for (const [n, call] of (Array.isArray(part?.tool_calls) ? part.tool_calls : []).entries()) {
      const index = typeof call.index === 'number' ? call.index : n
      const id = call.id ? String(call.id) : ''
      let slot = slots.get(index)
      // Some services number every call 0. A name then starts the next call when it comes with
      // another id, or when this chunk already has a call with that number.
      if (!slot || (call.function?.name && (seen.has(index) || (slot.id && id && id !== slot.id)))) {
        slot = { id: '', name: '', args: '' }
        slots.set(index, slot)
        calls.push(slot)
      }
      seen.add(index)
      if (id) slot.id = id
      if (call.function?.name) slot.name = full ? call.function.name : slot.name + call.function.name
      if (typeof call.function?.arguments === 'string') slot.args = full ? call.function.arguments : slot.args + call.function.arguments
    }
    if (choice.finish_reason) reply.finished = true
    if (choice.finish_reason === 'length' || choice.finish_reason === 'content_filter') reply.cut = choice.finish_reason
    sync()
  }
  const line = (text: string) => {
    const trimmed = text.replace(/\r$/, '')
    if (!trimmed.startsWith('data:')) return
    const data = trimmed.slice(5).trim()
    if (!data) return
    if (data === '[DONE]') {
      done = true
      reply.finished = true
      return
    }
    let event: any
    try {
      event = JSON.parse(data)
    } catch {
      throw new SafeError('服务端返回的流数据无法解析')
    }
    if (event?.error) throw new SafeError('服务端在回复过程中报错')
    // With include_usage the usage arrives in a final chunk whose choices are empty; some
    // providers repeat a running total in other chunks, so the last one counts.
    if (event?.usage != null) reply.usage = reportedUsage(event.usage)
    applyChoice(event?.choices?.[0], false)
    onDelta()
  }
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>
    try {
      chunk = await reader.read()
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') throw e
      throw new ConnectionError('连接中断，请重试')
    }
    buffer += decoder.decode(chunk.value ?? new Uint8Array(), { stream: !chunk.done })
    if (mode === null && buffer.trim()) mode = buffer.trimStart().startsWith('{') ? 'json' : 'sse'
    if (mode === 'sse') {
      let at: number
      while ((at = buffer.indexOf('\n')) >= 0) {
        const text = buffer.slice(0, at)
        buffer = buffer.slice(at + 1)
        line(text)
        if (done) return
      }
    }
    if (chunk.done) break
  }
  if (mode === 'json') {
    let body: any
    try {
      body = JSON.parse(buffer)
    } catch {
      throw new ConnectionError('连接中断，请重试')
    }
    if (body?.error) throw new SafeError('服务端返回错误')
    if (body?.usage != null) reply.usage = reportedUsage(body.usage)
    applyChoice(body?.choices?.[0], true)
    reply.finished = true
    onDelta()
    return
  }
  if (buffer.trim()) line(buffer)
  if (!reply.finished) throw new ConnectionError('连接中断，请重试')
}
