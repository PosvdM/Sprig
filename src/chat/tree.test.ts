import { describe, expect, it } from 'vitest'
import { example } from '../example'
import type { Message, Platform, Snapshot } from '../contracts'
import { createEngine } from '../engine'
import { agoText, conversation, layout, leafCount, parseTrace, redact, redactText, retryTarget, RUN_LIMIT, traceLabel } from './tree'
import type { Branch } from './tree'
import { memoryImages } from '../platform/images'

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

describe('retryTarget', () => {
  const row = (id: string, role: Message['role'], parentId: string | null, rest: Partial<Message> = {}): Message =>
    ({ id, role, parentId, topicId: 't', text: id, status: 'done', mode: 'chat', updated: 1, ...rest })
  const target = (rows: Message[], leafId: string, id: string) => {
    const c = conversation(snap(rows, leafId))
    return retryTarget(c, rows.find(m => m.id === id)!)?.id
  }

  it('已有回答时取一个回答，包括出错、停止的空回答和不在当前路径上的回答', () => {
    expect(target([row('q', 'user', null), row('a', 'assistant', 'q')], 'a', 'q')).toBe('a')
    for (const status of ['error', 'cancelled'] as const) {
      expect(target([row('q', 'user', null), row('a', 'assistant', 'q', { text: '', status })], 'a', 'q')).toBe('a')
    }
    const other = [row('q', 'user', null), row('q2', 'user', 'q'), row('a', 'assistant', 'q', { updated: 2 })]
    expect(target(other, 'q2', 'q')).toBe('a')
  })

  it('末尾没有子消息的提问取提问本身', () => {
    expect(target([row('q', 'user', null)], 'q', 'q')).toBe('q')
    expect(target([row('q', 'user', null), row('a', 'assistant', 'q', { deleted: true })], 'q', 'q')).toBe('q')
  })

  it('下面只有提问时不能重答，不论它在中间还是末尾', () => {
    const rows = [row('q', 'user', null), row('a', 'assistant', 'q', { deleted: true }), row('q2', 'user', 'q')]
    expect(target(rows, 'q2', 'q')).toBeUndefined()
    expect(target(rows, 'q', 'q')).toBeUndefined()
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

  it('隐藏字符串中的鉴权凭据、密钥和本机用户目录', () => {
    const raw = 'Bearer secret_token_123 https://u:p@api.example.invalid sk-1234567890abcdef C:\\Users\\Alice\\docs /home/bob/.config'
    const out = redactText(raw)
    expect(out).not.toContain('secret_token_123')
    expect(out).not.toContain('u:p@')
    expect(out).not.toContain('sk-1234567890abcdef')
    expect(out).not.toContain('Alice')
    expect(out).not.toContain('/home/bob')
  })
})

function makeEngineTraceHarness() {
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
      { headers: { 'Content-Type': 'text/event-stream' } },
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
    images: memoryImages(),
    fetch: (async () => {
      const next = responses.shift()
      if (!next) throw new Error('unexpected fetch')
      return next()
    }) as typeof fetch,
    get: async k => store.get(k) ?? null,
    set: async (k, v) => { store.set(k, v) },
    getSecret: async k => secrets.get(k) ?? null,
    setSecret: async (k, v) => { if (v === null) secrets.delete(k); else secrets.set(k, v) },
  }
  return { platform, responses, textReply, toolReply }
}

describe('parseTrace（涩涩模式真实引擎 trace 与兼容）', () => {
  it('清晰标示真实引擎输出的读取、写入、工具结果和最终回复，并可查看完整正文', async () => {
    const h = makeEngineTraceHarness()
    const engine = await createEngine(h.platform)
    const init = engine.getSnapshot()
    engine.saveProvider({ ...init.providers[0], baseUrl: 'https://api.example.invalid' })
    engine.saveAssistant({ ...init.assistants[0], model: 'm1', mode: 'gemini' })
    await engine.setKey(init.providers[0].id, 'sk-real-secret-999999')

    const longBody = '第一段海风拂过旧站台。\n\n' + '浪声拍打堤岸。'.repeat(400)
    h.responses.push(
      () => h.toolReply('read_document', {}, 'r1'),
      () => h.toolReply('write_document', { text: longBody }, 'w1'),
      () => h.textReply('OK'),
    )
    await engine.send('写一段长正文')

    const reply = engine.getSnapshot().messages.find(m => m.role === 'assistant')!
    const items = parseTrace(reply.trace)
    expect(items.map(i => [i.title, i.status, i.tone])).toEqual([
      ['轮次指令', undefined, 'normal'],
      ['读取文档 · read_document', '调用', 'normal'],
      ['工具结果 · 读取文档', '已返回', 'ok'],
      ['写入正文 · write_document', '写入', 'normal'],
      ['工具结果 · 写入正文', '已保存', 'ok'],
      ['最终回复', '已回复', 'ok'],
    ])
    expect(items[2].body).toContain('写一段长正文')
    expect(items[3].body).toBe(longBody)
    expect(items[4].summary).toContain(`${longBody.length} 字`)
    expect(items[5].body).toBe('OK')
    expect(JSON.stringify(items)).not.toContain('sk-real-secret-999999')
  })

  it('保留部分失败记录并准确标示未调工具、参数不完整、保存失败与超出轮次', () => {
    const refused = parseTrace([
      { role: 'user', content: '请处理本轮文档。' },
      { role: 'assistant', content: '我无法处理该请求。' },
    ])
    expect(refused[1]).toMatchObject({ title: '最终回复', status: '未调工具', tone: 'error', body: '我无法处理该请求。' })

    const partialWrite = parseTrace([
      { role: 'user', content: '请处理本轮文档。' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'w1', type: 'function', function: { name: 'write_document', arguments: '{"text":"半截未闭合' } }] },
    ])
    expect(partialWrite[1]).toMatchObject({ title: '写入正文 · write_document', status: '参数不完整', tone: 'error' })
    expect(partialWrite[1].body).toContain('半截未闭合')

    const saveFailedAndExtra = parseTrace([
      { role: 'user', content: '请处理本轮文档。' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'w1', type: 'function', function: { name: 'write_document', arguments: JSON.stringify({ text: '正文内容' }) } }] },
      { role: 'tool', tool_call_id: 'w1', content: JSON.stringify({ saved: false }) },
      { role: 'assistant', content: null, tool_calls: [{ id: 'r2', type: 'function', function: { name: 'read_document', arguments: '{}' } }] },
    ])
    expect(saveFailedAndExtra[2]).toMatchObject({ title: '工具结果 · 写入正文', status: '保存失败', tone: 'error' })
    expect(saveFailedAndExtra[3]).toMatchObject({ title: '读取文档 · read_document', status: '超出轮次', tone: 'error' })

    const multiCall = parseTrace([
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'r1', type: 'function', function: { name: 'read_document', arguments: '{}' } },
          { id: 'w1', type: 'function', function: { name: 'write_document', arguments: JSON.stringify({ text: '并发正文' }) } },
        ],
      },
    ])
    expect(multiCall[0]).toMatchObject({ title: '工具调用 · read_document + write_document', status: '多工具调用', tone: 'error', body: '并发正文' })
  })

  it('兼容历史旧格式 trace 与单参 traceLabel', () => {
    const legacy = [
      { name: 'read_file', status: 'ok', path: 'notes/a.md', apiKey: 'sk-1234567890abcdef' },
      { tool: 'save_draft', status: 'error', summary: '写入失败', text: '旧格式正文' },
    ]
    const items = parseTrace(legacy)
    expect(items[0]).toMatchObject({ title: '写作模式 · 读取', status: 'ok', tone: 'ok', summary: 'notes/a.md' })
    expect(items[0].details.apiKey).toBe('••••')
    expect(items[1]).toMatchObject({ title: '写作模式 · 写入', status: 'error', tone: 'error', body: '旧格式正文' })
    expect(traceLabel({ role: 'tool', content: JSON.stringify({ saved: true }) })).toBe('工具结果 · 写入正文')
    expect(traceLabel({ role: 'assistant', content: 'OK' })).toBe('最终回复')
  })
})

describe('成环的 parentId', () => {
  it('不会死循环，环上的消息只取一次', () => {
    const state = example()
    const messages = state.messages.map(m => (m.id === '1' ? { ...m, parentId: '5' } : m))
    const conv = conversation({ ...state, messages })
    expect(conv.path.map(m => m.id).sort()).toEqual(['1', '2', '3', '5'])
    expect(() => layout(conv)).not.toThrow()
  })
})

describe('agoText', () => {
  it('7 天内显示多久以前，更早显示日期，跨年显示年和月', () => {
    const now = new Date(2026, 2, 19, 9, 30).getTime()
    const minute = 60_000
    const hour = 60 * minute
    const day = 24 * hour
    const cases: [number, string][] = [
      [now + 5 * minute, '刚刚'], [now - minute + 1, '刚刚'],
      [now - minute, '1 分钟'], [now - hour + 1, '59 分钟'],
      [now - hour, '1 小时'], [now - day + 1, '23 小时'],
      [now - day, '1 天'], [now - 7 * day + 1, '6 天'],
      [now - 7 * day, '03/12'], [new Date(2026, 0, 1).getTime(), '01/01'],
      [new Date(2025, 11, 31, 23, 59).getTime(), '2025/12'],
    ]
    for (const [at, text] of cases) expect(agoText(at, now)).toBe(text)
  })
})
