import { memo, useRef, useState, type ReactNode } from 'react'
import ReactMarkdown, { type Components, type Options } from 'react-markdown'
import remarkCjk from 'remark-cjk-friendly'
import remarkGfm from 'remark-gfm'
import { Check, Copy } from 'lucide-react'

const SAFE_LINK = /^(https?:|mailto:)/i

function CodeBlock({ children }: { children?: ReactNode }) {
  const ref = useRef<HTMLPreElement>(null)
  const [copied, setCopied] = useState(false)
  const copy = () => {
    const text = ref.current?.textContent?.replace(/\n$/, '') ?? ''
    navigator.clipboard?.writeText(text).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    }, () => {})
  }
  const label = copied ? '已复制代码' : '复制代码'
  return (
    <div className="ch-code">
      <pre ref={ref}>{children}</pre>
      <button type="button" className="ch-code-copy" aria-label={label} title={label} onClick={copy}>
        {copied ? <Check size={14} /> : <Copy size={14} />}
      </button>
    </div>
  )
}

// 回复来自模型，链接只放行网页和邮件地址，图片不加载，避免向外部地址发请求。
const components: Components = {
  a: ({ href, children }) =>
    href && SAFE_LINK.test(href)
      ? <a href={href} target="_blank" rel="noopener noreferrer nofollow" title={href}>{children}</a>
      : <span className="ch-deadlink">{children}</span>,
  img: ({ alt }) => <span className="ch-imgalt">［图片{alt ? `：${alt}` : ''}］</span>,
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
}

/**
 * 按 CommonMark 的规则，标记紧贴着文字、另一侧是标点时不生效，如 `他说*“好”*。`。中文的词之间没有空格，这种写法很常见，
 * remarkCjk 让它照常显示为强调。代价是紧贴括号的乘号也会当成标记，如 `长*（宽+高）*2`。
 *
 * `~` 和 `~~` 常用来表示语气和范围，如 `“好哒~”`、`10~20元`，成对出现时会误当成删除线。所以单个 `~` 不作标记，
 * `~~` 紧贴标点时也不放宽。
 */
const plugins: Options['remarkPlugins'] = [[remarkGfm, { singleTilde: false }], remarkCjk]

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return <ReactMarkdown remarkPlugins={plugins} skipHtml components={components}>{text}</ReactMarkdown>
})
