import { describe, expect, it } from 'vitest'
import { elapsedSeconds, resolvePendingStage } from './pending'

describe('resolvePendingStage', () => {
  it('returns chat waiting stage for normal chat mode', () => {
    expect(resolvePendingStage('chat')).toEqual({
      phase: 'chat-waiting',
      label: '正在等待回复',
    })
  })

  it('tracks gemini mode before read_document, after read_document, and after write_document', () => {
    expect(resolvePendingStage('gemini', undefined, false)).toEqual({
      phase: 'gemini-read',
      label: '正在读取文档',
      step: 1,
      total: 3,
    })

    const afterRead = [
      { role: 'user', content: '请处理本轮文档。' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_document', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: '{"request":"hi"}' },
    ]
    expect(resolvePendingStage('gemini', afterRead, false)).toEqual({
      phase: 'gemini-write',
      label: '正在生成正文',
      step: 2,
      total: 3,
    })

    const afterWrite = [
      ...afterRead,
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c2', type: 'function', function: { name: 'write_document', arguments: '{"text":"hello"}' } }],
      },
    ]
    expect(resolvePendingStage('gemini', afterWrite, true)).toEqual({
      phase: 'gemini-confirm',
      label: '正在确认完成',
      step: 3,
      total: 3,
    })
  })
})

describe('elapsedSeconds', () => {
  it('computes non-negative whole seconds', () => {
    expect(elapsedSeconds(1000, 1000)).toBe(0)
    expect(elapsedSeconds(1000, 1999)).toBe(0)
    expect(elapsedSeconds(1000, 2000)).toBe(1)
    expect(elapsedSeconds(1000, 9500)).toBe(8)
    expect(elapsedSeconds(5000, 4000)).toBe(0)
  })
})
