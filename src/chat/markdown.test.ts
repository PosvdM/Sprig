import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Markdown } from './Markdown'

const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }))

describe('紧贴文字和标点的标记', () => {
  it.each([
    ['还有*“早点回来，路上小心”*。连我自己', '还有<em>“早点回来，路上小心”</em>。连我自己'],
    ['**注意：**请先保存', '<strong>注意：</strong>请先保存'],
    ['他说*（小声）*好', '他说<em>（小声）</em>好'],
    ['普通*强调*文字', '普通<em>强调</em>文字'],
  ])('%s', (text, shown) => {
    expect(html(text)).toBe(`<p>${shown}</p>`)
  })

  it('不影响没有配对的符号、转义、代码和英文', () => {
    for (const text of ['*没有收尾“文字”', '2 * 3 * 4', 'snake_case_name']) expect(html(text)).toBe(`<p>${text}</p>`)
    expect(html('\\*“转义”\\*的')).toBe('<p>*“转义”*的</p>')
    expect(html('`*“代码”*里`')).toBe('<p><code>*“代码”*里</code></p>')
    expect(html('a*"b"*c')).toBe('<p>a*&quot;b&quot;*c</p>')
  })

  it('表示语气和范围的波浪号不当成删除线', () => {
    for (const text of ['“嗯~”她应了一声，“知道啦~”然后转身。', '来嘛~快点~', '主人~♡ 想你了~♡', '“好哒~~”她笑着说，“快来嘛~~”', '10~20元，30~40元']) expect(html(text)).toBe(`<p>${text}</p>`)
    expect(html('原价~~一百~~八十')).toBe('<p>原价<del>一百</del>八十</p>')
  })
})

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
