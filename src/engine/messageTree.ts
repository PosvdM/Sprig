import type { Message } from '../contracts'

/** Whether later requests carry a reply. One that failed or was stopped without any text is left out. */
export const isCarried = (reply: Message) => reply.status === 'done' || (reply.status !== 'pending' && Boolean(reply.text.trim()))

/**
 * The turns of a path that a request below it carries, in order, each as its question and reply. A
 * question without a reply, or with one that is left out, is left out as well. The chat view marks
 * the messages that are missing here.
 */
export function carriedTurns(path: readonly Message[]): [question: Message, reply: Message][] {
  const turns: [Message, Message][] = []
  for (let i = 0; i + 1 < path.length; i++) {
    const [question, reply] = [path[i], path[i + 1]]
    if (question.role === 'user' && reply.role === 'assistant' && isCarried(reply)) turns.push([question, reply])
  }
  return turns
}

/**
 * The question that ends a path without having been answered: it has no reply, or one that is left out.
 * A new question is added beside it instead of below it.
 */
export function openQuestion(path: readonly Message[]): Message | undefined {
  const last = path.at(-1)
  const question = last?.role === 'assistant' && !isCarried(last) ? path.at(-2) : last
  return question?.role === 'user' ? question : undefined
}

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
