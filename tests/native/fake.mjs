// Loopback fake OpenAI-compatible API (127.0.0.1:18431) for the native window tests.
// GET /__closed returns how many streams the client closed early. Usage: node tests/native/fake.mjs <logFile>
import { createHash } from 'node:crypto'
import http from 'node:http'
import fs from 'node:fs'

const KEY = 'sk-loopback-e2e-0000'
const LOG = process.argv[2]
const log = (o) => fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), ...o }) + '\n')
const failOnce = new Set()
let closedStreams = 0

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
    if (closed) return log({ api: 'client-closed', count: ++closedStreams })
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

/** The text of a message. An image reads as the start of the SHA-256 of its bytes. */
function read(content) {
  if (!Array.isArray(content)) return String(content)
  return content.map((p) => (p.type === 'text' ? p.text : createHash('sha256').update(Buffer.from(p.image_url.url.split('base64,')[1], 'base64')).digest('hex').slice(0, 12))).join(' ')
}

const api = http.createServer(async (req, res) => {
  if (req.url === '/__closed') return res.end(String(closedStreams))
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
  const input = read(last.content)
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

api.listen(18431, '127.0.0.1')
log({ started: true })
