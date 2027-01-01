import http from 'node:http'

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, content-type, accept',
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw.trim()) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function writeSse(res, payload) {
  if (res.writableEnded || res.destroyed) return
  res.write(`data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`)
}

function buildUsagePayload(usage) {
  if (!usage || typeof usage !== 'object') return null
  if ('promptTokens' in usage && 'cachedTokens' in usage) {
    return {
      prompt_tokens: usage.promptTokens,
      prompt_tokens_details: { cached_tokens: usage.cachedTokens },
    }
  }
  return usage
}

function writeUsageChunk(res, { id, model, body, usage, requireIncludeUsage = false }) {
  if (!usage || res.destroyed) return
  if (requireIncludeUsage && body?.stream_options?.include_usage !== true) return
  const payload = buildUsagePayload(usage)
  if (!payload) return
  writeSse(res, {
    id,
    object: 'chat.completion.chunk',
    model,
    choices: [],
    usage: payload,
  })
}

/**
 * 本地临时回环 OpenAI 兼容服务。
 * 支持 GET /v1/models 与流式 POST /v1/chat/completions，并记录每次请求供测试断言。
 */
export async function startMockOpenAI(options = {}) {
  let expectedKey = options.expectedKey ?? 'sk-sprig-e2e-test'
  let models = options.models ?? ['gpt-test-stream', 'gemini-tool-test']
  const requests = []
  const queue = []

  const server = http.createServer(async (req, res) => {
    const headers = corsHeaders()
    if (req.method === 'OPTIONS') {
      res.writeHead(204, headers)
      res.end()
      return
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const auth = req.headers.authorization || ''
    if (expectedKey && auth !== `Bearer ${expectedKey}`) {
      res.writeHead(401, { ...headers, 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'invalid key' } }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/v1/models') {
      requests.push({
        method: 'GET',
        path: url.pathname,
        headers: { authorization: auth },
        body: null,
        aborted: false,
      })
      res.writeHead(200, { ...headers, 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          object: 'list',
          data: models.map((model) => typeof model === 'string' ? { id: model, object: 'model' } : model),
        }),
      )
      return
    }

    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      let body
      try {
        body = await readJsonBody(req)
      } catch {
        res.writeHead(400, { ...headers, 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'bad json' } }))
        return
      }

      const record = {
        method: 'POST',
        path: url.pathname,
        headers: { authorization: auth, 'content-type': req.headers['content-type'] || '' },
        body,
        aborted: false,
      }
      requests.push(record)

      const handler = queue.shift()
      if (!handler) {
        res.writeHead(500, { ...headers, 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'mock queue empty' } }))
        return
      }

      try {
        await handler({ req, res, body, record, cors: headers })
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { ...headers, 'Content-Type': 'application/json' })
        }
        if (!res.writableEnded) {
          res.end(JSON.stringify({ error: { message: String(err) } }))
        }
      }
      return
    }

    res.writeHead(404, { ...headers, 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'not found' } }))
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })

  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  const origin = `http://127.0.0.1:${port}`
  const baseUrl = `${origin}/v1`

  const enqueueStreamText = (chunks, delayMs = 20, options = {}) => {
    const { usage = null, requireIncludeUsage = false, rejectStreamOptions = false } = options
    queue.push(async ({ res, body, cors }) => {
      if (rejectStreamOptions && body && Object.prototype.hasOwnProperty.call(body, 'stream_options')) {
        res.writeHead(400, { ...cors, 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }))
        return
      }
      res.writeHead(200, {
        ...cors,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      })
      for (const content of chunks) {
        if (res.destroyed) return
        writeSse(res, {
          id: 'chatcmpl-stream',
          object: 'chat.completion.chunk',
          model: body.model,
          choices: [{ index: 0, delta: { content }, finish_reason: null }],
        })
        if (delayMs > 0) await sleep(delayMs)
      }
      writeSse(res, {
        id: 'chatcmpl-stream',
        object: 'chat.completion.chunk',
        model: body.model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      })
      writeUsageChunk(res, {
        id: 'chatcmpl-stream',
        model: body.model,
        body,
        usage,
        requireIncludeUsage,
      })
      writeSse(res, '[DONE]')
      res.end()
    })
  }

  const enqueueJsonText = (content, options = {}) => {
    const { usage = null } = options
    queue.push(async ({ res, body, cors }) => {
      const payload = {
        id: 'chatcmpl-json',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      }
      const usagePayload = buildUsagePayload(usage)
      if (usagePayload) payload.usage = usagePayload
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' })
      res.end(JSON.stringify(payload))
    })
  }

  /** `first`：第一段正文，或完整的 `delta`。发出后不再继续，直到请求被中止。 */
  const enqueueHungStream = (first) => {
    let resolveAborted
    const abortedPromise = new Promise((resolve) => {
      resolveAborted = resolve
    })
    queue.push(async ({ req, res, body, record, cors }) => {
      res.writeHead(200, {
        ...cors,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      })
      writeSse(res, {
        id: 'chatcmpl-hung',
        object: 'chat.completion.chunk',
        model: body.model,
        choices: [{ index: 0, delta: typeof first === 'string' ? { content: first } : first, finish_reason: null }],
      })
      await new Promise((resolve) => {
        const markAborted = () => {
          if (!res.writableEnded) {
            record.aborted = true
            resolveAborted(true)
          }
          resolve()
        }
        req.once('close', markAborted)
        res.once('close', markAborted)
      })
    })
    return { abortedPromise }
  }

  /** 返回响应头后断开连接，不发送任何内容。先返回响应头，浏览器才不会在复用的连接上自行重发。 */
  const enqueueDropped = () => {
    queue.push(async ({ res, cors }) => {
      res.writeHead(200, {
        ...cors,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      })
      res.flushHeaders()
      await sleep(50)
      res.destroy()
    })
  }

  const enqueueToolCall = ({ id, name, argumentsText, delayMs = 15, usage = null, requireIncludeUsage = false }) => {
    queue.push(async ({ res, body, cors }) => {
      res.writeHead(200, {
        ...cors,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      })
      const mid = Math.max(1, Math.floor(argumentsText.length / 2))
      const firstArgs = argumentsText.slice(0, mid)
      const secondArgs = argumentsText.slice(mid)

      writeSse(res, {
        id: `chatcmpl-tool-${id}`,
        object: 'chat.completion.chunk',
        model: body.model,
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              content: null,
              tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: firstArgs } }],
            },
            finish_reason: null,
          },
        ],
      })
      if (delayMs > 0) await sleep(delayMs)
      if (secondArgs) {
        writeSse(res, {
          id: `chatcmpl-tool-${id}`,
          object: 'chat.completion.chunk',
          model: body.model,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, function: { arguments: secondArgs } }],
              },
              finish_reason: null,
            },
          ],
        })
        if (delayMs > 0) await sleep(delayMs)
      }
      writeSse(res, {
        id: `chatcmpl-tool-${id}`,
        object: 'chat.completion.chunk',
        model: body.model,
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      })
      writeUsageChunk(res, {
        id: `chatcmpl-tool-${id}`,
        model: body.model,
        body,
        usage,
        requireIncludeUsage,
      })
      writeSse(res, '[DONE]')
      res.end()
    })
  }

  const enqueueGeminiSuccess = ({
    writeText,
    expected = 'OK',
    readId = 'call_read_1',
    writeId = 'call_write_1',
    usages = [],
    requireIncludeUsage = false,
  }) => {
    enqueueToolCall({ id: readId, name: 'read_document', argumentsText: '{}', usage: usages[0] ?? null, requireIncludeUsage })
    enqueueToolCall({
      id: writeId,
      name: 'write_document',
      argumentsText: JSON.stringify({ text: writeText }),
      usage: usages[1] ?? null,
      requireIncludeUsage,
    })
    enqueueStreamText([expected], 10, { usage: usages[2] ?? null, requireIncludeUsage })
  }

  /**
   * 涩涩模式分片流式写入：将 write_document 的 JSON 参数拆成多个分片，并在第一段到达后可通过 release() 放行后续分片，
   * 用于浏览器端精确断言流式正文增量显示（未完成前可见前半段，且不显示工具步骤或 OK）。
   * `more` 中的每一项再用一次 write_document 写入。
   */
  const enqueueGeminiControlledStream = ({
    chunks,
    more = [],
    expected = 'OK',
    readId = 'call_read_stream',
    writeId = 'call_write_stream',
  }) => {
    let releaseFirst
    let firstSent
    const firstSentPromise = new Promise((resolve) => {
      firstSent = resolve
    })
    const gate = new Promise((resolve) => {
      releaseFirst = resolve
    })

    enqueueToolCall({ id: readId, name: 'read_document', argumentsText: '{}', delayMs: 5 })
    queue.push(async ({ res, body, cors }) => {
      res.writeHead(200, {
        ...cors,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      })
      const encodedParts = chunks.map((part) => JSON.stringify(part).slice(1, -1))
      const firstArgs = `{"text":"${encodedParts[0] ?? ''}`
      writeSse(res, {
        id: `chatcmpl-tool-${writeId}`,
        object: 'chat.completion.chunk',
        model: body.model,
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              content: null,
              tool_calls: [{ index: 0, id: writeId, type: 'function', function: { name: 'write_document', arguments: firstArgs } }],
            },
            finish_reason: null,
          },
        ],
      })
      firstSent()
      await gate
      for (let i = 1; i < encodedParts.length; i++) {
        if (res.destroyed) return
        writeSse(res, {
          id: `chatcmpl-tool-${writeId}`,
          object: 'chat.completion.chunk',
          model: body.model,
          choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: encodedParts[i] } }] }, finish_reason: null }],
        })
        await sleep(15)
      }
      writeSse(res, {
        id: `chatcmpl-tool-${writeId}`,
        object: 'chat.completion.chunk',
        model: body.model,
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"}' } }] }, finish_reason: null }],
      })
      writeSse(res, {
        id: `chatcmpl-tool-${writeId}`,
        object: 'chat.completion.chunk',
        model: body.model,
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      })
      writeSse(res, '[DONE]')
      res.end()
    })
    for (const [i, text] of more.entries()) enqueueToolCall({ id: `${writeId}_${i + 2}`, name: 'write_document', argumentsText: JSON.stringify({ text }), delayMs: 200 })
    enqueueStreamText([expected], 10)
    return { firstSentPromise, release: () => releaseFirst() }
  }

  const enqueueGeminiFakeOkAfterRead = (expected = 'OK', readId = 'call_read_fake_1') => {
    enqueueToolCall({ id: readId, name: 'read_document', argumentsText: '{}' })
    enqueueStreamText([expected], 10)
  }

  const enqueueGeminiFakeOkDirect = (expected = 'OK') => {
    enqueueStreamText([expected], 10)
  }

  const enqueueGeminiEmptyWrite = (readId = 'call_read_empty_1', writeId = 'call_write_empty_1') => {
    enqueueToolCall({ id: readId, name: 'read_document', argumentsText: '{}' })
    enqueueToolCall({ id: writeId, name: 'write_document', argumentsText: JSON.stringify({ text: '   ' }) })
  }

  const chatRequests = () => requests.filter((r) => r.method === 'POST' && r.path === '/v1/chat/completions')

  const reset = () => {
    requests.length = 0
    queue.length = 0
  }

  const close = async () => {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(() => resolve()))
  }

  return {
    port,
    origin,
    baseUrl,
    requests,
    chatRequests,
    enqueue: (fn) => queue.push(fn),
    enqueueStreamText,
    enqueueJsonText,
    enqueueHungStream,
    enqueueDropped,
    enqueueToolCall,
    enqueueGeminiSuccess,
    enqueueGeminiControlledStream,
    enqueueGeminiFakeOkAfterRead,
    enqueueGeminiFakeOkDirect,
    enqueueGeminiEmptyWrite,
    setModels: (next) => {
      models = [...next]
    },
    setExpectedKey: (next) => {
      expectedKey = next
    },
    reset,
    close,
  }
}
