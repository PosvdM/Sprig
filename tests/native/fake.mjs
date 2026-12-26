// Loopback fake OpenAI-compatible API (127.0.0.1:18431) and minimal WebDAV (127.0.0.1:18432) for the
// native window test. Usage: node tests/native/fake.mjs <logFile>
import http from 'node:http'
import fs from 'node:fs'

const KEY = 'sk-loopback-e2e-0000'
const LOG = process.argv[2]
const log = (o) => fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), ...o }) + '\n')
const failOnce = new Set()

function sse(res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
}
const ev = (res, o) => res.write(`data: ${JSON.stringify(o)}\n\n`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function streamText(req, res, text, pieces, gap) {
  sse(res)
  let closed = false
  res.on('close', () => { closed = true })
  const size = Math.ceil(text.length / pieces)
  for (let i = 0; i < text.length; i += size) {
    if (closed) return log({ api: 'client-closed' })
    ev(res, { choices: [{ index: 0, delta: { content: text.slice(i, i + size) } }] })
    await sleep(gap)
  }
  ev(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
  res.write('data: [DONE]\n\n')
  res.end()
}

function toolCall(res, name, args) {
  sse(res)
  const id = 'call_' + Math.random().toString(36).slice(2, 10)
  ev(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] } }] })
  const a = JSON.stringify(args)
  const half = Math.ceil(a.length / 2)
  ev(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: a.slice(0, half) } }] } }] })
  ev(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: a.slice(half) } }] } }] })
  ev(res, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
  res.write('data: [DONE]\n\n')
  res.end()
}

const api = http.createServer(async (req, res) => {
  const auth = req.headers.authorization === `Bearer ${KEY}`
  let body = ''
  for await (const c of req) body += c
  log({ api: req.method + ' ' + req.url, auth })
  if (!auth) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end('{"error":{"message":"bad key"}}') }
  if (req.method === 'GET' && req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-chat' }, { id: 'fake-gemini' }] }))
  }
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404); return res.end() }
  const b = JSON.parse(body)
  const msgs = b.messages
  const last = msgs[msgs.length - 1]
  if (Array.isArray(b.tools)) {
    log({ gemini: last.role, model: b.model, n: msgs.length, tools: b.tools.map((t) => t.function.name) })
    if (last.role === 'user') return toolCall(res, 'read_document', {})
    const content = JSON.parse(last.content)
    if (content.request !== undefined) {
      if (String(content.request).includes('跳过写入')) return streamText(req, res, 'OK', 1, 10)
      return toolCall(res, 'write_document', { text: `## 春日小记\n\n${content.request}。` })
    }
    // The second write of the turn follows the receipt of the first, which follows the read result.
    const written = msgs.findLast((m) => m.role === 'tool' && m !== last)
    if (content.saved === true && JSON.parse(written.content).request !== undefined) return toolCall(res, 'write_document', { text: '风从河面吹来，柳枝刚冒出新芽。' })
    if (content.saved === true) return streamText(req, res, 'OK', 1, 10)
    return streamText(req, res, '无法处理', 1, 10)
  }
  const input = String(last.content)
  log({ chat: true, model: b.model, n: msgs.length })
  if (input.includes('失败一次') && !failOnce.has(input)) {
    failOnce.add(input)
    res.writeHead(500, { 'Content-Type': 'application/json' })
    return res.end('{"error":{"message":"boom sk-should-not-leak"}}')
  }
  if (input.includes('慢')) return streamText(req, res, '这是一段很慢的回复，'.repeat(40), 80, 250)
  const history = msgs.filter((m) => m.role !== 'system').length - 1
  return streamText(req, res, `回声：${input}\n\n（上下文 ${history} 条，模型 ${b.model}）`, 4, 60)
})

// WebDAV: GET / PUT with ETag preconditions, Basic auth e2e:dav-pass. GET /__dump lists files.
const files = new Map()
let tag = 0
const dav = http.createServer(async (req, res) => {
  let body = ''
  for await (const c of req) body += c
  if (req.url === '/__dump') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(Object.fromEntries(files))) }
  const ok = req.headers.authorization === 'Basic ' + Buffer.from('e2e:dav-pass').toString('base64')
  log({ dav: req.method + ' ' + req.url, auth: ok, ifMatch: req.headers['if-match'], ifNone: req.headers['if-none-match'] })
  if (!ok) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="e2e"' }); return res.end() }
  const f = files.get(req.url)
  if (req.method === 'GET') {
    if (!f) { res.writeHead(404); return res.end() }
    res.writeHead(200, { ETag: f.etag, 'Content-Type': 'application/json' })
    return res.end(f.body)
  }
  if (req.method === 'PUT') {
    if (req.headers['if-none-match'] === '*' && f) { res.writeHead(412); return res.end() }
    if (req.headers['if-match'] && (!f || f.etag !== req.headers['if-match'])) { res.writeHead(412); return res.end() }
    const etag = `"e${++tag}"`
    files.set(req.url, { body, etag })
    res.writeHead(f ? 204 : 201, { ETag: etag })
    return res.end()
  }
  res.writeHead(405); res.end()
})

api.listen(18431, '127.0.0.1')
dav.listen(18432, '127.0.0.1')
log({ started: true })
