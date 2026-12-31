import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { createIsolatedContext, launchIsolatedBrowser } from './browser.mjs'
import { startMockOpenAI } from './mock-openai.mjs'
import { acceptConfirm } from './ui.mjs'
import { startViteServer } from './vite-server.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

test('文档前置提示词可独立保存、复制和恢复默认', async t => {
  const vite = await startViteServer()
  t.after(() => vite.stop())
  const { browser } = await launchIsolatedBrowser()
  t.after(() => browser.close())
  const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const dialog = page.getByRole('dialog', { name: '设置' })
  const open = async () => {
    await page.getByRole('button', { name: '设置', exact: true }).click({ timeout: 90_000 })
    await dialog.getByRole('tab', { name: '涩涩预设' }).click()
  }
  const field = name => dialog.getByRole('group', { name, exact: true }).locator('textarea')
  const prefix = field('文档前置提示词')
  const save = async () => {
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await dialog.locator('footer .is-primary:disabled').waitFor()
  }
  await page.goto(vite.url, { timeout: 90_000 })
  await open()
  assert.equal(await prefix.inputValue(), '')
  const system = await field('系统提示词').inputValue()
  const input = '先交代场景，再写对话。\n保留字面量 {{input}}。'
  await prefix.fill(input)
  await save()
  await page.reload()
  await open()
  assert.equal(await prefix.inputValue(), input)
  assert.equal(await field('系统提示词').inputValue(), system)
  await dialog.getByRole('button', { name: '复制', exact: true }).click()
  assert.equal(await prefix.inputValue(), input)
  await save()
  await dialog.getByRole('button', { name: '恢复默认' }).click()
  await acceptConfirm(page, '恢复')
  assert.equal(await prefix.inputValue(), '')
  await save()
  await dialog.locator('.sp-list button').filter({ hasText: /^涩涩模式$/ }).click()
  // 列表先切换选中项，编辑器随后才载入对应的草稿。
  await dialog.getByRole('group', { name: '名称', exact: true }).locator('input[value="涩涩模式"]').waitFor()
  assert.equal(await prefix.inputValue(), input)
  assert.deepEqual(getBlockedExternalUrls(), [])
  assert.deepEqual(errors, [])
})

/** 内存存储的 Platform，网络请求走真实 fetch 发往本地回环模拟服务。 */
function memoryPlatform(store = new Map(), secrets = new Map()) {
  return {
    store,
    secrets,
    fetch: (input, init) => fetch(input, init),
    get: async name => store.get(name) ?? null,
    set: async (name, value) => {
      store.set(name, value)
    },
    getSecret: async name => secrets.get(name) ?? null,
    setSecret: async (name, value) => {
      if (value === null) secrets.delete(name)
      else secrets.set(name, value)
    },
  }
}

/** 请求中各个 read_document 工具结果的内容，按出现顺序。工具 ID 可能重复，按紧邻的助手调用匹配。 */
function readResults(messages) {
  const out = []
  let names = new Map()
  for (const m of messages) {
    if (m.role === 'assistant') names = new Map((m.tool_calls ?? []).map(c => [c.id, c.function.name]))
    else if (m.role === 'tool' && names.get(m.tool_call_id) === 'read_document') out.push(m.content)
  }
  return out
}

test('涩涩模式多轮请求只在首轮读取结果中带前置提示词和助手设定，请求前缀保持一致', async t => {
  const mock = await startMockOpenAI()
  t.after(() => mock.close())
  const vite = await createServer({
    root: REPO_ROOT,
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  })
  t.after(() => vite.close())
  const { createEngine } = await vite.ssrLoadModule('/src/engine/index.ts')

  const PREFIX = '前置提示词：保持第一人称，含字面量 {{input}}。'
  const SETTING = '助手设定：你是灯塔看守人。'
  const doc = (request, prefix = PREFIX, setting = SETTING) => JSON.stringify({ document_prefix: prefix, assistant_setting: setting, request })
  const plain = request => JSON.stringify({ request })

  const platform = memoryPlatform()
  let engine = await createEngine(platform)
  const s = engine.getSnapshot()
  engine.saveProvider({ ...s.providers[0], baseUrl: mock.baseUrl })
  engine.saveAssistant({ ...s.assistants[0], mode: 'gemini', system: SETTING, model: 'gemini-tool-test' })
  engine.savePreset({ ...s.presets[0], documentPrefix: PREFIX })
  await engine.setKey(s.providers[0].id, 'sk-sprig-e2e-test')

  const rounds = [
    { input: '第一段', body: '海面起雾，灯塔的光一圈圈扫过。', readId: 'call_r1', writeId: 'call_w1' },
    { input: '第二段', body: '我在值班日志里写下"\\雾未散"。', readId: 'call_r2', writeId: 'call_w2' },
    // 第三轮读取和写入复用同一个工具 ID，与部分服务商的行为一致。
    { input: '第三段', body: '天亮时，渔船陆续回港。😀', readId: 'call_0', writeId: 'call_0' },
  ]
  for (const [i, round] of rounds.entries()) {
    // 第二轮后重启引擎，回放的历史应与重启前发送的一致。
    if (i === 2) engine = await createEngine(platform)
    mock.enqueueGeminiSuccess({ writeText: round.body, readId: round.readId, writeId: round.writeId })
    await engine.send(round.input)
    const snapshot = engine.getSnapshot()
    const reply = snapshot.messages.at(-1)
    assert.equal(reply.status, 'done', reply.error)
    assert.equal(reply.text, round.body)
  }

  const chats = mock.chatRequests().map(r => r.body.messages)
  assert.equal(chats.length, 9)
  // 每次请求都以上一次请求的全部消息开头，跨轮也一样。
  for (let i = 1; i < chats.length; i++) assert.deepEqual(chats[i].slice(0, chats[i - 1].length), chats[i - 1], `第 ${i + 1} 次请求改动了此前的消息`)
  assert.deepEqual(chats.map(readResults), [
    [],
    [doc('第一段')],
    [doc('第一段')],
    [doc('第一段')],
    [doc('第一段'), plain('第二段')],
    [doc('第一段'), plain('第二段')],
    [doc('第一段'), plain('第二段')],
    [doc('第一段'), plain('第二段'), plain('第三段')],
    [doc('第一段'), plain('第二段'), plain('第三段')],
  ])
  for (const [i, messages] of chats.entries()) {
    const text = JSON.stringify(messages)
    const count = i === 0 ? 0 : 1
    assert.equal(text.split('灯塔看守人').length - 1, count)
    assert.equal(text.split('保持第一人称').length - 1, count)
  }
  // 写入回执按各自的调用回答，工具 ID 重复时也不受前置内容影响。
  assert.deepEqual(
    chats[8].filter(m => m.role === 'tool').map(m => JSON.parse(m.content).characters ?? null),
    [null, rounds[0].body.length, null, rounds[1].body.length, null, rounds[2].body.length],
  )

  // 保存的 trace 和本机库只存渲染后的输入。
  const replies = engine.getSnapshot().messages.filter(m => m.role === 'assistant')
  assert.deepEqual(replies.map(m => readResults(m.trace)), rounds.map(r => [plain(r.input)]))
  const stored = platform.store.get('library')
  assert.ok(!stored.includes('document_prefix'))
  assert.ok(!stored.includes('assistant_setting'))
})
