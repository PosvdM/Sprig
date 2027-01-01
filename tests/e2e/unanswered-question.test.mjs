import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { createIsolatedContext, launchIsolatedBrowser } from './browser.mjs'
import { startMockOpenAI } from './mock-openai.mjs'
import { askDeleteMessage } from './ui.mjs'
import { startViteServer } from './vite-server.mjs'

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

const KEY_A = 'sk-sprig-unanswered-a'
const EXPECTED_HINT = '发送新提问会另建一个版本，保留这条提问。'
const SKIPPED_HINT = '这一轮不会发给模型。'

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
      assert.deepEqual(pageErrors, [], `页面发生未捕获异常：${JSON.stringify(pageErrors)}`)
    },
  }
}

const s = {
  userMsg: 'article.ch-msg.is-user',
  assistantMsg: 'article.ch-msg.is-assistant',
  assistantText: '.ch-md',
  pager: '.ch-ver',
  pagerPrev: 'button[aria-label="上一版本"]',
  editBtn: 'button[aria-label="编辑"]',
  editArea: '.ch-edit textarea',
  composer: 'form.ch-compose textarea[aria-label="消息"]',
  sendBtn: 'button.ch-send[aria-label="发送"]',
  stopBtn: 'button.ch-send.is-stop',
  pendingAssistant: 'article.ch-msg.is-assistant.is-pending',
  getMsgId: (el) => el.id.replace(/^ch-m-/, ''),
}

async function setupView(page, viteUrl, mockA) {
  await page.setViewportSize({ width: 1280, height: 860 })
  await page.goto(viteUrl, { waitUntil: 'networkidle' })
  await page.locator('.ch-thread').waitFor({ state: 'visible' })

  await page.locator('button[aria-label="设置"]').click()
  const dialog = page.getByRole('dialog', { name: '设置' })
  await dialog.waitFor({ state: 'visible' })

  await dialog.getByRole('tab', { name: '模型服务' }).click()
  await dialog.getByRole('button', { name: /添加服务商/ }).click()
  await dialog.getByRole('group', { name: '名称' }).locator('input').fill('本地模拟')
  await dialog.getByRole('group', { name: '接口地址' }).locator('input').fill(mockA.baseUrl)
  await dialog.getByRole('group', { name: 'API Key' }).locator('input').fill(KEY_A)
  const modelField = dialog.getByRole('group', { name: '模型' })
  await modelField.locator('input[placeholder*="手动填写模型名"]').fill('alpha-1')
  await modelField.getByRole('button', { name: '添加' }).click()
  await dialog.locator('.sp-chip', { hasText: 'alpha-1' }).waitFor({ state: 'visible' })
  await dialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
  await dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ state: 'visible' })

  await dialog.getByRole('tab', { name: '助手' }).click()
  await dialog.getByRole('button', { name: /添加助手/ }).click()
  await dialog.getByRole('group', { name: '名称' }).locator('input').fill('核验助手')
  await dialog.getByRole('radio', { name: '普通对话' }).click()
  await dialog.getByRole('group', { name: '默认服务商' }).locator('select').selectOption({ label: '本地模拟' })
  await dialog.getByRole('group', { name: '默认模型' }).locator('input').fill('alpha-1')
  await dialog.locator('footer.sp-actions button', { hasText: '保存并使用' }).click()
  await dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ state: 'visible' })

  await dialog.locator('button[aria-label="关闭设置"]').click()
  await dialog.waitFor({ state: 'hidden' })
}

async function waitIdle(page) {
  await page.locator(s.stopBtn).waitFor({ state: 'hidden', timeout: 15_000 })
  await page.locator(s.pendingAssistant).waitFor({ state: 'hidden', timeout: 15_000 })
}

async function sendAndWait(page, text) {
  await page.locator(s.composer).fill(text)
  await page.locator(s.sendBtn).click()
  await waitIdle(page)
}

async function deleteLastAssistantReply(page) {
  const lastReply = page.locator(s.assistantMsg).last()
  const dlg = await askDeleteMessage(page, lastReply)
  await dlg.getByRole('button', { name: '删除' }).click()
  await dlg.waitFor({ state: 'hidden' })
}

function enqueueControlledStream(mock, firstChunk, restChunks) {
  let release
  let firstSent
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const firstSentPromise = new Promise((resolve) => {
    firstSent = resolve
  })
  mock.enqueue(async ({ res, body, cors }) => {
    res.writeHead(200, {
      ...cors,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
    })
    const writeDelta = (delta, finish_reason = null) => {
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-ctrl',
          object: 'chat.completion.chunk',
          model: body.model,
          choices: [{ index: 0, delta, finish_reason }],
        })}\n\n`,
      )
    }
    writeDelta({ content: firstChunk })
    firstSent()
    await gate
    for (const chunk of restChunks) {
      if (res.destroyed) return
      writeDelta({ content: chunk })
      await new Promise((r) => setTimeout(r, 15))
    }
    writeDelta({}, 'stop')
    res.write('data: [DONE]\n\n')
    res.end()
  })
  return { firstSentPromise, release }
}

async function assertUserPagerAtEnd(userLocator, expectedText) {
  const check = await userLocator.evaluate(
    (article, { toolbarSel, switchSel, pagerNumSel }) => {
      const bar = article.querySelector(toolbarSel)
      const more = bar?.querySelector('button[aria-label="更多操作"]')
      const pager = bar?.querySelector(switchSel)
      const children = bar ? Array.from(bar.children) : []
      return {
        hasPager: Boolean(pager),
        pagerText: pager?.querySelector(pagerNumSel)?.textContent?.replace(/\s+/g, '') ?? '',
        atEnd: Boolean(
          more &&
            pager &&
            children.indexOf(pager) > children.indexOf(more) &&
            children.indexOf(pager) === children.length - 1,
        ),
      }
    },
    { toolbarSel: '.ch-tools', switchSel: '.ch-switch', pagerNumSel: '.ch-ver-num' },
  )
  assert.equal(check.hasPager, true, `多版本提问应显示同级版本切换器`)
  assert.equal(check.pagerText, expectedText, `提问版本切换器计数应为 ${expectedText}，实际：${check.pagerText}`)
  assert.equal(check.atEnd, true, `提问版本切换器必须保持在操作栏最末尾`)
}

async function assertNarrowNoOverflow(page, userLocator) {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(160)
  const metrics = await userLocator.evaluate((article) => {
    const retryBtn = article.querySelector('button.sp-retry-question')
    const hint = article.querySelector('.sp-turn-hint')
    const br = retryBtn?.getBoundingClientRect()
    const hr = hint?.getBoundingClientRect()
    return {
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      retryInView: Boolean(br && br.width > 0 && br.left >= 0 && br.right <= window.innerWidth + 1),
      hintInView: Boolean(hr && hr.width > 0 && hr.left >= 0 && hr.right <= window.innerWidth + 1),
    }
  })
  assert.ok(metrics.pageOverflow <= 1, `390px 窄屏无回答提问不得造成整页横向溢出：${metrics.pageOverflow}`)
  assert.equal(metrics.retryInView, true, `390px 窄屏「重新回答」按钮应在视口内且不溢出`)
  assert.equal(metrics.hintInView, true, `390px 窄屏提示文字应在视口内且不溢出`)
  await page.setViewportSize({ width: 1280, height: 860 })
  await page.waitForTimeout(120)
}

/** 各条提问操作栏的第一个按钮。 */
const firstButtons = (page) => page.locator(s.userMsg).evaluateAll((all) => all.map((el) => el.querySelector('.ch-tools > button').getAttribute('aria-label')))

/** 各条消息下的说明，没有的记为空。 */
const hints = (page) => page.locator('article.ch-msg').evaluateAll((all) => all.map((el) => el.querySelector('.sp-turn-hint')?.textContent.trim() ?? ''))

describe('Sprig 末尾未回答提问恢复流程 E2E', { concurrency: 1 }, () => {
  let vite
  let mockA
  let browser

  before(async () => {
    mockA = await startMockOpenAI({ expectedKey: KEY_A, models: ['alpha-1'] })
    vite = await startViteServer({ port: await freePort() })
    ;({ browser } = await launchIsolatedBrowser())
  })

  after(async () => {
    await browser?.close()
    await vite?.stop()
    await mockA?.close()
  })

  it(`1. 删除唯一回复后保留原提问与草稿、无助手卡片、显示「重新回答」与提示且 390px 窄屏不溢出`, async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await setupView(page, vite.url, mockA)

      mockA.enqueueStreamText(['前置第一轮回答'], 10)
      await sendAndWait(page, '前置第一轮提问')
      mockA.enqueueStreamText(['将被删除的唯一回答'], 10)
      await sendAndWait(page, '末尾待重答提问')

      const reqBeforeDelete = mockA.chatRequests().length
      await page.locator(s.composer).fill('尚未发送的草稿文字')

      await deleteLastAssistantReply(page)

      // 不自动调用模型，草稿完整保留，原提问不隐藏，不出现空助手卡片
      assert.equal(mockA.chatRequests().length, reqBeforeDelete, `删除唯一回复不得自动调用模型`)
      assert.equal(await page.locator(s.composer).inputValue(), '尚未发送的草稿文字', `删除唯一回复不得丢失已有草稿`)
      assert.equal(await page.locator(s.userMsg).count(), 2)
      assert.equal(await page.locator(s.assistantMsg).count(), 1, `单独无回答提问下方不得出现助手卡片`)

      const firstUser = page.locator(s.userMsg).nth(0)
      const lastUser = page.locator(s.userMsg).nth(1)
      assert.ok((await lastUser.innerText()).includes('末尾待重答提问'))

      // 移开鼠标确认未回答提问操作栏常显，显示「重新回答」与轻量提示；已有回答的历史提问不显示
      await page.mouse.move(4, 4)
      await page.waitForTimeout(160)
      assert.equal(await firstUser.locator('button.sp-retry-question').count(), 0, `已有回复的历史提问不得显示「重新回答」`)
      assert.equal(await firstUser.locator('.sp-turn-hint').count(), 0)

      const retryBtn = lastUser.locator('button.sp-retry-question[aria-label="重新回答"]')
      await retryBtn.waitFor({ state: 'visible' })
      assert.equal((await retryBtn.innerText()).trim(), '重新回答')
      const retryStyle = await retryBtn.evaluate((el) => ({
        fontSize: getComputedStyle(el).fontSize,
        fontWeight: getComputedStyle(el).fontWeight,
        opacity: getComputedStyle(el).opacity,
      }))
      assert.equal(retryStyle.fontSize, '12px', `「重新回答」按钮字号应为 12px，实际：${retryStyle.fontSize}`)
      assert.equal(retryStyle.fontWeight, '500', `「重新回答」按钮字重应为 500，实际：${retryStyle.fontWeight}`)
      assert.equal(retryStyle.opacity, '1', `「重新回答」按钮不透明度应为 1，实际：${retryStyle.opacity}`)
      const hintEl = lastUser.locator('.sp-turn-hint')
      await hintEl.waitFor({ state: 'visible' })
      assert.equal((await hintEl.innerText()).trim(), EXPECTED_HINT)

      // 核实 390px 窄屏无横向溢出，草稿依然保留
      await assertNarrowNoOverflow(page, lastUser)
      assert.equal(await page.locator(s.composer).inputValue(), '尚未发送的草稿文字')

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it(`2. 点击「重新回答」直接对原问题生成回答、不复制提问、选中新回答且生成期间防重复`, async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await setupView(page, vite.url, mockA)

      mockA.enqueueStreamText(['背景首轮回答'], 10)
      await sendAndWait(page, '背景首轮提问')
      mockA.enqueueStreamText(['旧的待删回复-SECRET'], 10)
      await sendAndWait(page, '原问题-直接重答')

      await deleteLastAssistantReply(page)

      const lastUser = page.locator(s.userMsg).nth(1)
      const originalUserId = await lastUser.evaluate(s.getMsgId)
      assert.ok(originalUserId, `应能读取原提问消息 ID`)

      const reqBefore = mockA.chatRequests().length
      const ctrl = enqueueControlledStream(mockA, '直接重答片段一，', ['直接重答完整收尾。'])

      await lastUser.locator('button.sp-retry-question[aria-label="重新回答"]').click()

      // 必须发起针对原提问的请求并进入生成态
      await Promise.race([
        ctrl.firstSentPromise,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error(`点击末尾未回答提问的「重新回答」未触发模型请求`)), 4000),
        ),
      ])
      await page.locator(s.pendingAssistant).waitFor({ state: 'visible', timeout: 4000 })
      assert.equal(mockA.chatRequests().length, reqBefore + 1, `生成期间不得发出重复请求`)
      assert.equal(await lastUser.locator('button.sp-retry-question').count(), 0, `开始生成后原提问不再作为未回答叶子显示「重新回答」`)

      ctrl.release()
      await waitIdle(page)

      // 不复制提问：用户消息数仍为 2、原提问 ID 不变、不出现提问版本切换器
      assert.equal(await page.locator(s.userMsg).count(), 2)
      const afterUserId = await page.locator(s.userMsg).nth(1).evaluate(s.getMsgId)
      assert.equal(afterUserId, originalUserId, `重新回答不得复制原提问`)
      assert.equal(await page.locator(s.userMsg).nth(1).locator(s.pager).count(), 0, `重新回答不得产生重复的提问同级版本`)

      // 新回答被正常选中显示，且提示与重新回答按钮消失
      assert.equal(await page.locator(s.assistantMsg).count(), 2)
      assert.ok((await page.locator(s.assistantMsg).last().locator(s.assistantText).innerText()).includes('直接重答片段一，直接重答完整收尾。'))
      assert.equal(await page.locator(s.userMsg).nth(1).locator('button.sp-retry-question').count(), 0)
      assert.equal(await page.locator(s.userMsg).nth(1).locator('.sp-turn-hint').count(), 0)

      // 发给模型的请求上下文只含首轮与原问题，不含已删旧回复
      const req = mockA.chatRequests().at(-1)
      const wire = JSON.stringify(req.body.messages)
      assert.ok(wire.includes('背景首轮提问') && wire.includes('背景首轮回答') && wire.includes('原问题-直接重答'))
      assert.ok(!wire.includes('旧的待删回复-SECRET'), `重新回答不得把已删除回复发给模型`)

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it(`3. 未回答提问末尾直接发新提问形成同级新版本、不串成 Q→Q2、不发已删回答且原问题可切回重答`, async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await setupView(page, vite.url, mockA)

      mockA.enqueueStreamText(['第一轮保留回复'], 10)
      await sendAndWait(page, '第一轮保留提问')
      mockA.enqueueStreamText(['已删第二轮回复-MUST-NOT-SEND'], 10)
      await sendAndWait(page, '第二轮原提问-版本1')

      await deleteLastAssistantReply(page)

      // 直接在底部输入另一条提问发送：应作为未回答提问的同级新版本
      mockA.enqueueStreamText(['第二轮新提问的回答'], 10)
      await sendAndWait(page, '第二轮新提问-版本2')

      // 不串成 Q→Q2：当前路径用户消息数仍为 2（第一轮 + 第二轮版本2）
      assert.equal(await page.locator(s.userMsg).count(), 2, `直接发新提问不得与未回答原提问串成 Q→Q2`)
      const secondUserV2 = page.locator(s.userMsg).nth(1)
      assert.ok((await secondUserV2.innerText()).includes('第二轮新提问-版本2'))
      assert.ok(!(await secondUserV2.innerText()).includes('第二轮原提问-版本1'))
      await assertUserPagerAtEnd(secondUserV2, '2/2')

      // 请求体不得包含未回答的原提问或已删除回答
      const sendReq = mockA.chatRequests().at(-1)
      const sendWire = JSON.stringify(sendReq.body.messages)
      assert.ok(sendWire.includes('第一轮保留提问') && sendWire.includes('第一轮保留回复') && sendWire.includes('第二轮新提问-版本2'))
      assert.ok(!sendWire.includes('第二轮原提问-版本1'), `同级新提问请求不得串入未回答的原提问`)
      assert.ok(!sendWire.includes('已删第二轮回复-MUST-NOT-SEND'), `请求不得包含已删除的回答`)

      // 切回原提问版本 1：原提问完好保留、下方无助手卡片、显示「重新回答」与提示、版本切换仍在末尾、窄屏不溢出
      await secondUserV2.locator(s.pagerPrev).click()
      const secondUserV1 = page.locator(s.userMsg).nth(1)
      assert.ok((await secondUserV1.innerText()).includes('第二轮原提问-版本1'))
      assert.equal(await page.locator(s.assistantMsg).count(), 1, `切回无回答的原提问后不应出现助手卡片`)
      await secondUserV1.locator('button.sp-retry-question[aria-label="重新回答"]').waitFor({ state: 'visible' })
      await secondUserV1.locator('.sp-turn-hint').waitFor({ state: 'visible' })
      await assertUserPagerAtEnd(secondUserV1, '1/2')
      await assertNarrowNoOverflow(page, secondUserV1)

      // 对切回的原提问点击「重新回答」：不复制产生 3 个版本，直接生成回答
      mockA.enqueueStreamText(['切回原提问后重答成功'], 10)
      await secondUserV1.locator('button.sp-retry-question[aria-label="重新回答"]').click()
      await page.locator(s.assistantMsg).nth(1).waitFor({ state: 'visible', timeout: 4000 })
      await waitIdle(page)

      await assertUserPagerAtEnd(page.locator(s.userMsg).nth(1), '1/2')
      assert.ok((await page.locator(s.assistantMsg).last().locator(s.assistantText).innerText()).includes('切回原提问后重答成功'))
      const retryWire = JSON.stringify(mockA.chatRequests().at(-1).body.messages)
      assert.ok(retryWire.includes('第一轮保留回复') && retryWire.includes('第二轮原提问-版本1'))
      assert.ok(!retryWire.includes('第二轮新提问-版本2') && !retryWire.includes('已删第二轮回复-MUST-NOT-SEND'))

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it(`4. 编辑未回答提问后切回原问题，保留重答前上下文并可重答与续写`, async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await setupView(page, vite.url, mockA)

      mockA.enqueueStreamText(['首轮上下文回答-KEEP'], 10)
      await sendAndWait(page, '首轮上下文提问-KEEP')
      mockA.enqueueStreamText(['第二轮已删回答-GONE'], 10)
      await sendAndWait(page, '第二轮原问题-待编辑')

      await deleteLastAssistantReply(page)

      // 编辑未回答的原问题并保存发送
      const targetUser = page.locator(s.userMsg).nth(1)
      await targetUser.locator(s.editBtn).click()
      await targetUser.locator(s.editArea).fill('第二轮编辑后版本')
      mockA.enqueueStreamText(['编辑版本的回答'], 10)
      await targetUser.getByRole('button', { name: '保存并发送' }).click()
      await waitIdle(page)

      assert.equal(await page.locator(s.userMsg).count(), 2)
      const editedUser = page.locator(s.userMsg).nth(1)
      assert.ok((await editedUser.innerText()).includes('第二轮编辑后版本'))
      await assertUserPagerAtEnd(editedUser, '2/2')

      // 切回原问题版本 1：确认首轮上下文仍保留，原问题处于末尾无回答态且可重答
      await editedUser.locator(s.pagerPrev).click()
      assert.equal(await page.locator(s.userMsg).count(), 2)
      assert.ok((await page.locator(s.userMsg).nth(0).innerText()).includes('首轮上下文提问-KEEP'))
      assert.ok((await page.locator(s.assistantMsg).nth(0).innerText()).includes('首轮上下文回答-KEEP'))
      assert.equal(await page.locator(s.assistantMsg).count(), 1)

      const origUser = page.locator(s.userMsg).nth(1)
      assert.ok((await origUser.innerText()).includes('第二轮原问题-待编辑'))
      await assertUserPagerAtEnd(origUser, '1/2')

      // 点击「重新回答」直接为原问题生成回答，再继续发送第三轮续写
      mockA.enqueueStreamText(['原问题重答后的回答'], 10)
      await origUser.locator('button.sp-retry-question[aria-label="重新回答"]').click()
      await page.locator(s.assistantMsg).nth(1).waitFor({ state: 'visible', timeout: 4000 })
      await waitIdle(page)

      await assertUserPagerAtEnd(page.locator(s.userMsg).nth(1), '1/2')
      assert.ok((await page.locator(s.assistantMsg).nth(1).locator(s.assistantText).innerText()).includes('原问题重答后的回答'))

      // 第三轮续写，确认请求完整串联重答前上下文 + 原问题 + 新回答 + 第三轮提问
      mockA.enqueueStreamText(['第三轮续写完成'], 10)
      await sendAndWait(page, '第三轮继续追问')
      assert.equal(await page.locator(s.userMsg).count(), 3)
      assert.equal(await page.locator(s.assistantMsg).count(), 3)

      const followUpReq = mockA.chatRequests().at(-1)
      const rolesAndContents = followUpReq.body.messages.map((m) => `${m.role}:${m.content}`)
      assert.deepEqual(rolesAndContents, [
        'user:首轮上下文提问-KEEP',
        'assistant:首轮上下文回答-KEEP',
        'user:第二轮原问题-待编辑',
        'assistant:原问题重答后的回答',
        'user:第三轮继续追问',
      ])

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it(`5. 回答出错且没有正文时，接着发的新提问另建一个版本，原提问和出错的回答可以切回重试`, async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await setupView(page, vite.url, mockA)

      mockA.enqueueStreamText(['首轮回答-KEEP'], 10)
      await sendAndWait(page, '首轮提问-KEEP')
      mockA.enqueue(({ res, cors }) => { res.writeHead(500, { ...cors, 'Content-Type': 'application/json' }); res.end('{}') })
      await sendAndWait(page, '第二轮原提问-出错')

      const failed = page.locator(s.assistantMsg).nth(1)
      await failed.locator('.ch-msg-err').waitFor({ state: 'visible' })
      assert.deepEqual(await hints(page), ['', '', '', EXPECTED_HINT])
      assert.equal(await page.locator('button.sp-retry-question').count(), 0, `有出错的回答时用它的「重试」，不另外显示「重新回答」`)
      await page.setViewportSize({ width: 390, height: 844 })
      await page.waitForTimeout(160)
      const [hint, error] = [await failed.locator('.sp-turn-hint').boundingBox(), await failed.locator('.ch-msg-err').boundingBox()]
      assert.ok(Math.abs(hint.x - error.x) <= 1 && hint.x + hint.width <= 390, `说明应和错误信息左对齐：${JSON.stringify([hint, error])}`)
      await page.setViewportSize({ width: 1280, height: 860 })

      mockA.enqueueStreamText(['新提问的回答'], 10)
      await sendAndWait(page, '第二轮新提问')
      assert.deepEqual(mockA.chatRequests().at(-1).body.messages.map((m) => m.content), ['首轮提问-KEEP', '首轮回答-KEEP', '第二轮新提问'])
      assert.equal(await page.locator(s.userMsg).count(), 2, `出错的那一轮不留在当前路径上`)
      assert.ok(!(await page.locator('.ch-thread').innerText()).includes('第二轮原提问-出错'))
      assert.deepEqual(await hints(page), ['', '', '', ''])
      await assertUserPagerAtEnd(page.locator(s.userMsg).nth(1), '2/2')

      await page.locator(s.userMsg).nth(1).locator(s.pagerPrev).click()
      assert.ok((await page.locator(s.userMsg).nth(1).innerText()).includes('第二轮原提问-出错'))
      assert.deepEqual(await hints(page), ['', '', '', EXPECTED_HINT])
      mockA.enqueueStreamText(['原提问重试成功'], 10)
      await page.locator(s.assistantMsg).nth(1).locator('button[aria-label="重试"]').click()
      await page.locator(s.assistantMsg).nth(1).getByText('原提问重试成功').waitFor()
      await waitIdle(page)
      assert.deepEqual(mockA.chatRequests().at(-1).body.messages.map((m) => m.content), ['首轮提问-KEEP', '首轮回答-KEEP', '第二轮原提问-出错'])
      assert.deepEqual(await hints(page), ['', '', '', ''])

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it(`6. 已有对话中夹着没有正文的轮次时，标明这一轮不会发给模型`, async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await setupView(page, vite.url, mockA)
      await page.evaluate(() => {
        const library = JSON.parse(localStorage.getItem('sprig:library'))
        const { topicId } = JSON.parse(localStorage.getItem('sprig:ui'))
        const chain = [
          ['q1', 'user', '出错的提问', 'done'], ['e1', 'assistant', '', 'error'],
          ['q2', 'user', '停下的提问', 'done'], ['e2', 'assistant', '', 'cancelled'],
          ['q3', 'user', '没有回答的提问', 'done'],
          ['q4', 'user', '断在中途的提问', 'done'], ['e4', 'assistant', '断在中途的回答', 'error'],
        ]
        library.messages = chain.map(([id, role, text, status], i) => ({ id, updated: i + 1, sentAt: i + 1, topicId, parentId: chain[i - 1]?.[0] ?? null, role, text, status, mode: 'chat' }))
        library.topics = library.topics.map((t) => (t.id === topicId ? { ...t, leafId: 'e4', updated: t.updated + 1 } : t))
        localStorage.setItem('sprig:library', JSON.stringify(library))
      })
      await page.reload({ waitUntil: 'networkidle' })
      await page.locator('#ch-m-e4').waitFor()
      assert.deepEqual(await hints(page), ['', SKIPPED_HINT, '', SKIPPED_HINT, SKIPPED_HINT, '', ''])
      // q3 下面只有提问，引擎不受理重答，不显示「重试」。回答出错或停止的照常显示
      assert.deepEqual(await firstButtons(page), ['重试', '重试', '复制', '重试'])

      // 浏览器预览的 API Key 只在内存里，重新加载后要再填一次
      await page.locator('button[aria-label="设置"]').click()
      const dialog = page.getByRole('dialog', { name: '设置' })
      await dialog.getByRole('tab', { name: '模型服务' }).click()
      await dialog.locator('.sp-list button', { hasText: '本地模拟' }).click()
      await dialog.getByRole('group', { name: 'API Key' }).locator('input').fill(KEY_A)
      await dialog.getByRole('button', { name: '保存 Key' }).click()
      await dialog.locator('.sp-note.is-ok').waitFor()
      await dialog.locator('button[aria-label="关闭设置"]').click()
      await dialog.waitFor({ state: 'hidden' })

      mockA.enqueueStreamText(['接着写的回答'], 10)
      await sendAndWait(page, '接着写')
      assert.deepEqual(mockA.chatRequests().at(-1).body.messages.map((m) => m.content), ['断在中途的提问', '断在中途的回答', '接着写'])
      assert.deepEqual(await hints(page), ['', SKIPPED_HINT, '', SKIPPED_HINT, SKIPPED_HINT, '', '', '', ''])

      // 出错的空回答可以从提问重答，新回答是它的同级版本
      mockA.enqueueStreamText(['停下的提问的新回答'], 10)
      await page.locator('#ch-m-q2 button[aria-label="重试"]').click()
      await waitIdle(page)
      assert.deepEqual(mockA.chatRequests().at(-1).body.messages.map((m) => m.content), ['停下的提问'])
      assert.equal((await page.locator(s.assistantMsg).last().locator('.ch-md').innerText()).trim(), '停下的提问的新回答')
      assert.deepEqual(await page.locator(s.userMsg).evaluateAll((all) => all.map((el) => el.id)), ['ch-m-q1', 'ch-m-q2'])

      // 末尾的提问下面只有提问：没有回答可以取代，也不是没有子消息，不显示重答按钮。另有回答分支的照常显示
      await page.evaluate(() => {
        const library = JSON.parse(localStorage.getItem('sprig:library'))
        const { topicId } = JSON.parse(localStorage.getItem('sprig:ui'))
        const rows = [
          ['p1', null, 'user', '另有回答分支的提问'], ['b1', 'p1', 'assistant', '另一分支的回答'],
          ['p2', 'p1', 'user', '下面只有提问的提问'], ['p3', 'p2', 'user', '没有选中的后续提问'],
        ]
        library.messages = rows.map(([id, parentId, role, text], i) => ({ id, updated: i + 1, sentAt: i + 1, topicId, parentId, role, text, status: 'done', mode: 'chat' }))
        library.topics = library.topics.map((t) => (t.id === topicId ? { ...t, leafId: 'p2', branchChoices: undefined, updated: t.updated + 1 } : t))
        localStorage.setItem('sprig:library', JSON.stringify(library))
      })
      await page.reload({ waitUntil: 'networkidle' })
      await page.locator('#ch-m-p2').waitFor()
      assert.deepEqual(await page.locator(s.userMsg).evaluateAll((all) => all.map((el) => el.id)), ['ch-m-p1', 'ch-m-p2'])
      assert.deepEqual(await firstButtons(page), ['重试', '复制'])
      assert.equal(await page.locator('button.sp-retry-question').count(), 0)

      // 一台设备删掉提问，另一台在同步前重答，合并后只剩回答
      await page.evaluate(() => {
        const library = JSON.parse(localStorage.getItem('sprig:library'))
        const { topicId } = JSON.parse(localStorage.getItem('sprig:ui'))
        library.messages = [
          { id: 'gone', updated: 1, topicId, parentId: null, role: 'user', text: '', deleted: true, status: 'done', mode: 'chat' },
          { id: 'alone', updated: 2, sentAt: 2, topicId, parentId: 'gone', role: 'assistant', text: '只剩回答', status: 'done', mode: 'chat' },
        ]
        library.topics = library.topics.map((t) => (t.id === topicId ? { ...t, leafId: 'alone', updated: t.updated + 1 } : t))
        localStorage.setItem('sprig:library', JSON.stringify(library))
      })
      await page.reload({ waitUntil: 'networkidle' })
      await page.locator('#ch-m-alone').waitFor()
      assert.deepEqual(await hints(page), [SKIPPED_HINT])

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })
})
