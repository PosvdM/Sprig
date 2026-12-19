import { describe, expect, it } from 'vitest'
import { formatMessageTime, replyError } from './MessageActions'

describe('formatMessageTime', () => {
  it('formats sentAt as MM/DD HH:mm', () => {
    const stamp = new Date(2026, 2, 5, 9, 7, 0).getTime()
    const out = formatMessageTime({ sentAt: stamp, updated: stamp + 60_000 })
    expect(out?.text).toBe('03/05 09:07')
  })

  it('falls back to updated when sentAt is absent on legacy messages', () => {
    const stamp = new Date(2026, 10, 19, 21, 35, 0).getTime()
    const out = formatMessageTime({ updated: stamp })
    expect(out?.text).toBe('11/19 21:35')
  })

  it('returns null for invalid timestamps', () => {
    expect(formatMessageTime({ updated: Number.NaN })).toBeNull()
  })
})

describe('replyError', () => {
  it('hides internal tool protocol wording in gemini mode', () => {
    const internalErrors = [
      '模型没有读取文档，直接回复了内容',
      '模型没有先单独调用 read_document',
      '模型没有写入正文，直接回复了内容',
      '模型没有写入正文',
      '模型调用工具的顺序不对',
      'write_document 的 text 参数缺失或为空',
      '正文保存失败',
      '模型在保存后继续调用工具，超出轮次',
      '模型最后的回复不是 OK',
    ]
    for (const error of internalErrors) {
      expect(replyError({ mode: 'gemini', error })).toBe('回复未完成，请重试。')
    }
  })

  it('keeps actionable errors and chat-mode errors intact', () => {
    expect(replyError({ mode: 'gemini', error: '请先在设置中填写 API Key' })).toBe('请先在设置中填写 API Key')
    expect(replyError({ mode: 'gemini', error: 'HTTP 502' })).toBe('HTTP 502')
    expect(replyError({ mode: 'chat', error: '请求失败' })).toBe('请求失败')
    expect(replyError({ mode: 'chat' })).toBe('回复生成失败，请重试。')
  })
})
