import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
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

async function openSettingsDialog(page, ui = 'opus') {
  if (ui === 'opus') {
    await page.locator('button[aria-label="设置"]').click()
  } else {
    await page.locator('button[aria-label="打开设置"]').click()
  }
  const dialog = page.getByRole('dialog', { name: '设置' })
  await dialog.waitFor({ state: 'visible' })
  return dialog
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
  await dialog.getByRole('radio', { name: mode === 'gemini' ? '涩涩模式' : '普通对话' }).click()
  await dialog.getByRole('group', { name: '默认服务商' }).locator('select').selectOption({ label: providerName })
  await dialog.getByRole('group', { name: '默认模型' }).locator('input').fill(model)
  if (system) {
    await dialog.getByRole('group', { name: '系统提示词' }).locator('textarea').fill(system)
  }
  await dialog.locator('footer.sp-actions button', { hasText: '保存并使用' }).click()
  await dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ state: 'visible' })
}

async function switchUiAndTheme(page, { currentUi = 'opus', targetUi, theme }) {
  const dialog = await openSettingsDialog(page, currentUi)
  await dialog.getByRole('tab', { name: '外观' }).click()
  if (targetUi) {
    await dialog.locator(`.sp-card.is-${targetUi}`).click()
  }
  if (theme) {
    await dialog.getByRole('radio', { name: theme === 'dark' ? '深色' : '浅色' }).click()
  }
  await dialog.locator('button[aria-label="关闭设置"]').click()
  await dialog.waitFor({ state: 'hidden' })
}

async function sendAndWait(page, ui, text) {
  if (ui === 'opus') {
    await page.locator('form.op-compose textarea[aria-label="消息"]').fill(text)
    await page.locator('button.op-send[aria-label="发送"]').click()
    await page.locator('button.op-send.is-stop').waitFor({ state: 'hidden', timeout: 15_000 })
    await page.locator('article.op-msg.is-pending').waitFor({ state: 'hidden', timeout: 15_000 })
  } else {
    await page.locator('textarea.sn-composer-input[aria-label="输入消息"]').fill(text)
    await page.locator('button.sn-send-btn[aria-label="发送消息"]').click()
    await page.locator('button.sn-stop-btn').waitFor({ state: 'hidden', timeout: 15_000 })
    await page.locator('article.sn-msg-assistant.is-pending').waitFor({ state: 'hidden', timeout: 15_000 })
  }
}

async function waitIdle(page, ui) {
  if (ui === 'opus') {
    await page.locator('button.op-send.is-stop').waitFor({ state: 'hidden', timeout: 15_000 })
    await page.locator('article.op-msg.is-pending').waitFor({ state: 'hidden', timeout: 15_000 })
  } else {
    await page.locator('button.sn-stop-btn').waitFor({ state: 'hidden', timeout: 15_000 })
    await page.locator('article.sn-msg-assistant.is-pending').waitFor({ state: 'hidden', timeout: 15_000 })
  }
}

async function assertHoverTimestampsStable(page, ui) {
  // 先移开鼠标确保非悬停态
  await page.mouse.move(4, 4)
  await page.waitForTimeout(160)

  const articleSel = ui === 'opus' ? 'article.op-msg' : 'article.sn-msg'
  const before = await page.evaluate((sel) => {
    const articles = Array.from(document.querySelectorAll(sel))
    const times = Array.from(document.querySelectorAll('.sp-message-time'))
    return {
      rects: articles.map((el) => {
        const r = el.getBoundingClientRect()
        return { top: r.top, height: r.height }
      }),
      opacities: times.map((el) => Number(getComputedStyle(el).opacity)),
      texts: times.map((el) => el.textContent?.trim() ?? ''),
    }
  }, articleSel)

  assert.ok(before.texts.length >= 2, `${ui} 应至少包含 2 个时间戳`)
  for (const text of before.texts) {
    assert.match(text, /^\d{2}\/\d{2} \d{2}:\d{2}$/, `时间格式应为 MM/DD HH:mm，实际：${text}`)
  }
  for (const op of before.opacities) {
    assert.equal(op, 0, `${ui} 未悬停时时间戳应透明隐藏`)
  }

  // 悬停第一条消息，整段所有时间戳同时可见，且消息几何位置无跳动
  await page.locator(articleSel).first().hover()
  await page.waitForTimeout(180)

  const after = await page.evaluate((sel) => {
    const articles = Array.from(document.querySelectorAll(sel))
    const times = Array.from(document.querySelectorAll('.sp-message-time'))
    const userMsg = document.querySelector(sel === 'article.op-msg' ? 'article.op-msg.is-user' : 'article.sn-msg-user')
    const userTime = userMsg?.querySelector('.sp-message-time')?.getBoundingClientRect()
    const userBubble = userMsg?.querySelector(sel === 'article.op-msg' ? '.op-user-text' : '.sn-user-bubble')?.getBoundingClientRect()
    const assistantMsg = document.querySelector(sel === 'article.op-msg' ? 'article.op-msg.is-assistant' : 'article.sn-msg-assistant')
    const modelEl = assistantMsg?.querySelector(sel === 'article.op-msg' ? '.op-meta-model' : '.sn-assistant-model')?.getBoundingClientRect()
    const assistantTime = assistantMsg?.querySelector('.sp-message-time')?.getBoundingClientRect()
    return {
      rects: articles.map((el) => {
        const r = el.getBoundingClientRect()
        return { top: r.top, height: r.height }
      }),
      opacities: times.map((el) => Number(getComputedStyle(el).opacity)),
      userTimeAboveBubble: Boolean(userTime && userBubble && userTime.bottom <= userBubble.top + 2),
      assistantTimeBesideModel: Boolean(modelEl && assistantTime && Math.abs(modelEl.top - assistantTime.top) < 28),
    }
  }, articleSel)

  for (const op of after.opacities) {
    assert.equal(op, 1, `${ui} 悬停任一条消息后整段所有时间戳应全部显现`)
  }
  assert.equal(after.userTimeAboveBubble, true, `${ui} 提问时间戳应位于提问气泡上方`)
  assert.equal(after.assistantTimeBesideModel, true, `${ui} 助手时间戳应位于模型名旁`)
  assert.equal(after.rects.length, before.rects.length)
  for (let i = 0; i < before.rects.length; i++) {
    assert.ok(
      Math.abs(after.rects[i].top - before.rects[i].top) <= 0.5 &&
        Math.abs(after.rects[i].height - before.rects[i].height) <= 0.5,
      `${ui} 悬停显示时间戳不得产生布局跳动：before=${JSON.stringify(before.rects[i])}, after=${JSON.stringify(after.rects[i])}`,
    )
  }
}

async function assertCompareContextOutside(wrapLocator, ui, expectedText) {
  const result = await wrapLocator.evaluate((wrap, viewUi) => {
    const head = wrap.querySelector('.sp-compare-head')
    const ctx = head?.querySelector('.sp-compare-context')
    const label = ctx?.querySelector('.sp-compare-context-label')?.textContent?.trim() ?? ''
    const num = ctx?.querySelector('.sp-compare-pager-num')?.textContent?.trim() ?? ''
    const cards = Array.from(wrap.querySelectorAll('.sp-compare .sp-version'))
    const inlinePagers = cards.reduce(
      (sum, card) => sum + card.querySelectorAll(viewUi === 'opus' ? '.op-ver' : '.sn-branch-pager').length,
      0,
    )
    const headRect = head?.getBoundingClientRect()
    const ctxRect = ctx?.getBoundingClientRect()
    const atRightEnd = Boolean(headRect && ctxRect && Math.abs(ctxRect.right - headRect.right) <= 4)
    return { hasCtx: Boolean(ctx), label, num, inlinePagers, atRightEnd }
  }, ui)
  assert.equal(result.hasCtx, true, `${ui} 对比区顶部必须显示上下文切换器`)
  assert.equal(result.label, '上下文', `${ui} 对比区顶部切换器必须标明「上下文」`)
  assert.equal(result.num, expectedText, `${ui} 对比区顶部上下文计数应为 ${expectedText}，实际：${result.num}`)
  assert.equal(result.inlinePagers, 0, `${ui} 助手并排卡片内不得保留原版本切换器`)
  assert.equal(result.atRightEnd, true, `${ui} 上下文切换器必须位于对比区顶部最右端`)
}

describe('Sprig 双界面新版交互、对比卡片、时间、删除与流式 E2E', { concurrency: 1 }, () => {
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

  it('1. 双界面：悬停整段显示 MM/DD HH:mm 且无布局跳动，编辑助手回复保存为新版本不发请求且版本切换在更多之后', async () => {
    mockA.reset()
    mockB.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto(vite.url, { waitUntil: 'networkidle' })

      const dialog = await openSettingsDialog(page, 'opus')
      await addProvider(dialog, { name: '服务商甲', baseUrl: mockA.baseUrl, apiKey: KEY_A, models: ['alpha-1', 'alpha-fast'] })
      await addAssistant(dialog, { name: '润色助手', providerName: '服务商甲', model: 'alpha-1', system: '你是一位细致的助手。' })
      await dialog.locator('button[aria-label="关闭设置"]').click()
      await dialog.waitFor({ state: 'hidden' })

      mockA.enqueueStreamText(['第一轮原始回答。'], 10)
      await sendAndWait(page, 'opus', '第一轮提问')
      mockA.enqueueStreamText(['第二轮延续回答。'], 10)
      await sendAndWait(page, 'opus', '第二轮追问')

      // Opus 悬停整段时间戳与无跳动校验
      await assertHoverTimestampsStable(page, 'opus')

      // Opus 编辑第一轮助手回复：保存为同级新版本，不发网络请求，原文和后续保留
      const reqCountBeforeOpusEdit = mockA.chatRequests().length
      const firstOpusReply = page.locator('article.op-msg.is-assistant').nth(0)
      await firstOpusReply.locator('button[aria-label="编辑"]').click()
      await firstOpusReply.locator('.op-edit textarea').fill('第一轮手工润色版回答。')
      await firstOpusReply.getByRole('button', { name: '保存为新版本' }).click()

      assert.equal(mockA.chatRequests().length, reqCountBeforeOpusEdit, 'Opus 编辑助手回复不得发送网络请求')
      const opusWrap = page.locator('.sp-compare-wrap').first()
      const opusCards = opusWrap.locator('.sp-compare .sp-version')
      assert.equal(await opusCards.count(), 2)
      assert.equal((await opusCards.nth(1).locator('.op-md').innerText()).trim(), '第一轮手工润色版回答。')
      assert.ok(await opusCards.nth(1).evaluate((el) => el.classList.contains('is-context')))
      await assertCompareContextOutside(opusWrap, 'opus', '2/2')

      // 切回原始回答，验证第二轮延续对话完好保留
      await opusCards.nth(0).locator('button.sp-set-context', { hasText: '设为上下文' }).click()
      assert.equal(await page.locator('article.op-msg.is-user').count(), 2)
      assert.equal((await page.locator('article.op-msg.is-assistant').last().locator('.op-md').innerText()).trim(), '第二轮延续回答。')

      // 切到 Neon 界面，同样验证时间戳无跳动、编辑助手回复不发请求、版本切换器在更多之后
      await switchUiAndTheme(page, { currentUi: 'opus', targetUi: 'neon', theme: 'light' })
      await page.locator('.sprig-neon').waitFor({ state: 'visible' })

      await assertHoverTimestampsStable(page, 'neon')

      const reqCountBeforeNeonEdit = mockA.chatRequests().length
      const secondNeonReply = page.locator('article.sn-msg-assistant').last()
      await secondNeonReply.locator('button[aria-label="编辑回复"]').click()
      await secondNeonReply.locator('.sn-edit-textarea').fill('第二轮 Neon 手工编辑版。')
      await secondNeonReply.getByRole('button', { name: '保存为新版本' }).click()

      assert.equal(mockA.chatRequests().length, reqCountBeforeNeonEdit, 'Neon 编辑助手回复不得发送网络请求')
      const neonSecondWrap = page.locator('.sp-compare-wrap').last()
      const neonSecondCompare = neonSecondWrap.locator('.sp-compare .sp-version')
      assert.equal(await neonSecondCompare.count(), 2)
      assert.ok((await neonSecondCompare.nth(1).innerText()).includes('第二轮 Neon 手工编辑版。'))
      assert.ok(await neonSecondCompare.nth(1).evaluate((el) => el.classList.contains('is-context')))
      await assertCompareContextOutside(neonSecondWrap, 'neon', '2/2')

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('2. 双界面：3+ 回答并排对比、未选回复不误标当前、选后请求只发选中版本、失败末轮默认选重答与窄屏横滑（含验收截图）', async () => {
    mockA.reset()
    mockB.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto(vite.url, { waitUntil: 'networkidle' })

      const dialog = await openSettingsDialog(page, 'opus')
      await addProvider(dialog, { name: '云芽模型', baseUrl: mockA.baseUrl, apiKey: KEY_A, models: ['alpha-1', 'alpha-fast'] })
      await addProvider(dialog, { name: '星河模型', baseUrl: mockB.baseUrl, apiKey: KEY_B, models: ['beta-pro', 'gamma-writer'] })
      await addAssistant(dialog, { name: '写作助手', providerName: '云芽模型', model: 'alpha-1', system: '保持简洁自然。' })
      await dialog.locator('button[aria-label="关闭设置"]').click()
      await dialog.waitFor({ state: 'hidden' })

      const longReply = Array.from(
        { length: 14 },
        (_, i) => `第 ${i + 1} 段：雨后的石阶泛着微光，檐角的水珠沿着青瓦轻轻落下，院子里的草木在晚风中舒展。`,
      ).join('\n\n')

      // 第一轮回答 + 第二轮延续
      mockA.enqueueStreamText(['甲模型版本：微风拂过湖面，春意在林梢静静铺开。'], 10)
      await sendAndWait(page, 'opus', '请用不同风格写一段春日雨后的场景描写')
      mockA.enqueueStreamText(['原上下文的后续延伸回答。'], 10)
      await sendAndWait(page, 'opus', '接着写下一句')

      // 对第一轮回答切换模型重答 2 次 -> 形成 3 个并排版本，同时原上下文与第二轮延续保留不变
      const firstReply = page.locator('article.op-msg.is-assistant').nth(0)
      await firstReply.locator('button[aria-label="切换模型回答"]').click()
      const retryPicker1 = page.getByRole('dialog', { name: '切换模型重新回答' })
      await retryPicker1.waitFor({ state: 'visible' })
      mockB.enqueueStreamText([longReply], 10)
      await retryPicker1.getByRole('option', { name: /beta-pro/ }).click()
      await waitIdle(page, 'opus')

      // 断言原有后续对话未被切断
      assert.equal(await page.locator('article.op-msg.is-user').count(), 2, '重答历史回答后原有后续提问应保持保留')
      assert.ok((await page.locator('article.op-msg.is-assistant').last().innerText()).includes('原上下文的后续延伸回答。'))

      // 生成第 3 个版本（gamma-writer）
      await page.locator('.sp-compare').first().locator('.sp-version.is-context button[aria-label="切换模型回答"]').click()
      const retryPicker2 = page.getByRole('dialog', { name: '切换模型重新回答' })
      await retryPicker2.waitFor({ state: 'visible' })
      mockB.enqueueStreamText(['丙模型版本：烟雨初歇，远山如洗，青石巷口飘来一阵淡雅的茶香。'], 10)
      await retryPicker2.getByRole('option', { name: /gamma-writer/ }).click()
      await waitIdle(page, 'opus')

      const opusWrap = page.locator('.sp-compare-wrap').first()
      const opusCompare = opusWrap.locator('.sp-compare')
      const opusCards = opusCompare.locator('.sp-version')
      assert.equal(await opusCards.count(), 3, '应并排展示 3 个回答卡片')
      assert.equal(await opusWrap.locator('.sp-compare-pill').count(), 3)
      assert.equal(await opusWrap.locator('.sp-compare-pill[aria-current="true"]').count(), 1)
      assert.equal((await opusWrap.locator('.sp-compare-pill[aria-current="true"]').innerText()).trim(), '#1')

      // 验收长回复在卡片内独立滚动且不撑破高度限制
      const longCardMetrics = await opusCards.nth(1).evaluate((card) => {
        const md = card.querySelector('.op-md')
        return {
          cardHeight: card.getBoundingClientRect().height,
          mdScrollable: Boolean(md && md.scrollHeight > md.clientHeight),
        }
      })
      assert.ok(longCardMetrics.cardHeight <= 650, `长回复对比卡片应限制高度，实际：${longCardMetrics.cardHeight}`)
      assert.equal(longCardMetrics.mdScrollable, true, '长回复卡片正文区应可独立滚动')

      // 悬停拍下 Opus 桌面对比验收图
      await page.locator('article.op-msg.is-user').first().hover()
      await page.waitForTimeout(180)
      await maybeShot(page, 'opus-compare-desktop')

      // 关键检查：从历史未选卡片（第 2 张）打开「更多操作 -> 查看全部版本」，历史未选回复绝不误标「当前」
      await opusCards.nth(1).locator('button[aria-label="更多操作"]').click()
      await page.getByRole('menuitem', { name: /查看全部版本/ }).click()
      const verDialogOpus = page.getByRole('dialog', { name: /同级版本列表/ })
      await verDialogOpus.waitFor({ state: 'visible' })
      assert.equal(await verDialogOpus.getByRole('option', { name: /版本 1/ }).getAttribute('aria-selected'), 'true')
      assert.equal(await verDialogOpus.getByRole('option', { name: /版本 2/ }).getAttribute('aria-selected'), 'false')
      assert.equal(await verDialogOpus.getByRole('option', { name: /版本 3/ }).getAttribute('aria-selected'), 'false')
      await page.keyboard.press('Escape')
      await verDialogOpus.waitFor({ state: 'hidden' })

      // 点击第 2 张卡的「设为上下文」，验证实际切换分支，追问请求体只发送选中的第 2 个版本
      await opusCards.nth(1).locator('button.sp-set-context', { hasText: '设为上下文' }).click()
      assert.ok(await opusCards.nth(1).evaluate((el) => el.classList.contains('is-context')))
      assert.equal(await page.locator('article.op-msg.is-user').count(), 1, '切换到无后续的版本 2 后下方旧分支后续不再显示')

      mockA.enqueueStreamText(['基于版本 2 的新追问回复。'], 10)
      await sendAndWait(page, 'opus', '请延续这一段展开')
      const reqAfterSelectOpus = mockA.chatRequests().at(-1)
      const serializedOpus = JSON.stringify(reqAfterSelectOpus.body.messages)
      assert.ok(serializedOpus.includes('雨后的石阶泛着微光'), '追问请求应包含已选中的版本 2')
      assert.ok(!serializedOpus.includes('甲模型版本'), '追问请求不得包含未选中的版本 1')
      assert.ok(!serializedOpus.includes('丙模型版本'), '追问请求不得包含未选中的版本 3')

      // 切换到 Neon 深色主题：验证 3 卡并排、未选卡打开版本列表不误标当前、选择版本 3 后请求只发版本 3
      await switchUiAndTheme(page, { currentUi: 'opus', targetUi: 'neon', theme: 'dark' })
      await page.locator('.sprig-neon').waitFor({ state: 'visible' })

      const neonWrap = page.locator('.sp-compare-wrap').first()
      const neonCards = neonWrap.locator('.sp-version')
      assert.equal(await neonCards.count(), 3)
      await neonWrap.locator('.sp-compare-pill').nth(2).click()
      await page.waitForTimeout(200)

      // 悬停拍下 Neon 深色桌面对比验收图
      await page.locator('article.sn-msg-user').first().hover()
      await page.waitForTimeout(180)
      await maybeShot(page, 'neon-compare-desktop')

      // 未选卡（版本 3）打开版本列表：只有当前选中的版本 2 标为当前
      await neonCards.nth(2).locator('button[aria-label="更多操作"]').click()
      await page.getByRole('menuitem', { name: /查看全部版本/ }).click()
      const verDialogNeon = page.getByRole('dialog', { name: /同级版本列表/ })
      await verDialogNeon.waitFor({ state: 'visible' })
      assert.equal(await verDialogNeon.getByRole('option', { name: /版本 2/ }).getAttribute('aria-selected'), 'true')
      assert.equal(await verDialogNeon.getByRole('option', { name: /版本 3/ }).getAttribute('aria-selected'), 'false')
      await page.keyboard.press('Escape')
      await verDialogNeon.waitFor({ state: 'hidden' })

      // 点击版本 3 的「设为上下文」，发新追问确认请求只发版本 3
      await neonCards.nth(2).locator('button.sp-set-context', { hasText: '设为上下文' }).click()
      assert.ok(await neonCards.nth(2).evaluate((el) => el.classList.contains('is-context')))
      mockA.enqueueStreamText(['基于版本 3 的 Neon 追问回复。'], 10)
      await sendAndWait(page, 'neon', '给这一段加一个结尾')
      const reqAfterSelectNeon = mockA.chatRequests().at(-1)
      const serializedNeon = JSON.stringify(reqAfterSelectNeon.body.messages)
      assert.ok(serializedNeon.includes('烟雨初歇'), 'Neon 追问请求应包含已选中的版本 3')
      assert.ok(!serializedNeon.includes('雨后的石阶泛着微光'), 'Neon 追问请求不得包含未选中的版本 2')

      // 窄屏 390×844 横滑验证、无整页横向溢出与对比卡片「更多」不单独换行（Neon & Opus）
      await page.setViewportSize({ width: 390, height: 844 })
      await page.waitForTimeout(160)
      const neonNarrow = await page.evaluate(() => {
        const rail = document.querySelector('.sp-compare')
        const cards = Array.from(document.querySelectorAll('.sp-compare .sp-version'))
        const moreAligned = cards.every((card) => {
          const toolbar = card.querySelector('.sn-msg-toolbar')
          const more = toolbar?.querySelector('button[aria-label="更多操作"]')
          const del = toolbar?.querySelector('button[aria-label="删除消息"]')
          const pager = toolbar?.querySelector('.sn-branch-pager')
          return Boolean(
            more &&
              del &&
              Math.abs(more.getBoundingClientRect().top - del.getBoundingClientRect().top) < 8 &&
              !pager,
          )
        })
        return {
          pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
          railScrollable: Boolean(rail && rail.scrollWidth > rail.clientWidth + 20),
          moreAligned,
        }
      })
      assert.ok(neonNarrow.pageOverflow <= 1, `Neon 窄屏对比不得造成整页横向溢出：${neonNarrow.pageOverflow}`)
      assert.equal(neonNarrow.railScrollable, true, 'Neon 窄屏对比轨道应支持横滑')
      assert.equal(neonNarrow.moreAligned, true, 'Neon 390px 对比卡片「更多」不得单独换行且卡片内不应保留版本切换器')
      await maybeShot(page, 'mobile-compare-390')

      // 切回 Opus 检验窄屏对比与失败末轮默认选中重答
      await page.setViewportSize({ width: 1280, height: 860 })
      await switchUiAndTheme(page, { currentUi: 'neon', targetUi: 'opus', theme: 'light' })
      await page.locator('.opus').waitFor({ state: 'visible' })
      await page.setViewportSize({ width: 390, height: 844 })
      await page.waitForTimeout(160)
      const opusNarrow = await page.evaluate(() => {
        const rail = document.querySelector('.sp-compare')
        const cards = Array.from(document.querySelectorAll('.sp-compare .sp-version'))
        const moreAligned = cards.every((card) => {
          const toolbar = card.querySelector('.op-tools')
          const more = toolbar?.querySelector('button[aria-label="更多操作"]')
          const del = toolbar?.querySelector('button[aria-label="删除消息"]')
          const pager = toolbar?.querySelector('.op-ver')
          return Boolean(
            more &&
              del &&
              Math.abs(more.getBoundingClientRect().top - del.getBoundingClientRect().top) < 8 &&
              !pager,
          )
        })
        return {
          pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
          railScrollable: Boolean(rail && rail.scrollWidth > rail.clientWidth + 20),
          moreAligned,
        }
      })
      assert.ok(opusNarrow.pageOverflow <= 1, `Opus 窄屏对比不得造成整页横向溢出：${opusNarrow.pageOverflow}`)
      assert.equal(opusNarrow.railScrollable, true, 'Opus 窄屏对比轨道应支持横滑')
      assert.equal(opusNarrow.moreAligned, true, 'Opus 390px 对比卡片「更多」不得单独换行且卡片内不应保留版本切换器')

      // 失败末轮：新话题触发一次报错（队列为空返回 500），再点重试应默认选中新重答
      await page.setViewportSize({ width: 1280, height: 860 })
      await page.locator('button.op-new').click()
      await sendAndWait(page, 'opus', '触发失败末轮测试')
      const failedReply = page.locator('article.op-msg.is-assistant').last()
      await failedReply.locator('.op-msg-err').waitFor({ state: 'visible' })

      mockA.enqueueStreamText(['失败后重答成功，应默认设为当前上下文。'], 10)
      await failedReply.locator('button[aria-label="重试"]').click()
      await waitIdle(page, 'opus')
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

  it('3. 双界面：删除消息弹窗显示精确条数、取消保留消息、确认删除该消息及后代并保留同级', async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1280, height: 860 })
      await page.goto(vite.url, { waitUntil: 'networkidle' })

      const dialog = await openSettingsDialog(page, 'opus')
      await addProvider(dialog, { name: '服务商甲', baseUrl: mockA.baseUrl, apiKey: KEY_A, models: ['alpha-1'] })
      await addAssistant(dialog, { name: '删除测试助手', providerName: '服务商甲', model: 'alpha-1' })
      await dialog.locator('button[aria-label="关闭设置"]').click()
      await dialog.waitFor({ state: 'hidden' })

      // 构造：U1 -> A1-v1 -> U2 -> A2，同时 A1 有同级 A1-v2（总共 5 条，U1 子树共 5 条，A1-v1 子树共 3 条）
      mockA.enqueueStreamText(['A1-版本1'], 10)
      await sendAndWait(page, 'opus', 'U1-主提问')
      mockA.enqueueStreamText(['A2-后续回复'], 10)
      await sendAndWait(page, 'opus', 'U2-后续追问')
      mockA.enqueueStreamText(['A1-版本2'], 10)
      await page.locator('article.op-msg.is-assistant').first().locator('button[aria-label="重试"]').click()
      await waitIdle(page, 'opus')

      // Opus：点击 U1 的删除按钮 -> 应提示共 5 条消息 -> 点击取消保留全部
      await page.locator('article.op-msg.is-user').first().locator('button[aria-label="删除消息"]').click()
      const delDialog = page.locator('dialog.sp-delete-dialog[open]')
      await delDialog.waitFor({ state: 'visible' })
      assert.match(await delDialog.innerText(), /共 5 条消息/)
      await delDialog.getByRole('button', { name: '取消' }).click()
      await delDialog.waitFor({ state: 'hidden' })
      assert.equal(await page.locator('.sp-compare .sp-version').count(), 2)
      assert.equal(await page.locator('article.op-msg.is-user').count(), 2)

      // Opus：删除 A1-v1（含 U2、A2 共 3 条）-> 确认后删除 A1-v1 及后代，保留同级 A1-v2
      await page.locator('.sp-compare .sp-version').nth(0).locator('button[aria-label="删除消息"]').click()
      await delDialog.waitFor({ state: 'visible' })
      assert.match(await delDialog.innerText(), /共 3 条消息/)
      await delDialog.getByRole('button', { name: '删除' }).click()
      await delDialog.waitFor({ state: 'hidden' })

      assert.equal(await page.locator('.sp-compare').count(), 0, '只剩 1 个回答时应恢复单回复样式')
      assert.equal(await page.locator('article.op-msg.is-user').count(), 1)
      assert.equal((await page.locator('article.op-msg.is-assistant .op-md').innerText()).trim(), 'A1-版本2')

      // 切到 Neon 验证删除取消与确认（单条 + 带同级）
      await switchUiAndTheme(page, { currentUi: 'opus', targetUi: 'neon', theme: 'light' })
      await page.locator('.sprig-neon').waitFor({ state: 'visible' })

      mockA.enqueueStreamText(['A1-版本3'], 10)
      await page.locator('article.sn-msg-assistant').first().locator('button[aria-label="重试生成"]').click()
      await waitIdle(page, 'neon')
      assert.equal(await page.locator('.sp-compare .sp-version').count(), 2)

      // Neon：点版本 3 删除 -> 提示 1 条 -> 取消保留
      await page.locator('.sp-compare .sp-version').nth(1).locator('button[aria-label="删除消息"]').click()
      const neonDelDialog = page.locator('dialog.sp-delete-dialog[open]')
      await neonDelDialog.waitFor({ state: 'visible' })
      assert.match(await neonDelDialog.innerText(), /这 1 条消息/)
      await neonDelDialog.getByRole('button', { name: '取消' }).click()
      await neonDelDialog.waitFor({ state: 'hidden' })
      assert.equal(await page.locator('.sp-compare .sp-version').count(), 2)

      // Neon：再次点版本 3 删除并确认 -> 保留版本 2
      await page.locator('.sp-compare .sp-version').nth(1).locator('button[aria-label="删除消息"]').click()
      await neonDelDialog.waitFor({ state: 'visible' })
      await neonDelDialog.getByRole('button', { name: '删除' }).click()
      await neonDelDialog.waitFor({ state: 'hidden' })
      assert.equal(await page.locator('.sp-compare').count(), 0)
      assert.ok((await page.locator('article.sn-msg-assistant').first().innerText()).includes('A1-版本2'))

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('4. 双界面：涩涩模式真实分片流式增量显示正文，且全程隐藏工具、步骤、模式标签与 OK', async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1280, height: 860 })
      await page.goto(vite.url, { waitUntil: 'networkidle' })

      const dialog = await openSettingsDialog(page, 'opus')
      await addProvider(dialog, { name: '服务商甲', baseUrl: mockA.baseUrl, apiKey: KEY_A, models: ['alpha-1'] })
      await addAssistant(dialog, { name: '流式涩涩助手', providerName: '服务商甲', model: 'alpha-1', mode: 'gemini' })
      await dialog.locator('button[aria-label="关闭设置"]').click()
      await dialog.waitFor({ state: 'hidden' })

      // 4a. Opus 涩涩分片流式
      const opusStream = mockA.enqueueGeminiControlledStream({
        chunks: ['第一片增量正文，', '第二片继续拼接，', '第三片完整收尾。'],
        readId: 'sr_1',
        writeId: 'sw_1',
      })
      await page.locator('form.op-compose textarea[aria-label="消息"]').fill('测试 Opus 涩涩流式')
      await page.locator('button.op-send[aria-label="发送"]').click()
      await opusStream.firstSentPromise

      const opusPending = page.locator('article.op-msg.is-assistant.is-pending')
      await opusPending.locator('.op-md', { hasText: '第一片增量正文，' }).waitFor({ state: 'visible', timeout: 10_000 })
      assert.equal(await opusPending.locator('.op-caret').count(), 1, 'Opus 涩涩流式出字时应显示统一流式光标')
      assert.equal(await page.locator('button.op-send.is-stop').count(), 1)
      const opusStreamingText = await opusPending.innerText()
      for (const leak of ['read_document', 'write_document', '正在读取', '正在生成正文', '工具', 'OK']) {
        assert.ok(!opusStreamingText.includes(leak), `Opus 流式中不得泄露 ${leak}`)
      }

      opusStream.release()
      await waitIdle(page, 'opus')
      const opusFinal = page.locator('article.op-msg.is-assistant').first()
      assert.equal((await opusFinal.locator('.op-md').innerText()).trim(), '第一片增量正文，第二片继续拼接，第三片完整收尾。')
      assert.equal(await opusFinal.locator('.op-meta-mode').count(), 0)
      assert.equal(await opusFinal.locator('details.op-trace').count(), 0)
      assert.ok(!(await opusFinal.innerText()).includes('OK'))

      // 4b. Neon 涩涩分片流式
      await switchUiAndTheme(page, { currentUi: 'opus', targetUi: 'neon', theme: 'light' })
      await page.locator('.sprig-neon').waitFor({ state: 'visible' })

      const neonStream = mockA.enqueueGeminiControlledStream({
        chunks: ['霓光首段流式，', '霓光续写收尾。'],
        readId: 'sr_2',
        writeId: 'sw_2',
      })
      await page.locator('textarea.sn-composer-input[aria-label="输入消息"]').fill('测试 Neon 涩涩流式')
      await page.locator('button.sn-send-btn[aria-label="发送消息"]').click()
      await neonStream.firstSentPromise

      const neonPending = page.locator('article.sn-msg-assistant.is-pending')
      await neonPending.locator('.sn-markdown', { hasText: '霓光首段流式，' }).waitFor({ state: 'visible', timeout: 10_000 })
      assert.equal(await neonPending.locator('.sn-markdown.is-streaming').count(), 1, 'Neon 涩涩流式出字时应显示统一流式态')
      assert.equal(await page.locator('button.sn-stop-btn').count(), 1)
      const neonStreamingText = await neonPending.innerText()
      for (const leak of ['read_document', 'write_document', '正在读取', '正在生成正文', '工具', 'OK']) {
        assert.ok(!neonStreamingText.includes(leak), `Neon 流式中不得泄露 ${leak}`)
      }

      neonStream.release()
      await waitIdle(page, 'neon')
      const neonFinal = page.locator('article.sn-msg-assistant').last()
      assert.ok((await neonFinal.locator('.sn-markdown').innerText()).includes('霓光首段流式，霓光续写收尾。'))
      assert.equal(await neonFinal.locator('.sn-mode-pill').count(), 0)
      assert.equal(await neonFinal.locator('.sn-trace').count(), 0)
      assert.ok(!(await neonFinal.innerText()).includes('OK'))

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })
})
