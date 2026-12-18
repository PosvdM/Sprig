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
          data: models.map((id) => ({ id, object: 'model' })),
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

  const enqueueStreamText = (chunks, delayMs = 20) => {
    queue.push(async ({ res, body, cors }) => {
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
      writeSse(res, '[DONE]')
      res.end()
    })
  }

  const enqueueHungStream = (firstChunk) => {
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
        choices: [{ index: 0, delta: { content: firstChunk }, finish_reason: null }],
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

  const enqueueToolCall = ({ id, name, argumentsText, delayMs = 15 }) => {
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
      writeSse(res, '[DONE]')
      res.end()
    })
  }

  const enqueueGeminiSuccess = ({
    writeText,
    expected = 'OK',
    readId = 'call_read_1',
    writeId = 'call_write_1',
  }) => {
    enqueueToolCall({ id: readId, name: 'read_document', argumentsText: '{}' })
    enqueueToolCall({ id: writeId, name: 'write_document', argumentsText: JSON.stringify({ text: writeText }) })
    enqueueStreamText([expected], 10)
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
    enqueueHungStream,
    enqueueToolCall,
    enqueueGeminiSuccess,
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
