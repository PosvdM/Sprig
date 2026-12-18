import { describe, expect, it } from 'vitest'
import { hasTraceIssue, labelTraceEntry, parseSharedTrace, redactTraceString, redactTraceValue, traceSignature } from './trace'

function makeOkSixSteps(body = '第一段正文。\n\n第二段正文。'): Record<string, unknown>[] {
  return [
    { role: 'user', content: '请处理本轮文档。' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read_document', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'r1', content: JSON.stringify({ request: '写一段海边车站' }) },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'w1', type: 'function', function: { name: 'write_document', arguments: JSON.stringify({ text: body }) } }],
    },
    { role: 'tool', tool_call_id: 'w1', content: JSON.stringify({ saved: true, characters: body.length }) },
    { role: 'assistant', content: 'OK' },
  ]
}

describe('shared trace helpers', () => {
  it('handles undefined, empty arrays, and malformed items safely', () => {
    expect(parseSharedTrace(undefined)).toEqual([])
    expect(parseSharedTrace([])).toEqual([])
    expect(hasTraceIssue(undefined)).toBe(false)
    expect(hasTraceIssue([])).toBe(false)
    expect(traceSignature(undefined)).toBe('')
    expect(traceSignature([])).toBe('')
  })

  it('detects issues without false positives on valid 6-step traces', () => {
    const longBody = '长正文段落。'.repeat(2000)
    const ok = makeOkSixSteps(longBody)
    expect(hasTraceIssue(ok)).toBe(false)

    // 未调工具直接回复
    expect(hasTraceIssue([{ role: 'user', content: '指令' }, { role: 'assistant', content: '拒绝' }])).toBe(true)
    // 空最终回复
    expect(hasTraceIssue([...ok.slice(0, 5), { role: 'assistant', content: '   ' }])).toBe(true)
    // 保存失败
    expect(
      hasTraceIssue([
        ...ok.slice(0, 4),
        { role: 'tool', tool_call_id: 'w1', content: JSON.stringify({ saved: false }) },
      ])
    ).toBe(true)
    // write_document 参数不完整（无 saved:true）
    expect(
      hasTraceIssue([
        ok[0],
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'w1', type: 'function', function: { name: 'write_document', arguments: '{"text":"半截' } }],
        },
      ])
    ).toBe(true)
    // 多工具调用
    expect(
      hasTraceIssue([
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'r1', type: 'function', function: { name: 'read_document', arguments: '{}' } },
            { id: 'w1', type: 'function', function: { name: 'write_document', arguments: '{"text":"x"}' } },
          ],
        },
      ])
    ).toBe(true)
    // 保存后超出轮次继续调用工具
    expect(
      hasTraceIssue([
        ...ok.slice(0, 5),
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'r2', type: 'function', function: { name: 'read_document', arguments: '{}' } }],
        },
      ])
    ).toBe(true)
    // 历史旧格式状态
    expect(hasTraceIssue([{ tool: 'read_file', status: 'ok' }])).toBe(false)
    expect(hasTraceIssue([{ tool: 'write_file', status: 'failed' }])).toBe(true)
  })

  it('updates traceSignature on in-place array push and field mutation while staying stable when unchanged', () => {
    const trace = makeOkSixSteps('初始正文')
    const sig1 = traceSignature(trace)
    expect(traceSignature(trace)).toBe(sig1)

    // 等长原地修改最终回复
    ;(trace[5] as any).content = 'NO'
    const sig2 = traceSignature(trace)
    expect(sig2).not.toBe(sig1)

    // 原地修改 write_document 参数
    ;(trace[3] as any).tool_calls[0].function.arguments = JSON.stringify({ text: '修订后的正文' })
    const sig3 = traceSignature(trace)
    expect(sig3).not.toBe(sig2)

    // 原地 push 新项
    trace.push({ role: 'assistant', content: '补充' })
    const sig4 = traceSignature(trace)
    expect(sig4).not.toBe(sig3)
  })

  it('redacts secrets and local paths while preserving readable long write_document body', () => {
    const longBody = '开头：' + '正文内容。'.repeat(600) + ' 结尾包含 sk-1234567890abcdef 和 C:\\Users\\Alice\\a.txt'
    const entries = parseSharedTrace(makeOkSixSteps(longBody))
    expect(entries).toHaveLength(6)
    expect(entries[3].body).toContain('开头：')
    expect(entries[3].body).not.toContain('sk-1234567890abcdef')
    expect(entries[3].body).not.toContain('Alice')
    expect(entries[3].body!.length).toBeGreaterThan(2500)

    const redacted = redactTraceValue({
      authorization: 'Bearer tok_123456',
      note: 'https://user:pass@example.invalid /home/bob/key',
    }) as Record<string, unknown>
    expect(redacted.authorization).toBe('[已隐藏]')
    expect(String(redacted.note)).not.toContain('user:pass')
    expect(String(redacted.note)).not.toContain('/home/bob')
    expect(redactTraceString('Bearer abcdef123456')).toBe('Bearer [已隐藏]')
    expect(labelTraceEntry({ role: 'tool', content: JSON.stringify({ request: 'x' }) })).toBe('工具结果 · 读取文档')
  })
})
