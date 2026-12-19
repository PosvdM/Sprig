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

const KEY_A = 'sk-sprig-cache-a'
const SHOT_DIR = process.env.SPRIG_SHOT_DIR || ''
const TOOL_OR_MODE_LEAK = /read_document|write_document|工具|涩涩|普通|gemini|chat/i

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

function buildSeedLibrary(mockBaseUrl) {
  const t0 = new Date(2026, 2, 19, 14, 5, 0).getTime()
  return {
    library: {
      providers: [
        {
          id: 'prov-a',
          updated: t0,
          name: '云芽模型',
          baseUrl: mockBaseUrl,
          models: ['alpha-1', 'alpha-fast'],
        },
        {
          id: 'prov-b',
          updated: t0,
          name: '星河模型',
          baseUrl: mockBaseUrl,
          models: ['beta-pro-long-model-name-2026', 'gamma-writer'],
        },
      ],
      assistants: [
        {
          id: 'asst-1',
          updated: t0,
          name: '写作助手',
          system: '保持简洁自然。',
          providerId: 'prov-a',
          model: 'alpha-1',
          mode: 'chat',
          presetId: 'preset-gemini',
        },
      ],
      presets: [],
      topics: [
        {
          id: 'topic-1',
          updated: t0 + 90_000,
          assistantId: 'asst-1',
          title: '春日雨后与缓存统计验收',
          leafId: 'a6',
        },
      ],
      messages: [
        {
          id: 'u1',
          updated: t0 + 10_000,
          sentAt: t0 + 10_000,
          topicId: 'topic-1',
          parentId: null,
          role: 'user',
          text: '请用不同风格写一段春日雨后的场景描写',
          status: 'done',
          mode: 'chat',
        },
        {
          id: 'a1',
          updated: t0 + 20_000,
          sentAt: t0 + 20_000,
          topicId: 'topic-1',
          parentId: 'u1',
          role: 'assistant',
          text: '甲模型版本：微风拂过湖面，细雨停歇后的春意在林梢静静铺开，空气里带着泥土与青草的气息。',
          status: 'done',
          mode: 'chat',
          providerId: 'prov-a',
          model: 'alpha-1',
          cacheUsage: { promptTokens: 1200, cachedTokens: 960 },
        },
        {
          id: 'a2',
          updated: t0 + 25_000,
          sentAt: t0 + 25_000,
          topicId: 'topic-1',
          parentId: 'u1',
          role: 'assistant',
          text: '乙模型版本：雨后的石阶泛着微光，檐角的水珠沿着青瓦轻轻落下，院子里的草木在晚风中舒展。',
          status: 'done',
          mode: 'chat',
          providerId: 'prov-b',
          model: 'beta-pro-long-model-name-2026',
          cacheUsage: { promptTokens: 3000, cachedTokens: 1000 },
        },
        {
          id: 'a3',
          updated: t0 + 30_000,
          sentAt: t0 + 30_000,
          topicId: 'topic-1',
          parentId: 'u1',
          role: 'assistant',
          text: '丙模型版本：烟雨初歇，远山如洗，青石巷口飘来一阵淡雅的茶香。',
          status: 'done',
          mode: 'chat',
          providerId: 'prov-b',
          model: 'gamma-writer',
        },
        {
          id: 'u2',
          updated: t0 + 40_000,
          sentAt: t0 + 40_000,
          topicId: 'topic-1',
          parentId: 'a1',
          role: 'user',
          text: '再给一段完全没有命中的普通回复看看',
          status: 'done',
          mode: 'chat',
        },
        {
          id: 'a4',
          updated: t0 + 50_000,
          sentAt: t0 + 50_000,
          topicId: 'topic-1',
          parentId: 'u2',
          role: 'assistant',
          text: '这段回答用于核对真实零命中时的显示效果。',
          status: 'done',
          mode: 'chat',
          providerId: 'prov-a',
          model: 'alpha-1',
          cacheUsage: { promptTokens: 1000, cachedTokens: 0 },
        },
        {
          id: 'u3',
          updated: t0 + 60_000,
          sentAt: t0 + 60_000,
          topicId: 'topic-1',
          parentId: 'a4',
          role: 'user',
          text: '检查极小、极大、满命中和异常回复的缓存显示',
          status: 'done',
          mode: 'chat',
        },
        {
          id: 'a5',
          updated: t0 + 70_000,
          sentAt: t0 + 70_000,
          topicId: 'topic-1',
          parentId: 'u3',
          role: 'assistant',
          text: '极小非零命中测试版本。',
          status: 'done',
          mode: 'chat',
          providerId: 'prov-a',
          model: 'alpha-1',
          cacheUsage: { promptTokens: 10000, cachedTokens: 1 },
        },
        {
          id: 'a6',
          updated: t0 + 75_000,
          sentAt: t0 + 75_000,
          topicId: 'topic-1',
          parentId: 'u3',
          role: 'assistant',
          text: '极大非满命中测试版本。',
          status: 'done',
          mode: 'chat',
          providerId: 'prov-a',
          model: 'alpha-fast',
          cacheUsage: { promptTokens: 10000, cachedTokens: 9999 },
        },
        {
          id: 'a7',
          updated: t0 + 80_000,
          sentAt: t0 + 80_000,
          topicId: 'topic-1',
          parentId: 'u3',
          role: 'assistant',
          text: '完全命中测试版本。',
          status: 'done',
          mode: 'chat',
          providerId: 'prov-b',
          model: 'gamma-writer',
          cacheUsage: { promptTokens: 800, cachedTokens: 800 },
        },
        {
          id: 'a8',
          updated: t0 + 85_000,
          sentAt: t0 + 85_000,
          topicId: 'topic-1',
          parentId: 'u3',
          role: 'assistant',
          text: '',
          status: 'error',
          error: 'HTTP 502',
          mode: 'chat',
          providerId: 'prov-a',
          model: 'alpha-1',
          cacheUsage: { promptTokens: 1000, cachedTokens: 500 },
        },
      ],
    },
    ui: {
      assistantId: 'asst-1',
      topicId: 'topic-1',
    },
  }
}

async function seedAndOpen(page, viteUrl, seed, { ui, theme }) {
  await page.goto(viteUrl, { waitUntil: 'networkidle' })
  await page.evaluate(
    ({ library, uiState, viewUi, viewTheme }) => {
      localStorage.clear()
      localStorage.setItem('sprig:library', JSON.stringify(library))
      localStorage.setItem('sprig:ui', JSON.stringify(uiState))
      localStorage.setItem('sprig:prefs', JSON.stringify({ ui: viewUi, theme: viewTheme, chatWidth: 90 }))
    },
    { library: seed.library, uiState: seed.ui, viewUi: ui, viewTheme: theme },
  )
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator(ui === 'opus' ? '.op-thread' : '.sprig-neon').waitFor({ state: 'visible' })
}

async function assertViewCacheBehavior(page, ui, shotPrefix) {
  const articleSel = ui === 'opus' ? 'article.op-msg' : 'article.sn-msg'
  const userSel = ui === 'opus' ? 'article.op-msg.is-user' : 'article.sn-msg-user'
  const assistantSel = ui === 'opus' ? 'article.op-msg.is-assistant' : 'article.sn-msg-assistant'

  // 1. 核对所有消息的初始隐藏态、用户消息仅时间、助手消息数值与无值
  await page.mouse.move(4, 4)
  await page.waitForTimeout(180)

  const before = await page.evaluate(
    ({ articleSel, userSel, assistantSel }) => {
      const articles = Array.from(document.querySelectorAll(articleSel))
      const users = Array.from(document.querySelectorAll(userSel))
      const assistants = Array.from(document.querySelectorAll(assistantSel))
      const times = Array.from(document.querySelectorAll('.sp-message-time'))
      const caches = Array.from(document.querySelectorAll('.sp-message-cache'))
      return {
        articleRects: articles.map((el) => {
          const r = el.getBoundingClientRect()
          return { top: r.top, left: r.left, width: r.width, height: r.height }
        }),
        userCacheCounts: users.map((el) => el.querySelectorAll('.sp-message-cache').length),
        userTimeCounts: users.map((el) => el.querySelectorAll('.sp-message-time').length),
        assistantItems: assistants.map((el) => {
          const cache = el.querySelector('.sp-message-cache')
          return {
            text: cache?.textContent?.trim() ?? null,
            title: cache?.getAttribute('title') ?? '',
            state: cache?.getAttribute('data-cache-state') ?? '',
          }
        }),
        timeOpacities: times.map((el) => Number(getComputedStyle(el).opacity)),
        cacheOpacities: caches.map((el) => Number(getComputedStyle(el).opacity)),
      }
    },
    { articleSel, userSel, assistantSel },
  )

  assert.equal(before.userTimeCounts.length, 3, `${ui} 应有 3 条用户消息`)
  for (const c of before.userTimeCounts) assert.equal(c, 1, `${ui} 用户消息应显示时间`)
  for (const c of before.userCacheCounts) assert.equal(c, 0, `${ui} 用户消息不得显示缓存命中率`)

  const expectedAssistants = [
    { text: '缓存 80%', titleIncludes: '960 / 1,200', state: 'value' },
    { text: '缓存 33.3%', titleIncludes: '1,000 / 3,000', state: 'value' },
    { text: '缓存 —', titleIncludes: '暂无可靠', state: 'none' },
    { text: '缓存 0%', titleIncludes: '0 / 1,000', state: 'value' },
    { text: '缓存 <0.1%', titleIncludes: '1 / 10,000', state: 'value' },
    { text: '缓存 >99.9%', titleIncludes: '9,999 / 10,000', state: 'value' },
    { text: '缓存 100%', titleIncludes: '800 / 800', state: 'value' },
    { text: '缓存 —', titleIncludes: '未完成', state: 'none' },
  ]
  assert.equal(before.assistantItems.length, expectedAssistants.length, `${ui} 助手消息数量应匹配`)
  for (let i = 0; i < expectedAssistants.length; i++) {
    const actual = before.assistantItems[i]
    const expected = expectedAssistants[i]
    assert.equal(actual.text, expected.text, `${ui} 第 ${i + 1} 条助手消息缓存显示不符`)
    assert.equal(actual.state, expected.state, `${ui} 第 ${i + 1} 条助手消息缓存状态不符`)
    assert.ok(actual.title.includes(expected.titleIncludes), `${ui} 第 ${i + 1} 条缓存提示应含 ${expected.titleIncludes}，实际：${actual.title}`)
    assert.ok(!TOOL_OR_MODE_LEAK.test(actual.title), `${ui} 缓存提示不得暴露工具或模式：${actual.title}`)
  }

  for (const op of before.timeOpacities) assert.equal(op, 0, `${ui} 未悬停时时间应隐藏`)
  for (const op of before.cacheOpacities) assert.equal(op, 0, `${ui} 未悬停时缓存命中率应隐藏`)

  // 2. 悬停第一条用户消息 -> 整段所有时间与缓存命中率同时显现，且零布局跳动
  await page.locator(userSel).first().scrollIntoViewIfNeeded()
  await page.locator(userSel).first().hover()
  await page.waitForTimeout(200)

  const afterHover = await page.evaluate(
    ({ articleSel }) => {
      const articles = Array.from(document.querySelectorAll(articleSel))
      const times = Array.from(document.querySelectorAll('.sp-message-time'))
      const caches = Array.from(document.querySelectorAll('.sp-message-cache'))
      return {
        articleRects: articles.map((el) => {
          const r = el.getBoundingClientRect()
          return { top: r.top, left: r.left, width: r.width, height: r.height }
        }),
        timeOpacities: times.map((el) => Number(getComputedStyle(el).opacity)),
        cacheOpacities: caches.map((el) => Number(getComputedStyle(el).opacity)),
      }
    },
    { articleSel },
  )

  for (const op of afterHover.timeOpacities) assert.equal(op, 1, `${ui} 悬停任一消息后所有时间应显现`)
  for (const op of afterHover.cacheOpacities) assert.equal(op, 1, `${ui} 悬停任一消息后所有缓存命中率应显现`)
  assert.equal(afterHover.articleRects.length, before.articleRects.length)
  for (let i = 0; i < before.articleRects.length; i++) {
    const a = before.articleRects[i]
    const b = afterHover.articleRects[i]
    assert.ok(
      Math.abs(a.width - b.width) <= 0.5 && Math.abs(a.height - b.height) <= 0.5,
      `${ui} 悬停显示时间与缓存命中率不得改变消息尺寸：before=${JSON.stringify(a)}, after=${JSON.stringify(b)}`,
    )
  }

  // 2b. 移开鼠标恢复隐藏，再用键盘聚焦消息内按钮验证 :focus-visible 全局联动
  await page.mouse.move(4, 4)
  await page.waitForTimeout(180)
  const resetOpacities = await page.evaluate(() => ({
    time: Array.from(document.querySelectorAll('.sp-message-time')).map((el) => Number(getComputedStyle(el).opacity)),
    cache: Array.from(document.querySelectorAll('.sp-message-cache')).map((el) => Number(getComputedStyle(el).opacity)),
  }))
  for (const op of [...resetOpacities.time, ...resetOpacities.cache]) {
    assert.equal(op, 0, `${ui} 移开鼠标后时间与缓存命中率应重新隐藏`)
  }
  await page.locator(articleSel).first().locator('button').first().focus()
  await page.keyboard.press('Tab')
  await page.waitForTimeout(180)
  const focusVisibleActive = await page.evaluate(() => Boolean(document.querySelector('article :focus-visible')))
  if (focusVisibleActive) {
    const focusOpacities = await page.evaluate(() => ({
      time: Array.from(document.querySelectorAll('.sp-message-time')).map((el) => Number(getComputedStyle(el).opacity)),
      cache: Array.from(document.querySelectorAll('.sp-message-cache')).map((el) => Number(getComputedStyle(el).opacity)),
    }))
    for (const op of [...focusOpacities.time, ...focusOpacities.cache]) {
      assert.equal(op, 1, `${ui} 键盘 :focus-visible 聚焦消息内控件时应全局显现时间与缓存命中率`)
    }
  }
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  })

  // 拍下桌面端悬停预览图（重新悬停首条消息，展示第一组 3 卡并排对比和单条回复的悬停时间 + 缓存命中率）
  await page.locator(userSel).first().hover()
  await page.waitForTimeout(200)
  await maybeShot(page, `${shotPrefix}-hover-desktop`)

  // 3. 验证并排对比独立性：切换上下文到卡片 #2，3 张卡各自的缓存命中率不变，再切回卡片 #1
  const firstCompareCards = page.locator('.sp-compare').first().locator('.sp-version')
  assert.equal(await firstCompareCards.count(), 3)
  await firstCompareCards.nth(1).locator('button.sp-set-context', { hasText: '设为上下文' }).click()
  const afterSwitchTexts = await firstCompareCards.evaluateAll((cards) =>
    cards.map((c) => c.querySelector('.sp-message-cache')?.textContent?.trim()),
  )
  assert.deepEqual(afterSwitchTexts, ['缓存 80%', '缓存 33.3%', '缓存 —'], `${ui} 切换并排上下文后各卡片缓存命中率应保持独立`)
  await firstCompareCards.nth(0).locator('button.sp-set-context', { hasText: '设为上下文' }).click()

  // 4. 窄屏 390×844 验证：无整页溢出、卡片头部和缓存不溢出、对比卡片「更多」不单独换行、版本切换在操作栏末尾
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(180)
  await firstCompareCards.first().scrollIntoViewIfNeeded()
  await page.locator(userSel).first().hover()
  await page.waitForTimeout(200)

  const narrowCheck = await page.evaluate((viewUi) => {
    const pageOverflow = document.documentElement.scrollWidth - window.innerWidth
    const toolbarSel = viewUi === 'opus' ? '.op-tools' : '.sn-msg-toolbar'
    const pagerSel = viewUi === 'opus' ? '.op-ver' : '.sn-branch-pager'
    const headSel = viewUi === 'opus' ? '.op-meta' : '.sn-assistant-head'
    const firstWrap = document.querySelector('.sp-compare-wrap')
    const head = firstWrap?.querySelector('.sp-compare-head')
    const ctxSwitch = firstWrap?.querySelector('.sp-compare-context')
    const firstCompare = firstWrap?.querySelector('.sp-compare')
    const compareCards = firstCompare ? Array.from(firstCompare.querySelectorAll('.sp-version')) : []
    const headRect = head?.getBoundingClientRect()
    const ctxRect = ctxSwitch?.getBoundingClientRect()
    const headerFits = Boolean(
      headRect &&
        ctxRect &&
        ctxRect.right <= headRect.right + 1 &&
        ctxRect.right <= window.innerWidth + 1 &&
        ctxRect.left >= headRect.left - 1,
    )
    const cardChecks = compareCards.map((card, idx) => {
      const cardRect = card.getBoundingClientRect()
      const cardHead = card.querySelector(headSel)
      const cache = card.querySelector('.sp-message-cache')
      const toolbar = card.querySelector(toolbarSel)
      const moreBtn = toolbar?.querySelector('button[aria-label="更多操作"]')
      const deleteBtn = toolbar?.querySelector('button[aria-label="删除消息"]')
      const pager = toolbar?.querySelector(pagerSel)
      const children = toolbar ? Array.from(toolbar.children) : []
      const firstAction = children[0]
      const cacheRect = cache?.getBoundingClientRect()
      const cardHeadRect = cardHead?.getBoundingClientRect()
      const moreRect = moreBtn?.getBoundingClientRect()
      const deleteRect = deleteBtn?.getBoundingClientRect()
      const firstRect = firstAction?.getBoundingClientRect()
      return {
        index: idx,
        isContext: card.classList.contains('is-context'),
        headFits: Boolean(cardHeadRect && cardHeadRect.right <= cardRect.right + 1 && cardHeadRect.left >= cardRect.left - 1),
        cacheFits: Boolean(cacheRect && cacheRect.right <= cardRect.right + 1 && cacheRect.left >= cardRect.left - 1),
        moreSharesRowWithDelete: Boolean(moreRect && deleteRect && Math.abs(moreRect.top - deleteRect.top) < 8),
        moreSharesRowWithFirst: Boolean(moreRect && firstRect && Math.abs(moreRect.top - firstRect.top) < 8),
        moreFits: Boolean(moreRect && moreRect.right <= cardRect.right + 1),
        hasPager: Boolean(pager),
      }
    })
    const singleCaches = Array.from(document.querySelectorAll('article:not(.sp-version article) .sp-message-cache'))
    const singleOverflow = singleCaches.some((el) => el.getBoundingClientRect().right > window.innerWidth + 1)
    return { pageOverflow, headerFits, cardChecks, singleOverflow }
  }, ui)

  assert.ok(narrowCheck.pageOverflow <= 1, `${ui} 390px 窄屏不得造成整页横向溢出：${narrowCheck.pageOverflow}`)
  assert.equal(narrowCheck.headerFits, true, `${ui} 390px 窄屏对比区顶部上下文切换器不得溢出视口`)
  assert.equal(narrowCheck.singleOverflow, false, `${ui} 390px 窄屏普通消息缓存标签不得溢出视口`)
  assert.equal(narrowCheck.cardChecks.length, 3)
  for (const card of narrowCheck.cardChecks) {
    assert.equal(card.headFits, true, `${ui} 390px 卡片 #${card.index + 1} 头部不得溢出卡片`)
    assert.equal(card.cacheFits, true, `${ui} 390px 卡片 #${card.index + 1} 缓存标签不得溢出卡片`)
    assert.equal(card.moreSharesRowWithDelete, true, `${ui} 390px 卡片 #${card.index + 1} 「更多」不得单独换行（应与删除同行）`)
    assert.equal(card.moreSharesRowWithFirst, true, `${ui} 390px 卡片 #${card.index + 1} 「更多」应与首排操作按钮同行`)
    assert.equal(card.moreFits, true, `${ui} 390px 卡片 #${card.index + 1} 「更多」不得溢出卡片`)
    assert.equal(card.hasPager, false, `${ui} 390px 卡片 #${card.index + 1} 内部不应保留版本切换器`)
  }

  // 拍下 390px 窄屏预览图（悬停态，展示对比卡片缓存命中率与修复后的操作栏）
  await maybeShot(page, `${shotPrefix}-narrow-390`)
}

const USAGE_LEAK = /cacheUsage|promptTokens|cachedTokens|缓存命中|缓存 /

/** 在设置中添加回环服务商与助手，返回后设置弹窗已关闭。 */
async function setupLoopback(page, baseUrl, { mode = 'chat', assistantName = '回环助手' } = {}) {
  await page.locator('button[aria-label="设置"]').click()
  const dialog = page.getByRole('dialog', { name: '设置' })
  await dialog.waitFor({ state: 'visible' })
  await dialog.getByRole('tab', { name: '模型服务' }).click()
  await dialog.getByRole('button', { name: /添加服务商/ }).click()
  await dialog.getByRole('group', { name: '名称' }).locator('input').fill('本地回环')
  await dialog.getByRole('group', { name: '接口地址' }).locator('input').fill(baseUrl)
  await dialog.getByRole('group', { name: 'API Key' }).locator('input').fill(KEY_A)
  const modelField = dialog.getByRole('group', { name: '模型' })
  await modelField.locator('input[placeholder*="手动填写模型名"]').fill('alpha-1')
  await modelField.getByRole('button', { name: '添加' }).click()
  await dialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
  await dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ state: 'visible' })

  await dialog.getByRole('tab', { name: '助手' }).click()
  await dialog.getByRole('button', { name: /添加助手/ }).click()
  await dialog.getByRole('group', { name: '名称' }).locator('input').fill(assistantName)
  await dialog.getByRole('radio', { name: mode === 'gemini' ? '涩涩模式' : '普通对话' }).click()
  await dialog.getByRole('group', { name: '默认服务商' }).locator('select').selectOption({ label: '本地回环' })
  await dialog.getByRole('group', { name: '默认模型' }).locator('input').fill('alpha-1')
  await dialog.locator('footer.sp-actions button', { hasText: '保存并使用' }).click()
  await dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ state: 'visible' })
  await dialog.locator('button[aria-label="关闭设置"]').click()
  await dialog.waitFor({ state: 'hidden' })
}

async function waitOpusIdle(page) {
  await page.locator('button.op-send.is-stop').waitFor({ state: 'hidden', timeout: 15_000 })
  await page.locator('article.op-msg.is-pending').waitFor({ state: 'hidden', timeout: 15_000 })
}

async function sendOpus(page, text) {
  await page.locator('form.op-compose textarea[aria-label="消息"]').fill(text)
  await page.locator('button.op-send[aria-label="发送"]').click()
  await waitOpusIdle(page)
}

/** 读取一条 Opus 助手消息的正文、缓存文字与 title。 */
async function readCache(locator) {
  const cache = locator.locator('.sp-message-cache')
  return {
    text: (await cache.innerText()).trim(),
    title: (await cache.getAttribute('title')) ?? '',
  }
}

/** 第一组并排对比卡片中每张卡片的正文与缓存显示，按正文排序以免依赖卡片顺序。 */
async function compareCaches(page) {
  return page
    .locator('.sp-compare')
    .first()
    .locator('.sp-version')
    .evaluateAll((cards) =>
      cards.map((c) => ({
        body: c.querySelector('.op-md')?.textContent?.trim() ?? '',
        text: c.querySelector('.sp-message-cache')?.textContent?.trim() ?? '',
        title: c.querySelector('.sp-message-cache')?.getAttribute('title') ?? '',
      })),
    )
}

describe('Sprig 双界面缓存命中率展示与 390px 对比卡片操作栏 E2E', { concurrency: 1 }, () => {
  let vite
  let mockA
  let browser

  before(async () => {
    mockA = await startMockOpenAI({ expectedKey: KEY_A, models: ['alpha-1', 'alpha-fast'] })
    const port = await freePort()
    vite = await startViteServer({ port })
    ;({ browser } = await launchIsolatedBrowser())
  })

  after(async () => {
    await browser?.close()
    await vite?.stop()
    await mockA?.close()
  })

  it('1. Opus（浅色）：验证缓存命中率数值/边界/无值、全局悬停联动、并排独立与 390px 窄屏不溢出', async () => {
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1440, height: 900 })
      await seedAndOpen(page, vite.url, buildSeedLibrary(mockA.baseUrl), { ui: 'opus', theme: 'light' })
      await assertViewCacheBehavior(page, 'opus', 'opus')
      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('2. Neon（深色）：验证缓存命中率数值/边界/无值、全局悬停联动、并排独立与 390px 窄屏不溢出', async () => {
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1440, height: 900 })
      await seedAndOpen(page, vite.url, buildSeedLibrary(mockA.baseUrl), { ui: 'neon', theme: 'dark' })
      await assertViewCacheBehavior(page, 'neon', 'neon')
      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('3. 普通对话：SSE usage 尾帧、非流式 JSON 备用字段、拒绝 stream_options 后兼容重发与手工编辑', async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1280, height: 860 })
      await page.goto(vite.url, { waitUntil: 'networkidle' })
      await setupLoopback(page, mockA.baseUrl)

      // 3a. SSE：只有请求带 stream_options.include_usage 时 mock 才发 usage 尾帧
      mockA.enqueueStreamText(['带 usage 尾帧的回环回复。'], 10, {
        usage: { promptTokens: 1000, cachedTokens: 800 },
        requireIncludeUsage: true,
      })
      await sendOpus(page, '验证回环流式 usage 帧')
      const first = mockA.chatRequests().at(-1)
      assert.equal(first.body.stream, true)
      assert.deepEqual(first.body.stream_options, { include_usage: true }, '流式请求应带 stream_options.include_usage')

      const reply = page.locator('article.op-msg.is-assistant').last()
      assert.ok((await reply.innerText()).includes('带 usage 尾帧的回环回复。'))
      assert.deepEqual(await readCache(reply), { text: '缓存 80%', title: '缓存命中 800 / 1,000 tokens' })

      // 3b. 手工编辑为新版本：新回复没有缓存统计，原版本保持不变
      await reply.locator('button[aria-label="编辑"]').click()
      await reply.locator('.op-edit textarea').fill('手工编辑后的新版本回复')
      await reply.locator('.op-edit button', { hasText: '保存为新版本' }).click()
      await page.locator('.sp-compare .sp-version').nth(1).waitFor({ state: 'visible' })
      const afterEdit = await compareCaches(page)
      assert.deepEqual(
        afterEdit.map(({ body, text }) => [body, text]).sort(),
        [
          ['带 usage 尾帧的回环回复。', '缓存 80%'],
          ['手工编辑后的新版本回复', '缓存 —'],
        ],
        '手工编辑产生的新回复必须显示「缓存 —」，原回复保持 80%',
      )
      const edited = afterEdit.find((c) => c.body === '手工编辑后的新版本回复')
      assert.equal(edited.title, '暂无可靠的缓存命中统计')

      // 3c. 非流式 JSON 响应，只报告 prompt_cache_hit_tokens
      mockA.enqueueJsonText('非流式 JSON 回复。', { usage: { prompt_tokens: 400, prompt_cache_hit_tokens: 100 } })
      await sendOpus(page, '验证非流式 JSON 与备用命中字段')
      const jsonReply = page.locator('article.op-msg.is-assistant').last()
      assert.ok((await jsonReply.innerText()).includes('非流式 JSON 回复。'))
      assert.deepEqual(await readCache(jsonReply), { text: '缓存 25%', title: '缓存命中 100 / 400 tokens' })

      // 3d. 服务以 400 明确拒绝 stream_options：去掉该字段重发一次，回复正常显示且没有缓存统计
      const countBeforeReject = mockA.chatRequests().length
      const rejecting = { usage: { promptTokens: 900, cachedTokens: 900 }, requireIncludeUsage: true, rejectStreamOptions: true }
      mockA.enqueueStreamText(['旧服务兼容重发后的回复。'], 10, rejecting)
      mockA.enqueueStreamText(['旧服务兼容重发后的回复。'], 10, rejecting)
      await sendOpus(page, '验证旧服务拒绝 stream_options')
      const rejectRequests = mockA.chatRequests().slice(countBeforeReject)
      assert.equal(rejectRequests.length, 2, '明确拒绝 stream_options 时只重发一次')
      assert.deepEqual(rejectRequests[0].body.stream_options, { include_usage: true })
      assert.equal('stream_options' in rejectRequests[1].body, false, '兼容重发的请求不得带 stream_options')
      const { stream_options: _omitted, ...firstWithout } = rejectRequests[0].body
      assert.deepEqual(rejectRequests[1].body, firstWithout, '兼容重发只去掉 stream_options')
      const rejectReply = page.locator('article.op-msg.is-assistant').last()
      assert.ok((await rejectReply.innerText()).includes('旧服务兼容重发后的回复。'))
      assert.deepEqual(await readCache(rejectReply), { text: '缓存 —', title: '暂无可靠的缓存命中统计' })
      assert.equal(await rejectReply.locator('.op-msg-err').count(), 0, '兼容重发成功后不得显示错误')

      // 同一服务此后的请求直接省略该字段，不再先被拒绝
      mockA.enqueueStreamText(['省略字段后的回复。'], 10)
      await sendOpus(page, '再问一次')
      assert.equal(mockA.chatRequests().length, countBeforeReject + 3)
      assert.equal('stream_options' in mockA.chatRequests().at(-1).body, false)

      // 缓存统计只是本地元数据，不得出现在任何发给模型的请求中
      for (const r of mockA.chatRequests()) {
        assert.ok(!USAGE_LEAK.test(JSON.stringify(r.body.messages)), `请求上下文不得包含缓存统计：${JSON.stringify(r.body.messages)}`)
      }

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('4. 涩涩模式：三请求按 token 总数加权、缺一次 usage 显示「缓存 —」、重答独立记录、重载后保留', async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto(vite.url, { waitUntil: 'networkidle' })
      await setupLoopback(page, mockA.baseUrl, { mode: 'gemini', assistantName: '回环涩涩助手' })

      // 4a. 三次请求输入量 1000 / 2000 / 7000，命中 900 / 1000 / 100：
      // 加权为 2000 / 10000 = 20%，三个百分比的平均值约为 47.1%
      mockA.enqueueGeminiSuccess({
        writeText: '加权统计的正文版本。',
        readId: 'w_read_1',
        writeId: 'w_write_1',
        usages: [
          { promptTokens: 1000, cachedTokens: 900 },
          { promptTokens: 2000, cachedTokens: 1000 },
          { promptTokens: 7000, cachedTokens: 100 },
        ],
        requireIncludeUsage: true,
      })
      await sendOpus(page, '写一段需要加权统计的正文')
      const geminiRequests = mockA.chatRequests()
      assert.equal(geminiRequests.length, 3, '涩涩模式一轮应发出 3 次请求')
      for (const r of geminiRequests) assert.deepEqual(r.body.stream_options, { include_usage: true })
      const weighted = page.locator('article.op-msg.is-assistant').last()
      assert.ok((await weighted.innerText()).includes('加权统计的正文版本。'))
      assert.deepEqual(await readCache(weighted), { text: '缓存 20%', title: '缓存命中 2,000 / 10,000 tokens' })

      // 4b. 重答：第三次请求没有 usage，整条回复不推测
      mockA.enqueueGeminiSuccess({
        writeText: '缺少一次统计的正文版本。',
        readId: 'm_read_1',
        writeId: 'm_write_1',
        usages: [{ promptTokens: 1500, cachedTokens: 1500 }, { promptTokens: 2500, cachedTokens: 0 }, null],
        requireIncludeUsage: true,
      })
      await weighted.locator('button[aria-label="重试"]').click()
      await waitOpusIdle(page)

      // 4c. 再次重答：3001 / 8000 = 37.5125%，显示一位小数
      mockA.enqueueGeminiSuccess({
        writeText: '小数统计的正文版本。',
        readId: 'd_read_1',
        writeId: 'd_write_1',
        usages: [
          { promptTokens: 3000, cachedTokens: 1000 },
          { promptTokens: 3000, cachedTokens: 2000 },
          { promptTokens: 2000, cachedTokens: 1 },
        ],
        requireIncludeUsage: true,
      })
      await page.locator('.sp-compare .sp-version').first().locator('button[aria-label="重试"]').click()
      await waitOpusIdle(page)
      assert.equal(mockA.chatRequests().length, 9)

      const expected = [
        { body: '加权统计的正文版本。', text: '缓存 20%', title: '缓存命中 2,000 / 10,000 tokens' },
        { body: '小数统计的正文版本。', text: '缓存 37.5%', title: '缓存命中 3,001 / 8,000 tokens' },
        { body: '缺少一次统计的正文版本。', text: '缓存 —', title: '暂无可靠的缓存命中统计' },
      ].sort((a, b) => a.body.localeCompare(b.body))
      const byBody = (cards) => [...cards].sort((a, b) => a.body.localeCompare(b.body))
      assert.deepEqual(byBody(await compareCaches(page)), expected, '三次独立生成的版本各自记录缓存统计')

      // 切换上下文不改变各卡片的统计
      const cards = page.locator('.sp-compare').first().locator('.sp-version')
      for (let i = 0; i < 3; i++) {
        const card = cards.nth(i)
        if (await card.evaluate((el) => el.classList.contains('is-context'))) continue
        await card.locator('button.sp-set-context', { hasText: '设为上下文' }).click()
        await cards.nth(i).and(page.locator('.sp-version.is-context')).waitFor()
        assert.deepEqual(byBody(await compareCaches(page)), expected, `把卡片 #${i + 1} 设为上下文后统计应保持不变`)
      }

      for (const r of mockA.chatRequests()) {
        assert.ok(!USAGE_LEAK.test(JSON.stringify(r.body.messages)), '涩涩模式请求不得包含缓存统计')
      }

      // 4d. 重载页面后从本地存储恢复，统计与重载前一致
      await page.reload({ waitUntil: 'networkidle' })
      await page.locator('.sp-compare .sp-version').nth(2).waitFor({ state: 'visible' })
      assert.deepEqual(byBody(await compareCaches(page)), expected, '重载后缓存统计应保持不变')
      const stored = await page.evaluate(() => {
        const lib = JSON.parse(localStorage.getItem('sprig:library') || '{}')
        return (lib.messages || [])
          .filter((m) => m.role === 'assistant' && !m.deleted)
          .map((m) => m.cacheUsage ?? null)
          .sort((a, b) => (a?.promptTokens ?? 0) - (b?.promptTokens ?? 0))
      })
      assert.deepEqual(stored, [
        null,
        { promptTokens: 8000, cachedTokens: 3001 },
        { promptTokens: 10000, cachedTokens: 2000 },
      ])

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })
})
