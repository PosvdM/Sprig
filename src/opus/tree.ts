import type { Message, Snapshot, Topic } from '../contracts'

export type TreeNode = { message: Message; children: TreeNode[] }
export type Conversation = {
  topic: Topic | undefined
  path: Message[]
  onPath: Set<string>
  siblings: (m: Message) => Message[]
  roots: TreeNode[]
  count: number
}

const byTime = (a: Message, b: Message) => a.updated - b.updated || a.id.localeCompare(b.id)

/** 只取当前话题的未删除消息，从 topic.leafId 沿 parentId 回溯得到显示路径。 */
export function conversation(state: Snapshot): Conversation {
  const topic = state.topics.find(t => t.id === state.topicId && !t.deleted)
  const messages = topic ? state.messages.filter(m => !m.deleted && m.topicId === topic.id) : []
  const byId = new Map(messages.map(m => [m.id, m]))
  const kids = new Map<string | null, Message[]>()
  for (const m of messages) {
    const parent = m.parentId && byId.has(m.parentId) ? m.parentId : null
    const list = kids.get(parent) ?? []
    list.push(m)
    kids.set(parent, list)
  }
  for (const list of kids.values()) list.sort(byTime)
  const path: Message[] = []
  const seen = new Set<string>()
  let id = topic?.leafId ?? null
  while (id && byId.has(id) && !seen.has(id)) {
    seen.add(id)
    const m = byId.get(id)!
    path.push(m)
    id = m.parentId
  }
  path.reverse()
  const build = (parent: string | null, depth: number): TreeNode[] =>
    depth > 400 ? [] : (kids.get(parent) ?? []).map(message => ({ message, children: build(message.id, depth + 1) }))
  return {
    topic,
    path,
    onPath: seen,
    siblings: m => kids.get(m.parentId && byId.has(m.parentId) ? m.parentId : null) ?? [m],
    roots: build(null, 0),
    count: messages.length,
  }
}

const SENSITIVE = /key|token|secret|auth|password|passwd|cookie|session|credential|signature|header/i

/** 递归隐藏工具明细中的密钥、请求头等传输信息，并截断过长字符串。 */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '…'
  if (typeof value === 'string') return value.length > 4000 ? value.slice(0, 4000) + ' …（已截断）' : value
  if (Array.isArray(value)) return value.slice(0, 200).map(v => redact(v, depth + 1))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = SENSITIVE.test(k) ? '••••' : redact(v, depth + 1)
    return out
  }
  return value
}

export function traceLabel(entry: Record<string, unknown>): string {
  const raw = [entry.name, entry.tool, entry.type, entry.kind, entry.action].find(v => typeof v === 'string') as string | undefined
  if (!raw) return '工具调用'
  if (/write|save|put/i.test(raw)) return 'Gemini 模式 · 写入'
  if (/read|get|load|fetch/i.test(raw)) return 'Gemini 模式 · 读取'
  return raw.length > 40 ? raw.slice(0, 40) + '…' : raw
}

export function preview(text: string, n = 22): string {
  const s = text.replace(/\s+/g, ' ').trim()
  return s ? (s.length > n ? s.slice(0, n) + '…' : s) : '（空）'
}
