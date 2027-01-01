import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createIsolatedContext, launchIsolatedBrowser } from './browser.mjs'
import { startMockOpenAI } from './mock-openai.mjs'
import { acceptConfirm, chooseMode, closeSettings, openSettings, pullModels, sendAndWait, versionNumber } from './ui.mjs'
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
}) {
  const dialog = await openSettings(page)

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
  const modeLabel = mode === 'gemini' ? '写作模式' : '普通对话'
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
 * 约 20 秒，偶尔超过导航的默认 30 秒超时。用例开始前在一次性的隔离上下文中打开首页，
 * 等待放宽到 120 秒；用例中的 `networkidle` 等待和全部断言保持不变。
 */
async function warmUp(browser, url) {
  const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
  try {
    const page = await context.newPage()
    const guards = attachPageGuards(page)
    await page.goto(url, { waitUntil: 'networkidle', timeout: 120_000 })
    await page.locator('.ch-scroll').waitFor({ state: 'visible', timeout: 120_000 })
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

      await setupProviderAndAssistant(page, {
        baseUrl: mock.baseUrl,
        assistantName: '路径验证助手',
        model: 'gpt-test-stream',
        systemPrompt: '系统规则：只回答当前路径。',
      })

      // 第 1 轮：普通流式对话
      mock.enqueueStreamText(['第一轮', '流式', '回答A1'], 25)
      await sendAndWait(page, 'U1-原始问题')

      const assistantBubbles = page.locator('article.ch-msg.is-assistant .ch-md')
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
      await sendAndWait(page, 'U2-分支一追问')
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
      const firstUserMsg = page.locator('article.ch-msg.is-user').nth(0)
      await firstUserMsg.locator('button[aria-label="编辑"]').click()
      const editTextarea = firstUserMsg.locator('.ch-edit textarea')
      await editTextarea.fill('U1-分叉问题')
      await firstUserMsg.getByRole('button', { name: '保存并发送' }).click()
      await page.locator('button.ch-send.is-stop').waitFor({ state: 'hidden', timeout: 15_000 })
      await page.locator('article.ch-msg.is-pending').waitFor({ state: 'hidden', timeout: 15_000 })

      // 断言当前只显示分支二，且请求体仅包含分叉后的路径，绝不包含分支一内容
      assert.equal(await page.locator('article.ch-msg.is-user').count(), 1)
      assert.equal((await assistantBubbles.nth(0).innerText()).trim(), '分叉后回答B1')
      assert.equal((await firstUserMsg.locator('.ch-ver .ch-ver-num').innerText()).trim(), '2 / 2')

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
      await sendAndWait(page, 'U2-分支二追问')
      assert.equal((await assistantBubbles.nth(1).innerText()).trim(), '分支二回答B2')

      chats = mock.chatRequests()
      assert.equal(chats.length, 4)
      assert.deepEqual(chats[3].body.messages, [
        { role: 'system', content: '系统规则：只回答当前路径。' },
        { role: 'user', content: 'U1-分叉问题' },
        { role: 'assistant', content: '分叉后回答B1' },
        { role: 'user', content: 'U2-分支二追问' },
      ])

      // 重试第 2 轮助手回复：直接显示并选中新回答，旧回答留在上一版本
      mock.enqueueStreamText(['分支二', '重试回答B2-v2'], 15)
      const secondAssistantMsg = page.locator('article.ch-msg.is-assistant').nth(1)
      await secondAssistantMsg.locator('button[aria-label="重试"]').click()
      await page.locator('button.ch-send.is-stop').waitFor({ state: 'hidden', timeout: 15_000 })
      await page.locator('article.ch-msg.is-pending').waitFor({ state: 'hidden', timeout: 15_000 })

      assert.equal(await page.locator('.sp-compare').count(), 0, '默认只显示选中的回答')
      assert.equal((await assistantBubbles.nth(1).innerText()).trim(), '分支二重试回答B2-v2')
      assert.equal(await versionNumber(secondAssistantMsg), '2/2')
      await secondAssistantMsg.locator('button[aria-label="上一版本"]').click()
      assert.equal((await assistantBubbles.nth(1).innerText()).trim(), '分支二回答B2')

      // 并排显示两个回答，把新回答设为上下文，再单独显示
      await secondAssistantMsg.getByRole('button', { name: '并排' }).click()
      const compareWrap = page.locator('.sp-compare-wrap').first()
      const compareVersions = compareWrap.locator('.sp-compare .sp-version')
      assert.deepEqual(await compareVersions.locator('.ch-md').allInnerTexts(), ['分支二回答B2', '分支二重试回答B2-v2'])
      assert.ok(await compareVersions.nth(0).evaluate((el) => el.classList.contains('is-context')))
      await compareVersions.nth(1).locator('button.sp-set-context', { hasText: '设为上下文' }).click()
      assert.ok(await compareVersions.nth(1).evaluate((el) => el.classList.contains('is-context')), '点击「设为上下文」后应切换当前上下文')
      assert.equal(await versionNumber(compareWrap), '2/2')
      await compareWrap.getByRole('button', { name: '单独' }).click()
      assert.equal(await page.locator('.sp-compare').count(), 0)
      assert.equal((await assistantBubbles.nth(1).innerText()).trim(), '分支二重试回答B2-v2')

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
      await page.locator('article.ch-msg.is-user').nth(0).locator('button[aria-label="上一版本"]').click()
      assert.equal((await page.locator('article.ch-msg.is-user').nth(0).locator('.ch-user-text').innerText()).trim(), 'U1-原始问题')
      assert.equal((await page.locator('article.ch-msg.is-assistant').nth(1).locator('.ch-md').innerText()).trim(), '分支一追问回答A2')

      mock.enqueueStreamText(['分支一', '第三轮回答A3'], 15)
      await sendAndWait(page, 'U3-分支一再追问')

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

  it('2. 流式生成中途取消保留已收到内容，后续请求带上保留的片段', async () => {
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
      await page.locator('form.ch-compose textarea').fill('请开始一段很长的回复')
      await page.locator('button.ch-send[aria-label="发送"]').click()

      // 等待流式首段渲染并确认停止按钮可见
      const firstAssistant = page.locator('article.ch-msg.is-assistant').nth(0)
      await firstAssistant.locator('.ch-md', { hasText: '半途停下的回复片段' }).waitFor({ state: 'visible', timeout: 10_000 })
      const stopBtn = page.locator('button.ch-send.is-stop[aria-label="停止生成"]')
      await stopBtn.waitFor({ state: 'visible' })
      await stopBtn.click()

      // 等待停止完成且服务端检测到连接中止
      await stopBtn.waitFor({ state: 'hidden', timeout: 10_000 })
      await firstAssistant.locator('.ch-stopped', { hasText: '已停止' }).waitFor({ state: 'visible' })
      assert.equal((await firstAssistant.locator('.ch-md').innerText()).trim(), '半途停下的回复片段')

      const aborted = await Promise.race([
        abortedPromise,
        new Promise((resolve) => setTimeout(() => resolve(false), 3000)),
      ])
      assert.equal(aborted, true, '点击停止生成后底层 HTTP 流应被中止')

      // 取消后再发正常消息，断言请求带上已取消回复中保留的片段
      mock.enqueueStreamText(['恢复后的正常回复'], 15)
      await sendAndWait(page, '取消后的下一句')
      assert.equal((await page.locator('article.ch-msg.is-assistant').nth(1).locator('.ch-md').innerText()).trim(), '恢复后的正常回复')

      const chats = mock.chatRequests()
      assert.equal(chats.length, 2)
      assert.deepEqual(chats[1].body.messages, [
        { role: 'user', content: '请开始一段很长的回复' },
        { role: 'assistant', content: '半途停下的回复片段' },
        { role: 'user', content: '取消后的下一句' },
      ])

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
      await panel.getByRole('tab', { name: '写作预设' }).click()
      await panel.getByRole('group', { name: '文档前置提示词' }).locator('textarea').fill(prefix)
      await panel.getByRole('button', { name: '保存', exact: true }).click()
      await panel.locator('footer .is-primary:disabled').waitFor()
      await panel.locator('button[aria-label="关闭设置"]').click()

      // 在输入框切换到「写作」
      await chooseMode(page, 'gemini')
      assert.equal((await page.locator('button.ch-mode').innerText()).trim(), '写作')

      // 3a. 正常三段工具往返
      const docText1 = '春雨细密，落在青石板上发出轻响。'
      mock.enqueueGeminiSuccess({ writeText: docText1, expected: 'OK', readId: 'call_r1', writeId: 'call_w1' })
      await sendAndWait(page, '请写一句关于春雨的描写')

      const firstReply = page.locator('article.ch-msg.is-assistant').nth(0)
      // 气泡呈现 write_document 写入的正文，而非最后的 OK，且隐藏模式标签和工具明细
      assert.equal((await firstReply.locator('.ch-md').innerText()).trim(), docText1)
      assert.equal(await firstReply.locator('.ch-msg-err').count(), 0)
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
      await sendAndWait(page, '接着续写一句')
      assert.equal((await page.locator('article.ch-msg.is-assistant').nth(1).locator('.ch-md').innerText()).trim(), docText2)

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
      await sendAndWait(page, '假成功测试-读后直接回OK')

      const fakeReply1 = page.locator('article.ch-msg.is-assistant').nth(2)
      const err1 = (await fakeReply1.locator('.ch-msg-err').innerText()).trim()
      assert.equal(err1, '模型没有写入正文，模型回复如下', `读后假 OK 应说明没有写入正文且隐藏工具细节，实际：${err1}`)
      assert.equal((await fakeReply1.locator('.ch-said').innerText()).trim(), 'OK', '原话应显示在引用区')
      assert.ok(!(await fakeReply1.locator('.ch-md').innerText()).includes('OK'), '假 OK 文本不得被渲染为正文')

      // 3d. 假 OK 场景二：跳过 read_document 和 write_document，直接回 OK -> 必须报错且不泄露工具细节。
      // 出错的回答没有正文，后一次提问成为前一次的另一个版本，仍是第 3 轮
      mock.enqueueGeminiFakeOkDirect('OK')
      await sendAndWait(page, '假成功测试-直接回OK')

      const fakeReply2 = page.locator('article.ch-msg.is-assistant').nth(2)
      const err2 = (await fakeReply2.locator('.ch-msg-err').innerText()).trim()
      assert.equal(err2, '模型没有写入正文，模型回复如下', `跳过读取直接假 OK 应说明没有写入正文，实际：${err2}`)
      assert.equal((await fakeReply2.locator('.ch-said').innerText()).trim(), 'OK', '原话应显示在引用区')

      // 3e. 假写入场景三：write_document 传入空白 text -> 必须报错且不泄露工具细节
      mock.enqueueGeminiEmptyWrite('call_empty_r1', 'call_empty_w1')
      await sendAndWait(page, '假成功测试-空白写入')

      const fakeReply3 = page.locator('article.ch-msg.is-assistant').nth(2)
      const err3 = (await fakeReply3.locator('.ch-msg-err').innerText()).trim()
      assert.equal(err3, '回复未完成，请重试。', `空白 write_document 应给出统一错误提示，实际：${err3}`)
      assert.equal(await fakeReply3.locator('.ch-said').count(), 0, '没有原话时不显示引用区')

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('4. 页面重载恢复本地数据，并在桌面与窄屏下完成基本操作', async () => {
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

      // 完成一次对话与重试，制造双分支数据，并改为并排显示
      mock.enqueueStreamText(['重载前回答-版本1'], 10)
      await sendAndWait(page, '重载持久化问题')
      mock.enqueueStreamText(['重载前回答-版本2'], 10)
      await page.locator('article.ch-msg.is-assistant').nth(0).locator('button[aria-label="重试"]').click()
      await page.locator('button.ch-send.is-stop').waitFor({ state: 'hidden', timeout: 15_000 })
      await page.locator('article.ch-msg.is-pending').waitFor({ state: 'hidden', timeout: 15_000 })
      await page.getByRole('button', { name: '并排' }).click()
      assert.equal(await page.locator('.sp-compare .sp-version').count(), 2)
      assert.equal((await page.locator('.sp-version.is-context .ch-md').innerText()).trim(), '重载前回答-版本2')

      // 4a. 执行真实页面重载（reload），选中的版本和显示方式都保留
      await page.reload({ waitUntil: 'networkidle' })
      assert.equal((await page.locator('article.ch-msg.is-user .ch-user-text').nth(0).innerText()).trim(), '重载持久化问题')
      assert.equal((await page.locator('.sp-version.is-context .ch-md').innerText()).trim(), '重载前回答-版本2')
      assert.equal(await versionNumber(page.locator('.sp-compare-wrap')), '2/2')

      // 浏览器平台下秘密仅存于内存，重载后直接发消息应明确提示缺少 API Key，而非静默失败
      await sendAndWait(page, '重载后未重填Key发送')
      const missingKeyErr = (await page.locator('article.ch-msg.is-assistant').last().locator('.ch-msg-err').innerText()).trim()
      assert.match(missingKeyErr, /API Key/, `重载后缺少内存 Key 应提示填写 API Key，实际：${missingKeyErr}`)

      // 在设置中重新保存 API Key，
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
      await pullModels(page)
      await dialog.locator('.sp-chip', { hasText: 'fetched-loopback-model' }).waitFor({ state: 'visible' })
      const fetchedReq = mock.requests.find((r) => r.method === 'GET' && r.path === '/v1/models')
      assert.ok(fetchedReq, '拉取模型应向本地回环服务发起 GET /v1/models')
      assert.equal(fetchedReq.headers.authorization, `Bearer ${API_KEY}`)

      await closeSettings(page)

      // 4b. 打开分支面板并切换到版本 1
      await page.locator('header.ch-bar button[aria-label^="展开分支树"]').click()
      const tree = page.locator('aside.ch-tree.is-open')
      await tree.waitFor({ state: 'visible' })
      await tree.locator('button.ch-row-btn', { hasText: '重载前回答-版本1' }).click()
      assert.equal((await page.locator('.sp-version.is-context .ch-md').innerText()).trim(), '重载前回答-版本1')
      await page.locator('aside.ch-tree button[aria-label="收起分支树"]').click()
      await tree.waitFor({ state: 'hidden' })

      // 4c. 收起和展开侧栏
      await page.locator('button[aria-label="收起侧栏"]').click()
      await page.locator('aside.ch-side').waitFor({ state: 'hidden' })
      await page.locator('button[aria-label="展开侧栏"]').click()
      await page.locator('aside.ch-side').waitFor({ state: 'visible' })

      // 4d. 话题菜单：重命名、删除
      await page.locator('button.ch-new').click()
      await page.locator('.ch-topic.is-on button[aria-label^="话题操作"]').click()
      await page.getByRole('menuitem', { name: '重命名' }).click()
      await page.locator('input[aria-label="话题名称"]').fill('改过的名称')
      await page.keyboard.press('Enter')
      assert.equal((await page.locator('.ch-topic.is-on .ch-topic-title').innerText()).trim(), '改过的名称')
      await page.locator('.ch-topic-main', { hasText: '改过的名称' }).click({ button: 'right' })
      await page.getByRole('menuitem', { name: '删除话题' }).click()
      await acceptConfirm(page, '删除')
      assert.equal(await page.locator('.ch-topic-main', { hasText: '改过的名称' }).count(), 0)
      await page.locator('.ch-topic-main', { hasText: '重载持久化问题' }).click()

      // 4e. 窄屏（390×844）无横向溢出，侧栏抽屉可打开和关闭
      await page.setViewportSize({ width: 390, height: 844 })
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      assert.ok(overflow <= 1, `窄屏出现横向溢出：${overflow}px`)
      await page.locator('button[aria-label="打开话题列表"]').click()
      await page.locator('aside.ch-side.is-open').waitFor({ state: 'visible' })
      await page.locator('.ch-scrim.is-side').click({ position: { x: 380, y: 420 } })
      await page.locator('aside.ch-side').waitFor({ state: 'hidden' })

      // 窄屏发送消息，打开和关闭分支面板
      mock.enqueueStreamText(['窄屏流式回复'], 10)
      await sendAndWait(page, '窄屏消息')
      assert.equal((await page.locator('article.ch-msg.is-assistant .ch-md').last().innerText()).trim(), '窄屏流式回复')
      await page.locator('header.ch-bar button[aria-label^="展开分支树"]').click()
      await tree.waitFor({ state: 'visible' })
      // 「收起分支树」在开关原来的位置，紧接着点算连点，不生效
      await page.waitForTimeout(600)
      await page.locator('aside.ch-tree button[aria-label="收起分支树"]').click()
      await tree.waitFor({ state: 'hidden' })

      // 重载后内容保留
      await page.reload({ waitUntil: 'networkidle' })
      assert.equal((await page.locator('article.ch-msg.is-assistant .ch-md').last().innerText()).trim(), '窄屏流式回复')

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

      await pullModels(page)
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
