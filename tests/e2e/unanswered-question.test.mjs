import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { createIsolatedContext, launchIsolatedBrowser } from './browser.mjs'
import { startMockOpenAI } from './mock-openai.mjs'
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

function uiSel(ui) {
  return ui === 'opus'
    ? {
        root: '.op-thread',
        settingsBtn: 'button[aria-label="设置"]',
        userMsg: 'article.op-msg.is-user',
        assistantMsg: 'article.op-msg.is-assistant',
        assistantText: '.op-md',
        toolbar: '.op-tools',
        pager: '.op-ver',
        pagerPrev: 'button[aria-label="上一版本"]',
        pagerNext: 'button[aria-label="下一版本"]',
        pagerNum: '.op-ver-num',
        editBtn: 'button[aria-label="编辑"]',
        editArea: '.op-edit textarea',
        composer: 'form.op-compose textarea[aria-label="消息"]',
        sendBtn: 'button.op-send[aria-label="发送"]',
        stopBtn: 'button.op-send.is-stop',
        pendingAssistant: 'article.op-msg.is-assistant.is-pending',
        newTopicBtn: 'button.op-new',
        getMsgId: (el) => el.id.replace(/^op-m-/, ''),
      }
    : {
        root: '.sprig-neon',
        settingsBtn: 'button[aria-label="打开设置"]',
        userMsg: 'article.sn-msg-user',
        assistantMsg: 'article.sn-msg-assistant',
        assistantText: '.sn-markdown',
        toolbar: '.sn-msg-toolbar',
        pager: '.sn-branch-pager',
        pagerPrev: 'button[aria-label="上一分支版本"]',
        pagerNext: 'button[aria-label="下一分支版本"]',
        pagerNum: '.sn-pager-count',
        editBtn: 'button[aria-label="编辑消息"]',
        editArea: '.sn-edit-textarea',
        composer: 'textarea.sn-composer-input[aria-label="输入消息"]',
        sendBtn: 'button.sn-send-btn[aria-label="发送消息"]',
        stopBtn: 'button.sn-stop-btn',
        pendingAssistant: 'article.sn-msg-assistant.is-pending',
        newTopicBtn: 'button.sn-new-topic-btn',
        getMsgId: (el) => el.getAttribute('data-message-id') ?? '',
      }
}

async function setupView(page, viteUrl, mockA, ui) {
  await page.setViewportSize({ width: 1280, height: 860 })
  await page.goto(`${viteUrl}?ui=${ui}`, { waitUntil: 'networkidle' })
  const s = uiSel(ui)
  await page.locator(s.root).waitFor({ state: 'visible' })

  await page.locator(s.settingsBtn).click()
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
  return s
}

async function waitIdle(page, s) {
  await page.locator(s.stopBtn).waitFor({ state: 'hidden', timeout: 15_000 })
  await page.locator(s.pendingAssistant).waitFor({ state: 'hidden', timeout: 15_000 })
}

async function sendAndWait(page, s, text) {
  await page.locator(s.composer).fill(text)
  await page.locator(s.sendBtn).click()
  await waitIdle(page, s)
}

async function deleteLastAssistantReply(page, s) {
  const lastReply = page.locator(s.assistantMsg).last()
  await lastReply.locator('button[aria-label="删除消息"]').click()
  const dlg = page.locator('dialog.sp-delete-dialog[open]')
  await dlg.waitFor({ state: 'visible' })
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

async function assertUserPagerAtEnd(userLocator, s, ui, expectedText) {
  const check = await userLocator.evaluate(
    (article, { toolbarSel, pagerSel, pagerNumSel }) => {
      const bar = article.querySelector(toolbarSel)
      const more = bar?.querySelector('button[aria-label="更多操作"]')
      const pager = bar?.querySelector(pagerSel)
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
    { toolbarSel: s.toolbar, pagerSel: s.pager, pagerNumSel: s.pagerNum },
  )
  assert.equal(check.hasPager, true, `${ui} 多版本提问应显示同级版本切换器`)
  assert.equal(check.pagerText, expectedText, `${ui} 提问版本切换器计数应为 ${expectedText}，实际：${check.pagerText}`)
  assert.equal(check.atEnd, true, `${ui} 提问版本切换器必须保持在操作栏最末尾`)
}

async function assertNarrowNoOverflow(page, userLocator, ui) {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(160)
  const metrics = await userLocator.evaluate((article) => {
    const retryBtn = article.querySelector('button.sp-retry-question')
    const hint = article.querySelector('.sp-unanswered-hint')
    const br = retryBtn?.getBoundingClientRect()
    const hr = hint?.getBoundingClientRect()
    return {
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      retryInView: Boolean(br && br.width > 0 && br.left >= 0 && br.right <= window.innerWidth + 1),
      hintInView: Boolean(hr && hr.width > 0 && hr.left >= 0 && hr.right <= window.innerWidth + 1),
    }
  })
  assert.ok(metrics.pageOverflow <= 1, `${ui} 390px 窄屏无回答提问不得造成整页横向溢出：${metrics.pageOverflow}`)
  assert.equal(metrics.retryInView, true, `${ui} 390px 窄屏「重新回答」按钮应在视口内且不溢出`)
  assert.equal(metrics.hintInView, true, `${ui} 390px 窄屏提示文字应在视口内且不溢出`)
  await page.setViewportSize({ width: 1280, height: 860 })
  await page.waitForTimeout(120)
}

describe('Sprig 末尾未回答提问恢复流程 E2E（双界面）', { concurrency: 1 }, () => {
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

  for (const ui of ['opus', 'neon']) {
    it(`${ui}: 1. 删除唯一回复后保留原提问与草稿、无助手卡片、显示「重新回答」与提示且 390px 窄屏不溢出`, async () => {
      mockA.reset()
      const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
      try {
        const page = await context.newPage()
        const guards = attachPageGuards(page)
        const s = await setupView(page, vite.url, mockA, ui)

        mockA.enqueueStreamText(['前置第一轮回答'], 10)
        await sendAndWait(page, s, '前置第一轮提问')
        mockA.enqueueStreamText(['将被删除的唯一回答'], 10)
        await sendAndWait(page, s, '末尾待重答提问')

        const reqBeforeDelete = mockA.chatRequests().length
        await page.locator(s.composer).fill('尚未发送的草稿文字')

        await deleteLastAssistantReply(page, s)

        // 不自动调用模型，草稿完整保留，原提问不隐藏，不出现空助手卡片
        assert.equal(mockA.chatRequests().length, reqBeforeDelete, `${ui} 删除唯一回复不得自动调用模型`)
        assert.equal(await page.locator(s.composer).inputValue(), '尚未发送的草稿文字', `${ui} 删除唯一回复不得丢失已有草稿`)
        assert.equal(await page.locator(s.userMsg).count(), 2)
        assert.equal(await page.locator(s.assistantMsg).count(), 1, `${ui} 单独无回答提问下方不得出现助手卡片`)

        const firstUser = page.locator(s.userMsg).nth(0)
        const lastUser = page.locator(s.userMsg).nth(1)
        assert.ok((await lastUser.innerText()).includes('末尾待重答提问'))

        // 移开鼠标确认未回答提问操作栏常显，显示「重新回答」与轻量提示；已有回答的历史提问不显示
        await page.mouse.move(4, 4)
        await page.waitForTimeout(160)
        assert.equal(await firstUser.locator('button.sp-retry-question').count(), 0, `${ui} 已有回复的历史提问不得显示「重新回答」`)
        assert.equal(await firstUser.locator('.sp-unanswered-hint').count(), 0)

        const retryBtn = lastUser.locator('button.sp-retry-question[aria-label="重新回答"]')
        await retryBtn.waitFor({ state: 'visible' })
        assert.equal((await retryBtn.innerText()).trim(), '重新回答')
        const retryStyle = await retryBtn.evaluate((el) => ({
          fontSize: getComputedStyle(el).fontSize,
          fontWeight: getComputedStyle(el).fontWeight,
          opacity: getComputedStyle(el).opacity,
        }))
        assert.equal(retryStyle.fontSize, '12px', `${ui}「重新回答」按钮字号应为 12px，实际：${retryStyle.fontSize}`)
        assert.equal(retryStyle.fontWeight, '500', `${ui}「重新回答」按钮字重应为 500，实际：${retryStyle.fontWeight}`)
        assert.equal(retryStyle.opacity, '1', `${ui}「重新回答」按钮不透明度应为 1，实际：${retryStyle.opacity}`)
        const hintEl = lastUser.locator('.sp-unanswered-hint')
        await hintEl.waitFor({ state: 'visible' })
        assert.equal((await hintEl.innerText()).trim(), EXPECTED_HINT)

        // 核实 390px 窄屏无横向溢出，草稿依然保留
        await assertNarrowNoOverflow(page, lastUser, ui)
        assert.equal(await page.locator(s.composer).inputValue(), '尚未发送的草稿文字')

        guards.assertClean(getBlockedExternalUrls)
      } finally {
        await context.close()
      }
    })

    it(`${ui}: 2. 点击「重新回答」直接对原问题生成回答、不复制提问、选中新回答且生成期间防重复`, async () => {
      mockA.reset()
      const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
      try {
        const page = await context.newPage()
        const guards = attachPageGuards(page)
        const s = await setupView(page, vite.url, mockA, ui)

        mockA.enqueueStreamText(['背景首轮回答'], 10)
        await sendAndWait(page, s, '背景首轮提问')
        mockA.enqueueStreamText(['旧的待删回复-SECRET'], 10)
        await sendAndWait(page, s, '原问题-直接重答')

        await deleteLastAssistantReply(page, s)

        const lastUser = page.locator(s.userMsg).nth(1)
        const originalUserId = await lastUser.evaluate(s.getMsgId)
        assert.ok(originalUserId, `${ui} 应能读取原提问消息 ID`)

        const reqBefore = mockA.chatRequests().length
        const ctrl = enqueueControlledStream(mockA, '直接重答片段一，', ['直接重答完整收尾。'])

        await lastUser.locator('button.sp-retry-question[aria-label="重新回答"]').click()

        // 必须发起针对原提问的请求并进入生成态
        await Promise.race([
          ctrl.firstSentPromise,
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`${ui} 点击末尾未回答提问的「重新回答」未触发模型请求`)), 4000),
          ),
        ])
        await page.locator(s.pendingAssistant).waitFor({ state: 'visible', timeout: 4000 })
        assert.equal(mockA.chatRequests().length, reqBefore + 1, `${ui} 生成期间不得发出重复请求`)
        assert.equal(await lastUser.locator('button.sp-retry-question').count(), 0, `${ui} 开始生成后原提问不再作为未回答叶子显示「重新回答」`)

        ctrl.release()
        await waitIdle(page, s)

        // 不复制提问：用户消息数仍为 2、原提问 ID 不变、不出现提问版本切换器
        assert.equal(await page.locator(s.userMsg).count(), 2)
        const afterUserId = await page.locator(s.userMsg).nth(1).evaluate(s.getMsgId)
        assert.equal(afterUserId, originalUserId, `${ui} 重新回答不得复制原提问`)
        assert.equal(await page.locator(s.userMsg).nth(1).locator(s.pager).count(), 0, `${ui} 重新回答不得产生重复的提问同级版本`)

        // 新回答被正常选中显示，且提示与重新回答按钮消失
        assert.equal(await page.locator(s.assistantMsg).count(), 2)
        assert.ok((await page.locator(s.assistantMsg).last().locator(s.assistantText).innerText()).includes('直接重答片段一，直接重答完整收尾。'))
        assert.equal(await page.locator(s.userMsg).nth(1).locator('button.sp-retry-question').count(), 0)
        assert.equal(await page.locator(s.userMsg).nth(1).locator('.sp-unanswered-hint').count(), 0)

        // 发给模型的请求上下文只含首轮与原问题，不含已删旧回复
        const req = mockA.chatRequests().at(-1)
        const wire = JSON.stringify(req.body.messages)
        assert.ok(wire.includes('背景首轮提问') && wire.includes('背景首轮回答') && wire.includes('原问题-直接重答'))
        assert.ok(!wire.includes('旧的待删回复-SECRET'), `${ui} 重新回答不得把已删除回复发给模型`)

        guards.assertClean(getBlockedExternalUrls)
      } finally {
        await context.close()
      }
    })

    it(`${ui}: 3. 未回答提问末尾直接发新提问形成同级新版本、不串成 Q→Q2、不发已删回答且原问题可切回重答`, async () => {
      mockA.reset()
      const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
      try {
        const page = await context.newPage()
        const guards = attachPageGuards(page)
        const s = await setupView(page, vite.url, mockA, ui)

        mockA.enqueueStreamText(['第一轮保留回复'], 10)
        await sendAndWait(page, s, '第一轮保留提问')
        mockA.enqueueStreamText(['已删第二轮回复-MUST-NOT-SEND'], 10)
        await sendAndWait(page, s, '第二轮原提问-版本1')

        await deleteLastAssistantReply(page, s)

        // 直接在底部输入另一条提问发送：应作为未回答提问的同级新版本
        mockA.enqueueStreamText(['第二轮新提问的回答'], 10)
        await sendAndWait(page, s, '第二轮新提问-版本2')

        // 不串成 Q→Q2：当前路径用户消息数仍为 2（第一轮 + 第二轮版本2）
        assert.equal(await page.locator(s.userMsg).count(), 2, `${ui} 直接发新提问不得与未回答原提问串成 Q→Q2`)
        const secondUserV2 = page.locator(s.userMsg).nth(1)
        assert.ok((await secondUserV2.innerText()).includes('第二轮新提问-版本2'))
        assert.ok(!(await secondUserV2.innerText()).includes('第二轮原提问-版本1'))
        await assertUserPagerAtEnd(secondUserV2, s, ui, '2/2')

        // 请求体不得包含未回答的原提问或已删除回答
        const sendReq = mockA.chatRequests().at(-1)
        const sendWire = JSON.stringify(sendReq.body.messages)
        assert.ok(sendWire.includes('第一轮保留提问') && sendWire.includes('第一轮保留回复') && sendWire.includes('第二轮新提问-版本2'))
        assert.ok(!sendWire.includes('第二轮原提问-版本1'), `${ui} 同级新提问请求不得串入未回答的原提问`)
        assert.ok(!sendWire.includes('已删第二轮回复-MUST-NOT-SEND'), `${ui} 请求不得包含已删除的回答`)

        // 切回原提问版本 1：原提问完好保留、下方无助手卡片、显示「重新回答」与提示、版本切换仍在末尾、窄屏不溢出
        await secondUserV2.locator(s.pagerPrev).click()
        const secondUserV1 = page.locator(s.userMsg).nth(1)
        assert.ok((await secondUserV1.innerText()).includes('第二轮原提问-版本1'))
        assert.equal(await page.locator(s.assistantMsg).count(), 1, `${ui} 切回无回答的原提问后不应出现助手卡片`)
        await secondUserV1.locator('button.sp-retry-question[aria-label="重新回答"]').waitFor({ state: 'visible' })
        await secondUserV1.locator('.sp-unanswered-hint').waitFor({ state: 'visible' })
        await assertUserPagerAtEnd(secondUserV1, s, ui, '1/2')
        await assertNarrowNoOverflow(page, secondUserV1, ui)

        // 对切回的原提问点击「重新回答」：不复制产生 3 个版本，直接生成回答
        mockA.enqueueStreamText(['切回原提问后重答成功'], 10)
        await secondUserV1.locator('button.sp-retry-question[aria-label="重新回答"]').click()
        await page.locator(s.assistantMsg).nth(1).waitFor({ state: 'visible', timeout: 4000 })
        await waitIdle(page, s)

        await assertUserPagerAtEnd(page.locator(s.userMsg).nth(1), s, ui, '1/2')
        assert.ok((await page.locator(s.assistantMsg).last().locator(s.assistantText).innerText()).includes('切回原提问后重答成功'))
        const retryWire = JSON.stringify(mockA.chatRequests().at(-1).body.messages)
        assert.ok(retryWire.includes('第一轮保留回复') && retryWire.includes('第二轮原提问-版本1'))
        assert.ok(!retryWire.includes('第二轮新提问-版本2') && !retryWire.includes('已删第二轮回复-MUST-NOT-SEND'))

        guards.assertClean(getBlockedExternalUrls)
      } finally {
        await context.close()
      }
    })

    it(`${ui}: 4. 编辑未回答提问后切回原问题，保留重答前上下文并可重答与续写`, async () => {
      mockA.reset()
      const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
      try {
        const page = await context.newPage()
        const guards = attachPageGuards(page)
        const s = await setupView(page, vite.url, mockA, ui)

        mockA.enqueueStreamText(['首轮上下文回答-KEEP'], 10)
        await sendAndWait(page, s, '首轮上下文提问-KEEP')
        mockA.enqueueStreamText(['第二轮已删回答-GONE'], 10)
        await sendAndWait(page, s, '第二轮原问题-待编辑')

        await deleteLastAssistantReply(page, s)

        // 编辑未回答的原问题并保存发送
        const targetUser = page.locator(s.userMsg).nth(1)
        await targetUser.locator(s.editBtn).click()
        await targetUser.locator(s.editArea).fill('第二轮编辑后版本')
        mockA.enqueueStreamText(['编辑版本的回答'], 10)
        await targetUser.getByRole('button', { name: '保存并发送' }).click()
        await waitIdle(page, s)

        assert.equal(await page.locator(s.userMsg).count(), 2)
        const editedUser = page.locator(s.userMsg).nth(1)
        assert.ok((await editedUser.innerText()).includes('第二轮编辑后版本'))
        await assertUserPagerAtEnd(editedUser, s, ui, '2/2')

        // 切回原问题版本 1：确认首轮上下文仍保留，原问题处于末尾无回答态且可重答
        await editedUser.locator(s.pagerPrev).click()
        assert.equal(await page.locator(s.userMsg).count(), 2)
        assert.ok((await page.locator(s.userMsg).nth(0).innerText()).includes('首轮上下文提问-KEEP'))
        assert.ok((await page.locator(s.assistantMsg).nth(0).innerText()).includes('首轮上下文回答-KEEP'))
        assert.equal(await page.locator(s.assistantMsg).count(), 1)

        const origUser = page.locator(s.userMsg).nth(1)
        assert.ok((await origUser.innerText()).includes('第二轮原问题-待编辑'))
        await assertUserPagerAtEnd(origUser, s, ui, '1/2')

        // 点击「重新回答」直接为原问题生成回答，再继续发送第三轮续写
        mockA.enqueueStreamText(['原问题重答后的回答'], 10)
        await origUser.locator('button.sp-retry-question[aria-label="重新回答"]').click()
        await page.locator(s.assistantMsg).nth(1).waitFor({ state: 'visible', timeout: 4000 })
        await waitIdle(page, s)

        await assertUserPagerAtEnd(page.locator(s.userMsg).nth(1), s, ui, '1/2')
        assert.ok((await page.locator(s.assistantMsg).nth(1).locator(s.assistantText).innerText()).includes('原问题重答后的回答'))

        // 第三轮续写，确认请求完整串联重答前上下文 + 原问题 + 新回答 + 第三轮提问
        mockA.enqueueStreamText(['第三轮续写完成'], 10)
        await sendAndWait(page, s, '第三轮继续追问')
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
  }
})
