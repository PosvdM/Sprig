// 网络请求的公共约束：只允许 HTTPS 或回环 HTTP，不跟随重定向，错误信息不带地址和请求内容。

const LOOPBACK = new Set(['127.0.0.1', 'localhost'])

export function allowedUrl(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.username || url.password) return false
  if (url.protocol === 'https:') return true
  return url.protocol === 'http:' && LOOPBACK.has(url.hostname)
}

export function abortError(): DOMException {
  return new DOMException('请求已取消', 'AbortError')
}

export function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

export function signalOf(input: RequestInfo | URL, init?: RequestInit): AbortSignal | undefined {
  if (init?.signal) return init.signal
  return typeof input === 'object' && !(input instanceof URL) ? input.signal : undefined
}

/** 包装底层 fetch，约束见 `guarded`。 */
export function guardedFetch(
  inner: (input: RequestInfo | URL, init: RequestInit) => Promise<Response>,
): typeof fetch {
  return (input, init) => guarded(urlOf(input), signalOf(input, init), () => inner(input, { ...init, redirect: 'error' }))
}

/**
 * 校验地址后用 `send` 发送请求，拒绝重定向，把底层错误换成不含敏感信息的笼统错误。
 * 取消请求时抛出 `AbortError`，调用方据此区分取消和失败。
 */
export async function guarded(url: string, signal: AbortSignal | undefined, send: () => Promise<Response>): Promise<Response> {
  if (!allowedUrl(url)) throw new TypeError('只允许 HTTPS 或本机 HTTP 地址')
  if (signal?.aborted) throw abortError()
  let res: Response
  try {
    res = await send()
  } catch (e) {
    if (signal?.aborted || (e instanceof DOMException && e.name === 'AbortError')) throw abortError()
    throw new TypeError('网络请求失败')
  }
  if (res.status >= 300 && res.status < 400) {
    void res.body?.cancel().catch(() => {})
    throw new TypeError('服务器返回了重定向，已拒绝')
  }
  return guardBody(res, signal)
}

/**
 * 不带内容的成功状态码。Chromium 的 fetch 对它们也给出一个空的 body 流，
 * 但 `new Response` 不允许为这些状态码传入 body。101 和 103 不会交给脚本，304 已按重定向拒绝。
 */
const NO_CONTENT = new Set([204, 205])

/** 读取响应体出错时同样换成 `AbortError` 或笼统错误；底层实现取消时抛出的错误不一定带 `name`。 */
function guardBody(res: Response, signal: AbortSignal | undefined): Response {
  if (!res.body) return res
  if (NO_CONTENT.has(res.status)) {
    // 状态码和响应头原样保留，空流不再读取。
    void res.body.cancel().catch(() => {})
    return new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers })
  }
  const reader = res.body.getReader()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) controller.close()
        else controller.enqueue(value)
      } catch (e) {
        const aborted = signal?.aborted || (e instanceof DOMException && e.name === 'AbortError')
        controller.error(aborted ? abortError() : new TypeError('读取响应失败'))
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers })
}
