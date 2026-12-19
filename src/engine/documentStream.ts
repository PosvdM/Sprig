/**
 * Preview the single text argument in the write_document schema. readReply accumulates
 * arguments, so resume at the first unconsumed character. Never show an incomplete escape,
 * an unmatched high surrogate, or a subsequent field. The final JSON is validated separately.
 */
export function documentPreview() {
  let offset = 0
  let text = ''
  let closed = false
  return (args: string) => {
    if (!offset) {
      const start = /^\s*\{\s*"text"\s*:\s*"/.exec(args)
      if (!start) return ''
      offset = start[0].length
    }
    while (!closed && offset < args.length) {
      const ch = args[offset]
      if (ch === '"' || ch < ' ') {
        closed = true
      } else if (ch === '\\') {
        const end = offset + (args[offset + 1] === 'u' ? 6 : 2)
        if (end > args.length) break
        try {
          text += JSON.parse('"' + args.slice(offset, end) + '"')
          offset = end
        } catch {
          closed = true
        }
      } else {
        text += ch
        offset++
      }
    }
    return /[\uD800-\uDBFF]$/.test(text) ? text.slice(0, -1) : text
  }
}
