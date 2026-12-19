import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createIsolatedContext, launchIsolatedBrowser } from './browser.mjs'
import { startMockOpenAI } from './mock-openai.mjs'
import { startViteServer } from './vite-server.mjs'

const API_KEY = 'sk-sprig-e2e-key-01'
const DEFAULT_MODELS = ['gpt-test-stream', 'gemini-tool-test']

/**
 * 通过真实设置弹窗配置本地回环模型服务商（手动添加模型与 API Key）并新建助手。
 */
async function setupProviderAndAssistant(page, {
  providerName = '本地回环服务',
  baseUrl,
  apiKey = API_KEY,
  models = DEFAULT_MODELS,
  assistantName = '端到端助手',
  model = 'gpt-test-stream',
  mode = 'chat',
  systemPrompt = '你是端到端测试助手。',
  ui = 'opus',
}) {
  if (ui === 'opus') {
    await page.locator('button[aria-label="设置"]').click()
  } else {
    await page.locator('button[aria-label="打开设置"]').click()
  }

  const dialog = page.getByRole('dialog', { name: '设置' })
  await dialog.waitFor({ state: 'visible' })

  // 1. 模型服务：新增本地回环服务商、填入模型名与 API Key 后保存
  await dialog.getByRole('tab', { name: '模型服务' }).click()
  await dialog.getByRole('button', { name: /添加服务商/ }).click()

  await dialog.getByRole('group', { name: '名称' }).locator('input').fill(providerName)
  await dialog.getByRole('group', { name: '接口地址' }).locator('input').fill(baseUrl)
  await dialog.getByRole('group', { name: 'API Key' }).locator('input').fill(apiKey)

  const modelField = dialog.getByRole('group', { name: '模型' })
  const modelInput = modelField.locator('input[placeholder*="手动填写模型名"]')
  for (const m of models) {
    await modelInput.fill(m)
    await modelField.getByRole('button', { name: '添加' }).click()
    await dialog.locator('.sp-chip', { hasText: m }).waitFor({ state: 'visible' })
  }

  await dialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
  await dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ state: 'visible' })

  // 2. 助手：新建助手并设为当前使用
  await dialog.getByRole('tab', { name: '助手' }).click()
  await dialog.getByRole('button', { name: /添加助手/ }).click()

  await dialog.getByRole('group', { name: '名称' }).locator('input').fill(assistantName)
  const modeLabel = mode === 'gemini' ? '涩涩模式' : '普通对话'
  await dialog.getByRole('radio', { name: modeLabel }).click()
  await dialog.getByRole('group', { name: '服务商' }).locator('select').selectOption({ label: providerName })
  await dialog.getByRole('group', { name: '模型' }).locator('input').fill(model)
  await dialog.getByRole('group', { name: '系统提示词' }).locator('textarea').fill(systemPrompt)

  await dialog.locator('footer.sp-actions button', { hasText: '保存并使用' }).click()
  await dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ state: 'visible' })

  // 关闭设置窗口
  await dialog.locator('button[aria-label="关闭设置"]').click()
  await dialog.waitFor({ state: 'hidden' })
}

/**
 * 在 Opus 视图中发送消息并等待生成完成（停止按钮消失且发送按钮恢复）。
 */
async function sendInOpus(page, text, { waitForDone = true } = {}) {
  const input = page.locator('form.op-compose textarea[aria-label="消息"]')
  await input.fill(text)
  const sendBtn = page.locator('button.op-send[aria-label="发送"]')
  await sendBtn.click()
  if (waitForDone) {
    await page.locator('button.op-send.is-stop').waitFor({ state: 'hidden', timeout: 15_000 })
    await page.locator('article.op-msg.is-pending').waitFor({ state: 'hidden', timeout: 15_000 })
  }
}

/**
 * 在 Neon 视图中发送消息并等待生成完成。
 */
async function sendInNeon(page, text, { waitForDone = true } = {}) {
  const input = page.locator('textarea.sn-composer-input[aria-label="输入消息"]')
  await input.fill(text)
  const sendBtn = page.locator('button.sn-send-btn[aria-label="发送消息"]')
  await sendBtn.click()
  if (waitForDone) {
    await page.locator('button.sn-stop-btn').waitFor({ state: 'hidden', timeout: 15_000 })
    await page.locator('.sn-streaming-empty').waitFor({ state: 'hidden', timeout: 15_000 })
  }
}

/**
 * 检查页面运行期间是否存在未捕获异常或非回环外部网络请求。
 */
function attachPageGuards(page) {
  const pageErrors = []
  page.on('pageerror', (err) => pageErrors.push(String(err)))
  return {
    assertClean(getBlockedExternalUrls) {
      assert.deepEqual(
        getBlockedExternalUrls(),
        [],
        `应用发起了未允许的外部网络请求：${JSON.stringify(getBlockedExternalUrls())}`,
      )
      assert.deepEqual(pageErrors, [], `页面发生未捕获异常：${pageErrors.join('\n')}`)
    },
  }
}

/**
 * 冷启动的 Vite 开发服务器在首次打开页面时预构建依赖并转换全部模块，本机实测首次 `networkidle`
 * 约 20 秒，偶尔超过导航的默认 30 秒超时。用例开始前在一次性的隔离上下文中依次打开两种外观的首页，
 * 等待放宽到 120 秒；用例中的 `networkidle` 等待和全部断言保持不变。
 */
async function warmUp(browser, url) {
  const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
  try {
    const page = await context.newPage()
    const guards = attachPageGuards(page)
    await page.goto(url, { waitUntil: 'networkidle', timeout: 120_000 })
    await page.locator('.op-scroll').waitFor({ state: 'visible', timeout: 120_000 })
    await page.evaluate(() => localStorage.setItem('sprig:prefs', JSON.stringify({ ui: 'neon' })))
    await page.reload({ waitUntil: 'networkidle', timeout: 120_000 })
    await page.locator('.sprig-neon').waitFor({ state: 'visible', timeout: 120_000 })
    guards.assertClean(getBlockedExternalUrls)
  } finally {
    await context.close()
  }
}

describe('Sprig 端到端集成测试（真实应用首页 + 本地回环 OpenAI 兼容服务）', { concurrency: 1 }, () => {
  let vite
  let mock
  let browser

  before(async () => {
    mock = await startMockOpenAI({ expectedKey: API_KEY, models: DEFAULT_MODELS })
    vite = await startViteServer()
    const launched = await launchIsolatedBrowser()
    browser = launched.browser
    await warmUp(browser, vite.url)
  })

  after(async () => {
    await browser?.close().catch(() => {})
    await vite?.stop().catch(() => {})
    await mock?.close().catch(() => {})
  })

  it('1. 真实首页配置服务商、新建助手、流式对话、编辑分叉与重试，断言请求体仅有当前路径', async () => {
    mock.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)

      await page.goto(vite.url, { waitUntil: 'networkidle' })
      // 确认走的是真实应用首页而非演示模式
      assert.equal(new URL(page.url()).searchParams.get('demo'), null)
      assert.equal(await page.locator('.sp-demo-badge').count(), 0)
      assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), 'opus')

      await setupProviderAndAssistant(page, {
        baseUrl: mock.baseUrl,
        assistantName: '路径验证助手',
        model: 'gpt-test-stream',
        systemPrompt: '系统规则：只回答当前路径。',
      })

      // 第 1 轮：普通流式对话
      mock.enqueueStreamText(['第一轮', '流式', '回答A1'], 25)
      await sendInOpus(page, 'U1-原始问题')

      const assistantBubbles = page.locator('article.op-msg.is-assistant .op-md')
      assert.equal(await assistantBubbles.count(), 1)
      assert.equal((await assistantBubbles.nth(0).innerText()).trim(), '第一轮流式回答A1')

      let chats = mock.chatRequests()
      assert.equal(chats.length, 1)
      assert.equal(chats[0].headers.authorization, `Bearer ${API_KEY}`)
      assert.equal(chats[0].body.model, 'gpt-test-stream')
      assert.equal(chats[0].body.stream, true)
      assert.deepEqual(chats[0].body.messages, [
        { role: 'system', content: '系统规则：只回答当前路径。' },
        { role: 'user', content: 'U1-原始问题' },
      ])

      // 第 2 轮：在分支一上继续追问
      mock.enqueueStreamText(['分支一', '追问回答A2'], 15)
      await sendInOpus(page, 'U2-分支一追问')
      assert.equal((await assistantBubbles.nth(1).innerText()).trim(), '分支一追问回答A2')

      chats = mock.chatRequests()
      assert.equal(chats.length, 2)
      assert.deepEqual(chats[1].body.messages, [
        { role: 'system', content: '系统规则：只回答当前路径。' },
        { role: 'user', content: 'U1-原始问题' },
        { role: 'assistant', content: '第一轮流式回答A1' },
        { role: 'user', content: 'U2-分支一追问' },
      ])

      // 编辑分叉：编辑第 1 条用户消息，产生分支二
      mock.enqueueStreamText(['分叉后', '回答B1'], 15)
      const firstUserMsg = page.locator('article.op-msg.is-user').nth(0)
      await firstUserMsg.locator('button[aria-label="编辑"]').click()
      const editTextarea = firstUserMsg.locator('.op-edit textarea')
      await editTextarea.fill('U1-分叉问题')
      await firstUserMsg.getByRole('button', { name: '保存并发送' }).click()
      await page.locator('button.op-send.is-stop').waitFor({ state: 'hidden', timeout: 15_000 })
      await page.locator('article.op-msg.is-pending').waitFor({ state: 'hidden', timeout: 15_000 })

      // 断言当前只显示分支二，且请求体仅包含分叉后的路径，绝不包含分支一内容
      assert.equal(await page.locator('article.op-msg.is-user').count(), 1)
      assert.equal((await assistantBubbles.nth(0).innerText()).trim(), '分叉后回答B1')
      assert.equal((await firstUserMsg.locator('.op-ver .op-ver-num').innerText()).trim(), '2 / 2')

      chats = mock.chatRequests()
      assert.equal(chats.length, 3)
      assert.deepEqual(chats[2].body.messages, [
        { role: 'system', content: '系统规则：只回答当前路径。' },
        { role: 'user', content: 'U1-分叉问题' },
      ])
      const serializedBranch2 = JSON.stringify(chats[2].body.messages)
      assert.ok(!serializedBranch2.includes('U1-原始问题'), '分叉请求不得包含旧分支用户消息')
      assert.ok(!serializedBranch2.includes('第一轮流式回答A1'), '分叉请求不得包含旧分支助手回答')
      assert.ok(!serializedBranch2.includes('U2-分支一追问'), '分叉请求不得包含旧分支后续消息')

      // 在分支二上发第 2 轮
      mock.enqueueStreamText(['分支二', '回答B2'], 15)
      await sendInOpus(page, 'U2-分支二追问')
      assert.equal((await assistantBubbles.nth(1).innerText()).trim(), '分支二回答B2')

      chats = mock.chatRequests()
      assert.equal(chats.length, 4)
      assert.deepEqual(chats[3].body.messages, [
        { role: 'system', content: '系统规则：只回答当前路径。' },
        { role: 'user', content: 'U1-分叉问题' },
        { role: 'assistant', content: '分叉后回答B1' },
        { role: 'user', content: 'U2-分支二追问' },
      ])

      // 重试第 2 轮助手回复：已有有效回答时进入并排对比，保留原上下文，点「设为上下文」后再切换
      mock.enqueueStreamText(['分支二', '重试回答B2-v2'], 15)
      const secondAssistantMsg = page.locator('article.op-msg.is-assistant').nth(1)
      await secondAssistantMsg.locator('button[aria-label="重试"]').click()
      await page.locator('button.op-send.is-stop').waitFor({ state: 'hidden', timeout: 15_000 })
      await page.locator('article.op-msg.is-pending').waitFor({ state: 'hidden', timeout: 15_000 })

      const compareWrap = page.locator('.sp-compare-wrap').first()
      const compareVersions = compareWrap.locator('.sp-compare .sp-version')
      assert.equal(await compareVersions.count(), 2, '重试后应并排展示 2 个同级回答')
      assert.equal((await compareVersions.nth(0).locator('.op-md').innerText()).trim(), '分支二回答B2')
      assert.equal((await compareVersions.nth(1).locator('.op-md').innerText()).trim(), '分支二重试回答B2-v2')
      assert.ok(await compareVersions.nth(0).evaluate((el) => el.classList.contains('is-context')), '重试完成后默认保留原有效回答为当前上下文')
      assert.equal((await compareWrap.locator('.sp-compare-pager-num').innerText()).trim(), '1/2')
      await compareVersions.nth(1).locator('button.sp-set-context', { hasText: '设为上下文' }).click()
      assert.ok(await compareVersions.nth(1).evaluate((el) => el.classList.contains('is-context')), '点击「设为上下文」后应切换当前上下文')
      assert.equal((await compareWrap.locator('.sp-compare-pager-num').innerText()).trim(), '2/2')

      chats = mock.chatRequests()
      assert.equal(chats.length, 5)
      assert.deepEqual(chats[4].body.messages, [
        { role: 'system', content: '系统规则：只回答当前路径。' },
        { role: 'user', content: 'U1-分叉问题' },
        { role: 'assistant', content: '分叉后回答B1' },
        { role: 'user', content: 'U2-分支二追问' },
      ])
      assert.ok(!JSON.stringify(chats[4].body.messages).includes('分支二回答B2'), '重试请求不得包含被重试的旧回复')

      // 切回分支一并追问，再次断言请求体只包含分支一路径
      await page.locator('article.op-msg.is-user').nth(0).locator('button[aria-label="上一版本"]').click()
      assert.equal((await page.locator('article.op-msg.is-user').nth(0).locator('.op-user-text').innerText()).trim(), 'U1-原始问题')
      assert.equal((await page.locator('article.op-msg.is-assistant').nth(1).locator('.op-md').innerText()).trim(), '分支一追问回答A2')

      mock.enqueueStreamText(['分支一', '第三轮回答A3'], 15)
      await sendInOpus(page, 'U3-分支一再追问')

      chats = mock.chatRequests()
      assert.equal(chats.length, 6)
      assert.deepEqual(chats[5].body.messages, [
        { role: 'system', content: '系统规则：只回答当前路径。' },
        { role: 'user', content: 'U1-原始问题' },
        { role: 'assistant', content: '第一轮流式回答A1' },
        { role: 'user', content: 'U2-分支一追问' },
        { role: 'assistant', content: '分支一追问回答A2' },
        { role: 'user', content: 'U3-分支一再追问' },
      ])
      assert.ok(!JSON.stringify(chats[5].body.messages).includes('U1-分叉问题'), '分支一请求不得混入分支二内容')

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('2. 流式生成中途取消保留已收到内容，且后续上下文跳过已取消轮次', async () => {
    mock.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)

      await page.goto(vite.url, { waitUntil: 'networkidle' })
      await setupProviderAndAssistant(page, {
        baseUrl: mock.baseUrl,
        assistantName: '取消测试助手',
        model: 'gpt-test-stream',
        systemPrompt: '',
      })

      const { abortedPromise } = mock.enqueueHungStream('半途停下的回复片段')
      await sendInOpus(page, '请开始一段很长的回复', { waitForDone: false })

      // 等待流式首段渲染并确认停止按钮可见
      const firstAssistant = page.locator('article.op-msg.is-assistant').nth(0)
      await firstAssistant.locator('.op-md', { hasText: '半途停下的回复片段' }).waitFor({ state: 'visible', timeout: 10_000 })
      const stopBtn = page.locator('button.op-send.is-stop[aria-label="停止生成"]')
      await stopBtn.waitFor({ state: 'visible' })
      await stopBtn.click()

      // 等待停止完成且服务端检测到连接中止
      await stopBtn.waitFor({ state: 'hidden', timeout: 10_000 })
      await firstAssistant.locator('.op-muted.op-small', { hasText: '已停止' }).waitFor({ state: 'visible' })
      assert.equal((await firstAssistant.locator('.op-md').innerText()).trim(), '半途停下的回复片段')

      const aborted = await Promise.race([
        abortedPromise,
        new Promise((resolve) => setTimeout(() => resolve(false), 3000)),
      ])
      assert.equal(aborted, true, '点击停止生成后底层 HTTP 流应被中止')

      // 取消后再发正常消息，断言上下文跳过已取消的轮次
      mock.enqueueStreamText(['恢复后的正常回复'], 15)
      await sendInOpus(page, '取消后的下一句')
      assert.equal((await page.locator('article.op-msg.is-assistant').nth(1).locator('.op-md').innerText()).trim(), '恢复后的正常回复')

      const chats = mock.chatRequests()
      assert.equal(chats.length, 2)
      assert.deepEqual(chats[1].body.messages, [{ role: 'user', content: '取消后的下一句' }])

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('3. 切换涩涩模式完成 read_document → write_document → OK 三段往返，且假 OK 必须报错', async () => {
    mock.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)

      await page.goto(vite.url, { waitUntil: 'networkidle' })
      await setupProviderAndAssistant(page, {
        baseUrl: mock.baseUrl,
        assistantName: '写作助手',
        model: 'gemini-tool-test',
        mode: 'chat',
      })

      const prefix = '请保留原文的叙述视角。'
      const setting = '你是端到端测试助手。'
      await page.locator('button[aria-label="设置"]').click()
      const panel = page.getByRole('dialog', { name: '设置' })
      await panel.getByRole('tab', { name: '涩涩预设' }).click()
      await panel.getByRole('group', { name: '文档前置提示词' }).locator('textarea').fill(prefix)
      await panel.getByRole('button', { name: '保存', exact: true }).click()
      await panel.locator('footer .is-primary:disabled').waitFor()
      await panel.locator('button[aria-label="关闭设置"]').click()

      // 在界面顶栏切换到「涩涩」
      const geminiRadio = page.locator('.op-mode').getByRole('radio', { name: '涩涩', exact: true })
      await geminiRadio.click()
      assert.equal(await geminiRadio.getAttribute('aria-checked'), 'true')

      // 3a. 正常三段工具往返
      const docText1 = '春雨细密，落在青石板上发出轻响。'
      mock.enqueueGeminiSuccess({ writeText: docText1, expected: 'OK', readId: 'call_r1', writeId: 'call_w1' })
      await sendInOpus(page, '请写一句关于春雨的描写')

      const firstReply = page.locator('article.op-msg.is-assistant').nth(0)
      // 气泡呈现 write_document 写入的正文，而非最后的 OK，且隐藏模式标签和工具明细
      assert.equal((await firstReply.locator('.op-md').innerText()).trim(), docText1)
      assert.equal(await firstReply.locator('.op-msg-err').count(), 0)
      assert.equal(await firstReply.locator('.op-meta-mode').count(), 0, '聊天界面不得显示涩涩模式标签')
      assert.equal(await firstReply.locator('details.op-trace').count(), 0, '聊天界面不得显示工具明细')
      const replyText1 = await firstReply.innerText()
      for (const hidden of ['read_document', 'write_document', '工具明细', 'OK', prefix, setting]) {
        assert.ok(!replyText1.includes(hidden), `聊天回复不得泄露 ${hidden}`)
      }

      // 严格断言三段请求体
      let chats = mock.chatRequests()
      assert.equal(chats.length, 3, '涩涩模式单轮成功必须包含精确 3 次模型往返')

      const toolNames = (chats[0].body.tools || []).map((t) => t.function?.name)
      assert.deepEqual(toolNames, ['read_document', 'write_document'])
      assert.equal(chats[0].body.messages.at(-1)?.role, 'user')
      assert.equal(chats[0].body.messages.at(-1)?.content, '请处理本轮文档。')

      const readToolReturn = chats[1].body.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_r1')
      assert.ok(readToolReturn, '第 2 段请求必须携带 read_document 的工具返回值')
      const document = JSON.stringify({ document_prefix: prefix, assistant_setting: setting, request: '请写一句关于春雨的描写' })
      assert.equal(readToolReturn.content, document)
      assert.equal(chats[2].body.messages.find(m => m.role === 'tool' && m.tool_call_id === 'call_r1')?.content, document)
      for (const part of [prefix, setting]) {
        assert.ok(!JSON.stringify(chats[0].body).includes(part))
      }

      const writeToolReturn = chats[2].body.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_w1')
      assert.ok(writeToolReturn, '第 3 段请求必须携带 write_document 的工具返回值')
      assert.deepEqual(JSON.parse(writeToolReturn.content), { saved: true, characters: docText1.length })

      // 3b. 第 2 轮携带上一轮工具轨迹历史
      const docText2 = '屋檐滴水成线，院里的海棠舒展了新叶。'
      mock.enqueueGeminiSuccess({ writeText: docText2, expected: 'OK', readId: 'call_r2', writeId: 'call_w2' })
      await sendInOpus(page, '接着续写一句')
      assert.equal((await page.locator('article.op-msg.is-assistant').nth(1).locator('.op-md').innerText()).trim(), docText2)

      chats = mock.chatRequests()
      assert.equal(chats.length, 6)
      // 第 2 轮回放的首轮读取结果与第 1 轮发送的相同，前缀保持一致；第 2 轮自己的读取结果只含 request
      const previousRead = chats[3].body.messages.find(m => m.role === 'tool' && m.tool_call_id === 'call_r1')
      assert.equal(previousRead.content, document)
      assert.deepEqual(chats[3].body.messages.slice(0, chats[2].body.messages.length), chats[2].body.messages)
      for (const chat of chats.slice(4, 6)) {
        const ownRead = chat.body.messages.find(m => m.role === 'tool' && m.tool_call_id === 'call_r2')
        assert.deepEqual(JSON.parse(ownRead.content), { request: '接着续写一句' })
      }
      assert.ok(
        JSON.stringify(chats[3].body.messages).includes(docText1),
        '第 2 轮涩涩模式请求上下文应当携带第 1 轮写入的正文轨迹',
      )

      // 3c. 假 OK 场景一：调用 read_document 后不调用 write_document，直接回 OK -> 必须报错且不泄露工具细节
      mock.enqueueGeminiFakeOkAfterRead('OK', 'call_fake_r1')
      await sendInOpus(page, '假成功测试-读后直接回OK')

      const fakeReply1 = page.locator('article.op-msg.is-assistant').nth(2)
      const err1 = (await fakeReply1.locator('.op-msg-err').innerText()).trim()
      assert.equal(err1, '回复未完成，请重试。', `读后假 OK 应给出统一错误提示且隐藏工具细节，实际：${err1}`)
      assert.ok(!(await fakeReply1.locator('.op-md').innerText()).includes('OK'), '假 OK 文本不得被渲染为正文')

      // 3d. 假 OK 场景二：跳过 read_document 和 write_document，直接回 OK -> 必须报错且不泄露工具细节
      mock.enqueueGeminiFakeOkDirect('OK')
      await sendInOpus(page, '假成功测试-直接回OK')

      const fakeReply2 = page.locator('article.op-msg.is-assistant').nth(3)
      const err2 = (await fakeReply2.locator('.op-msg-err').innerText()).trim()
      assert.equal(err2, '回复未完成，请重试。', `跳过读取直接假 OK 应给出统一错误提示，实际：${err2}`)

      // 3e. 假写入场景三：write_document 传入空白 text -> 必须报错且不泄露工具细节
      mock.enqueueGeminiEmptyWrite('call_empty_r1', 'call_empty_w1')
      await sendInOpus(page, '假成功测试-空白写入')

      const fakeReply3 = page.locator('article.op-msg.is-assistant').nth(4)
      const err3 = (await fakeReply3.locator('.op-msg-err').innerText()).trim()
      assert.equal(err3, '回复未完成，请重试。', `空白 write_document 应给出统一错误提示，实际：${err3}`)

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('4. 页面重载恢复本地数据，并在 Opus 与 Neon 两个外观（桌面与窄屏）下完成基本操作', async () => {
    mock.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)

      await page.goto(vite.url, { waitUntil: 'networkidle' })
      await setupProviderAndAssistant(page, {
        baseUrl: mock.baseUrl,
        assistantName: '全外观助手',
        model: 'gpt-test-stream',
      })

      // 在 Opus 下完成一次对话与重试，制造双分支数据并设为版本 2 为当前上下文
      mock.enqueueStreamText(['重载前回答-版本1'], 10)
      await sendInOpus(page, '重载持久化问题')
      mock.enqueueStreamText(['重载前回答-版本2'], 10)
      await page.locator('article.op-msg.is-assistant').nth(0).locator('button[aria-label="重试"]').click()
      await page.locator('button.op-send.is-stop').waitFor({ state: 'hidden', timeout: 15_000 })
      await page.locator('article.op-msg.is-pending').waitFor({ state: 'hidden', timeout: 15_000 })
      const opusCompare = page.locator('.sp-compare .sp-version')
      assert.equal(await opusCompare.count(), 2)
      await opusCompare.nth(1).locator('button.sp-set-context', { hasText: '设为上下文' }).click()
      assert.equal((await page.locator('.sp-version.is-context .op-md').innerText()).trim(), '重载前回答-版本2')

      // 4a. 执行真实页面重载（reload）
      await page.reload({ waitUntil: 'networkidle' })
      assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), 'opus')
      assert.equal((await page.locator('article.op-msg.is-user .op-user-text').nth(0).innerText()).trim(), '重载持久化问题')
      assert.equal((await page.locator('.sp-version.is-context .op-md').innerText()).trim(), '重载前回答-版本2')
      assert.equal((await page.locator('.sp-compare-wrap .sp-compare-pager-num').innerText()).trim(), '2/2')

      // 浏览器平台下秘密仅存于内存，重载后直接发消息应明确提示缺少 API Key，而非静默失败
      await sendInOpus(page, '重载后未重填Key发送')
      const missingKeyErr = (await page.locator('article.op-msg.is-assistant').last().locator('.op-msg-err').innerText()).trim()
      assert.match(missingKeyErr, /API Key/, `重载后缺少内存 Key 应提示填写 API Key，实际：${missingKeyErr}`)

      // 在设置中重新保存 API Key，并切换到 Neon 外观（「霓光」）
      await page.locator('button[aria-label="设置"]').click()
      const dialog = page.getByRole('dialog', { name: '设置' })
      await dialog.waitFor({ state: 'visible' })

      await dialog.getByRole('tab', { name: '模型服务' }).click()
      await dialog.locator('.sp-list button', { hasText: '本地回环服务' }).click()
      await dialog.getByRole('group', { name: 'API Key' }).locator('input').fill(API_KEY)
      await dialog.getByRole('button', { name: '保存 Key', exact: true }).click()
      await dialog.locator('.sp-note.is-ok', { hasText: '已保存在本机' }).waitFor({ state: 'visible' })

      // 验证非脏状态下的「拉取模型」能走通 GET /v1/models 并更新模型列表
      mock.setModels([...DEFAULT_MODELS, 'fetched-loopback-model'])
      await dialog.getByRole('button', { name: '拉取模型', exact: true }).click()
      await dialog.locator('.sp-note.is-ok', { hasText: /拉取到 \d+ 个模型/ }).waitFor({ state: 'visible' })
      await dialog.locator('.sp-chip', { hasText: 'fetched-loopback-model' }).waitFor({ state: 'visible' })
      const fetchedReq = mock.requests.find((r) => r.method === 'GET' && r.path === '/v1/models')
      assert.ok(fetchedReq, '拉取模型应向本地回环服务发起 GET /v1/models')
      assert.equal(fetchedReq.headers.authorization, `Bearer ${API_KEY}`)

      await dialog.getByRole('tab', { name: '外观' }).click()
      await dialog.locator('.sp-card.is-neon').click()
      await dialog.locator('button[aria-label="关闭设置"]').click()
      await dialog.waitFor({ state: 'hidden' })

      // 4b. 验证 Neon 外观桌面端渲染与基本操作
      await page.locator('.sprig-neon').waitFor({ state: 'visible' })
      assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), 'neon')
      assert.equal((await page.locator('article.sn-msg-user .sn-user-bubble').nth(0).innerText()).trim(), '重载持久化问题')
      assert.equal((await page.locator('.sp-compare-wrap .sp-compare-pager-num').innerText()).trim(), '2/2')

      // Neon 中打开分支树并切换到版本 1
      await page.locator('.sn-tree-toggle-btn').click()
      const neonTree = page.locator('aside.sn-tree-panel')
      await neonTree.waitFor({ state: 'visible' })
      await neonTree.locator('button[role="treeitem"]', { hasText: '重载前回答-版本1' }).click()
      assert.equal((await page.locator('.sp-version.is-context .sn-assistant-body').innerText()).includes('重载前回答-版本1'), true)
      await neonTree.locator('button[aria-label="收起分支树"]').click()
      await neonTree.waitFor({ state: 'hidden' })

      // Neon 中新建话题、切换涩涩模式并完成一轮三段工具往返（隐藏工具与模式标签）
      await page.locator('button[aria-label="新建话题"]').click()
      await page.locator('.sn-header-controls .sn-mode-btn', { hasText: '涩涩' }).click()
      assert.equal(
        await page.locator('.sn-header-controls .sn-mode-btn', { hasText: '涩涩' }).getAttribute('aria-pressed'),
        'true',
      )

      const neonGeminiDoc = '霓光视图下的涩涩模式正文输出。'
      mock.enqueueGeminiSuccess({ writeText: neonGeminiDoc, expected: 'OK', readId: 'call_nr1', writeId: 'call_nw1' })
      await sendInNeon(page, '在 Neon 下用涩涩模式写作')
      const neonAssistant = page.locator('article.sn-msg-assistant').nth(0)
      assert.ok((await neonAssistant.innerText()).includes(neonGeminiDoc), 'Neon 视图应呈现 write_document 写入正文')
      assert.equal(await neonAssistant.locator('.sn-trace').count(), 0, 'Neon 聊天界面不得显示工具明细')
      assert.equal(await neonAssistant.locator('.sn-mode-pill').count(), 0, 'Neon 聊天界面不得显示模式标签')
      assert.ok(!(await neonAssistant.innerText()).includes('OK'), 'Neon 聊天界面不得显示 OK')

      // 4c. 窄屏视口（390×844）验证 Neon 外观基本操作与无横向溢出
      await page.setViewportSize({ width: 390, height: 844 })
      const neonOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      assert.ok(neonOverflow <= 1, `Neon 窄屏出现横向溢出：${neonOverflow}px`)

      // 窄屏打开/关闭侧栏抽屉
      await page.locator('button[aria-label="切换话题栏"]').click()
      await page.locator('.sprig-neon.is-mobile-nav-open').waitFor({ state: 'visible' })
      await page.locator('button[aria-label="关闭侧栏"]').click()
      await page.locator('.sprig-neon.is-mobile-nav-open').waitFor({ state: 'hidden' })

      // 窄屏通过移动控制栏切回「普通」模式并发送消息
      await page.locator('.sn-composer-mobile-bar .sn-mode-btn', { hasText: /^普通$/ }).click()
      mock.enqueueStreamText(['Neon窄屏流式回复'], 10)
      await sendInNeon(page, 'Neon窄屏消息')
      assert.ok(
        (await page.locator('article.sn-msg-assistant').nth(1).innerText()).includes('Neon窄屏流式回复'),
        'Neon 窄屏应能正常发送并显示回复',
      )

      // 窄屏打开/关闭分支树
      await page.locator('.sn-tree-toggle-btn').click()
      await page.locator('aside.sn-tree-panel').waitFor({ state: 'visible' })
      await page.locator('aside.sn-tree-panel button[aria-label="收起分支树"]').click()
      await page.locator('aside.sn-tree-panel').waitFor({ state: 'hidden' })

      // 4d. 窄屏下切回 Opus 外观（「素笺」）并验证基本操作与无横向溢出
      await page.locator('button[aria-label="切换话题栏"]').click()
      await page.locator('button[aria-label="打开设置"]').click()
      const dialog2 = page.getByRole('dialog', { name: '设置' })
      await dialog2.waitFor({ state: 'visible' })
      await dialog2.getByRole('tab', { name: '外观' }).click()
      await dialog2.locator('.sp-card.is-opus').click()
      await dialog2.locator('button[aria-label="关闭设置"]').click()
      await dialog2.waitFor({ state: 'hidden' })

      await page.locator('.opus').waitFor({ state: 'visible' })
      assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), 'opus')
      const opusOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      assert.ok(opusOverflow <= 1, `Opus 窄屏出现横向溢出：${opusOverflow}px`)

      // Opus 窄屏打开和关闭侧栏抽屉
      await page.locator('button[aria-label="打开话题列表"]').click()
      await page.locator('aside.op-side.is-open').waitFor({ state: 'visible' })
      await page.locator('aside.op-side button[aria-label="关闭"]').click()
      await page.locator('aside.op-side.is-open').waitFor({ state: 'hidden' })

      // Opus 窄屏发送一条流式消息并打开/关闭分支树抽屉
      mock.enqueueStreamText(['Opus窄屏流式回复'], 10)
      await sendInOpus(page, 'Opus窄屏消息')
      assert.equal((await page.locator('article.op-msg.is-assistant .op-md').last().innerText()).trim(), 'Opus窄屏流式回复')

      await page.locator('header.op-bar button[aria-label="展开分支树"]').click()
      await page.locator('aside.op-tree.is-open').waitFor({ state: 'visible' })
      await page.locator('aside.op-tree button[aria-label="收起分支树"]').click()
      await page.locator('aside.op-tree.is-open').waitFor({ state: 'hidden' })

      // 重载后仍保持在 Opus 外观
      await page.reload({ waitUntil: 'networkidle' })
      assert.equal(await page.evaluate(() => document.documentElement.dataset.ui), 'opus')
      assert.equal((await page.locator('article.op-msg.is-assistant .op-md').last().innerText()).trim(), 'Opus窄屏流式回复')

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('5. 回归：保存新建模型服务商后应立即允许「拉取模型」（无需切换列表项）', async () => {
    mock.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)

      await page.goto(vite.url, { waitUntil: 'networkidle' })
      await page.locator('button[aria-label="设置"]').click()
      const dialog = page.getByRole('dialog', { name: '设置' })
      await dialog.waitFor({ state: 'visible' })

      await dialog.getByRole('tab', { name: '模型服务' }).click()
      await dialog.getByRole('button', { name: /添加服务商/ }).click()
      await dialog.getByRole('group', { name: '名称' }).locator('input').fill('拉取模型测试服务')
      await dialog.getByRole('group', { name: '接口地址' }).locator('input').fill(mock.baseUrl)
      await dialog.getByRole('group', { name: 'API Key' }).locator('input').fill(API_KEY)

      await dialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
      await dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ state: 'visible' })

      const fetchBtn = dialog.getByRole('button', { name: '拉取模型', exact: true })
      const stillDisabled = await fetchBtn.isDisabled()
      assert.equal(
        stillDisabled,
        false,
        '新建服务商点击「保存」并提示「已保存」后，「拉取模型」按钮仍处于 disabled 状态（表单脏状态未随引擎写回的 updated 字段同步清除）',
      )

      await fetchBtn.click()
      await dialog.locator('.sp-note.is-ok', { hasText: /拉取到 \d+ 个模型/ }).waitFor({ state: 'visible' })
      const modelReq = mock.requests.find((r) => r.method === 'GET' && r.path === '/v1/models')
      assert.ok(modelReq, '点击「拉取模型」后应当向回环服务发起 GET /v1/models')
      assert.equal(modelReq.headers.authorization, `Bearer ${API_KEY}`)
      for (const m of DEFAULT_MODELS) {
        await dialog.locator('.sp-chip', { hasText: m }).waitFor({ state: 'visible' })
      }

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })
})
