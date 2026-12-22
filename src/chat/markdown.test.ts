import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Markdown } from './Markdown'

const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }))

describe('回复中的链接和图片', () => {
  it('只放行网页和邮件地址', () => {
    for (const url of ['https://example.com/path?a=1', 'http://localhost:1522', 'mailto:test@example.com']) expect(html(`[链接](${url})`)).toContain(`href="${url}"`)
    for (const url of ['javascript:alert(1)', 'JAVASCRIPT:void(0)', 'data:text/html,x', 'vbscript:msgbox(1)', '/relative/path', '#section']) {
      const out = html(`[链接](${url})`)
      expect(out).toContain('链接')
      expect(out).not.toContain('href=')
    }
  })

  it('不加载图片，不渲染 HTML', () => {
    const out = html('![图](https://example.com/a.png)\n\n<img src="https://example.com/b.png">')
    expect(out).not.toContain('<img')
    expect(out).toContain('图片')
  })
})
