import type { Message, Snapshot, Topic } from '../contracts'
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
  if (/write|save|put/i.test(raw)) return '涩涩模式 · 写入'
  if (/read|get|load|fetch/i.test(raw)) return '涩涩模式 · 读取'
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

export function preview(text: string, n = 22): string {
  const s = text.replace(/\s+/g, ' ').trim()
  return s ? (s.length > n ? s.slice(0, n) + '…' : s) : '（空）'
}

export type TopicGroup = { label: string; topics: Topic[] }

/** 按最近更新的日期给话题分组，组内保持传入顺序，不返回空组。 */
export function groupTopics(topics: Topic[], now = Date.now()): TopicGroup[] {
  const day = new Date(now)
  day.setHours(0, 0, 0, 0)
  const startOf = (daysAgo: number) => new Date(day.getFullYear(), day.getMonth(), day.getDate() - daysAgo).getTime()
  const bounds: [string, number][] = [['今天', startOf(0)], ['昨天', startOf(1)], ['近 7 天', startOf(6)], ['更早', -Infinity]]
  const groups = bounds.map(([label]) => ({ label, topics: [] as Topic[] }))
  for (const topic of topics) groups[bounds.findIndex(([, from]) => topic.updated >= from)]?.topics.push(topic)
  return groups.filter(group => group.topics.length > 0)
}

/** 一个助手名下未删除的话题，最近更新的在前。 */
export function topicsOf(topics: Topic[], assistantId: string): Topic[] {
  return topics.filter(t => !t.deleted && t.assistantId === assistantId).sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id))
}
