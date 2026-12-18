// Network helpers for OpenAI-compatible endpoints: address checks, streaming parse and safe error text.

export type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } }
export type Reply = { content: string; toolCalls: ToolCall[]; finished: boolean }

/** Thrown for failures whose message is safe to show to the user. */
export class SafeError extends Error {}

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

/** Error text built from the HTTP status only, so server messages that echo keys never reach the UI. */
export function httpError(status: number): SafeError {
  const hint: Record<number, string> = { 401: 'API Key 无效', 403: '没有访问权限', 404: '接口或模型不存在', 429: '请求过多或额度不足' }
  return new SafeError(`请求失败（HTTP ${status}${hint[status] ? `，${hint[status]}` : status >= 500 ? '，服务端错误' : ''}）`)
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
  const sync = () => {
    reply.toolCalls = calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args } }))
  }
  const applyChoice = (choice: any, full: boolean) => {
    if (!choice) return
    const part = full ? choice.message : choice.delta
    if (part && typeof part.content === 'string') reply.content = full ? part.content : reply.content + part.content
    for (const [n, call] of (Array.isArray(part?.tool_calls) ? part.tool_calls : []).entries()) {
      const index = typeof call.index === 'number' ? call.index : n
      const slot = (calls[index] ??= { id: '', name: '', args: '' })
      if (call.id) slot.id = call.id
      if (call.function?.name) slot.name = full ? call.function.name : slot.name + call.function.name
      if (typeof call.function?.arguments === 'string') slot.args = full ? call.function.arguments : slot.args + call.function.arguments
    }
    if (choice.finish_reason) reply.finished = true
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
    applyChoice(event?.choices?.[0], false)
    onDelta()
  }
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>
    try {
      chunk = await reader.read()
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') throw e
      throw new SafeError('连接中断，已保留收到的内容')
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
      throw new SafeError('连接中断，已保留收到的内容')
    }
    if (body?.error) throw new SafeError('服务端返回错误')
    applyChoice(body?.choices?.[0], true)
    reply.finished = true
    onDelta()
    return
  }
  if (buffer.trim()) line(buffer)
  if (!reply.finished) throw new SafeError('连接中断，已保留收到的内容')
}
