import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { createIsolatedContext, launchIsolatedBrowser } from './browser.mjs'
import { startMockOpenAI } from './mock-openai.mjs'
import { askDeleteMessage, chooseMode, closeSettings, openSettings, preferSideBySide, sendAndWait, versionNumber, waitIdle } from './ui.mjs'
import { startViteServer } from './vite-server.mjs'

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

const KEY_A = 'sk-sprig-views-a'
const KEY_B = 'sk-sprig-views-b'
const SHOT_DIR = process.env.SPRIG_SHOT_DIR || ''

async function maybeShot(page, name) {
  if (!SHOT_DIR) return
  await fs.mkdir(SHOT_DIR, { recursive: true })
  await page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`), fullPage: false })
}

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

async function addProvider(dialog, { name, baseUrl, apiKey, models }) {
  await dialog.getByRole('tab', { name: '模型服务' }).click()
  await dialog.getByRole('button', { name: /添加服务商/ }).click()
  await dialog.getByRole('group', { name: '名称' }).locator('input').fill(name)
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
}

async function addAssistant(dialog, { name, providerName, model, mode = 'chat', system = '' }) {
  await dialog.getByRole('tab', { name: '助手' }).click()
  await dialog.getByRole('button', { name: /添加助手/ }).click()
  await dialog.getByRole('group', { name: '名称' }).locator('input').fill(name)
  await dialog.getByRole('radio', { name: mode === 'gemini' ? '写作模式' : '普通对话' }).click()
  await dialog.getByRole('group', { name: '默认服务商' }).locator('select').selectOption({ label: providerName })
  await dialog.getByRole('group', { name: '默认模型' }).locator('input').fill(model)
  if (system) {
    await dialog.getByRole('group', { name: '系统提示词' }).locator('textarea').fill(system)
  }
  await dialog.locator('footer.sp-actions button', { hasText: '保存并使用' }).click()
  await dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ state: 'visible' })
}

/** 时间不用悬停就能看到：提问的在气泡里，回复的在正文下方的操作栏末尾。悬停不改变布局。 */
async function assertTimes(page) {
  await page.mouse.move(4, 4)
  await page.waitForTimeout(160)
  const measure = () => page.evaluate(() => {
    const box = (el) => {
      const { top, left, right, bottom } = el.getBoundingClientRect()
      return { top, left, right, bottom }
    }
    return Array.from(document.querySelectorAll('article.ch-msg'), (el) => {
      const time = el.querySelector('.sp-message-time')
      return {
        article: box(el),
        text: time.textContent,
        opacity: getComputedStyle(time).opacity,
        time: box(time),
        bubble: el.matches('.is-user') ? box(el.querySelector('.ch-bubble')) : null,
        body: box(el.querySelector('.ch-user-text, .ch-md')),
        lastButton: box(el.querySelector('.ch-tools > button:last-of-type')),
      }
    })
  })
  const before = await measure()
  assert.ok(before.length >= 2, '应至少有一条提问和一条回复')
  for (const { text, opacity, time, bubble, body, lastButton } of before) {
    assert.match(text, /^\d{2}:\d{2}$/, `当天的时间应显示为 HH:mm，实际：${text}`)
    assert.equal(opacity, '1')
    assert.ok(time.top >= body.bottom - 1, '时间应在正文下方')
    if (bubble) assert.ok(time.bottom <= bubble.bottom && time.right <= bubble.right, '提问的时间应在气泡内')
    else assert.ok(time.left >= lastButton.right && Math.abs((time.top + time.bottom) - (lastButton.top + lastButton.bottom)) < 8, '回复的时间应与操作按钮同行，排在后面')
  }
  await page.locator('article.ch-msg').first().hover()
  await page.waitForTimeout(180)
  assert.deepEqual((await measure()).map((m) => m.article), before.map((m) => m.article), '悬停不得改变布局')
}

/** 对比区的版本切换器在卡片下方，卡片内没有。 */
async function assertSwitcherBelowCards(wrap, expected) {
  assert.equal(await versionNumber(wrap.locator('.sp-compare-foot')), expected)
  assert.equal(await wrap.locator('.sp-version .ch-switch').count(), 0, '对比卡片内不得有版本切换器')
  const [cards, foot] = await Promise.all([wrap.locator('.sp-compare').boundingBox(), wrap.locator('.sp-compare-foot').boundingBox()])
  assert.ok(foot.y >= cards.y + cards.height, '版本切换器应在卡片下方')
}

describe('Sprig 新版交互、对比卡片、时间、删除与流式 E2E', { concurrency: 1 }, () => {
  let vite
  let mockA
  let mockB
  let browser

  before(async () => {
    mockA = await startMockOpenAI({ expectedKey: KEY_A, models: ['alpha-1', 'alpha-fast'] })
    mockB = await startMockOpenAI({ expectedKey: KEY_B, models: ['beta-pro', 'gamma-writer'] })
    const port = await freePort()
    vite = await startViteServer({ port })
    ;({ browser } = await launchIsolatedBrowser())
  })

  after(async () => {
    await browser?.close()
    await vite?.stop()
    await mockA?.close()
    await mockB?.close()
  })

  it('1. 提问的时间在气泡内、回复的时间在末尾，编辑助手回复保存为新版本不发请求', async () => {
    mockA.reset()
    mockB.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto(vite.url, { waitUntil: 'networkidle' })

      const dialog = await openSettings(page)
      await addProvider(dialog, { name: '服务商甲', baseUrl: mockA.baseUrl, apiKey: KEY_A, models: ['alpha-1', 'alpha-fast'] })
      await addAssistant(dialog, { name: '润色助手', providerName: '服务商甲', model: 'alpha-1', system: '你是一位细致的助手。' })
      await closeSettings(page)

      mockA.enqueueStreamText(['第一轮原始回答。'], 10)
      await sendAndWait(page, '第一轮提问')
      mockA.enqueueStreamText(['第二轮延续回答。'], 10)
      await sendAndWait(page, '第二轮追问')

      await assertTimes(page)

      // 编辑第一轮助手回复：保存为同级新版本，不发网络请求，原文和后续保留
      const reqCountBeforeEdit = mockA.chatRequests().length
      const editedReply = page.locator('article.ch-msg.is-assistant').nth(0)
      await editedReply.locator('button[aria-label="编辑"]').click()
      await editedReply.locator('.ch-edit textarea').fill('\n　　第一轮手工润色版回答。\n\n')
      await editedReply.getByRole('button', { name: '保存为新版本' }).click()

      assert.equal(mockA.chatRequests().length, reqCountBeforeEdit, '编辑助手回复不得发送网络请求')
      assert.equal((await editedReply.locator('.ch-md').innerText()).trim(), '第一轮手工润色版回答。')
      const saved = JSON.parse(await page.evaluate(() => localStorage.getItem('sprig:library')))
      assert.ok(saved.messages.some((m) => m.text === '\n　　第一轮手工润色版回答。'), '保存时保留开头的空行和缩进，只去掉末尾的空行')
      assert.equal(await versionNumber(editedReply), '2/2')
      assert.equal(await page.locator('article.ch-msg.is-user').count(), 1)

      // 并排查看两个版本
      await editedReply.getByRole('button', { name: '并排' }).click()
      const wrap = page.locator('.sp-compare-wrap').first()
      const cards = wrap.locator('.sp-compare .sp-version')
      assert.equal(await cards.count(), 2)
      assert.equal((await cards.nth(1).locator('.ch-md').innerText()).trim(), '第一轮手工润色版回答。')
      assert.ok(await cards.nth(1).evaluate((el) => el.classList.contains('is-context')))
      await assertSwitcherBelowCards(wrap, '2/2')

      // 切回原始回答，验证第二轮延续对话完好保留
      await cards.nth(0).locator('button.sp-set-context', { hasText: '设为上下文' }).click()
      assert.equal(await page.locator('article.ch-msg.is-user').count(), 2)
      assert.equal((await page.locator('article.ch-msg.is-assistant').last().locator('.ch-md').innerText()).trim(), '第二轮延续回答。')

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('2. 3+ 回答并排对比、未选回复不误标当前、选后请求只发选中版本、失败末轮默认选重答与窄屏横滑（含验收截图）', async () => {
    mockA.reset()
    mockB.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    await preferSideBySide(context)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto(vite.url, { waitUntil: 'networkidle' })

      const dialog = await openSettings(page)
      await addProvider(dialog, { name: '云芽模型', baseUrl: mockA.baseUrl, apiKey: KEY_A, models: ['alpha-1', 'alpha-fast'] })
      await addProvider(dialog, { name: '星河模型', baseUrl: mockB.baseUrl, apiKey: KEY_B, models: ['beta-pro', 'gamma-writer'] })
      await addAssistant(dialog, { name: '写作助手', providerName: '云芽模型', model: 'alpha-1', system: '保持简洁自然。' })
      await closeSettings(page)

      const longReply = Array.from(
        { length: 14 },
        (_, i) => `第 ${i + 1} 段：雨后的石阶泛着微光，檐角的水珠沿着青瓦轻轻落下，院子里的草木在晚风中舒展。`,
      ).join('\n\n')

      // 第一轮回答 + 第二轮延续
      mockA.enqueueStreamText(['甲模型版本：微风拂过湖面，春意在林梢静静铺开。'], 10)
      await sendAndWait(page, '请用不同风格写一段春日雨后的场景描写')
      mockA.enqueueStreamText(['原上下文的后续延伸回答。'], 10)
      await sendAndWait(page, '接着写下一句')

      // 对第一轮回答切换模型重答 2 次 -> 形成 3 个并排版本，同时原上下文与第二轮延续保留不变
      const firstReply = page.locator('article.ch-msg.is-assistant').nth(0)
      await firstReply.locator('button[aria-label="切换模型回答"]').click()
      const retryPicker1 = page.getByRole('dialog', { name: '切换模型重新回答' })
      await retryPicker1.waitFor({ state: 'visible' })
      mockB.enqueueStreamText([longReply], 10)
      await retryPicker1.getByRole('option', { name: /beta-pro/ }).click()
      await waitIdle(page)

      // 断言原有后续对话未被切断
      assert.equal(await page.locator('article.ch-msg.is-user').count(), 2, '重答历史回答后原有后续提问应保持保留')
      assert.ok((await page.locator('article.ch-msg.is-assistant').last().innerText()).includes('原上下文的后续延伸回答。'))

      // 生成第 3 个版本（gamma-writer）
      await page.locator('.sp-compare').first().locator('.sp-version.is-context button[aria-label="切换模型回答"]').click()
      const retryPicker2 = page.getByRole('dialog', { name: '切换模型重新回答' })
      await retryPicker2.waitFor({ state: 'visible' })
      mockB.enqueueStreamText(['丙模型版本：烟雨初歇，远山如洗，青石巷口飘来一阵淡雅的茶香。'], 10)
      await retryPicker2.getByRole('option', { name: /gamma-writer/ }).click()
      await waitIdle(page)

      const wrap = page.locator('.sp-compare-wrap').first()
      const compare = wrap.locator('.sp-compare')
      const cards = compare.locator('.sp-version')
      assert.equal(await cards.count(), 3, '应并排展示 3 个回答卡片')
      assert.deepEqual(await cards.locator('.ch-meta-no').allTextContents(), ['#1', '#2', '#3'])
      assert.ok(await cards.nth(0).evaluate((el) => el.classList.contains('is-context')))

      // 验收长回复在卡片内独立滚动且不撑破高度限制
      const longCardMetrics = await cards.nth(1).evaluate((card) => {
        const md = card.querySelector('.ch-md')
        return {
          cardHeight: card.getBoundingClientRect().height,
          mdScrollable: Boolean(md && md.scrollHeight > md.clientHeight),
        }
      })
      assert.ok(longCardMetrics.cardHeight <= 650, `长回复对比卡片应限制高度，实际：${longCardMetrics.cardHeight}`)
      assert.equal(longCardMetrics.mdScrollable, true, '长回复卡片正文区应可独立滚动')

      // 悬停拍下桌面对比验收图
      await page.locator('article.ch-msg.is-user').first().hover()
      await page.waitForTimeout(180)
      await maybeShot(page, 'compare-desktop')

      // 版本列表只把当前上下文标为选中
      await wrap.locator('.ch-ver-num').click()
      const verDialog = page.getByRole('dialog', { name: /同级版本列表/ })
      await verDialog.waitFor({ state: 'visible' })
      assert.equal(await verDialog.getByRole('option', { name: /版本 1/ }).getAttribute('aria-selected'), 'true')
      assert.equal(await verDialog.getByRole('option', { name: /版本 2/ }).getAttribute('aria-selected'), 'false')
      assert.equal(await verDialog.getByRole('option', { name: /版本 3/ }).getAttribute('aria-selected'), 'false')
      await page.keyboard.press('Escape')
      await verDialog.waitFor({ state: 'hidden' })

      // 点击第 2 张卡的「设为上下文」，验证实际切换分支，追问请求体只发送选中的第 2 个版本
      await cards.nth(1).locator('button.sp-set-context', { hasText: '设为上下文' }).click()
      assert.ok(await cards.nth(1).evaluate((el) => el.classList.contains('is-context')))
      assert.equal(await page.locator('article.ch-msg.is-user').count(), 1, '切换到无后续的版本 2 后下方旧分支后续不再显示')

      mockA.enqueueStreamText(['基于版本 2 的新追问回复。'], 10)
      await sendAndWait(page, '请延续这一段展开')
      const reqAfterSelect = mockA.chatRequests().at(-1)
      const serialized = JSON.stringify(reqAfterSelect.body.messages)
      assert.ok(serialized.includes('雨后的石阶泛着微光'), '追问请求应包含已选中的版本 2')
      assert.ok(!serialized.includes('甲模型版本'), '追问请求不得包含未选中的版本 1')
      assert.ok(!serialized.includes('丙模型版本'), '追问请求不得包含未选中的版本 3')

      // 窄屏 390×844：对比区横滑，整页不溢出，卡片操作栏不换行
      await page.setViewportSize({ width: 390, height: 844 })
      await page.waitForTimeout(160)
      const narrow = await page.evaluate(() => {
        const rail = document.querySelector('.sp-compare')
        const cards = Array.from(document.querySelectorAll('.sp-compare .sp-version'))
        const moreAligned = cards.every((card) => {
          const toolbar = card.querySelector('.ch-tools')
          const more = toolbar?.querySelector('button[aria-label="更多操作"]')
          const edit = toolbar?.querySelector('button[aria-label="编辑"]')
          const pager = toolbar?.querySelector('.ch-switch')
          return Boolean(
            more &&
              edit &&
              Math.abs(more.getBoundingClientRect().top - edit.getBoundingClientRect().top) < 8 &&
              !pager,
          )
        })
        return {
          pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
          railScrollable: Boolean(rail && rail.scrollWidth > rail.clientWidth + 20),
          moreAligned,
        }
      })
      assert.ok(narrow.pageOverflow <= 1, `窄屏对比不得造成整页横向溢出：${narrow.pageOverflow}`)
      assert.equal(narrow.railScrollable, true, '窄屏对比轨道应支持横滑')
      assert.equal(narrow.moreAligned, true, '390px 对比卡片「更多」不得单独换行且卡片内不应保留版本切换器')
      await maybeShot(page, 'mobile-compare-390')

      // 失败末轮：新话题触发一次报错（队列为空返回 500），再点重试应默认选中新重答
      await page.setViewportSize({ width: 1280, height: 860 })
      await page.locator('button.ch-new').click()
      await sendAndWait(page, '触发失败末轮测试')
      const failedReply = page.locator('article.ch-msg.is-assistant').last()
      await failedReply.locator('.ch-msg-err').waitFor({ state: 'visible' })

      mockA.enqueueStreamText(['失败后重答成功，应默认设为当前上下文。'], 10)
      await failedReply.locator('button[aria-label="重试"]').click()
      await waitIdle(page)
      const retryAfterFailCards = page.locator('.sp-compare .sp-version')
      assert.equal(await retryAfterFailCards.count(), 2)
      assert.ok(
        await retryAfterFailCards.nth(1).evaluate((el) => el.classList.contains('is-context')),
        '没有有效回答的失败末轮重试后应默认选中新重答',
      )

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('3. 删除消息弹窗显示精确条数、取消保留消息、确认删除该消息及后代并保留同级', async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    await preferSideBySide(context)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1280, height: 860 })
      await page.goto(vite.url, { waitUntil: 'networkidle' })

      const dialog = await openSettings(page)
      await addProvider(dialog, { name: '服务商甲', baseUrl: mockA.baseUrl, apiKey: KEY_A, models: ['alpha-1'] })
      await addAssistant(dialog, { name: '删除测试助手', providerName: '服务商甲', model: 'alpha-1' })
      await closeSettings(page)

      // 构造：U1 -> A1-v1 -> U2 -> A2，同时 A1 有同级 A1-v2（总共 5 条，U1 子树共 5 条，A1-v1 子树共 3 条）
      mockA.enqueueStreamText(['A1-版本1'], 10)
      await sendAndWait(page, 'U1-主提问')
      mockA.enqueueStreamText(['A2-后续回复'], 10)
      await sendAndWait(page, 'U2-后续追问')
      mockA.enqueueStreamText(['A1-版本2'], 10)
      await page.locator('article.ch-msg.is-assistant').first().locator('button[aria-label="重试"]').click()
      await waitIdle(page)

      // 点击 U1 的删除按钮 -> 应提示共 5 条消息 -> 点击取消保留全部
      const firstQuestion = page.locator('article.ch-msg.is-user').first()
      const delDialog = await askDeleteMessage(page, firstQuestion)
      assert.match(await delDialog.innerText(), /共 5 条消息/)
      await delDialog.getByRole('button', { name: '取消' }).click()
      await delDialog.waitFor({ state: 'hidden' })
      assert.equal(await page.locator('.sp-compare .sp-version').count(), 2)
      assert.equal(await page.locator('article.ch-msg.is-user').count(), 2)

      // 删除 A1-v1（含 U2、A2 共 3 条）-> 确认后删除 A1-v1 及后代，保留同级 A1-v2
      await askDeleteMessage(page, page.locator('.sp-compare .sp-version').nth(0))
      assert.match(await delDialog.innerText(), /共 3 条消息/)
      await delDialog.getByRole('button', { name: '删除' }).click()
      await delDialog.waitFor({ state: 'hidden' })

      assert.equal(await page.locator('.sp-compare').count(), 0, '只剩 1 个回答时应恢复单回复样式')
      assert.equal(await page.locator('article.ch-msg.is-user').count(), 1)
      assert.equal((await page.locator('article.ch-msg.is-assistant .ch-md').innerText()).trim(), 'A1-版本2')

      // 删除单条回答时提示 1 条，确认后保留同级
      mockA.enqueueStreamText(['A1-版本3'], 10)
      await page.locator('article.ch-msg.is-assistant').first().locator('button[aria-label="重试"]').click()
      await waitIdle(page)
      await askDeleteMessage(page, page.locator('.sp-compare .sp-version').nth(1))
      assert.match(await delDialog.innerText(), /这 1 条消息/)
      await delDialog.getByRole('button', { name: '删除' }).click()
      await delDialog.waitFor({ state: 'hidden' })
      assert.equal(await page.locator('.sp-compare').count(), 0)
      assert.ok((await page.locator('article.ch-msg.is-assistant').first().innerText()).includes('A1-版本2'))

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('4. 涩涩模式正文分段写入、流式增量显示，且全程隐藏工具、步骤、模式标签与 OK', async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1280, height: 860 })
      await page.goto(vite.url, { waitUntil: 'networkidle' })

      const dialog = await openSettings(page)
      await addProvider(dialog, { name: '服务商甲', baseUrl: mockA.baseUrl, apiKey: KEY_A, models: ['alpha-1'] })
      await addAssistant(dialog, { name: '流式涩涩助手', providerName: '服务商甲', model: 'alpha-1', mode: 'gemini' })
      await closeSettings(page)

      const stream = mockA.enqueueGeminiControlledStream({
        chunks: ['第一片增量正文，', '第二片继续拼接，', '第三片完整收尾。'],
        more: ['第二段另起一行。'],
        readId: 'sr_1',
        writeId: 'sw_1',
      })
      await page.locator('form.ch-compose textarea[aria-label="消息"]').fill('测试涩涩流式')
      await page.locator('button.ch-send[aria-label="发送"]').click()
      await stream.firstSentPromise

      const pending = page.locator('article.ch-msg.is-assistant.is-pending')
      await pending.locator('.ch-md', { hasText: '第一片增量正文，' }).waitFor({ state: 'visible', timeout: 10_000 })
      assert.equal(await pending.locator('.ch-caret').count(), 1, '涩涩流式出字时应显示统一流式光标')
      assert.equal(await page.locator('button.ch-send.is-stop').count(), 1)
      const streamingText = await pending.innerText()
      for (const leak of ['read_document', 'write_document', '正在读取', '正在生成正文', '工具', 'OK']) {
        assert.ok(!streamingText.includes(leak), `流式中不得泄露 ${leak}`)
      }

      stream.release()
      // 第一段写完后接着写下一段，仍标为生成中
      await pending.locator('.ch-md', { hasText: '第一片增量正文，第二片继续拼接，第三片完整收尾。' }).waitFor({ state: 'visible', timeout: 10_000 })
      assert.equal(await pending.locator('.sp-message-time').count(), 0)
      await waitIdle(page)
      const final = page.locator('article.ch-msg.is-assistant').first()
      assert.deepEqual(await final.locator('.ch-md p').allInnerTexts(), ['第一片增量正文，第二片继续拼接，第三片完整收尾。', '第二段另起一行。'])
      assert.ok(!(await final.innerText()).includes('OK'))
      assert.equal(await final.locator('.ch-msg-err, .ch-caret').count(), 0)
      assert.equal(mockA.chatRequests().length, 4)

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('5. 正文出现前断线自动重发一次，涩涩模式没写完就断线或停止时保留已写的正文，回复显示完成时间和用时', async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1280, height: 860 })
      await page.goto(vite.url, { waitUntil: 'networkidle' })

      const dialog = await openSettings(page)
      await addProvider(dialog, { name: '服务商甲', baseUrl: mockA.baseUrl, apiKey: KEY_A, models: ['alpha-1'] })
      await addAssistant(dialog, { name: '断线测试助手', providerName: '服务商甲', model: 'alpha-1' })
      await closeSettings(page)

      // 还没有正文时断开：显示正在重试，不显示时间，重发的请求与原来相同
      mockA.enqueueDropped()
      mockA.enqueueStreamText(['重发后的完整回答'], 10)
      await page.locator('form.ch-compose textarea').fill('断线测试')
      await page.locator('button.ch-send[aria-label="发送"]').click()
      const pending = page.locator('article.ch-msg.is-assistant.is-pending')
      await pending.locator('.sp-pending', { hasText: '连接中断，正在重试' }).waitFor({ state: 'visible', timeout: 10_000 })
      assert.equal(await pending.locator('.sp-message-time').count(), 0, '生成中的回复不应显示时间')
      await waitIdle(page)
      const first = page.locator('article.ch-msg.is-assistant').nth(0)
      assert.equal((await first.locator('.ch-md').innerText()).trim(), '重发后的完整回答')
      assert.equal(await first.locator('.ch-msg-err').count(), 0)
      let chats = mockA.chatRequests()
      assert.equal(chats.length, 2)
      assert.deepEqual(chats[1].body, chats[0].body)
      assert.match(
        await first.locator('.sp-message-time').getAttribute('title'),
        /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} 发送，(\d{4}\/\d{2}\/\d{2} )?\d{2}:\d{2}:\d{2} 完成，用时 \d+ 秒$/,
      )
      assert.match(await page.locator('article.ch-msg.is-user .sp-message-time').getAttribute('title'), / 发送$/)

      // 重发后仍然断开：报错，不再重发
      mockA.enqueueDropped()
      mockA.enqueueDropped()
      await sendAndWait(page, '再次断线')
      const second = page.locator('article.ch-msg.is-assistant').nth(1)
      assert.equal((await second.locator('.ch-msg-err').innerText()).trim(), '连接中断，请重试')
      assert.equal(mockA.chatRequests().length, 4)

      // 写作模式：写完一段后断开，重发后仍然断开，报错并保留已写的正文。上一轮没有正文，这次提问另建一个版本
      await chooseMode(page, 'gemini')
      mockA.enqueueToolCall({ id: 'dr_1', name: 'read_document', argumentsText: '{}' })
      mockA.enqueueToolCall({ id: 'dw_1', name: 'write_document', argumentsText: JSON.stringify({ text: '已经保存的正文' }) })
      mockA.enqueueDropped()
      mockA.enqueueDropped()
      await page.locator('form.ch-compose textarea').fill('写一段')
      await page.locator('button.ch-send[aria-label="发送"]').click()
      await pending.locator('.sp-pending', { hasText: '连接中断，正在重试' }).waitFor({ state: 'visible', timeout: 10_000 })
      assert.ok((await pending.locator('.ch-md').innerText()).startsWith('已经保存的正文'))
      await waitIdle(page)
      const third = page.locator('article.ch-msg.is-assistant').nth(1)
      assert.equal((await third.locator('.ch-md').innerText()).trim(), '已经保存的正文')
      assert.equal((await third.locator('.ch-msg-err').innerText()).trim(), '连接中断，已保留收到的内容')
      assert.equal(mockA.chatRequests().length, 8)

      // 下一轮请求从断开的那次接下去。写完一段后停止，正文保留
      mockA.enqueueToolCall({ id: 'dr_2', name: 'read_document', argumentsText: '{}' })
      mockA.enqueueToolCall({ id: 'dw_2', name: 'write_document', argumentsText: JSON.stringify({ text: '续写的正文' }) })
      const closing = mockA.enqueueHungStream('')
      await page.locator('form.ch-compose textarea').fill('接着写')
      await page.locator('button.ch-send[aria-label="发送"]').click()
      await pending.locator('.ch-md', { hasText: '续写的正文' }).waitFor()
      await pending.locator('.sp-pending', { hasText: '已收到 5 字，等待后续回复' }).waitFor()
      assert.equal(await pending.locator('.ch-caret').count(), 0)
      assert.equal(await page.locator('.ch-topic-busy').count(), 1)
      await page.locator('button.ch-send.is-stop').click()
      await closing.abortedPromise
      await waitIdle(page)
      assert.equal(await page.locator('.ch-topic-busy').count(), 0)
      const fourth = page.locator('article.ch-msg.is-assistant').nth(2)
      assert.equal((await fourth.locator('.ch-md').innerText()).trim(), '续写的正文')
      assert.equal(await fourth.locator('.ch-stopped').count(), 1)
      chats = mockA.chatRequests()
      assert.deepEqual(chats[7].body, chats[6].body)
      assert.deepEqual(chats[8].body.messages, [
        ...chats[7].body.messages,
        { role: 'assistant', content: 'OK' },
        { role: 'user', content: '请处理本轮文档。' },
      ])

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('6. 等待时说明当前阶段和本轮已用时间，窄屏不溢出，停止按钮可用', async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1280, height: 860 })
      await page.goto(vite.url, { waitUntil: 'networkidle' })

      const dialog = await openSettings(page)
      await addProvider(dialog, { name: '服务商甲', baseUrl: mockA.baseUrl, apiKey: KEY_A, models: ['alpha-1'] })
      await addAssistant(dialog, { name: '等待状态助手', providerName: '服务商甲', model: 'alpha-1', mode: 'gemini' })
      await closeSettings(page)
      await page.setViewportSize({ width: 320, height: 700 })

      const readDocument = () => mockA.enqueueToolCall({ id: 'pr', name: 'read_document', argumentsText: '{}' })
      const writeDocument = () => mockA.enqueueToolCall({ id: 'pw', name: 'write_document', argumentsText: JSON.stringify({ text: '一二三\n\n四五。' }) })
      const stages = [
        ['waiting', '等待模型响应', () => {}, ''],
        ['thinking', '模型正在思考', () => {}, { reasoning_content: '不应显示的思考' }],
        ['read', '已读取要求，等待正文', () => readDocument(), ''],
        ['more', '已收到 6 字，等待后续回复', () => { readDocument(); writeDocument() }, ''],
        ['more-thinking', '模型正在思考', () => { readDocument(); writeDocument() }, { reasoning_content: '不应显示的思考' }],
      ]
      for (const [name, label, before, first] of stages) {
        before()
        const hung = mockA.enqueueHungStream(first)
        await page.locator('form.ch-compose textarea').fill(`阶段 ${name}`)
        await page.locator('button.ch-send[aria-label="发送"]').click()
        const reply = page.locator('article.ch-msg.is-assistant.is-pending')
        const state = reply.locator('.sp-pending')
        await state.getByRole('status').getByText(label, { exact: true }).waitFor({ timeout: 10_000 })
        assert.match(await state.innerText(), /共 \d+ 秒/)
        assert.equal(await reply.locator('.ch-caret').count(), 0)
        assert.ok(!(await reply.innerText()).includes('不应显示的思考'))
        const fits = await state.evaluate((el) => {
          const box = el.getBoundingClientRect()
          const stop = el.querySelector('.sp-pending-stop').getBoundingClientRect()
          return box.right <= innerWidth && stop.right <= box.right && stop.bottom <= box.bottom && document.documentElement.scrollWidth <= innerWidth
        })
        assert.ok(fits, `${label} 在窄屏上不应溢出`)
        await maybeShot(page, `pending-${name}`)
        await state.getByRole('button', { name: '停止本次等待' }).click()
        await hung.abortedPromise
        await waitIdle(page)
      }

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })
})
