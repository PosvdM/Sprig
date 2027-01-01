import { describe, expect, it } from 'vitest'
import type { Assistant, Library, Message, Platform, Preset, Provider, Snapshot, Topic } from '../contracts'
import { createEngine } from '../engine'
import { canonicalizeBuiltins, defaultPreset, LEGACY_PRESET_NAME, LEGACY_WRITING, mergeLibrary, normalize } from '../engine/library'
import { conversation, topicsOf } from '../chat/tree'
import { mergeLibraries } from './merge'
import { CONFLICT_LABEL, RECOVERED_LABEL, pickRowWinner } from './recovery'
import { parseRemoteLibraryDocument, serializeLibraryDocument } from './schema'
import { memoryImages } from '../platform/images'

const provider = (o: Partial<Provider> = {}): Provider => ({ id: 'p1', updated: 10, name: '服务商', baseUrl: 'https://api.example.com/v1', models: ['m1'], ...o })
const assistant = (o: Partial<Assistant> = {}): Assistant => ({ id: 'a1', updated: 10, name: '助手', system: '', providerId: 'p1', model: 'm1', mode: 'chat', presetId: 'preset-gemini', ...o })
const topic = (o: Partial<Topic> = {}): Topic => ({ id: 't1', updated: 50, assistantId: 'a1', title: '旧话题', leafId: 'm2', ...o })
const msg = (o: Partial<Message> & { id: string }): Message => ({ updated: 20, topicId: 't1', parentId: null, role: 'user', text: o.id, status: 'done', mode: 'chat', ...o })
const lib = (o: Partial<Library> = {}): Library => ({ providers: [provider()], assistants: [assistant()], presets: [], topics: [], messages: [], ...o })

// Topic t1 with two messages both devices already have.
const m1 = msg({ id: 'm1', updated: 20 })
const m2 = msg({ id: 'm2', updated: 30, parentId: 'm1', role: 'assistant' })
const shared = () => lib({ topics: [topic()], messages: [m1, m2] })

/** Device A deletes the topic at `at` the way the engine does, recording what it saw in `base`. */
function deleteTopicOn(source: Library, topicId: string, at: number, withBase = true): Library {
  const tomb = <T extends { updated: number }>(row: T) => ({ ...row, deleted: true, updated: at, ...(withBase ? { base: row.updated } : {}) })
  return {
    ...source,
    topics: source.topics.map((t) => (t.id === topicId ? tomb(t) : t)),
    messages: source.messages.map((m) => (m.topicId === topicId && !m.deleted ? tomb(m) : m)),
  }
}

/** Device B keeps chatting in t1 while offline: two new messages under m2. */
function chatOn(source: Library, at: number): Library {
  const m3 = msg({ id: 'm3', updated: at, parentId: 'm2', text: '离线追问' })
  const m4 = msg({ id: 'm4', updated: at + 1, parentId: 'm3', role: 'assistant', text: '离线回复' })
  return { ...source, topics: source.topics.map((t) => (t.id === 't1' ? { ...t, leafId: 'm4', updated: at + 2 } : t)), messages: [...source.messages, m3, m4] }
}

const byId = <T extends { id: string }>(rows: T[], id: string) => rows.find((r) => r.id === id)
const snapshot = (library: Library, assistantId: string, topicId: string): Snapshot => ({ ...library, assistantId, topicId, busy: false })

/** Merge laws every scenario must satisfy. */
function expectLaws(a: Library, b: Library): Library {
  const ab = mergeLibraries(a, b)
  expect(mergeLibraries(b, a)).toEqual(ab)
  expect(mergeLibraries(ab, ab)).toEqual(ab)
  expect(mergeLibraries(ab, a)).toEqual(ab)
  expect(mergeLibraries(ab, b)).toEqual(ab)
  expect(mergeLibraries(a, ab)).toEqual(ab)
  // The engine entry point reaches the same rows, whichever device applies the result.
  expect(mergeLibraries(mergeLibrary(a, ab), emptyLib())).toEqual(ab)
  expect(mergeLibraries(mergeLibrary(b, ab), emptyLib())).toEqual(ab)
  expect(mergeLibraries(mergeLibrary(a, b), emptyLib())).toEqual(ab)
  return ab
}
const emptyLib = (): Library => ({ providers: [], assistants: [], presets: [], topics: [], messages: [] })

describe('话题系统提示词', () => {
  it.each(['locked', 'custom'] as const)('%s 随话题同步，旧端同时间去字段不覆盖，主动清除则生效', mode => {
    const a = shared()
    const systemOverride = { mode, text: mode === 'locked' ? '本话题\n第二行' : '' }
    a.topics[0].systemOverride = systemOverride
    const parsed = parseRemoteLibraryDocument(serializeLibraryDocument(a))
    expect(parsed).toEqual(a)
    expect(expectLaws(parsed, shared()).topics[0].systemOverride).toEqual(systemOverride)
    const cleared = shared()
    cleared.topics[0].updated++
    expect(expectLaws(parsed, cleared).topics[0]).not.toHaveProperty('systemOverride')
  })

  it('忽略多余字段，拒绝畸形的远端覆盖，本机损坏不丢话题也不改发助手的提示词', () => {
    const a = shared()
    const prompt = { mode: 'locked', text: '原文' }
    Object.assign(a.topics[0], { systemOverride: { ...prompt, extra: '不保留' } })
    expect(parseRemoteLibraryDocument(serializeLibraryDocument(a)).topics[0].systemOverride).toEqual(prompt)
    for (const bad of [null, '旧值', { mode: 'other', text: 'x' }, { mode: 'locked', text: 23 }]) {
      Object.assign(a.topics[0], { systemOverride: bad })
      expect(() => parseRemoteLibraryDocument(serializeLibraryDocument(a))).toThrow(/topics/)
      for (const result of [normalize(a), mergeLibraries(a, emptyLib())]) {
        expect(result.topics[0].systemOverride).toEqual({ mode: 'custom', text: '' })
      }
    }
  })

  it('恢复话题保留离线续写端的独立提示词', () => {
    const a = deleteTopicOn(shared(), 't1', 200)
    const b = chatOn(shared(), 100)
    b.topics[0].systemOverride = { mode: 'custom', text: '离线版' }
    const recovered = byId(expectLaws(a, b).topics, 't1~r')!
    expect(recovered.systemOverride).toEqual(b.topics[0].systemOverride)
  })
})

describe('deleting a topic while another device keeps chatting', () => {
  it('moves messages the deletion never saw into a labeled recovery topic when the deletion is later', () => {
    const a = deleteTopicOn(shared(), 't1', 200)
    const b = chatOn(shared(), 100)
    const merged = expectLaws(a, b)

    expect(byId(merged.topics, 't1')!.deleted).toBe(true)
    expect(byId(merged.messages, 'm1')!.deleted).toBe(true)
    expect(byId(merged.messages, 'm2')!.deleted).toBe(true)
    const rescue = byId(merged.topics, 't1~r')!
    expect(rescue).toMatchObject({ assistantId: 'a1', title: `旧话题${RECOVERED_LABEL}`, leafId: 'm4' })
    expect(rescue.deleted).toBeUndefined()
    // The deleted ancestor m2 is not linked back; the new turn starts the recovery topic.
    expect(byId(merged.messages, 'm3')).toMatchObject({ topicId: 't1~r', parentId: null, text: '离线追问' })
    expect(byId(merged.messages, 'm4')).toMatchObject({ topicId: 't1~r', parentId: 'm3', text: '离线回复' })

    const view = snapshot(merged, 'a1', 't1~r')
    expect(topicsOf(view.topics, 'a1').map((t) => t.id)).toEqual(['t1~r'])
    expect(conversation(view).path.map((m) => m.id)).toEqual(['m3', 'm4'])
  })

  it('keeps the newer topic and the new messages visible when the deletion is earlier', () => {
    const a = deleteTopicOn(shared(), 't1', 100)
    const b = chatOn(shared(), 150)
    const merged = expectLaws(a, b)

    const t1 = byId(merged.topics, 't1')!
    expect(t1.deleted).toBeUndefined()
    expect(t1.leafId).toBe('m4')
    expect(byId(merged.messages, 'm2')!.deleted).toBe(true)
    expect(byId(merged.topics, 't1~r')).toBeUndefined()
    const view = snapshot(merged, 'a1', 't1')
    expect(conversation(view).path.map((m) => m.id)).toEqual(['m3', 'm4'])
  })

  it('does not bring back a topic deleted on one side while the other side had no changes', () => {
    for (const withBase of [true, false]) {
      const merged = expectLaws(deleteTopicOn(shared(), 't1', 200, withBase), shared())
      expect(merged.topics.every((t) => t.deleted)).toBe(true)
      expect(merged.messages.every((m) => m.deleted)).toBe(true)
      expect(merged.topics.map((t) => t.id)).toEqual(['t1'])
    }
  })

  it('keeps the recovery topic deleted against replays and recovers only later messages', () => {
    const b = chatOn(shared(), 100)
    const merged = mergeLibraries(deleteTopicOn(shared(), 't1', 200), b)
    const deletedAgain = deleteTopicOn(merged, 't1~r', 300)

    // Replaying B's old snapshot, or the snapshot before any deletion, changes nothing.
    expect(mergeLibraries(deletedAgain, b)).toEqual(mergeLibraries(deletedAgain, emptyLib()))
    expect(mergeLibraries(deletedAgain, shared())).toEqual(mergeLibraries(deletedAgain, emptyLib()))
    const replayed = mergeLibraries(deletedAgain, b)
    expect(replayed.topics.filter((t) => !t.deleted)).toEqual([])
    expect(replayed.messages.filter((m) => !m.deleted)).toEqual([])

    // B, still offline, adds one more message under m4: only that message comes back.
    const m5 = msg({ id: 'm5', updated: 250, parentId: 'm4', text: '更晚的追问' })
    const later = { ...b, messages: [...b.messages, m5] }
    const result = expectLaws(deletedAgain, later)
    expect(result.topics.filter((t) => !t.deleted).map((t) => t.id)).toEqual(['t1~r~r'])
    expect(result.messages.filter((m) => !m.deleted).map((m) => m.id)).toEqual(['m5'])
    expect(byId(result.messages, 'm5')).toMatchObject({ topicId: 't1~r~r', parentId: null })
    expect(byId(result.topics, 't1~r~r')!.title).toBe(`旧话题${RECOVERED_LABEL}`)
  })

  it('recovers live messages that older versions left under deleted topics', () => {
    const legacy = lib({ topics: [topic({ deleted: true, updated: 200 })], messages: [{ ...m1, deleted: true, updated: 200 }, msg({ id: 'm9', updated: 120, parentId: 'm1' })] })
    const merged = expectLaws(legacy, emptyLib())
    expect(byId(merged.messages, 'm9')).toMatchObject({ topicId: 't1~r', parentId: null })
    expect(byId(merged.topics, 't1~r')!.deleted).toBeUndefined()
  })

  it('leaves pending messages where they are', () => {
    const a = deleteTopicOn(shared(), 't1', 200)
    const pending = msg({ id: 'mp', updated: 150, parentId: 'm2', role: 'assistant', status: 'pending' })
    const merged = mergeLibrary({ ...shared(), messages: [m1, m2, pending] }, a)
    expect(byId(merged.messages, 'mp')).toEqual(pending)
    expect(byId(merged.topics, 't1~r')).toBeUndefined()
  })
})

/**
 * Adds a chain of messages to a topic the way the engine does: each message continues the topic's
 * current leaf when that leaf is a live message of the topic, and the topic's `leafId` and
 * `updated` follow the newest message. `parent` starts the chain under another message (a retry).
 */
function say(source: Library, topicId: string, rows: [id: string, at: number][], parent?: string): Library {
  const t = byId(source.topics, topicId)!
  const leafRow = byId(source.messages, t.leafId ?? '')
  let leaf = parent ?? (leafRow && !leafRow.deleted && leafRow.topicId === topicId ? leafRow.id : null)
  const added: Message[] = []
  let role = byId(source.messages, leaf ?? '')?.role
  for (const [id, at] of rows) {
    role = role === 'user' ? 'assistant' : 'user'
    added.push(msg({ id, updated: at, topicId, parentId: leaf, role, text: `${id} 的内容` }))
    leaf = id
  }
  const last = rows[rows.length - 1][1]
  return {
    ...source,
    topics: source.topics.map((x) => (x.id === topicId ? { ...x, leafId: leaf, updated: Math.max(x.updated, last) } : x)),
    messages: [...source.messages, ...added],
  }
}

const liveIds = (rows: { id: string; deleted?: boolean }[]) => rows.filter((r) => !r.deleted).map((r) => r.id)
const pathOf = (library: Library, topicId: string) => conversation(snapshot(library, 'a1', topicId)).path.map((m) => m.id)

describe('continuing a conversation whose earlier turns were moved to a recovery topic', () => {
  // B writes x1, y1 in t1 and uploads them. A never downloads them and deletes t1 at 105, so the
  // merge moves x1, y1 to t1~r. B, still offline, then continues t1 at 110, which also refreshes
  // t1.updated past the deletion.
  const b1 = say(shared(), 't1', [['x1', 100], ['y1', 101]])
  const remote = () => mergeLibraries(b1, deleteTopicOn(shared(), 't1', 105))
  const b2 = say(b1, 't1', [['x2', 110], ['y2', 111]])

  it('moves the continuation after its earlier turns instead of splitting the conversation', () => {
    expect(byId(remote().messages, 'y1')!.topicId).toBe('t1~r')
    const merged = expectLaws(remote(), b2)

    expect(byId(merged.messages, 'x2')).toMatchObject({ topicId: 't1~r', parentId: 'y1' })
    expect(byId(merged.messages, 'y2')).toMatchObject({ topicId: 't1~r', parentId: 'x2' })
    expect(byId(merged.topics, 't1~r')).toMatchObject({ leafId: 'y2', title: `旧话题${RECOVERED_LABEL}` })
    expect(pathOf(merged, 't1~r')).toEqual(['x1', 'y1', 'x2', 'y2'])
    // The topic A deleted does not come back empty, and the turns A saw stay deleted.
    expect(byId(merged.topics, 't1')!.deleted).toBe(true)
    expect(liveIds(merged.messages)).toEqual(['x1', 'x2', 'y1', 'y2'])
    expect(topicsOf(snapshot(merged, 'a1', 't1~r').topics, 'a1').map((t) => t.id)).toEqual(['t1~r'])
  })

  it('keeps the branch the writer chose and the other versions of a reply', () => {
    // B retried the last reply; the retry y2b is the selected branch.
    const retried = say(b2, 't1', [['y2b', 112]], 'x2')
    const merged = expectLaws(remote(), retried)
    expect(byId(merged.topics, 't1~r')!.leafId).toBe('y2b')
    expect(byId(merged.messages, 'y2')).toMatchObject({ topicId: 't1~r', parentId: 'x2' })
    expect(pathOf(merged, 't1~r')).toEqual(['x1', 'y1', 'x2', 'y2b'])
  })

  it('leaves an edited first turn whose parent was deleted in the topic and selects it there', () => {
    // B edited x1 (a new version under m2, which A deleted) and then went back to continue y1.
    const edited = say(say(b1, 't1', [['x1b', 106], ['y1b', 107]], 'm2'), 't1', [['x2', 110], ['y2', 111]], 'y1')
    const merged = expectLaws(remote(), edited)
    expect(pathOf(merged, 't1~r')).toEqual(['x1', 'y1', 'x2', 'y2'])
    expect(byId(merged.topics, 't1')).toMatchObject({ leafId: 'y1b', updated: 112 })
    expect(byId(merged.topics, 't1')!.deleted).toBeUndefined()
    expect(pathOf(merged, 't1')).toEqual(['x1b', 'y1b'])
  })

  it('keeps the branch selected in the recovery topic when the continuation forks elsewhere', () => {
    // A answered y1 in the recovery topic before B's continuation arrived.
    const onA = say(remote(), 't1~r', [['w1', 200], ['w2', 201]])
    const selected = byId(onA.topics, 't1~r')!
    const merged = expectLaws(onA, b2)
    expect(byId(merged.topics, 't1~r')).toEqual(selected)
    expect(byId(merged.messages, 'x2')).toMatchObject({ topicId: 't1~r', parentId: 'y1' })
    expect(pathOf(merged, 't1~r')).toEqual(['x1', 'y1', 'w1', 'w2'])
    const branch = conversation(snapshot(merged, 'a1', 't1~r'))
    expect(branch.siblings(byId(merged.messages, 'w1')!).map((m) => m.id)).toEqual(['x2', 'w1'])
  })

  it('stays settled when the recovery topic is deleted again and old snapshots are replayed', () => {
    const merged = mergeLibraries(remote(), b2)
    const gone = deleteTopicOn(merged, 't1~r', 300)
    expect(mergeLibraries(gone, b2)).toEqual(mergeLibraries(gone, emptyLib()))
    expect(mergeLibraries(gone, b1)).toEqual(mergeLibraries(gone, emptyLib()))
    expect(liveIds(mergeLibraries(gone, b2).topics)).toEqual([])
  })

  it('does not bring deleted turns into the context when the recovery topic was deleted first', () => {
    // A deleted the recovery topic before B's continuation arrived: x1, y1 stay deleted.
    const gone = deleteTopicOn(remote(), 't1~r', 106)
    const merged = expectLaws(gone, b2)
    expect(byId(merged.messages, 'x2')).toMatchObject({ topicId: 't1', parentId: 'y1' })
    expect(byId(merged.messages, 'y1')!.deleted).toBe(true)
    expect(pathOf(merged, 't1')).toEqual(['x2', 'y2'])
  })

  it('gives the offline device the whole conversation in the next request', async () => {
    const requests: { messages: { role: string; content: string }[] }[] = []
    const reply = `data: ${JSON.stringify({ choices: [{ delta: { content: '好的' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`
    const store = new Map<string, string>([['library', JSON.stringify({ ...b2, presets: [defaultPreset()] })], ['ui', JSON.stringify({ assistantId: 'a1', topicId: 't1' })]])
    const secrets = new Map<string, string>()
    const platform: Platform = {
      images: memoryImages(),
      fetch: (async (_url: unknown, init: RequestInit = {}) => {
        requests.push(JSON.parse(String(init.body)))
        return new Response(reply, { headers: { 'Content-Type': 'text/event-stream' } })
      }) as typeof fetch,
      get: async (name) => store.get(name) ?? null,
      set: async (name, value) => void store.set(name, value),
      getSecret: async (name) => secrets.get(name) ?? null,
      setSecret: async (name, value) => void (value === null ? secrets.delete(name) : secrets.set(name, value)),
    }
    const engine = await createEngine(platform)
    await engine.setKey('p1', 'sk-test-only')
    await engine.applyLibrary(mergeLibraries(remote(), b2))

    // The device lands on the recovery topic and sees the conversation without choosing a branch.
    expect(engine.getSnapshot().topicId).toBe('t1~r')
    expect(conversation(engine.getSnapshot()).path.map((m) => m.id)).toEqual(['x1', 'y1', 'x2', 'y2'])
    await engine.send('继续')
    expect(requests).toHaveLength(1)
    const history = requests[0].messages.filter((m) => m.role !== 'system').map((m) => m.content)
    expect(history).toEqual(['x1 的内容', 'y1 的内容', 'x2 的内容', 'y2 的内容', '继续'])
  })
})

describe('later messages joining a recovery topic that already exists', () => {
  // B and C both have u2, a2 in t1. A, offline, deletes t1 at 100, which moves u2, a2 to t1~r.
  // C, offline too, then continues t1 under a2 at 70, before the deletion.
  const bc = say(shared(), 't1', [['u2', 60], ['a2', 61]])
  const remote = () => mergeLibraries(bc, deleteTopicOn(shared(), 't1', 100))
  const c = say(bc, 't1', [['u3', 70], ['a3', 71]])

  it('moves the selected branch to the new messages so they are visible when the topic opens', () => {
    expect(byId(remote().topics, 't1~r')!.leafId).toBe('a2')
    const merged = expectLaws(remote(), c)
    expect(byId(merged.messages, 'u3')).toMatchObject({ topicId: 't1~r', parentId: 'a2' })
    expect(byId(merged.topics, 't1~r')!.leafId).toBe('a3')
    expect(pathOf(merged, 't1~r')).toEqual(['u2', 'a2', 'u3', 'a3'])
    expect(liveIds(merged.topics)).toEqual(['t1~r'])
  })

  it('keeps an unrelated branch selected in the recovery topic', () => {
    // On A the user retried a2 in the recovery topic and kept the retry selected.
    const onA = say(remote(), 't1~r', [['a2b', 150]], 'u2')
    const selected = byId(onA.topics, 't1~r')!
    const merged = expectLaws(onA, c)
    expect(byId(merged.topics, 't1~r')).toEqual(selected)
    expect(pathOf(merged, 't1~r')).toEqual(['u2', 'a2b'])
    expect(byId(merged.messages, 'a3')).toMatchObject({ topicId: 't1~r', parentId: 'u3' })
  })
})

describe('parents in other topics', () => {
  it('does not join a conversation to a topic whose id only looks like its recovery topic', () => {
    // Neither library ever had s1 in u1, so f1 is not moved next to it.
    const forged = lib({
      topics: [topic({ id: 'u1', leafId: 'f1' }), topic({ id: 'u1~r', title: '别的话题', leafId: 's1' }), topic({ id: 'u2', leafId: 'f2' })],
      messages: [msg({ id: 's1', topicId: 'u1~r', text: '别人的上下文' }), msg({ id: 'f1', topicId: 'u1', parentId: 's1' }), msg({ id: 'f2', topicId: 'u2', parentId: 's1' })],
    })
    const merged = expectLaws(forged, shared())
    expect(byId(merged.messages, 'f1')).toEqual(byId(forged.messages, 'f1'))
    expect(byId(merged.messages, 'f2')).toEqual(byId(forged.messages, 'f2'))
    expect(byId(merged.topics, 'u1')).toEqual(byId(forged.topics, 'u1'))
    expect(pathOf(merged, 'u1')).toEqual(['f1'])
  })

  it('does not link a recovered message to a recovery-topic parent it was never written under', () => {
    // t1 is deleted; o1 in it names a parent that only ever lived in t1~r.
    const forged = lib({
      topics: [topic({ deleted: true, updated: 200 }), topic({ id: 't1~r', leafId: 's1' })],
      messages: [msg({ id: 's1', topicId: 't1~r', text: '别人的上下文' }), msg({ id: 'o1', updated: 150, parentId: 's1' })],
    })
    const merged = expectLaws(forged, emptyLib())
    expect(byId(merged.messages, 'o1')).toMatchObject({ topicId: 't1~r', parentId: null })
  })

  it('moves a long continuation in one pass', () => {
    const rows: [string, number][] = Array.from({ length: 4000 }, (_, i) => [`k${i}`, 110 + i])
    const merged = mergeLibraries(mergeLibraries(say(shared(), 't1', [['x1', 100], ['y1', 101]]), deleteTopicOn(shared(), 't1', 105)), say(say(shared(), 't1', [['x1', 100], ['y1', 101]]), 't1', rows))
    expect(byId(merged.topics, 't1~r')!.leafId).toBe('k3999')
    expect(pathOf(merged, 't1~r')).toHaveLength(4002)
  })
})

describe('deleting a provider, assistant or preset while another device edits it', () => {
  const edited = assistant({ updated: 150, name: '改过的助手', system: '新的系统提示词' })
  const deleted = (o: Partial<Assistant> = {}) => assistant({ deleted: true, updated: 200, base: 10, ...o })

  it('keeps an edit the deletion never saw as a conflict copy', () => {
    const merged = expectLaws(lib({ assistants: [deleted()] }), lib({ assistants: [edited] }))
    expect(byId(merged.assistants, 'a1')!.deleted).toBe(true)
    expect(byId(merged.assistants, 'a1~r')).toEqual({ ...edited, id: 'a1~r', name: `改过的助手${CONFLICT_LABEL}` })
  })

  it('keeps an edit with the same timestamp as the deletion', () => {
    const merged = expectLaws(lib({ assistants: [deleted({ updated: 150 })] }), lib({ assistants: [edited] }))
    expect(byId(merged.assistants, 'a1~r')!.name).toBe(`改过的助手${CONFLICT_LABEL}`)
  })

  it('does not copy a version the deleting device saw', () => {
    // A edited the assistant itself and then deleted it; B still has the version before that edit.
    const tomb = deleted({ name: 'A 改过', base: 120 })
    const merged = expectLaws(lib({ assistants: [tomb] }), lib({ assistants: [assistant()] }))
    expect(merged.assistants.map((x) => x.id)).toEqual(['a1'])
  })

  it('treats a tombstone without base by content: equal content is a plain deletion, different content is kept', () => {
    const plain = expectLaws(lib({ assistants: [deleted({ base: undefined })] }), lib({ assistants: [assistant()] }))
    expect(plain.assistants.map((x) => x.id)).toEqual(['a1'])
    const kept = expectLaws(lib({ assistants: [deleted({ base: undefined })] }), lib({ assistants: [edited] }))
    expect(kept.assistants.map((x) => x.id)).toEqual(['a1', 'a1~r'])
  })

  it('lets a deleted conflict copy stay deleted and copies only a later edit again', () => {
    const merged = mergeLibraries(lib({ assistants: [deleted()] }), lib({ assistants: [edited] }))
    const copy = byId(merged.assistants, 'a1~r')!
    const gone = { ...merged, assistants: merged.assistants.map((x) => (x.id === 'a1~r' ? { ...x, deleted: true, updated: 300, base: copy.updated } : x)) }
    expect(mergeLibraries(gone, lib({ assistants: [edited] }))).toEqual(mergeLibraries(gone, emptyLib()))

    // B edited once more before it learned about either deletion.
    const again = assistant({ updated: 180, name: '又改了一次', system: '新的系统提示词' })
    const result = expectLaws(gone, lib({ assistants: [again] }))
    expect(byId(result.assistants, 'a1~r')!.deleted).toBe(true)
    expect(byId(result.assistants, 'a1~r~r')!.name).toBe(`又改了一次${CONFLICT_LABEL}`)
  })

  it('copies a provider without guessing its address and without carrying keys', () => {
    const changed = provider({ updated: 150, name: '新名字', models: ['m1', 'm2'] })
    const merged = expectLaws(lib({ providers: [provider({ deleted: true, updated: 200, base: 10 })] }), lib({ providers: [changed] }))
    const copy = byId(merged.providers, 'p1~r')!
    expect(copy).toEqual({ id: 'p1~r', updated: 150, name: `新名字${CONFLICT_LABEL}`, baseUrl: 'https://api.example.com/v1', models: ['m1', 'm2'] })
    // Assistants keep pointing at the provider the user chose.
    expect(merged.assistants.every((x) => x.providerId === 'p1')).toBe(true)
  })

  it('copies a preset edit the deletion never saw', () => {
    const preset = { ...defaultPreset(), id: 'q1', updated: 10, name: '我的预设' }
    const merged = expectLaws(
      lib({ presets: [{ ...preset, deleted: true, updated: 200, base: 10 }] }),
      lib({ presets: [{ ...preset, updated: 150, template: '新模板 {{input}}' }] }),
    )
    expect(byId(merged.presets, 'q1~r')).toMatchObject({ name: `我的预设${CONFLICT_LABEL}`, template: '新模板 {{input}}' })
  })
})

describe('deleting an assistant while another device keeps chatting with it', () => {
  it('moves topics with new messages to a recovery copy of the assistant', () => {
    const a = { ...shared(), assistants: [assistant({ deleted: true, updated: 200, base: 10 })] }
    const b = chatOn(shared(), 100)
    const merged = expectLaws(a, b)
    expect(byId(merged.assistants, 'a1')!.deleted).toBe(true)
    expect(byId(merged.assistants, 'a1~r')).toMatchObject({ name: `助手${RECOVERED_LABEL}`, providerId: 'p1', presetId: 'preset-gemini' })
    expect(byId(merged.topics, 't1')!.assistantId).toBe('a1~r')
    const view = snapshot(merged, 'a1~r', 't1')
    expect(conversation(view).path.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4'])
  })

  it('leaves the old topics of a deleted assistant hidden when nothing new was added', () => {
    const a = { ...shared(), assistants: [assistant({ deleted: true, updated: 200, base: 10 })] }
    const merged = expectLaws(a, shared())
    expect(merged.assistants.map((x) => x.id)).toEqual(['a1'])
    expect(byId(merged.topics, 't1')!.assistantId).toBe('a1')
  })

  it('makes the recovery topic reachable when the topic and its assistant were both deleted', () => {
    const a = { ...deleteTopicOn(shared(), 't1', 200), assistants: [assistant({ deleted: true, updated: 200, base: 10 })] }
    const merged = expectLaws(a, chatOn(shared(), 100))
    expect(byId(merged.topics, 't1~r')!.assistantId).toBe('a1~r')
    const view = snapshot(merged, 'a1~r', 't1~r')
    expect(topicsOf(view.topics, 'a1~r').map((t) => t.id)).toEqual(['t1~r'])
    expect(conversation(view).path.map((m) => m.id)).toEqual(['m3', 'm4'])
  })
})

describe('row winner', () => {
  it('picks the same version for equal timestamps in both entry points and both orders', () => {
    const x = topic({ title: '甲', updated: 70 })
    const y = topic({ title: '乙', updated: 70 })
    expect(pickRowWinner(x, y)).toBe(pickRowWinner(y, x))
    const fromSync = mergeLibraries(lib({ topics: [x] }), lib({ topics: [y] })).topics[0]
    expect(mergeLibrary(lib({ topics: [x] }), lib({ topics: [y] })).topics[0]).toEqual(fromSync)
    expect(mergeLibrary(lib({ topics: [y] }), lib({ topics: [x] })).topics[0]).toEqual(fromSync)
  })

  describe('fields older versions drop', () => {
    const override = { providerId: 'p2', model: 'm2' }
    /** What an older version uploads: the same row without the fields it does not know. */
    const legacyTopic = (t: Topic): Topic => {
      const { modelOverride: _dropped, ...rest } = t
      return rest
    }
    const legacyMsg = (m: Message): Message => {
      const { providerId: _dropped, ...rest } = m
      return rest
    }

    it('keeps modelOverride and providerId over the same row synced by an older version', () => {
      const t = topic({ modelOverride: override })
      const m = msg({ id: 'm2', parentId: 'm1', role: 'assistant', model: 'm2', providerId: 'p2' })
      expect(pickRowWinner(t, legacyTopic(t))).toBe(t)
      expect(pickRowWinner(legacyTopic(t), t)).toBe(t)
      expect(pickRowWinner(m, legacyMsg(m))).toBe(m)
      expect(pickRowWinner(legacyMsg(m), m)).toBe(m)
      const local = lib({ topics: [t], messages: [m1, m] })
      const old = lib({ topics: [legacyTopic(t)], messages: [m1, legacyMsg(m)] })
      for (const merged of [mergeLibraries(local, old), mergeLibraries(old, local), mergeLibrary(local, old), mergeLibrary(old, local)]) {
        expect(byId(merged.topics, 't1')!.modelOverride).toEqual(override)
        expect(byId(merged.messages, 'm2')!.providerId).toBe('p2')
      }
      // The document an older version reads and writes back changes nothing on the next merge.
      const roundTrip = parseRemoteLibraryDocument(serializeLibraryDocument(mergeLibraries(local, old)))
      expect(mergeLibraries(roundTrip, old)).toEqual(mergeLibraries(local, old))
    })

    it('keeps a newer clear and newer content', () => {
      const t = topic({ modelOverride: override })
      const cleared = legacyTopic({ ...t, updated: t.updated + 1 })
      expect(pickRowWinner(t, cleared)).toBe(cleared)
      expect(pickRowWinner(cleared, t)).toBe(cleared)
      expect('modelOverride' in mergeLibraries(lib({ topics: [t] }), lib({ topics: [cleared] })).topics[0]).toBe(false)
      // At the same time, other content decides first; the fields only break a tie of equal content.
      // '甲' sorts after '乙', so the renamed version without the field wins on content.
      const renamed = legacyTopic(topic({ title: '甲' }))
      const original = topic({ title: '乙', modelOverride: override })
      expect(pickRowWinner(original, renamed)).toBe(renamed)
      expect(pickRowWinner(renamed, original)).toBe(renamed)
    })

    it('keeps tombstones and settled messages first', () => {
      const t = topic({ modelOverride: override })
      const tomb = legacyTopic({ ...t, deleted: true, base: 40 })
      expect(pickRowWinner(t, tomb)).toBe(tomb)
      expect(pickRowWinner(tomb, t)).toBe(tomb)
      const pending = msg({ id: 'm2', role: 'assistant', status: 'pending', providerId: 'p2' })
      const settled = legacyMsg({ ...pending, status: 'error' })
      expect(pickRowWinner(pending, settled)).toBe(settled)
      expect(pickRowWinner(settled, pending)).toBe(settled)
    })

    it('orders versions with equal timestamps transitively', () => {
      const versions: Topic[] = [
        topic({ modelOverride: override }),
        topic({ modelOverride: { providerId: 'p3', model: 'm3' } }),
        legacyTopic(topic()),
        topic({ title: '乙', modelOverride: override }),
        legacyTopic(topic({ title: '乙' })),
        topic({ deleted: true, base: 40 }),
      ]
      const fold = (rows: Topic[]) => rows.reduce((a, b) => pickRowWinner(a, b))
      const expected = fold(versions)
      const permutations = (rows: Topic[]): Topic[][] => (rows.length <= 1 ? [rows] : rows.flatMap((r, i) => permutations([...rows.slice(0, i), ...rows.slice(i + 1)]).map((p) => [r, ...p])))
      for (const order of permutations(versions)) expect(fold(order)).toBe(expected)
      for (const a of versions)
        for (const b of versions)
          for (const c of versions) {
            if (pickRowWinner(a, b) === a && pickRowWinner(b, c) === b) expect(pickRowWinner(a, c)).toBe(a)
          }
    })

    it('keeps a preset documentPrefix over the same preset synced by an older version, but not over a newer clear', () => {
      const p = { ...defaultPreset(), updated: 30, documentPrefix: '前置' }
      const { documentPrefix: _dropped, ...old } = p
      expect(pickRowWinner(p, old)).toBe(p)
      expect(pickRowWinner(old, p)).toBe(p)
      for (const merged of [mergeLibraries(lib({ presets: [p] }), lib({ presets: [old] })), mergeLibrary(lib({ presets: [old] }), lib({ presets: [p] }))]) {
        expect(merged.presets[0].documentPrefix).toBe('前置')
      }
      const cleared = { ...old, updated: 31 }
      expect(pickRowWinner(p, cleared)).toBe(cleared)
      expect(pickRowWinner(cleared, p)).toBe(cleared)
    })

    it('does not treat an assistant providerId as droppable', () => {
      const x = assistant({ providerId: 'p1' })
      const y = assistant({ providerId: 'p2' })
      expect(pickRowWinner(x, y)).toBe(pickRowWinner(y, x))
      expect(pickRowWinner(x, y)).toBe(y)
    })
  })

  it('keeps the local order in the engine merge and appends new rows', () => {
    const local = lib({ assistants: [assistant({ id: 'z' }), assistant({ id: 'b' })] })
    const incoming = lib({ assistants: [assistant({ id: 'a' }), assistant({ id: 'b', updated: 99 })] })
    expect(mergeLibrary(local, incoming).assistants.map((x) => [x.id, x.updated])).toEqual([
      ['z', 10],
      ['b', 99],
      ['a', 10],
    ])
    // Recovery rows come after the rows of both inputs.
    const base = lib({ topics: [topic({ id: 't0' }), topic()], messages: [m1, m2] })
    const merged = mergeLibrary(chatOn(base, 100), deleteTopicOn(base, 't1', 200))
    expect(merged.topics.map((t) => t.id)).toEqual(['t0', 't1', 't1~r'])
  })
})

describe('tombstone base in the sync document', () => {
  it('round-trips base on tombstones and drops it elsewhere or when invalid', () => {
    const doc = serializeLibraryDocument(
      lib({
        topics: [topic({ deleted: true, updated: 200, base: 50 }), topic({ id: 't2', base: 5 }), topic({ id: 't3', deleted: true, updated: 200, base: 500 })],
        messages: [{ ...m1, deleted: true, updated: 200, base: -1 } as Message, { ...m2, deleted: true, updated: 200, base: 'x' } as unknown as Message],
      }),
    )
    const parsed = parseRemoteLibraryDocument(doc)
    expect(byId(parsed.topics, 't1')).toEqual(topic({ deleted: true, updated: 200, base: 50 }))
    expect('base' in byId(parsed.topics, 't2')!).toBe(false)
    expect('base' in byId(parsed.topics, 't3')!).toBe(false)
    expect(parsed.messages.map((m) => ['base' in m, m.deleted])).toEqual([
      [false, true],
      [false, true],
    ])
  })
})

describe('built-in content of presets from older versions', () => {
  const { system, writeDescription, textDescription } = defaultPreset()
  const writing = { system, writeDescription, textDescription }
  const old: Preset = { ...defaultPreset(), ...LEGACY_WRITING }
  const legacy: Preset = { ...old, name: LEGACY_PRESET_NAME }
  const legacyNewWriting: Preset = { ...defaultPreset(), name: LEGACY_PRESET_NAME }
  const previousDefault: Preset = { ...defaultPreset(), name: '涩涩模式' }
  const previousDefaultLegacyWriting: Preset = { ...old, name: '涩涩模式' }
  const canonical = (p: Preset) => canonicalizeBuiltins(lib({ presets: [p] })).presets[0]

  it('brings the untouched built-in preset up to date without a new timestamp', () => {
    for (const p of [legacy, legacyNewWriting, previousDefault, previousDefaultLegacyWriting, old]) {
      expect(normalize({ presets: [p] }).presets).toEqual([defaultPreset()])
    }
    expect(defaultPreset()).toMatchObject({ id: 'preset-gemini', name: '色色', updated: 0 })
  })

  it('replaces the writing instructions of any preset that still has them all, and nothing else', () => {
    const kept: Preset[] = [
      { ...old, updated: 5, documentPrefix: '前置', instruction: '自己的指令' },
      { ...old, id: 'copy', updated: 7, name: '我的预设' },
      { ...legacy, updated: 5 },
      { ...previousDefaultLegacyWriting, updated: 5 },
    ]
    for (const p of kept) expect(canonical(p)).toEqual({ ...p, ...writing })
  })

  it('keeps presets whose writing instructions or built-in name the user changed', () => {
    const custom: Preset[] = [
      { ...old, system: '自己的提示词' },
      { ...old, updated: 5, textDescription: '自己的说明' },
      { ...defaultPreset(), name: '我的名字' },
      { ...previousDefault, updated: 5 },
      { ...legacyNewWriting, updated: 5 },
      { ...previousDefault, documentPrefix: '前置' },
      { ...previousDefault, id: 'copy' },
      { ...previousDefault, deleted: true },
    ]
    for (const p of custom) expect(canonical(p)).toBe(p)
  })

  it('merges old and new libraries into one preset without conflict copies', () => {
    for (const p of [legacy, legacyNewWriting, previousDefault, previousDefaultLegacyWriting, old]) {
      const merged = expectLaws(lib({ presets: [p] }), lib({ presets: [defaultPreset()] }))
      expect(merged.presets).toEqual([defaultPreset()])
      expect(mergeLibrary(lib({ presets: [p] }), lib({ presets: [defaultPreset()] })).presets).toEqual([defaultPreset()])
    }
  })

  it('updates untouched legacy built-in names on engine startup without touching custom presets', async () => {
    const run = async (presets: Preset[]) => {
      const store = new Map<string, string>([['library', JSON.stringify(lib({ presets }))]])
      const engine = await createEngine({
        images: memoryImages(),
        fetch: (async () => { throw new Error('no network in this test') }) as typeof fetch,
        get: async (name) => store.get(name) ?? null,
        set: async (name, value) => void store.set(name, value),
        getSecret: async () => null,
        setSecret: async () => undefined,
      })
      return engine.getSnapshot().presets
    }
    expect(await run([previousDefault])).toEqual([defaultPreset()])
    expect(await run([legacy])).toEqual([defaultPreset()])
    const customEdited: Preset = { ...previousDefault, updated: 42, documentPrefix: '用户前置' }
    expect(await run([customEdited])).toEqual([customEdited])
    const deletedBuiltin: Preset = { ...previousDefault, updated: 99, deleted: true }
    expect(await run([deletedBuiltin])).toEqual([deletedBuiltin])
  })
})

describe('engine applyLibrary', () => {
  function memory(initial: Library): Platform {
    const store = new Map<string, string>([['library', JSON.stringify(initial)], ['ui', JSON.stringify({ assistantId: 'a1', topicId: 't1' })]])
    return {
      images: memoryImages(),
      fetch: (async () => {
        throw new Error('no network in this test')
      }) as typeof fetch,
      get: async (name) => store.get(name) ?? null,
      set: async (name, value) => void store.set(name, value),
      getSecret: async () => null,
      setSecret: async () => undefined,
    }
  }

  it('shows the recovered topic on the device that deleted the original', async () => {
    const a = deleteTopicOn({ ...shared(), presets: [defaultPreset()] }, 't1', 200)
    const engine = await createEngine(memory(a))
    await engine.applyLibrary(mergeLibraries(a, chatOn(shared(), 100)))
    const s = engine.getSnapshot()
    const rescue = s.topics.find((t) => t.id === 't1~r')!
    expect(rescue.deleted).toBeUndefined()
    expect(topicsOf(s.topics, 'a1').map((t) => t.id)).toContain('t1~r')
    engine.chooseTopic('t1~r')
    expect(conversation(engine.getSnapshot()).path.map((m) => m.text)).toEqual(['离线追问', '离线回复'])
  })

  it('moves the offline device to the recovered topic when it applies the merged result', async () => {
    const b = chatOn({ ...shared(), presets: [defaultPreset()] }, 100)
    const engine = await createEngine(memory(b))
    await engine.applyLibrary(mergeLibraries(deleteTopicOn(shared(), 't1', 200), b))
    const s = engine.getSnapshot()
    expect(s.topics.find((t) => t.id === 't1')!.deleted).toBe(true)
    expect(s.messages.filter((m) => !m.deleted).map((m) => [m.id, m.topicId])).toEqual([
      ['m3', 't1~r'],
      ['m4', 't1~r'],
    ])
  })
})

describe('devices syncing through one remote file', () => {
  /** One sync: merge into the remote file, then apply the result on the device like the engine does. */
  function sync(device: Library, remote: Library): [Library, Library] {
    const uploaded = mergeLibraries(remote, device)
    return [mergeLibrary(device, uploaded), uploaded]
  }
  const canonical = (l: Library) => mergeLibraries(l, emptyLib())

  /** Small deterministic generator, so a failure can be reproduced from its seed. */
  function rng(seed: number) {
    let s = seed >>> 0
    return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32)
  }

  /** Applies random edits, chats and deletions to a copy of `base`, with timestamps from `clock`. */
  function mutate(base: Library, random: () => number, clock: { t: number }, tag: string): Library {
    let out: Library = structuredClone(base)
    const steps = 1 + Math.floor(random() * 4)
    for (let i = 0; i < steps; i++) {
      const at = (clock.t += 1 + Math.floor(random() * 5))
      const roll = random()
      // Like the engine, a device only writes into topics of assistants it still has.
      const liveAssistants = out.assistants.filter((x) => !x.deleted).map((x) => x.id)
      const liveTopics = out.topics.filter((t) => !t.deleted && liveAssistants.includes(t.assistantId))
      if (roll < 0.25 && liveTopics.length) {
        out = deleteTopicOn(out, liveTopics[Math.floor(random() * liveTopics.length)].id, at)
      } else if (roll < 0.55 && liveTopics.length) {
        const t = liveTopics[Math.floor(random() * liveTopics.length)]
        const id = `${tag}${i}-${at}`
        // Like the engine, a message continues the selected one only when it is live in this topic.
        const leaf = byId(out.messages, t.leafId ?? '')
        out.messages.push(msg({ id, updated: at, topicId: t.id, parentId: leaf && !leaf.deleted && leaf.topicId === t.id ? leaf.id : null, text: id }))
        out.topics = out.topics.map((x) => (x.id === t.id ? { ...x, leafId: id, updated: at } : x))
      } else if (roll < 0.7 && liveAssistants.length) {
        out.topics.push(topic({ id: `${tag}t${i}-${at}`, updated: at, leafId: null, assistantId: liveAssistants[Math.floor(random() * liveAssistants.length)] }))
      } else {
        const list = out.assistants.filter((x) => !x.deleted)
        if (!list.length) continue
        const x = list[Math.floor(random() * list.length)]
        out.assistants = out.assistants.map((y) =>
          y.id !== x.id ? y : random() < 0.5 ? { ...y, name: `${y.name}${tag}`, updated: at } : { ...y, deleted: true, updated: at, base: y.updated },
        )
      }
    }
    return out
  }

  it('keeps merge laws and converges whichever device syncs first', () => {
    for (let seed = 1; seed <= 150; seed++) {
      const random = rng(seed)
      const start = lib({ assistants: [assistant(), assistant({ id: 'a2', name: '二号' })], topics: [topic(), topic({ id: 't2', leafId: null })], messages: [m1, m2] })
      const clock = { t: 100 }
      const a = mutate(start, random, clock, 'A')
      const b = mutate(start, random, { t: 100 + Math.floor(random() * 10) }, 'B')
      expectLaws(a, b)

      // A first, then B, then A again; and the other way round.
      let [a1, r1] = sync(a, start)
      let [b1, r2] = sync(b, r1)
      ;[a1, r2] = sync(a1, r2)
      let [b2, s1] = sync(b, start)
      let [a2, s2] = sync(a, s1)
      ;[b2, s2] = sync(b2, s2)
      ;[b1, r2] = sync(b1, r2)
      ;[a2, s2] = sync(a2, s2)

      const finals = [r2, s2, a1, b1, a2, b2].map(canonical)
      for (const f of finals) expect(f, `seed ${seed}`).toEqual(finals[0])
      // Nothing either device wrote is lost: every message id is still there.
      for (const m of [...a.messages, ...b.messages]) expect(byId(finals[0].messages, m.id), `seed ${seed}`).toBeDefined()
      // Every live message is reachable from a live topic of a live assistant.
      const live = (rows: { deleted?: boolean }[]) => rows.filter((r) => !r.deleted)
      const assistants = new Set(live(finals[0].assistants).map((x) => (x as Assistant).id))
      const topics = new Set((live(finals[0].topics) as Topic[]).filter((t) => assistants.has(t.assistantId)).map((t) => t.id))
      // New messages must stay reachable unless the device that wrote them later deleted their topic or assistant itself.
      for (const [writer, tag] of [[a, 'A'], [b, 'B']] as const) {
        for (const m of writer.messages) {
          if (!m.id.startsWith(tag) || m.deleted) continue
          const t = byId(writer.topics, m.topicId)
          if (!t || t.deleted || byId(writer.assistants, t.assistantId)?.deleted) continue
          const final = byId(finals[0].messages, m.id)!
          expect(final.deleted, `seed ${seed} ${m.id}`).toBeUndefined()
          expect(topics.has(final.topicId), `seed ${seed} ${m.id}`).toBe(true)
        }
      }
    }
  })

  it('converges and keeps each conversation in one topic when three devices sync between edits', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const random = rng(seed * 7919)
      const start = lib({ assistants: [assistant(), assistant({ id: 'a2', name: '二号' })], topics: [topic(), topic({ id: 't2', leafId: null })], messages: [m1, m2] })
      let remote = start
      const devices = [start, start, start]
      const clock = { t: 100 }
      for (let round = 0; round < 8; round++) {
        const i = Math.floor(random() * 3)
        devices[i] = mutate(devices[i], random, clock, `D${i}r${round}-`)
        if (random() < 0.5) [devices[i], remote] = sync(devices[i], remote)
      }
      for (let pass = 0; pass < 2; pass++) for (let i = 0; i < 3; i++) [devices[i], remote] = sync(devices[i], remote)

      const finals = [remote, ...devices].map(canonical)
      for (const f of finals) expect(f, `seed ${seed}`).toEqual(finals[0])
      const final = finals[0]
      for (const m of final.messages) {
        if (m.deleted) continue
        expect(byId(final.topics, m.topicId)?.deleted, `seed ${seed} ${m.id}`).toBeUndefined()
        const parent = byId(final.messages, m.parentId ?? '')
        if (parent && !parent.deleted) expect(parent.topicId, `seed ${seed} ${m.id}`).toBe(m.topicId)
      }
    }
  })
})
