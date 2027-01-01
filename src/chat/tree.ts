import type { Message, Snapshot, Topic } from '../contracts'
import { messageText } from '../shared/messageText'
import {
  hasTraceIssue,
  labelTraceEntry,
  parseSharedTrace,
  redactTraceString,
  redactTraceValue,
  traceSignature,
  type RedactOptions,
  type TraceEntry,
  type TraceTone,
} from '../trace'

export { hasTraceIssue, traceSignature }
export type { TraceTone }
export type TraceItem = TraceEntry

export type TreeNode = { message: Message; children: TreeNode[] }
export type Conversation = {
  topic: Topic | undefined
  path: Message[]
  onPath: Set<string>
  siblings: (m: Message) => Message[]
  children: (id: string) => Message[]
  roots: TreeNode[]
  count: number
}

const byTime = (a: Message, b: Message) => (a.sentAt ?? a.updated) - (b.sentAt ?? b.updated) || a.id.localeCompare(b.id)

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
  // 逐层链接而不递归，几百轮的长对话也不会被截断；成环的数据从根部不可达，自然不会出现在树里。
  const nodes = new Map(messages.map(m => [m.id, { message: m, children: [] as TreeNode[] }]))
  for (const [parent, list] of kids) if (parent !== null) nodes.get(parent)!.children = list.map(m => nodes.get(m.id)!)
  return {
    topic,
    path,
    onPath: seen,
    siblings: m => kids.get(m.parentId && byId.has(m.parentId) ? m.parentId : null) ?? [m],
    children: id => kids.get(id) ?? [],
    roots: (kids.get(null) ?? []).map(m => nodes.get(m.id)!),
    count: messages.length,
  }
}

/**
 * 重答一条提问时传给 `engine.retry` 的消息，引擎不受理时为 `undefined`。已有回答时取其中一个，新回答是它的同级版本，
 * 取哪个结果都一样。提问本身只在位于末尾、没有任何子消息时受理。旧对话里有的提问下面直接接着另一条提问，不能重答。
 */
export function retryTarget(conv: Conversation, question: Message): Message | undefined {
  const children = conv.children(question.id)
  if (!children.length) return question.id === conv.topic?.leafId ? question : undefined
  return children.find(m => m.role === 'assistant')
}

/** 分支树中的一行：一条消息，或折叠起来的一段单线消息。 */
export type BranchRow =
  | { kind: 'node'; message: Message; onPath: boolean; leaf: boolean; forks: number }
  | { kind: 'gap'; key: string; ids: string[]; onPath: boolean }

/** 从分叉点长出的一条分支：开头消息、其后不分叉的一段，以及末端的下一层分叉。 */
export type Branch = {
  id: string
  index: number
  total: number
  onPath: boolean
  rows: BranchRow[]
  fork: Branch[]
}

/** 单线超过这个长度时折叠中间部分，只留两头，让分叉点保持在视野里。 */
export const RUN_LIMIT = 6
const KEEP_HEAD = 2
const KEEP_TAIL = 2

/**
 * 把消息树整理成按分叉嵌套的分支。分支只在有多个子消息处产生，单线不嵌套，
 * 因此长对话不会因为层数增加而向右偏移；连线由嵌套结构决定，不会接错父节点。
 * expanded 里是已展开的折叠段的 key（取折叠段第一条消息的 id）。
 */
export function layout(conv: Conversation, expanded: ReadonlySet<string> = new Set()): Branch[] {
  const leafId = conv.topic?.leafId ?? null
  const children = new Map<string, TreeNode[]>()
  const seen = new Set<string>()
  const branch = (nodes: TreeNode[], depth: number): Branch[] =>
    depth > 200 ? [] : nodes.filter(n => !seen.has(n.message.id)).map((head, index, list) => {
      const run: TreeNode[] = []
      let cur: TreeNode | undefined = head
      while (cur && !seen.has(cur.message.id)) {
        seen.add(cur.message.id)
        run.push(cur)
        children.set(cur.message.id, cur.children)
        cur = cur.children.length === 1 ? cur.children[0] : undefined
      }
      const tail = run[run.length - 1]
      const node = (n: TreeNode): BranchRow => ({
        kind: 'node',
        message: n.message,
        onPath: conv.onPath.has(n.message.id),
        leaf: n.message.id === leafId,
        forks: n.children.length > 1 ? n.children.length : 0,
      })
      let rows: BranchRow[] = run.map(node)
      const hidden = run.slice(KEEP_HEAD, run.length - KEEP_TAIL)
      if (run.length > RUN_LIMIT && !expanded.has(hidden[0].message.id) && !hidden.some(n => n.message.id === leafId)) {
        rows = [
          ...run.slice(0, KEEP_HEAD).map(node),
          { kind: 'gap', key: hidden[0].message.id, ids: hidden.map(n => n.message.id), onPath: conv.onPath.has(hidden[0].message.id) },
          ...run.slice(run.length - KEEP_TAIL).map(node),
        ]
      }
      return {
        id: head.message.id,
        index,
        total: list.length,
        onPath: conv.onPath.has(head.message.id),
        rows,
        fork: tail.children.length > 1 ? branch(tail.children, depth + 1) : [],
      }
    })
  return branch(conv.roots, 0)
}

/** 分支数，即没有后续消息的末端数。 */
export function leafCount(conv: Conversation): number {
  let n = 0
  const stack = [...conv.roots]
  const seen = new Set<string>()
  while (stack.length) {
    const x = stack.pop()!
    if (seen.has(x.message.id)) continue
    seen.add(x.message.id)
    if (x.children.length) stack.push(...x.children)
    else n++
  }
  return n
}

const REDACT: RedactOptions = {
  fieldMask: '••••',
  credentialMask: '••••',
  keyMask: '••••',
  pathMask: '[本机目录]',
  depthLimitMask: '…',
  maxLength: 4000,
  maxArrayLength: 200,
  truncateSuffix: n => ` …（已截断，共 ${n} 字）`,
}

/** 隐藏字符串中可能出现的密钥、鉴权头、带凭据地址和本机用户目录，并限制显示长度。 */
export function redactText(input: string, maxLength = 4000): string {
  return redactTraceString(input, REDACT, maxLength)
}

/** 递归隐藏工具明细中的密钥、请求头等传输信息，并截断过长字符串。 */
export function redact(value: unknown, depth = 0): unknown {
  return redactTraceValue(value, REDACT, depth)
}

function legacyLabel(entry: Record<string, unknown>): string {
  const raw = [entry.name, entry.tool, entry.type, entry.kind, entry.action].find(v => typeof v === 'string') as string | undefined
  if (!raw) return '工具调用'
  if (/write|save|put/i.test(raw)) return '写作模式 · 写入'
  if (/read|get|load|fetch/i.test(raw)) return '写作模式 · 读取'
  return raw.length > 40 ? raw.slice(0, 40) + '…' : raw
}

export function traceLabel(entry: Record<string, unknown>): string {
  return labelTraceEntry(entry, legacyLabel)
}

/** 将真实引擎的 OpenAI wire trace 以及历史旧格式统一整理为可阅读、已脱敏的步骤列表。 */
export function parseTrace(trace: Record<string, unknown>[] | undefined): TraceItem[] {
  return parseSharedTrace(trace, {
    redact: REDACT,
    summaryLength: 48,
    writeSummaryLength: 38,
    legacyTitle: raw => legacyLabel(raw),
  })
}

export function preview(message: Message, n: number): string {
  const s = messageText(message)
  return s ? (s.length > n ? s.slice(0, n) + '…' : s) : '（空）'
}

/** 话题多久以前更新过。超过 7 天显示日期。 */
export function agoText(at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时`
  if (hours < 24 * 7) return `${Math.floor(hours / 24)} 天`
  const date = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  const month = pad(date.getMonth() + 1)
  return date.getFullYear() === new Date(now).getFullYear() ? `${month}/${pad(date.getDate())}` : `${date.getFullYear()}/${month}`
}

/** 一个助手名下未删除的话题，最近更新的在前。 */
export function topicsOf(topics: Topic[], assistantId: string): Topic[] {
  return topics.filter(t => !t.deleted && t.assistantId === assistantId).sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id))
}
