import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { GenerationStage } from '../contracts'
import { countChars, elapsedSeconds } from './pending'
import { PendingState } from './PendingState'

const render = (stage?: GenerationStage, text?: string, startedAt?: number) =>
  renderToStaticMarkup(createElement(PendingState, { stage, text, startedAt, onCancel: () => undefined }))

describe('PendingState', () => {
  it('names what the reply is waiting for', () => {
    const labels: [GenerationStage | undefined, string][] = [
      [undefined, '等待模型响应'],
      ['thinking', '模型正在思考'],
      ['read', '已读取要求，等待正文'],
      ['more', '已收到 4 字，等待后续回复'],
      ['reconnecting', '连接中断，正在重试'],
    ]
    for (const [stage, label] of labels) {
      const html = render(stage, '一二\n\n三。')
      expect(html).toContain(`>${label}…<`)
      expect(html).toContain('停止本次等待')
    }
  })

  it('shows the time of the whole turn outside the live region', () => {
    const html = render('thinking', '', Date.now() - 138_200)
    expect(html).toContain('>模型正在思考</span></span><span class="sp-pending-elapsed" aria-hidden="true">')
    expect(html).toContain('共 2 分 18 秒')
  })
})

describe('countChars', () => {
  it('leaves out white space and counts a surrogate pair once', () => {
    expect(countChars('')).toBe(0)
    expect(countChars(' 你好，\n\n\u3000world 😀')).toBe(9)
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
