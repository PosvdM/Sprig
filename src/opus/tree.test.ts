import { describe, expect, it } from 'vitest'
import { example } from '../example'
import { conversation, redact } from './tree'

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

describe('redact', () => {
  it('隐藏密钥与请求头', () => {
    expect(redact({ name: 'read', apiKey: 'sk', headers: { a: 1 }, args: { path: 'a', token: 't' } })).toEqual({ name: 'read', apiKey: '••••', headers: '••••', args: { path: 'a', token: '••••' } })
  })
})
