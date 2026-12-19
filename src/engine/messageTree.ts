import type { Message } from '../contracts'

/** Only follow live children in this topic, including all alternate continuations. */
export function subtreeIds(messages: Message[], root: Message): Set<string> {
  const children = new Map<string, string[]>()
  for (const m of messages) {
    if (m.deleted || m.topicId !== root.topicId || !m.parentId) continue
    const ids = children.get(m.parentId) ?? []
    ids.push(m.id)
    children.set(m.parentId, ids)
  }
  const result = new Set([root.id])
  for (const id of result) {
    for (const child of children.get(id) ?? []) result.add(child)
  }
  return result
}
