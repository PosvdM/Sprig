import { describe, expect, it } from 'vitest'
import { example } from '../example'
import type { Message, Snapshot } from '../contracts'
import { conversation, layout, leafCount, redact, RUN_LIMIT } from './tree'
import type { Branch } from './tree'

function chain(n: number, from: string | null = null, prefix = 'm'): Message[] {
  const out: Message[] = []
  let parent = from
  for (let i = 0; i < n; i++) {
    const id = `${prefix}${i}`
    out.push({ id, parentId: parent, topicId: 't', role: i % 2 ? 'assistant' : 'user', text: id, status: 'done', mode: 'chat', updated: i })
    parent = id
  }
  return out
}

function snap(messages: Message[], leafId: string): Snapshot {
  const s = example()
  return { ...s, messages, topics: [{ ...s.topics[0], leafId }] }
}

const ids = (b: Branch) => b.rows.map(r => (r.kind === 'node' ? r.message.id : `gap:${r.ids.length}`))

describe('conversation', () => {
  it('从 leafId 回溯路径，并列出同级版本', () => {
    const c = conversation(example())
    expect(c.path.map(m => m.id)).toEqual(['1', '2', '3', '5'])
    expect(c.siblings(c.path[3]).map(m => m.id)).toEqual(['4', '5', '6'])
    expect(c.count).toBe(6)
  })

  it('过滤已删除消息和其他话题的消息', () => {
    const s = example()
    s.messages = s.messages.map(m => (m.id === '6' ? { ...m, deleted: true } : m))
    s.messages.push({ ...s.messages[0], id: 'x', topicId: 't1' })
    const c = conversation(s)
    expect(c.count).toBe(5)
    expect(c.siblings(c.path[3]).map(m => m.id)).toEqual(['4', '5'])
  })

  it('当前话题不存在或已删除时返回空路径', () => {
    const s = example()
    s.topics = s.topics.map(t => (t.id === 't' ? { ...t, deleted: true } : t))
    expect(conversation(s).path).toEqual([])
    expect(conversation({ ...example(), topicId: '' }).roots).toEqual([])
  })
})

describe('layout', () => {
  it('只在分叉处嵌套，并给子分支编号', () => {
    const [root, ...rest] = layout(conversation(example()))
    expect(rest).toEqual([])
    expect(ids(root)).toEqual(['1', '2', '3'])
    expect(root.rows[2]).toMatchObject({ kind: 'node', forks: 3, onPath: true })
    expect(root.fork.map(b => [b.id, b.index, b.total, b.onPath])).toEqual([['4', 0, 3, false], ['5', 1, 3, true], ['6', 2, 3, false]])
    expect(root.fork[1].rows[0]).toMatchObject({ leaf: true })
    expect(leafCount(conversation(example()))).toBe(3)
  })

  it('折叠长单线的中间部分，展开后恢复', () => {
    const msgs = chain(RUN_LIMIT + 6)
    const conv = conversation(snap(msgs, msgs[msgs.length - 1].id))
    const [b] = layout(conv)
    expect(ids(b)).toEqual(['m0', 'm1', `gap:${msgs.length - 4}`, `m${msgs.length - 2}`, `m${msgs.length - 1}`])
    expect(b.rows[2]).toMatchObject({ kind: 'gap', key: 'm2', onPath: true })
    expect(ids(layout(conv, new Set(['m2']))[0])).toHaveLength(msgs.length)
  })

  it('不折叠含有当前末端的一段', () => {
    const msgs = chain(RUN_LIMIT + 6)
    const [b] = layout(conversation(snap(msgs, 'm4')))
    expect(ids(b)).toHaveLength(msgs.length)
  })

  it('多层分叉接在各自的父节点下', () => {
    const base = chain(3)
    const a = chain(2, 'm2', 'a')
    const b = chain(2, 'm2', 'b')
    const deep1 = chain(1, 'b1', 'x')
    const deep2 = chain(1, 'b1', 'y')
    const conv = conversation(snap([...base, ...a, ...b, ...deep1, ...deep2], 'y0'))
    const [root] = layout(conv)
    expect(ids(root)).toEqual(['m0', 'm1', 'm2'])
    expect(root.fork.map(ids)).toEqual([['a0', 'a1'], ['b0', 'b1']])
    expect(root.fork[1].fork.map(ids)).toEqual([['x0'], ['y0']])
    expect(root.fork[1].fork.map(f => f.onPath)).toEqual([false, true])
    expect(root.fork[0].fork).toEqual([])
    expect(leafCount(conv)).toBe(3)
  })

  it('开头有多个版本时返回多个根分支', () => {
    const conv = conversation(snap([...chain(2, null, 'p'), ...chain(2, null, 'q')], 'q1'))
    expect(layout(conv).map(b => [b.id, b.index, b.total, b.onPath])).toEqual([['p0', 0, 2, false], ['q0', 1, 2, true]])
  })

  it('上千条的单线对话不截断', () => {
    const msgs = chain(1500)
    const conv = conversation(snap(msgs, 'm1499'))
    expect(conv.path).toHaveLength(1500)
    expect(leafCount(conv)).toBe(1)
    expect(ids(layout(conv, new Set(['m2']))[0])).toHaveLength(1500)
  })
})

describe('redact', () => {
  it('隐藏密钥与请求头', () => {
    expect(redact({ name: 'read', apiKey: 'sk', headers: { a: 1 }, args: { path: 'a', token: 't' } })).toEqual({ name: 'read', apiKey: '••••', headers: '••••', args: { path: 'a', token: '••••' } })
  })
})
