import { useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Check, Copy, ExternalLink, ImageOff } from 'lucide-react'
import { getSafeHref } from '../tree'

interface MarkdownViewProps {
  text: string
  streaming?: boolean
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractText).join('')
  if (node && typeof node === 'object' && 'props' in node) {
    const props = (node as { props?: { children?: ReactNode } }).props
    return extractText(props?.children)
  }
  return ''
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false)

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      // Clipboard may be unavailable in restricted webviews.
    }
  }

  return (
    <div className="sn-codeblock">
      <div className="sn-codeblock-head">
        <span className="sn-codeblock-lang">{language || 'text'}</span>
        <button
          type="button"
          className="sn-codeblock-copy"
          onClick={handleCopy}
          aria-label="复制代码"
        >
          {copied ? <Check size={13} strokeWidth={1.8} /> : <Copy size={13} strokeWidth={1.7} />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="sn-codeblock-pre">
        <code>{code}</code>
      </pre>
    </div>
  )
}

export function MarkdownView({ text, streaming }: MarkdownViewProps) {
  return (
    <div className={`sn-markdown${streaming ? ' is-streaming' : ''}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) => getSafeHref(url) ?? ''}
        components={{
          a({ href, children }) {
            const safe = getSafeHref(href)
            if (!safe) {
              return <span className="sn-md-inert-link">{children}</span>
            }
            return (
              <a
                href={safe}
                target="_blank"
                rel="noopener noreferrer nofollow"
                className="sn-md-link"
              >
                <span>{children}</span>
                <ExternalLink size={12} strokeWidth={1.75} className="sn-md-link-icon" aria-hidden="true" />
              </a>
            )
          },
          img({ alt }) {
            const label = alt?.trim() ? `已屏蔽外部图片：${alt.trim()}` : '已屏蔽外部图片'
            return (
              <span className="sn-md-blocked-img" role="img" aria-label={label}>
                <ImageOff size={13} strokeWidth={1.7} aria-hidden="true" />
                <span>{label}</span>
              </span>
            )
          },
          table({ children }) {
            return (
              <div className="sn-md-table-wrap">
                <table>{children}</table>
              </div>
            )
          },
          pre({ children }) {
            const child = Array.isArray(children) ? children[0] : children
            let language = ''
            if (child && typeof child === 'object' && 'props' in child) {
              const className = (child as { props?: { className?: string } }).props?.className ?? ''
              const match = /language-([\w-+#.]+)/.exec(className)
              if (match) language = match[1]
            }
            const rawCode = extractText(children).replace(/\n$/, '')
            return <CodeBlock language={language} code={rawCode} />
          },
          code({ className, children, ...rest }) {
            const isBlock = typeof className === 'string' && className.includes('language-')
            if (isBlock) {
              return (
                <code className={className} {...rest}>
                  {children}
                </code>
              )
            }
            return (
              <code className="sn-inline-code" {...rest}>
                {children}
              </code>
            )
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
}
