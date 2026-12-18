import { describe, expect, it } from 'vitest'
import type { Message, Platform } from '../contracts'
import { createEngine } from '../engine'
import { example } from '../example'
import {
  buildTopicTree,
  flattenTreeRows,
  getSafeHref,
  getSiblings,
  normalizeTrace,
  sanitizeText,
  sanitizeTraceValue,
} from './tree'

describe('buildTopicTree and branch navigation helpers', () => {
  it('traces active path strictly upward from topic.leafId without mixing sibling branches', () => {
    const snap = example()
    const topic = snap.topics.find((t) => t.id === snap.topicId)!
    const tree = buildTopicTree(snap.messages, topic.id, topic.leafId)

    expect(tree.activePath.map((m) => m.id)).toEqual(['1', '2', '3', '5'])
    expect(tree.branchCount).toBe(3)
    expect(tree.totalMessages).toBe(6)

    const { siblings, index } = getSiblings(tree, '5')
    expect(siblings.map((m) => m.id)).toEqual(['4', '5', '6'])
    expect(index).toBe(1)
  })

  it('filters deleted messages and messages from other topics', () => {
    const base: Message[] = [
      { id: '1', topicId: 't1', parentId: null, role: 'user', text: 'A', status: 'done', mode: 'chat', updated: 1 },
      { id: '2', topicId: 't1', parentId: '1', role: 'assistant', text: 'B', status: 'done', mode: 'chat', updated: 2 },
      { id: '3', topicId: 't1', parentId: '1', role: 'assistant', text: 'Deleted', status: 'done', mode: 'chat', updated: 3, deleted: true },
      { id: '4', topicId: 't2', parentId: null, role: 'user', text: 'Other topic', status: 'done', mode: 'chat', updated: 4 },
    ]
    const tree = buildTopicTree(base, 't1', '2')
    expect(tree.totalMessages).toBe(2)
    expect(tree.activePath.map((m) => m.id)).toEqual(['1', '2'])
    expect(getSiblings(tree, '2').siblings.map((m) => m.id)).toEqual(['2'])

    const deletedLeafTree = buildTopicTree(base, 't1', '3')
    expect(deletedLeafTree.activePath).toEqual([])
    expect(deletedLeafTree.leafId).toBeNull()
  })

  it('guards against cyclic parentId chains', () => {
    const cyclic: Message[] = [
      { id: 'a', topicId: 't1', parentId: 'b', role: 'user', text: 'A', status: 'done', mode: 'chat', updated: 1 },
      { id: 'b', topicId: 't1', parentId: 'a', role: 'assistant', text: 'B', status: 'done', mode: 'chat', updated: 2 },
    ]
    const tree = buildTopicTree(cyclic, 't1', 'b')
    expect(tree.activePath.map((m) => m.id)).toEqual(['a', 'b'])
  })

  it('flattens tree rows with branch lanes and active flags', () => {
    const snap = example()
    const topic = snap.topics.find((t) => t.id === snap.topicId)!
    const tree = buildTopicTree(snap.messages, topic.id, topic.leafId)
    const rows = flattenTreeRows(tree)

    expect(rows.map((r) => ({ id: r.message.id, lane: r.lane, active: r.isActive, leaf: r.isActiveLeaf }))).toEqual([
      { id: '1', lane: 0, active: true, leaf: false },
      { id: '2', lane: 0, active: true, leaf: false },
      { id: '3', lane: 0, active: true, leaf: false },
      { id: '4', lane: 1, active: false, leaf: false },
      { id: '5', lane: 1, active: true, leaf: true },
      { id: '6', lane: 1, active: false, leaf: false },
    ])
    expect(rows[5].activeLanesAfter).toEqual([])
  })
})

describe('safe markdown link validation', () => {
  it('allows only http, https, and mailto URLs', () => {
    expect(getSafeHref('https://example.com/path?a=1')).toBe('https://example.com/path?a=1')
    expect(getSafeHref('http://localhost:1522')).toBe('http://localhost:1522/')
    expect(getSafeHref('mailto:test@example.com')).toBe('mailto:test@example.com')

    expect(getSafeHref('javascript:alert(1)')).toBeNull()
    expect(getSafeHref('JAVASCRIPT:void(0)')).toBeNull()
    expect(getSafeHref('data:text/html,<script>alert(1)</script>')).toBeNull()
    expect(getSafeHref('vbscript:msgbox(1)')).toBeNull()
    expect(getSafeHref('/relative/path')).toBeNull()
    expect(getSafeHref('#section')).toBeNull()
    expect(getSafeHref('')).toBeNull()
  })
})

describe('tool trace sanitization', () => {
  it('redacts sensitive headers, tokens, secrets, and embedded credentials', () => {
    const raw = [
      {
        tool: 'read_file',
        status: 'ok',
        path: 'notes/station.md',
        headers: { Authorization: 'Bearer secret_token_123456', Cookie: 'sid=abc' },
        apiKey: 'sk-1234567890abcdef',
        note: 'Fetched via https://alice:s3cret@api.example.invalid/v1 with Bearer eyJhbGciOiJIUzI1NiJ9',
      },
    ]

    const sanitized = sanitizeTraceValue(raw) as Record<string, unknown>[]
    expect(sanitized[0].headers).toBe('[已隐藏]')
    expect(sanitized[0].apiKey).toBe('[已隐藏]')
    expect(sanitized[0].note).toBe(
      'Fetched via https://[已隐藏]@api.example.invalid/v1 with Bearer [已隐藏]'
    )

    const entries = normalizeTrace(raw)
    expect(entries).toHaveLength(1)
    expect(entries[0].title).toBe('read_file')
    expect(entries[0].status).toBe('ok')
    expect(entries[0].summary).toBe('notes/station.md')
    expect(JSON.stringify(entries[0].details)).not.toContain('secret_token_123456')
    expect(JSON.stringify(entries[0].details)).not.toContain('sk-1234567890abcdef')
    expect(JSON.stringify(entries[0].details)).not.toContain('s3cret')
  })

  it('redacts local user paths and API keys in text prompts', () => {
    const out = sanitizeText(
      'Failed reading C:\\Users\\Alice\\secret.txt and /Users/bob/key.pem with AIzaSyA123456789012345'
    )
    expect(out).not.toContain('Alice')
    expect(out).not.toContain('/Users/bob')
    expect(out).not.toContain('AIzaSyA123456789012345')
  })

  it('parses real engine 涩涩模式 trace steps accurately and exposes readable body text', async () => {
    const store = new Map<string, string>()
    const secrets = new Map<string, string>()
    const responses: (() => Response)[] = []
    const enc = new TextEncoder()
    const ev = (delta: object, finish: string | null = null) =>
      `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
    const sse = (chunks: string[]) => {
      let i = 0
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            if (i < chunks.length) c.enqueue(enc.encode(chunks[i++]))
            else c.close()
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } }
      )
    }
    const textReply = (s: string) => sse([ev({ content: s }), ev({}, 'stop'), 'data: [DONE]\n\n'])
    const toolReply = (name: string, args: object, callId: string) =>
      sse([
        ev({ tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: '' } }] }),
        ev({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] }),
        ev({}, 'tool_calls'),
        'data: [DONE]\n\n',
      ])
    const platform: Platform = {
      fetch: (async () => responses.shift()!()) as typeof fetch,
      get: async (k) => store.get(k) ?? null,
      set: async (k, v) => {
        store.set(k, v)
      },
      getSecret: async (k) => secrets.get(k) ?? null,
      setSecret: async (k, v) => {
        if (v === null) secrets.delete(k)
        else secrets.set(k, v)
      },
    }

    const engine = await createEngine(platform)
    const snap = engine.getSnapshot()
    engine.saveProvider({ ...snap.providers[0], baseUrl: 'https://api.example.invalid' })
    engine.saveAssistant({ ...snap.assistants[0], model: 'm1', mode: 'gemini' })
    await engine.setKey(snap.providers[0].id, 'sk-neon-secret-123456')

    const bodyText = '海面泛起微光。\n\n' + '旧站台的钟声响起。'.repeat(350)
    responses.push(
      () => toolReply('read_document', {}, 'r1'),
      () => toolReply('write_document', { text: bodyText }, 'w1'),
      () => textReply('OK')
    )
    await engine.send('写一段车站故事')

    const reply = engine.getSnapshot().messages.find((m) => m.role === 'assistant')!
    const entries = normalizeTrace(reply.trace)
    expect(entries.map((e) => [e.title, e.status, e.tone])).toEqual([
      ['轮次指令', undefined, 'normal'],
      ['读取文档 · read_document', '调用', 'normal'],
      ['工具结果 · 读取文档', '已返回', 'ok'],
      ['写入正文 · write_document', '写入', 'normal'],
      ['工具结果 · 写入正文', '已保存', 'ok'],
      ['最终回复', '已回复', 'ok'],
    ])
    expect(entries[2].body).toContain('写一段车站故事')
    expect(entries[3].body).toBe(bodyText)
    expect(entries[4].summary).toContain(`${bodyText.length} 字`)
    expect(entries[5].body).toBe('OK')
    expect(JSON.stringify(entries)).not.toContain('sk-neon-secret-123456')

    // Editing a reply updates write_document text and character count in trace.
    await engine.edit(reply.id, '修订后的正文')
    const editedReply = engine.getSnapshot().messages.find((m) => m.role === 'assistant' && m.text === '修订后的正文')!
    const editedEntries = normalizeTrace(editedReply.trace)
    expect(editedEntries[3].body).toBe('修订后的正文')
    expect(editedEntries[4].summary).toContain('6 字')
  })

  it('preserves partial failures and abnormal tool calls in trace', () => {
    const entries = normalizeTrace([
      { role: 'user', content: '请处理本轮文档。' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'w1', type: 'function', function: { name: 'write_document', arguments: '{"text":""}' } }] },
      { role: 'tool', tool_call_id: 'w1', content: JSON.stringify({ saved: false }) },
      { role: 'assistant', content: null, tool_calls: [{ id: 'r2', type: 'function', function: { name: 'read_document', arguments: '{}' } }] },
      { role: 'assistant', content: '直接回复内容' },
    ])
    expect(entries[1]).toMatchObject({ title: '写入正文 · write_document', status: '正文为空', tone: 'error' })
    expect(entries[2]).toMatchObject({ title: '工具结果 · 写入正文', status: '保存失败', tone: 'error' })
    expect(entries[3]).toMatchObject({ title: '读取文档 · read_document', status: '超出轮次', tone: 'error' })
    expect(entries[4]).toMatchObject({ title: '最终回复', status: '已回复', body: '直接回复内容' })

    const noTool = normalizeTrace([
      { role: 'user', content: '请处理本轮文档。' },
      { role: 'assistant', content: '未读取文档直接拒绝' },
    ])
    expect(noTool[1]).toMatchObject({ title: '最终回复', status: '未调工具', tone: 'error', body: '未读取文档直接拒绝' })
  })
})
