import { describe, expect, it } from 'vitest'
import type { Message } from '../contracts'
import { example } from '../example'
import {
  buildTopicTree,
  flattenTreeRows,
  getSafeHref,
  getSiblings,
  normalizeTrace,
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
})
