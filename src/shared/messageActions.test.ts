import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageItem } from '../chat/MessageItem'
import type { Message } from '../contracts'
import {
  formatCacheUsage,
  formatMessageTime,
  MessageTime,
  replyError,
  ReplyInfo,
  RetryQuestionButton,
  TURN_HINTS,
  TurnHint,
} from './MessageActions'
import { summarizePreview } from './VersionListPopover'

describe('formatMessageTime', () => {
  const at = (h: number, m: number, s = 0, day = 5) => new Date(2026, 2, day, h, m, s).getTime()

  it('shows when a question was sent', () => {
    const out = formatMessageTime({ role: 'user', status: 'done', sentAt: at(9, 7, 3), updated: at(9, 8) }, at(12, 0))
    expect(out?.text).toBe('09:07')
    expect(out?.title).toBe('2026/03/05 09:07:03 发送')
  })

  it('adds the day on another day and the year in another year', () => {
    const text = (now: Date) => formatMessageTime({ role: 'user', status: 'done', sentAt: at(23, 59), updated: at(23, 59) }, now.getTime())?.text
    expect(text(new Date(2026, 2, 5))).toBe('23:59')
    expect(text(new Date(2026, 2, 6))).toBe('03/05 23:59')
    expect(text(new Date(2026, 11, 31, 23, 59))).toBe('03/05 23:59')
    expect(text(new Date(2027, 2, 5))).toBe('2026/03/05 23:59')
  })

  it('shows when a reply ended, with its start and duration in the title', () => {
    const reply = { role: 'assistant' as const, sentAt: at(13, 38, 20) + 900, updated: at(15, 0) }
    const out = formatMessageTime({ ...reply, status: 'done', finishedAt: at(13, 39, 5) + 100 }, at(16, 0))
    expect(out?.text).toBe('13:39')
    expect(out?.title).toBe('2026/03/05 13:38:20 发送，13:39:05 完成，用时 45 秒')
    const title = (status: Message['status'], finishedAt: number) => formatMessageTime({ ...reply, status, finishedAt })?.title
    expect(title('error', at(13, 40, 38))).toBe('2026/03/05 13:38:20 发送，13:40:38 中断，用时 2 分 18 秒')
    expect(title('cancelled', at(13, 40, 20))).toBe('2026/03/05 13:38:20 发送，13:40:20 停止，用时 2 分')
    expect(title('done', at(14, 38, 20))).toBe('2026/03/05 13:38:20 发送，14:38:20 完成，用时 1 小时')
    expect(title('done', at(0, 43, 20, 6))).toBe('2026/03/05 13:38:20 发送，2026/03/06 00:43:20 完成，用时 11 小时 5 分')
  })

  it('leaves out the start when a reply took no time or its start is unknown', () => {
    const base = { role: 'assistant' as const, status: 'done' as const, updated: at(15, 0) }
    expect(formatMessageTime({ ...base, sentAt: at(9, 7), finishedAt: at(9, 7) })?.title).toBe('2026/03/05 09:07:00 完成')
    expect(formatMessageTime({ ...base, sentAt: at(9, 8), finishedAt: at(9, 7) })?.title).toBe('2026/03/05 09:07:00 完成')
    expect(formatMessageTime({ ...base, finishedAt: at(9, 7) })?.title).toBe('2026/03/05 09:07:00 完成')
  })

  it('has no time while a reply is being generated', () => {
    expect(formatMessageTime({ role: 'assistant', status: 'pending', sentAt: at(9, 7), updated: at(9, 8) })).toBeNull()
  })

  it('falls back to updated on messages of older versions', () => {
    const stamp = new Date(2026, 10, 19, 21, 35, 0).getTime()
    const question = formatMessageTime({ role: 'user', status: 'done', updated: stamp }, stamp)
    const reply = formatMessageTime({ role: 'assistant', status: 'done', sentAt: stamp - 60_000, updated: stamp }, stamp)
    for (const out of [question, reply]) {
      expect(out?.text).toBe('21:35')
      expect(out?.title).toBe('2026/11/19 21:35:00 更新')
    }
  })

  it('returns null for invalid timestamps', () => {
    expect(formatMessageTime({ role: 'user', status: 'done', updated: Number.NaN })).toBeNull()
  })
})

describe('formatCacheUsage', () => {
  const TOOL_OR_MODE_LEAK = /read_document|write_document|工具|涩涩|普通|gemini|chat/i

  it('returns null for user messages even when cacheUsage is attached', () => {
    expect(
      formatCacheUsage({
        role: 'user',
        status: 'done',
        cacheUsage: { promptTokens: 1000, cachedTokens: 800 },
      }),
    ).toBeNull()
  })

  it('formats integer, decimal, exact-zero, exact-full, and extreme near-zero/near-full ratios', () => {
    const cases: Array<[number, number, string, string]> = [
      [0, 1000, '缓存 0%', '缓存命中 0 / 1,000 tokens'],
      [0, 1, '缓存 0%', '缓存命中 0 / 1 tokens'],
      [1000, 1000, '缓存 100%', '缓存命中 1,000 / 1,000 tokens'],
      [1, 1, '缓存 100%', '缓存命中 1 / 1 tokens'],
      [800, 1000, '缓存 80%', '缓存命中 800 / 1,000 tokens'],
      [125, 1000, '缓存 12.5%', '缓存命中 125 / 1,000 tokens'],
      [1, 3, '缓存 33.3%', '缓存命中 1 / 3 tokens'],
      [2, 3, '缓存 66.7%', '缓存命中 2 / 3 tokens'],
      [7999, 10000, '缓存 80%', '缓存命中 7,999 / 10,000 tokens'],
      [1, 1000, '缓存 0.1%', '缓存命中 1 / 1,000 tokens'],
      [1, 2000, '缓存 0.1%', '缓存命中 1 / 2,000 tokens'],
      [1, 2001, '缓存 <0.1%', '缓存命中 1 / 2,001 tokens'],
      [1, 100000, '缓存 <0.1%', '缓存命中 1 / 100,000 tokens'],
      [999, 1000, '缓存 99.9%', '缓存命中 999 / 1,000 tokens'],
      [1999, 2000, '缓存 >99.9%', '缓存命中 1,999 / 2,000 tokens'],
      [9999, 10000, '缓存 >99.9%', '缓存命中 9,999 / 10,000 tokens'],
      [1, Number.MAX_SAFE_INTEGER, '缓存 <0.1%', `缓存命中 1 / ${Number.MAX_SAFE_INTEGER.toLocaleString('en-US')} tokens`],
      [
        Number.MAX_SAFE_INTEGER - 1,
        Number.MAX_SAFE_INTEGER,
        '缓存 >99.9%',
        `缓存命中 ${(Number.MAX_SAFE_INTEGER - 1).toLocaleString('en-US')} / ${Number.MAX_SAFE_INTEGER.toLocaleString('en-US')} tokens`,
      ],
    ]
    for (const [cachedTokens, promptTokens, text, title] of cases) {
      const out = formatCacheUsage({
        role: 'assistant',
        status: 'done',
        cacheUsage: { promptTokens, cachedTokens },
      })
      expect(out).toEqual({ text, title, state: 'value' })
      expect(out?.title).not.toMatch(TOOL_OR_MODE_LEAK)
    }
  })

  it('shows placeholder when cacheUsage is missing or invalid on done assistant messages', () => {
    const invalidInputs: unknown[] = [
      undefined,
      null,
      '80%',
      [],
      { promptTokens: 0, cachedTokens: 0 },
      { promptTokens: -10, cachedTokens: 0 },
      { promptTokens: 100, cachedTokens: -1 },
      { promptTokens: 100, cachedTokens: 101 },
      { promptTokens: 100.5, cachedTokens: 50 },
      { promptTokens: 100, cachedTokens: 50.5 },
      { promptTokens: Number.NaN, cachedTokens: 0 },
      { promptTokens: Number.POSITIVE_INFINITY, cachedTokens: 0 },
      { promptTokens: Number.MAX_SAFE_INTEGER + 1, cachedTokens: 0 },
      { promptTokens: '100', cachedTokens: '80' },
    ]
    for (const cacheUsage of invalidInputs) {
      const out = formatCacheUsage({
        role: 'assistant',
        status: 'done',
        cacheUsage,
      })
      expect(out?.text).toBe('缓存 —')
      expect(out?.state).toBe('none')
      expect(out?.title).toBeTruthy()
      expect(out?.title).not.toMatch(TOOL_OR_MODE_LEAK)
    }
  })

  it('ignores cacheUsage on non-done assistant messages and shows placeholder', () => {
    for (const status of ['pending', 'error', 'cancelled'] as const) {
      const out = formatCacheUsage({
        role: 'assistant',
        status,
        cacheUsage: { promptTokens: 1000, cachedTokens: 800 },
      })
      expect(out?.text).toBe('缓存 —')
      expect(out?.state).toBe('none')
      expect(out?.title).toBeTruthy()
      expect(out?.title).not.toMatch(TOOL_OR_MODE_LEAK)
    }
  })
})

describe('time and details of a message', () => {
  const stamp = new Date(2026, 2, 5, 9, 7, 0).getTime()
  const question: Message = { id: 'm1', updated: stamp, sentAt: stamp, topicId: 't1', parentId: null, role: 'user', text: '你好', status: 'done', mode: 'chat' }
  const reply: Message = { ...question, role: 'assistant', finishedAt: stamp, reasoningEffort: 'high', cacheUsage: { promptTokens: 1200, cachedTokens: 960 } }
  /** The text of the rendered element and the titles in it. */
  const render = (node: ReturnType<typeof createElement>) => {
    const html = renderToStaticMarkup(node)
    return { text: [...html.matchAll(/>([^<]+)</g)].map(m => m[1]), titles: [...html.matchAll(/title="([^"]*)"/g)].map(m => m[1]) }
  }

  beforeEach(() => { vi.useFakeTimers({ now: new Date(2026, 2, 5, 12) }) })
  afterEach(() => { vi.useRealTimers() })

  it('shows only the time with a question', () => {
    expect(render(createElement(MessageTime, { message: { ...question, cacheUsage: { promptTokens: 100, cachedTokens: 80 } } })).text).toEqual(['09:07'])
  })

  it('shows the time, model, effort and cache hit rate at the end of a reply', () => {
    const { text, titles } = render(createElement(ReplyInfo, { message: reply, model: 'neon', provider: 'Magpie' }))
    expect(text).toEqual(['09:07', 'neon', '高', '缓存 80%'])
    expect(titles).toEqual(['2026/03/05 09:07:00 完成', 'neon · Magpie', '请求的思考等级 · 高（high）', '缓存命中 960 / 1,200 tokens'])
    expect(render(createElement(ReplyInfo, { message: { ...reply, reasoningEffort: undefined, cacheUsage: undefined }, model: 'neon' })).text).toEqual(['09:07', 'neon', '缓存 —'])
  })

  it('leaves out the model and effort of a comparison card, which shows them at the top', () => {
    expect(render(createElement(ReplyInfo, { message: reply })).text).toEqual(['09:07', '缓存 80%'])
  })

  it('still shows the cache hit rate when the time is invalid', () => {
    expect(render(createElement(ReplyInfo, { message: { ...reply, finishedAt: undefined, updated: Number.NaN } })).text).toEqual(['缓存 80%'])
  })
})

describe('replyError', () => {
  it('只在指定了档位且服务商返回参数错误时提示改回默认', () => {
    const error = '请求失败（HTTP 422）'
    expect(replyError({ mode: 'chat', error, reasoningEffort: 'high' }).text).toContain('改回默认')
    expect(replyError({ mode: 'chat', error })).toEqual({ text: error })
    expect(replyError({ mode: 'gemini', error: '请求失败（HTTP 500）', reasoningEffort: 'low' }).text).not.toContain('改回默认')
  })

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
      expect(replyError({ mode: 'gemini', error })).toEqual({ text: '回复未完成，请重试。' })
    }
  })

  it('写作模式里把模型没有写入正文时的原话和错误说明分开', () => {
    const trace = [{ role: 'user', content: '指令' }, { role: 'assistant', content: ' \n\n　　抱歉，我不能写这个。\n\n可以换个方向。 \n' }]
    const shown = { text: '模型没有写入正文，模型回复如下', said: '　　抱歉，我不能写这个。\n\n可以换个方向。' }
    for (const error of ['模型没有读取文档，直接回复了内容', '模型没有写入正文，直接回复了内容']) {
      expect(replyError({ mode: 'gemini', error, trace })).toEqual(shown)
      expect(replyError({ mode: 'gemini', error, trace: trace.slice(0, 1) })).toEqual({ text: '回复未完成，请重试。' })
      expect(replyError({ mode: 'gemini', error, trace: [{ role: 'assistant', content: ' \n ' }] })).toEqual({ text: '回复未完成，请重试。' })
      expect(replyError({ mode: 'chat', error, trace })).toEqual({ text: error })
    }
    // 其他错误的最后一步是工具调用或保存回执，不是回复。
    expect(replyError({ mode: 'gemini', error: '模型调用工具的顺序不对', trace })).toEqual({ text: '回复未完成，请重试。' })
    expect(replyError({ mode: 'gemini', error: '无法连接服务', trace })).toEqual({ text: '无法连接服务' })
  })

  it('keeps actionable errors and chat-mode errors intact', () => {
    expect(replyError({ mode: 'gemini', error: '请先在设置中填写 API Key' })).toEqual({ text: '请先在设置中填写 API Key' })
    expect(replyError({ mode: 'gemini', error: 'HTTP 502' })).toEqual({ text: 'HTTP 502' })
    expect(replyError({ mode: 'chat', error: '请求失败' })).toEqual({ text: '请求失败' })
    expect(replyError({ mode: 'chat' })).toEqual({ text: '回复生成失败，请重试。' })
  })
})

describe('a reply that wrote no text', () => {
  const failed = (said: string, error = '模型没有写入正文，直接回复了内容'): Message => ({
    id: 'a1', updated: 1, topicId: 't1', parentId: 'q1', role: 'assistant', text: '', status: 'error', mode: 'gemini', error, trace: [{ role: 'assistant', content: said }],
  })
  const render = (message: Message) => renderToStaticMarkup(createElement(MessageItem, {
    message, selected: true, meta: { compare: false, index: 0 }, model: 'neon', busy: false, editing: false, copied: false, menuOpen: false, retryable: true,
    gallery: {} as never, on: {} as never,
  }))

  it('quotes the reply as plain text below the error', () => {
    const html = render(failed('**抱歉**\n\n<b>不能写</b> [链接](https://example.com) sk-abcdefghijklmnop'))
    expect(html).toContain('<p class="ch-msg-err">模型没有写入正文，模型回复如下</p>'
      + '<blockquote class="ch-said">**抱歉**\n\n&lt;b&gt;不能写&lt;/b&gt; [链接](https://example.com) ••••</blockquote>')
    expect(html).toContain('<div class="ch-md"></div>')
    expect(html).not.toContain('<a ')
  })

  it('quotes nothing for other errors', () => {
    const html = render(failed('抱歉', '请求失败（HTTP 500）'))
    expect(html).toContain('<p class="ch-msg-err">请求失败（HTTP 500）</p>')
    expect(html).not.toContain('ch-said')
  })

  it('is previewed on one line, with secrets hidden before it is cut', () => {
    expect(summarizePreview(failed('抱歉。\n\n换个方向。'))).toBe('出错，模型回复：抱歉。 换个方向。')
    expect(summarizePreview(failed('字'.repeat(65) + ' sk-abcdefghijklmnop'))).toBe('出错，模型回复：' + '字'.repeat(65) + ' ••••')
    expect(summarizePreview(failed('字'.repeat(80)))).toBe('出错，模型回复：' + '字'.repeat(72) + '…')
    expect(summarizePreview(failed('抱歉', '请求失败（HTTP 500）'))).toBe('出错：请求失败（HTTP 500）')
  })
})

describe('提问操作栏的重试按钮', () => {
  const question: Message = { id: 'q1', updated: 1, topicId: 't1', parentId: null, role: 'user', text: '你好', status: 'done', mode: 'chat' }
  /** 操作栏中的按钮，不可用的在名称后加星号。 */
  const buttons = (message: Message, props: { busy?: boolean; left?: 'end' | 'middle'; retryable?: boolean } = {}) => {
    const html = renderToStaticMarkup(createElement(MessageItem, {
      message, selected: true, meta: { compare: false, index: 0 }, model: 'neon', busy: false, editing: false, copied: false, menuOpen: false, retryable: true,
      gallery: {} as never, on: {} as never, ...props,
    }))
    return [...html.split('class="ch-tools"')[1].matchAll(/<button[^>]*>/g)].map(([tag]) => /aria-label="([^"]*)"/.exec(tag)![1] + (tag.includes('disabled=""') ? '*' : ''))
  }

  it('在最左侧，生成期间显示但不可用', () => {
    for (const mode of ['chat', 'gemini'] as const) {
      expect(buttons({ ...question, mode })).toEqual(['重试', '复制', '编辑', '更多操作'])
      expect(buttons({ ...question, mode }, { busy: true })).toEqual(['重试*', '复制', '编辑*', '更多操作'])
    }
    expect(buttons({ ...question, text: '', images: ['a.png'] })).toEqual(['重试', '编辑', '更多操作'])
  })

  it('不能重答的提问没有按钮，只看能否重答，不看这一轮会不会发给模型', () => {
    expect(buttons(question, { left: 'middle', retryable: false })).toEqual(['复制', '编辑', '更多操作'])
    expect(buttons(question, { retryable: false })).toEqual(['复制', '编辑', '更多操作'])
    expect(buttons(question, { left: 'middle' })).toEqual(['重试', '复制', '编辑', '更多操作'])
  })

  it('未回答的提问用「重新回答」代替，回答的按钮顺序不变', () => {
    expect(buttons(question, { left: 'end' })).toEqual(['重新回答', '复制', '切换模型回答', '编辑', '更多操作'])
    expect(buttons({ ...question, id: 'a1', parentId: 'q1', role: 'assistant' })).toEqual(['复制', '重试', '切换模型回答', '编辑', '更多操作'])
  })
})

describe('turns that requests leave out', () => {
  it('renders retry button with disabled state while busy', () => {
    const idleHtml = renderToStaticMarkup(createElement(RetryQuestionButton, { busy: false, onRetry: () => {} }))
    expect(idleHtml).toContain('sp-retry-question')
    expect(idleHtml).toContain('重新回答')
    expect(idleHtml).not.toContain('disabled=""')

    const busyHtml = renderToStaticMarkup(createElement(RetryQuestionButton, { busy: true, onRetry: () => {} }))
    expect(busyHtml).toContain('disabled=""')
    expect(busyHtml).toContain('正在生成回复')
  })

  it('says what sending a new question does at the end of the path, and that a turn in the middle is not sent', () => {
    for (const at of ['end', 'middle'] as const) {
      const html = renderToStaticMarkup(createElement(TurnHint, { at }))
      expect(html).toContain('sp-turn-hint')
      expect(html).toContain(TURN_HINTS[at])
    }
  })
})
