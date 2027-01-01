import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { createIsolatedContext, launchIsolatedBrowser } from './browser.mjs'
import { startMockOpenAI } from './mock-openai.mjs'
import { acceptConfirm, askDeleteMessage, closeSettings, openSettings, preferSideBySide, sendAndWait, versionNumber, waitIdle } from './ui.mjs'
import { startViteServer } from './vite-server.mjs'

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

const KEY_A = 'sk-sprig-compare-a'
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

function buildCompareSeed(mockBaseUrl) {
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
          models: [
            'openrouter/anthropic/claude-3-7-sonnet-extended-thinking-2026-preview',
            'gamma-writer',
            'beta-pro-long-model-name-2026',
          ],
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
          updated: t0 + 120_000,
          assistantId: 'asst-1',
          title: '对比区切换器验收',
          leafId: 'b1',
        },
      ],
      messages: [
        {
          id: 'u1a',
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
          id: 'u1b',
          updated: t0 + 12_000,
          sentAt: t0 + 12_000,
          topicId: 'topic-1',
          parentId: null,
          role: 'user',
          text: '改写版本：写一段秋日傍晚的湖边风景',
          status: 'done',
          mode: 'chat',
        },
        {
          id: 'a1',
          updated: t0 + 20_000,
          sentAt: t0 + 20_000,
          topicId: 'topic-1',
          parentId: 'u1a',
          role: 'assistant',
          text: '版本 1（甲模型）：微风拂过湖面，细雨停歇后的春意在林梢静静铺开，空气里带着泥土与青草的气息。',
          status: 'done',
          mode: 'chat',
          providerId: 'prov-a',
          model: 'alpha-1',
          cacheUsage: { promptTokens: 1200, cachedTokens: 960 },
        },
        {
          id: 'a2',
          updated: t0 + 22_000,
          sentAt: t0 + 22_000,
          topicId: 'topic-1',
          parentId: 'u1a',
          role: 'assistant',
          text: '版本 2（超长模型名）：雨后的石阶泛着微光，檐角的水珠沿着青瓦轻轻落下，院子里的草木在晚风中舒展。',
          status: 'done',
          mode: 'chat',
          providerId: 'prov-b',
          model: 'openrouter/anthropic/claude-3-7-sonnet-extended-thinking-2026-preview',
          cacheUsage: { promptTokens: 3000, cachedTokens: 1000 },
        },
        {
          id: 'a3',
          updated: t0 + 24_000,
          sentAt: t0 + 24_000,
          topicId: 'topic-1',
          parentId: 'u1a',
          role: 'assistant',
          text: '版本 3（丙模型）：烟雨初歇，远山如洗，青石巷口飘来一阵淡雅的茶香。',
          status: 'done',
          mode: 'chat',
          providerId: 'prov-b',
          model: 'gamma-writer',
        },
        {
          id: 'a4',
          updated: t0 + 26_000,
          sentAt: t0 + 26_000,
          topicId: 'topic-1',
          parentId: 'u1a',
          role: 'assistant',
          text: '',
          status: 'error',
          error: 'HTTP 502',
          mode: 'chat',
          providerId: 'prov-a',
          model: 'alpha-1',
        },
        {
          id: 'a5',
          updated: t0 + 28_000,
          sentAt: t0 + 28_000,
          topicId: 'topic-1',
          parentId: 'u1a',
          role: 'assistant',
          text: '版本 5（快模型）：青苔湿润，屋檐滴水声渐渐稀落，院外柳枝轻摇。',
          status: 'done',
          mode: 'chat',
          providerId: 'prov-a',
          model: 'alpha-fast',
          cacheUsage: { promptTokens: 800, cachedTokens: 800 },
        },
        {
          id: 'a6',
          updated: t0 + 30_000,
          sentAt: t0 + 30_000,
          topicId: 'topic-1',
          parentId: 'u1a',
          role: 'assistant',
          text: '版本 6（收尾版）：云层散开一角，淡金色斜阳落在水洼里，映出嫩绿的新芽。',
          status: 'done',
          mode: 'chat',
          providerId: 'prov-b',
          model: 'beta-pro-long-model-name-2026',
          cacheUsage: { promptTokens: 1000, cachedTokens: 0 },
        },
        {
          id: 'u2',
          updated: t0 + 40_000,
          sentAt: t0 + 40_000,
          topicId: 'topic-1',
          parentId: 'a1',
          role: 'user',
          text: '接着写一段单条普通回复，用于核对单回答不显示切换器',
          status: 'done',
          mode: 'chat',
        },
        {
          id: 'a_single',
          updated: t0 + 50_000,
          sentAt: t0 + 50_000,
          topicId: 'topic-1',
          parentId: 'u2',
          role: 'assistant',
          text: '这是一条独立的助手回复，周围没有同级版本，因此不显示任何版本切换器。',
          status: 'done',
          mode: 'chat',
          providerId: 'prov-a',
          model: 'alpha-1',
          cacheUsage: { promptTokens: 1000, cachedTokens: 500 },
        },
        {
          id: 'u3',
          updated: t0 + 60_000,
          sentAt: t0 + 60_000,
          topicId: 'topic-1',
          parentId: 'a_single',
          role: 'user',
          text: '再来一段较长的收尾段落，撑开页面高度以便在窄屏核对回到底部按钮位置',
          status: 'done',
          mode: 'chat',
        },
        {
          id: 'b1',
          updated: t0 + 70_000,
          sentAt: t0 + 70_000,
          topicId: 'topic-1',
          parentId: 'u3',
          role: 'assistant',
          text: Array.from(
            { length: 8 },
            (_, i) => `收尾段落 ${i + 1}：雨停之后，天色微亮，远处的树影与青石路在风中渐渐恢复平静。`,
          ).join('\n\n'),
          status: 'done',
          mode: 'chat',
          providerId: 'prov-a',
          model: 'alpha-1',
          cacheUsage: { promptTokens: 2000, cachedTokens: 1600 },
        },
        {
          id: 'b2',
          updated: t0 + 75_000,
          sentAt: t0 + 75_000,
          topicId: 'topic-1',
          parentId: 'u3',
          role: 'assistant',
          text: '第二组对比的另一个版本，用于撑开底部滚动高度。',
          status: 'done',
          mode: 'chat',
          providerId: 'prov-b',
          model: 'gamma-writer',
          cacheUsage: { promptTokens: 1500, cachedTokens: 750 },
        },
      ],
    },
    ui: {
      assistantId: 'asst-1',
      topicId: 'topic-1',
    },
  }
}

async function seedAndOpen(page, viteUrl, seed, { theme, answers = 'side' }) {
  await page.goto(viteUrl, { waitUntil: 'networkidle' })
  await page.evaluate(
    ({ library, uiState, viewTheme, answers }) => {
      localStorage.clear()
      localStorage.setItem('sprig:library', JSON.stringify(library))
      localStorage.setItem('sprig:ui', JSON.stringify(uiState))
      localStorage.setItem('sprig:prefs', JSON.stringify({ theme: viewTheme, chatWidth: 90, answers }))
    },
    { library: seed.library, uiState: seed.ui, viewTheme: theme, answers },
  )
  await page.reload({ waitUntil: 'networkidle' })
  await page.locator('.ch-thread').waitFor({ state: 'visible' })
}

async function verifyCompareToolbarInView(page, shotPrefix) {
  const userSel = 'article.ch-msg.is-user'
  const assistantSel = 'article.ch-msg.is-assistant'
  const toolbarSel = '.ch-tools'
  const inlinePagerSel = '.ch-switch'
  const scrollerSel = '.ch-scroll'

  const firstWrap = page.locator('.sp-compare-wrap').first()
  const firstRail = firstWrap.locator('.sp-compare')
  const firstCards = firstRail.locator('.sp-version')
  const firstFoot = firstWrap.locator('.sp-compare-foot')

  // 滚到顶部查看第一组 6 版本对比
  await page.locator(userSel).first().scrollIntoViewIfNeeded()
  await page.waitForTimeout(160)

  // 1. 切换器在卡片下方左侧，卡片内没有切换器，提问的切换器在操作栏末尾，单条回复没有切换器
  const structure = await page.evaluate(
    ({ userSel, assistantSel, toolbarSel, inlinePagerSel }) => {
      const wrap = document.querySelector('.sp-compare-wrap')
      const railRect = wrap?.querySelector('.sp-compare')?.getBoundingClientRect()
      const switchRect = wrap?.querySelector('.sp-compare-foot .ch-switch')?.getBoundingClientRect()
      const cards = Array.from(wrap?.querySelectorAll('.sp-compare .sp-version') ?? [])
      const cardInlinePagers = cards.reduce((n, c) => n + c.querySelectorAll(inlinePagerSel).length, 0)

      // 第一个用户提问有 2 个同级版本：切换器在操作栏末尾（更多操作之后）
      const firstUser = document.querySelector(userSel)
      const userToolbar = firstUser?.querySelector(toolbarSel)
      const userChildren = userToolbar ? Array.from(userToolbar.children) : []
      const userMore = userToolbar?.querySelector('button[aria-label="更多操作"]')
      const userPager = userToolbar?.querySelector(inlinePagerSel)
      const userPagerAtEnd = Boolean(
        userMore &&
          userPager &&
          userChildren.indexOf(userPager) > userChildren.indexOf(userMore) &&
          userChildren.indexOf(userPager) === userChildren.length - 1,
      )

      // 独立单条助手回复（不在 .sp-version 中）不得显示切换器
      const singleAssistants = Array.from(document.querySelectorAll(assistantSel)).filter(
        (el) => !el.closest('.sp-version'),
      )
      const singleHasPager = singleAssistants.some((el) => el.querySelector(inlinePagerSel))

      return {
        belowCards: Boolean(railRect && switchRect && switchRect.top >= railRect.bottom && Math.abs(switchRect.left - railRect.left) <= 4),
        cardCount: cards.length,
        cardInlinePagers,
        cardNumbers: cards.map((c) => c.querySelector('.ch-meta-no')?.textContent?.trim()),
        userPagerAtEnd,
        singleCount: singleAssistants.length,
        singleHasPager,
      }
    },
    { userSel, assistantSel, toolbarSel, inlinePagerSel },
  )

  assert.equal(structure.belowCards, true, `版本切换器应在卡片下方左侧`)
  assert.equal(await versionNumber(firstFoot), '1/6')
  assert.equal(structure.cardCount, 6)
  assert.equal(structure.cardInlinePagers, 0, `对比卡片内部不得有版本切换器`)
  assert.deepEqual(structure.cardNumbers, ['#1', '#2', '#3', '#4', '#5', '#6'], '每张卡片应标出自己的编号')
  assert.equal(structure.userPagerAtEnd, true, `提问的切换器应在操作栏末尾`)
  assert.equal(structure.singleCount, 1)
  assert.equal(structure.singleHasPager, false, `单个助手回复不得显示切换器`)

  // 2. 横滑浏览不改变上下文，切换器始终可见
  await firstRail.evaluate((rail) => {
    rail.scrollLeft = rail.scrollWidth
  })
  await page.waitForTimeout(350)
  const afterScroll = await firstWrap.evaluate((wrap) => {
    const rail = wrap.querySelector('.sp-compare')
    const switchRect = wrap.querySelector('.sp-compare-foot .ch-switch')?.getBoundingClientRect()
    const railRect = rail?.getBoundingClientRect()
    const cards = wrap.querySelectorAll('.sp-compare .sp-version')
    const last = cards[cards.length - 1].getBoundingClientRect()
    return {
      scrollLeft: rail?.scrollLeft ?? 0,
      card1Ctx: cards[0].classList.contains('is-context'),
      lastInView: Boolean(railRect && last.left >= railRect.left - 4 && last.right <= railRect.right + 4),
      switchVisible: Boolean(switchRect && switchRect.width > 60 && switchRect.left >= 0 && switchRect.right <= window.innerWidth + 1),
    }
  })
  assert.ok(afterScroll.scrollLeft > 40, `对比区应可横向滚动：${afterScroll.scrollLeft}`)
  assert.equal(afterScroll.lastInView, true, '最后一张卡片应能滚入可视区')
  assert.equal(await versionNumber(firstFoot), '1/6', '横滑浏览不得改变上下文')
  assert.equal(afterScroll.card1Ctx, true, '横滑后卡片 #1 仍为当前上下文')
  assert.equal(afterScroll.switchVisible, true, '横滑后版本切换器必须始终可见')
  assert.equal(await page.locator(userSel).count(), 3, '横滑浏览不得影响下方后续对话')

  // 键盘方向键横向浏览对比区，也不改变上下文
  await firstRail.focus()
  await page.keyboard.press('Home')
  await page.waitForFunction(
    () => (document.querySelector('.sp-compare')?.scrollLeft ?? 999) <= 6,
    undefined,
    { timeout: 3000 },
  )
  await page.keyboard.press('ArrowRight')
  await page.waitForFunction(
    () => (document.querySelector('.sp-compare')?.scrollLeft ?? 0) > 20,
    undefined,
    { timeout: 3000 },
  )
  assert.equal(await versionNumber(firstFoot), '1/6')
  await page.keyboard.press('Home')
  await page.waitForFunction(
    () => (document.querySelector('.sp-compare')?.scrollLeft ?? 999) <= 6,
    undefined,
    { timeout: 3000 },
  )
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  })

  // 拍桌面端悬停预览图
  await page.locator(userSel).first().hover()
  await page.waitForTimeout(200)
  await maybeShot(page, `${shotPrefix}-compare-desktop`)

  // 3. 切换器的左右箭头切换上下文、数字打开版本列表且锚点正确、失败版本可查看
  await firstFoot.locator('button[aria-label="下一版本"]').click()
  assert.equal(await versionNumber(firstFoot), '2/6')
  assert.ok(await firstCards.nth(1).evaluate((el) => el.classList.contains('is-context')))
  assert.equal(await page.locator(userSel).count(), 1, `切到无后续的版本 2 后旧分支后续对话应隐藏`)

  // 点击 2/6 打开版本选择列表，验证列表贴着数字按钮且未超出视口，选失败版本 #4
  const pagerNumBtn = firstFoot.locator('.ch-ver-num')
  await pagerNumBtn.click()
  const verDialog = page.getByRole('dialog', { name: /同级版本列表/ })
  await verDialog.waitFor({ state: 'visible' })
  const anchorCheck = await page.evaluate(() => {
    const trigger = document.querySelector('.sp-compare-foot .ch-ver-num')
    const pop = document.querySelector('.sp-pop.is-version-list')
    const tr = trigger?.getBoundingClientRect()
    const pr = pop?.getBoundingClientRect()
    return {
      ok: Boolean(
        tr &&
          pr &&
          pr.left >= 0 &&
          pr.right <= window.innerWidth + 1 &&
          pr.top >= 0 &&
          pr.bottom <= window.innerHeight + 1 &&
          Math.abs(pr.left - tr.left) <= 40,
      ),
      tr,
      pr,
    }
  })
  assert.equal(anchorCheck.ok, true, `版本列表应贴着切换器的数字：${JSON.stringify(anchorCheck)}`)
  assert.equal(await verDialog.getByRole('option', { name: /版本 2 \/ 6/ }).getAttribute('aria-selected'), 'true')

  // 选择失败版本 4：可查看报错内容且状态显示 4/6
  await verDialog.getByRole('option', { name: /版本 4 \/ 6/ }).click()
  await verDialog.waitFor({ state: 'hidden' })
  assert.equal(await versionNumber(firstFoot), '4/6')
  assert.ok((await firstCards.nth(3).innerText()).includes('HTTP 502'), `失败版本应可正常查看`)

  // 切回版本 1（验证卡片内「设为上下文」仍有效并恢复后续对话）
  await firstCards.nth(0).locator('button.sp-set-context', { hasText: '设为上下文' }).click()
  assert.equal(await versionNumber(firstFoot), '1/6')
  assert.equal(await page.locator(userSel).count(), 3)

  // 4. 窄屏 390×844：切换器不溢出、超长模型名不挤走编号和上下文按钮、回到底部按钮不遮挡正文
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(200)
  // 先滑到底部再回到顶部，触发回到底部按钮
  await page.locator(scrollerSel).evaluate((el) => {
    el.scrollTop = 0
  })
  await page.waitForTimeout(220)

  // 切换上下文到版本 6 时，对应卡片自动滚入可视范围，再切回版本 1
  await pagerNumBtn.click()
  const narrowVerDialog = page.getByRole('dialog', { name: /同级版本列表/ })
  await narrowVerDialog.waitFor({ state: 'visible' })
  await narrowVerDialog.getByRole('option', { name: /版本 6 \/ 6/ }).click()
  await narrowVerDialog.waitFor({ state: 'hidden' })
  await page.waitForTimeout(180)
  const card6Visible = await firstWrap.evaluate((wrap) => {
    const rail = wrap.querySelector('.sp-compare').getBoundingClientRect()
    const card = wrap.querySelectorAll('.sp-version')[5].getBoundingClientRect()
    return card.left >= rail.left - 4 && card.right <= rail.right + 4
  })
  assert.equal(card6Visible, true, '390px 窄屏切换到版本 6 时，卡片 #6 应滚入可视范围')

  // 切回版本 1 并定位到卡片 #2 检查超长模型名与操作栏
  await pagerNumBtn.click()
  await narrowVerDialog.waitFor({ state: 'visible' })
  await narrowVerDialog.getByRole('option', { name: /版本 1 \/ 6/ }).click()
  await narrowVerDialog.waitFor({ state: 'hidden' })
  await page.waitForTimeout(200)
  await page.locator(scrollerSel).evaluate((el) => {
    el.scrollTop = 0
  })
  await page.waitForTimeout(220)

  const narrowMetrics = await page.evaluate(
    ({ toolbarSel }) => {
      const pageOverflow = document.documentElement.scrollWidth - window.innerWidth
      const wrap = document.querySelector('.sp-compare-wrap')
      const switchRect = wrap?.querySelector('.sp-compare-foot .ch-switch')?.getBoundingClientRect()

      // 卡片 #2 有超长模型名
      const card2 = wrap?.querySelectorAll('.sp-compare .sp-version')[1]
      const card2Rect = card2?.getBoundingClientRect()
      const contextEl = card2?.querySelector('.sp-set-context')
      const numberEl = card2?.querySelector('.ch-meta-no')
      const modelEl = card2?.querySelector('.ch-meta-model')
      const cacheEl = card2?.querySelector('.sp-message-cache')
      const contextRect = contextEl?.getBoundingClientRect()
      const numberRect = numberEl?.getBoundingClientRect()
      const modelRect = modelEl?.getBoundingClientRect()
      const cacheRect = cacheEl?.getBoundingClientRect()

      // 卡片 #1 操作栏单行无换行
      const card1 = wrap?.querySelectorAll('.sp-compare .sp-version')[0]
      const toolbar1 = card1?.querySelector(toolbarSel)
      const btns1 = toolbar1 ? Array.from(toolbar1.querySelectorAll(':scope > button')) : []
      const singleRowToolbar =
        btns1.length > 0 &&
        btns1.every((b) => Math.abs(b.getBoundingClientRect().top - btns1[0].getBoundingClientRect().top) < 8)

      // 回到底部按钮在输入框底行，不遮挡正文
      const toBottomBtn = document.querySelector('.ch-tobottom')
      const scrollerEl = document.querySelector('.ch-scroll')
      const hostEl = document.querySelector('.ch-compose-foot')
      const tbRect = toBottomBtn?.getBoundingClientRect()
      const scrollerRect = scrollerEl?.getBoundingClientRect()
      const hostRect = hostEl?.getBoundingClientRect()
      const noOverlapWithStream = Boolean(
        tbRect &&
          scrollerRect &&
          (tbRect.bottom <= scrollerRect.top + 1 || tbRect.top >= scrollerRect.bottom - 1),
      )
      const insideHost = Boolean(
        tbRect &&
          hostRect &&
          tbRect.left >= hostRect.left - 1 &&
          tbRect.right <= hostRect.right + 1 &&
          tbRect.top >= hostRect.top - 1 &&
          tbRect.bottom <= hostRect.bottom + 1,
      )

      return {
        pageOverflow,
        switchFits: Boolean(switchRect && switchRect.left >= 0 && switchRect.right <= window.innerWidth + 1),
        card2LongModelFits: Boolean(
          card2Rect &&
            contextRect &&
            numberRect &&
            modelRect &&
            cacheRect &&
            contextRect.right <= card2Rect.right + 1 &&
            modelRect.right <= contextRect.left + 1 &&
            cacheRect.right <= card2Rect.right + 1 &&
            Math.abs(numberRect.top - modelRect.top) < 12,
        ),
        singleRowToolbar,
        toBottomVisible: Boolean(tbRect && tbRect.width > 0 && tbRect.height > 0),
        noOverlapWithStream,
        insideHost,
        streamHeightBefore: scrollerRect?.height ?? 0,
      }
    },
    { toolbarSel },
  )

  assert.ok(narrowMetrics.pageOverflow <= 1, `390px 窄屏不得横向溢出：${narrowMetrics.pageOverflow}`)
  assert.equal(narrowMetrics.switchFits, true, `390px 窄屏版本切换器不得挤出屏幕`)
  assert.equal(narrowMetrics.card2LongModelFits, true, `390px 窄屏超长模型名不得盖住上下文按钮或导致编号单独换行`)
  assert.equal(narrowMetrics.singleRowToolbar, true, `390px 窄屏卡片操作栏应单行排布`)
  assert.equal(narrowMetrics.toBottomVisible, true, `390px 窄屏滚离底部时应显示回到底部按钮`)
  assert.equal(narrowMetrics.noOverlapWithStream, true, `390px 窄屏回到底部按钮不得遮挡正文区域`)
  assert.equal(narrowMetrics.insideHost, true, `390px 窄屏回到底部按钮应位于预留栏位内`)

  // 拍下 390px 窄屏预览图（卡片、单行操作栏、版本切换器与不遮挡正文的回到底部按钮）
  await page.locator(userSel).first().hover()
  await page.waitForTimeout(200)
  await maybeShot(page, `${shotPrefix}-compare-narrow-390`)

  // 点击窄屏回到底部按钮：确认滚回底部、按钮隐藏且正文容器高度不跳动
  const narrowToBottomSel = '.ch-tobottom'
  await page.locator(narrowToBottomSel).click()
  await page.waitForFunction(
    (sel) => {
      const el = document.querySelector(sel)
      return Boolean(el && el.scrollHeight - el.scrollTop - el.clientHeight < 12)
    },
    scrollerSel,
    { timeout: 5000 },
  )
  await page.locator(narrowToBottomSel).waitFor({ state: 'hidden', timeout: 5000 })
  const afterScrollBottom = await page.locator(scrollerSel).evaluate((el) => ({
    distance: el.scrollHeight - el.scrollTop - el.clientHeight,
    height: el.getBoundingClientRect().height,
  }))
  assert.ok(afterScrollBottom.distance < 12, `点击窄屏回到底部应滚动到底部，剩余距离：${afterScrollBottom.distance}`)
  assert.ok(
    Math.abs(afterScrollBottom.height - narrowMetrics.streamHeightBefore) <= 1,
    `回到底部按钮显隐不得造成正文区域高度跳动：before=${narrowMetrics.streamHeightBefore}, after=${afterScrollBottom.height}`,
  )
}

/** 滚到顶部。滚动事件在下一帧才派发，等它过去，之后统计滚动事件时不会算进来。 */
const scrollToTop = (page) => page.locator('.ch-scroll').evaluate(async (el) => {
  el.scrollTop = 0
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
})

describe('Sprig 对比区版本切换器与窄屏细节 E2E', { concurrency: 1 }, () => {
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

  it('1. 浅色主题：卡片下方的版本切换器、横滑键盘浏览、失败版本可查看、按钮计算样式与 390px 窄屏验收', async () => {
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1440, height: 900 })
      await seedAndOpen(page, vite.url, buildCompareSeed(mockA.baseUrl), { theme: 'light' })

      // 未选中的卡片可设为上下文，当前卡片的标记不变淡
      await page.locator('.sp-compare-wrap').first().scrollIntoViewIfNeeded()
      const contextOpacity = await page.locator('.sp-version.is-context button.sp-set-context').first().evaluate((el) => getComputedStyle(el).opacity)
      assert.equal(contextOpacity, '1')

      // 删除按钮用反白文字，与取消按钮区分
      const delDialog = await askDeleteMessage(page, page.locator('.sp-version.is-context').first())
      const styles = await delDialog.evaluate((dlg) => {
        const color = (el) => ({ fg: getComputedStyle(el).color, bg: getComputedStyle(el).backgroundColor })
        return { dialog: color(dlg), confirm: color(dlg.querySelector('.is-solid')) }
      })
      assert.notEqual(styles.confirm.fg, styles.dialog.fg)
      assert.notEqual(styles.confirm.bg, styles.dialog.bg)
      await delDialog.getByRole('button', { name: '取消' }).click()
      await delDialog.waitFor({ state: 'hidden' })

      await verifyCompareToolbarInView(page, 'light')

      // 长话题顶部切到新空话题时，窄屏与桌面端回底按钮均不应残留
      await page.locator('.ch-scroll').evaluate((el) => {
        el.scrollTop = 0
      })
      await page.locator('.ch-tobottom').waitFor({ state: 'visible', timeout: 5000 })
      await page.locator('button[aria-label="打开话题列表"]').click()
      await page.locator('button.ch-new').click()
      await page.locator('.ch-blank').waitFor({ state: 'visible', timeout: 5000 })
      assert.equal(await page.locator('.ch-tobottom').count(), 0, '窄屏从长话题顶部切空话题后回底按钮不得残留')

      // 桌面端同样复现检查：切回长话题滚到顶部，再切回空话题
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.locator('.ch-topic-main', { hasText: '对比区切换器验收' }).click()
      await page.locator('.sp-compare-wrap').first().waitFor({ state: 'visible', timeout: 5000 })
      await page.locator('.ch-scroll').evaluate((el) => {
        el.scrollTop = 0
      })
      await page.locator('.ch-tobottom').waitFor({ state: 'visible', timeout: 5000 })
      await page.locator('.ch-topic-main', { hasText: '新话题' }).click()
      await page.locator('.ch-blank').waitFor({ state: 'visible', timeout: 5000 })
      assert.equal(await page.locator('.ch-tobottom').count(), 0, '桌面端从长话题顶部切空话题后回底按钮不得残留')

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('2. 深色主题：卡片下方的版本切换器、横滑键盘浏览、失败版本可查看与 390px 窄屏验收', async () => {
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1440, height: 900 })
      await seedAndOpen(page, vite.url, buildCompareSeed(mockA.baseUrl), { theme: 'dark' })
      await verifyCompareToolbarInView(page, 'dark')

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('3. 流式等待中禁用版本切换，生成中卡片不渲染空操作栏，停止后恢复可切换', async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    await preferSideBySide(context)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1280, height: 860 })
      await page.goto(vite.url, { waitUntil: 'networkidle' })

      // 配置本地回环服务商与助手
      await page.locator('button[aria-label="设置"]').click()
      const dialog = page.getByRole('dialog', { name: '设置' })
      await dialog.waitFor({ state: 'visible' })
      await dialog.getByRole('tab', { name: '模型服务' }).click()
      await dialog.getByRole('button', { name: /添加服务商/ }).click()
      await dialog.getByRole('group', { name: '名称' }).locator('input').fill('本地回环')
      await dialog.getByRole('group', { name: '接口地址' }).locator('input').fill(mockA.baseUrl)
      await dialog.getByRole('group', { name: 'API Key' }).locator('input').fill(KEY_A)
      const modelField = dialog.getByRole('group', { name: '模型' })
      await modelField.locator('input[placeholder*="手动填写模型名"]').fill('alpha-1')
      await modelField.getByRole('button', { name: '添加' }).click()
      await dialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
      await dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ state: 'visible' })

      await dialog.getByRole('tab', { name: '助手' }).click()
      await dialog.getByRole('button', { name: /添加助手/ }).click()
      await dialog.getByRole('group', { name: '名称' }).locator('input').fill('等待态助手')
      await dialog.getByRole('group', { name: '默认服务商' }).locator('select').selectOption({ label: '本地回环' })
      await dialog.getByRole('group', { name: '默认模型' }).locator('input').fill('alpha-1')
      await dialog.locator('footer.sp-actions button', { hasText: '保存并使用' }).click()
      await dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ state: 'visible' })
      await dialog.locator('button[aria-label="关闭设置"]').click()
      await dialog.waitFor({ state: 'hidden' })

      mockA.enqueueStreamText(['第一版完整回答。'], 10)
      await page.locator('form.ch-compose textarea[aria-label="消息"]').fill('验证生成中禁用切换')
      await page.locator('button.ch-send[aria-label="发送"]').click()
      await page.locator('button.ch-send.is-stop').waitFor({ state: 'hidden', timeout: 15_000 })

      // 触发重试并保持挂起流，检查 等待态
      const hung = mockA.enqueueHungStream('正在流式输出的第二版片段…')
      await page.locator('article.ch-msg.is-assistant').first().locator('button[aria-label="重试"]').click()
      await page.locator('.sp-compare .sp-version.is-pending').waitFor({ state: 'visible', timeout: 10_000 })

      const wrap = page.locator('.sp-compare-wrap').first()
      const previous = wrap.locator('button[aria-label="上一版本"]')
      const next = wrap.locator('button[aria-label="下一版本"]')
      assert.equal(await previous.isDisabled(), true)
      assert.equal(await next.isDisabled(), true)
      assert.equal(
        await wrap.locator('.sp-version.is-pending .ch-tools').count(),
        0,
        '生成中对比卡片不应渲染空操作栏',
      )

      // 打开版本列表时，非当前项应禁用
      await wrap.locator('.ch-ver-num').click()
      const versions = page.getByRole('dialog', { name: /同级版本列表/ })
      await versions.waitFor({ state: 'visible' })
      assert.equal(await versions.getByRole('option', { name: /版本 2/ }).isDisabled(), true)
      await page.keyboard.press('Escape')
      await versions.waitFor({ state: 'hidden' })

      // 生成中删除当前助手会被拒绝。重复同样的操作时，关掉的提示要再次出现
      const failDelete = async () => {
        const settings = await openSettings(page)
        await settings.getByRole('tab', { name: '助手' }).click()
        await settings.getByRole('button', { name: '删除', exact: true }).click()
        await acceptConfirm(page, '删除')
        await closeSettings(page)
      }
      const notice = page.locator('.ch-error', { hasText: '这个助手正在生成回复，请先停止' })
      await failDelete()
      await notice.locator('button').click()
      assert.equal(await notice.count(), 0)
      await failDelete()
      await notice.waitFor({ state: 'visible' })

      // 停止生成后恢复可切换
      await page.locator('button.ch-send.is-stop').click()
      await hung.abortedPromise
      await notice.locator('button').click()
      await page.locator('.sp-compare .sp-version.is-pending').waitFor({ state: 'hidden', timeout: 10_000 })
      assert.equal(await next.isDisabled(), false)
      await next.click()
      assert.equal(await versionNumber(wrap), '2/2')
      assert.equal(await notice.count(), 0, '之后的操作成功时，已关闭的旧错误不得重新出现')

      // 停止的回答有正文，同样标出当前上下文，也可以重新设为上下文
      const stopped = wrap.locator('.sp-version').nth(1)
      await stopped.locator('button[aria-label="当前上下文"]').waitFor()
      await previous.click()
      await stopped.locator('button[aria-label="设为上下文"]').click()
      assert.equal(await versionNumber(wrap), '2/2')

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('4. 桌面与 390px 窄屏：向上滚动约 150px 停止跟随时即显示回底按钮、不遮正文、点击回底后恢复自动跟随', async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1440, height: 900 })
      await seedAndOpen(page, vite.url, buildCompareSeed(mockA.baseUrl), { theme: 'light' })

      // 给已有的 prov-a 填上内存 API Key，以便发送真实模拟流式回复验证自动跟随
      await page.locator('button[aria-label="设置"]').click()
      const settingsDialog = page.getByRole('dialog', { name: '设置' })
      await settingsDialog.waitFor({ state: 'visible' })
      await settingsDialog.getByRole('tab', { name: '模型服务' }).click()
      await settingsDialog.getByRole('group', { name: 'API Key' }).locator('input').fill(KEY_A)
      await settingsDialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
      await settingsDialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ state: 'visible' })
      await settingsDialog.locator('button[aria-label="关闭设置"]').click()
      await settingsDialog.waitFor({ state: 'hidden' })

      const verify150 = async ({ viewport, btnSel, label, assertNoOverlap }) => {
        await page.setViewportSize(viewport)
        await page.waitForTimeout(160)

        // 先滚到底部确认无回底按钮
        await page.locator('.ch-scroll').evaluate((el) => {
          el.scrollTop = el.scrollHeight
        })
        await page.waitForTimeout(120)
        assert.equal(await page.locator(btnSel).count(), 0, `${label} 位于底部时不应显示回底按钮`)

        // 发起一次两段闸门受控流式回复：先输出一段确保页面在底部，随后向上滚约 150px 核实按钮出现与停止跟随，再点回底核实恢复跟随
        let releaseMid
        let releaseEnd
        const midGate = new Promise((resolve) => {
          releaseMid = resolve
        })
        const endGate = new Promise((resolve) => {
          releaseEnd = resolve
        })
        let firstSent
        let midSent
        const firstSentPromise = new Promise((resolve) => {
          firstSent = resolve
        })
        const midSentPromise = new Promise((resolve) => {
          midSent = resolve
        })

        mockA.enqueue(async ({ res, body, cors }) => {
          res.writeHead(200, {
            ...cors,
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
          })
          const sendChunk = (content) => {
            res.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl-follow',
                object: 'chat.completion.chunk',
                model: body.model,
                choices: [{ index: 0, delta: { content }, finish_reason: null }],
              })}\n\n`,
            )
          }
          sendChunk(`${label} 流式首段：风过长廊，灯影微动。\n\n`)
          firstSent()
          await midGate
          for (let i = 1; i <= 6; i++) {
            sendChunk(`${label} 停止跟随验证段落 ${i}：雨后青石板微湿，远山被薄雾轻轻拢住。\n\n`)
            await new Promise((r) => setTimeout(r, 15))
          }
          midSent()
          await endGate
          for (let i = 1; i <= 6; i++) {
            sendChunk(`${label} 恢复跟随验证段落 ${i}：晚风拂过树梢，云层散开露出一线清光。\n\n`)
            await new Promise((r) => setTimeout(r, 15))
          }
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-follow',
              object: 'chat.completion.chunk',
              model: body.model,
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            })}\n\n`,
          )
          res.write('data: [DONE]\n\n')
          res.end()
        })

        await page.locator('form.ch-compose textarea[aria-label="消息"]').fill(`测试${label} 150px 回底与恢复跟随`)
        await page.locator('button.ch-send[aria-label="发送"]').click()
        await firstSentPromise
        await page.waitForTimeout(120)

        // 流式进行中向上滚动约 150px（处于 96~240px 区间）
        const scrolled = await page.locator('.ch-scroll').evaluate((el) => {
          const maxTop = el.scrollHeight - el.clientHeight
          const target = Math.max(0, maxTop - 150)
          el.scrollTop = target
          return {
            scrollTop: el.scrollTop,
            distance: el.scrollHeight - el.scrollTop - el.clientHeight,
          }
        })
        assert.ok(scrolled.distance >= 120 && scrolled.distance <= 180, `${label} 应距底约 150px，实际：${scrolled.distance}`)

        const btn = page.locator(btnSel)
        await btn.waitFor({ state: 'visible', timeout: 3000 })

        if (assertNoOverlap) {
          const layoutCheck = await page.evaluate(() => {
            const btn = document.querySelector('.ch-tobottom')
            const scroller = document.querySelector('.ch-scroll')
            const foot = document.querySelector('.ch-compose-foot')
            const br = btn?.getBoundingClientRect()
            const sr = scroller?.getBoundingClientRect()
            const fr = foot?.getBoundingClientRect()
            return {
              noOverlap: Boolean(br && sr && br.top >= sr.bottom - 1),
              insideFoot: Boolean(br && fr && br.left >= fr.left - 1 && br.right <= fr.right + 1 && br.top >= fr.top - 1 && br.bottom <= fr.bottom + 1),
            }
          })
          assert.equal(layoutCheck.noOverlap, true, `${label} 窄屏回底按钮不得遮挡正文区`)
          assert.equal(layoutCheck.insideFoot, true, `${label} 窄屏回底按钮应位于输入栏底行内`)
        }

        // 放行中间流式段落：确认此时已停止跟随（scrollTop 未被拉到底部，距底距离变大）
        releaseMid()
        await midSentPromise
        await page.waitForTimeout(160)
        const midState = await page.locator('.ch-scroll').evaluate((el) => ({
          scrollTop: el.scrollTop,
          distance: el.scrollHeight - el.scrollTop - el.clientHeight,
        }))
        assert.ok(
          midState.distance > scrolled.distance + 40,
          `${label} 向上滚约 150px 后新流式到达应保持停止跟随：before=${scrolled.distance}, after=${midState.distance}`,
        )
        assert.equal(await btn.isVisible(), true, `${label} 停止跟随时回底按钮应保持可见`)

        // 点击回底按钮，等待滚回底部、按钮隐藏
        await btn.click()
        await page.waitForFunction(
          () => {
            const el = document.querySelector('.ch-scroll')
            return Boolean(el && el.scrollHeight - el.scrollTop - el.clientHeight < 12)
          },
          undefined,
          { timeout: 5000 },
        )
        await btn.waitFor({ state: 'hidden', timeout: 5000 })

        // 放行末尾流式段落：确认点击回底后已恢复自动跟随到底部
        releaseEnd()
        await page.locator('button.ch-send.is-stop').waitFor({ state: 'hidden', timeout: 15_000 })
        await page.waitForTimeout(160)

        const afterFollow = await page.locator('.ch-scroll').evaluate((el) => ({
          distance: el.scrollHeight - el.scrollTop - el.clientHeight,
        }))
        assert.ok(afterFollow.distance < 12, `${label} 点回底后应恢复自动跟随到底部，当前距底：${afterFollow.distance}`)
        assert.equal(await page.locator(btnSel).count(), 0, `${label} 恢复跟随到底部后回底按钮应保持隐藏`)
      }

      await verify150({
        viewport: { width: 1440, height: 900 },
        btnSel: '.ch-tobottom',
        label: '桌面端',
        assertNoOverlap: false,
      })
      await verify150({
        viewport: { width: 390, height: 844 },
        btnSel: '.ch-tobottom',
        label: '390px 窄屏',
        assertNoOverlap: true,
      })

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('5. 桌面与 390px 窄屏：顶部删早期消息或切短分支后隐藏回底并恢复跟随，长对话仍不强制跳底', async () => {
    mockA.reset()
    const buildShortenScrollSeed = (mockBaseUrl) => {
      const t0 = new Date(2026, 2, 19, 15, 0, 0).getTime()
      const makeLongText = (prefix, count) =>
        Array.from(
          { length: count },
          (_, i) => `${prefix}第 ${i + 1} 段：雨后的石板路微微反光，风从巷口吹过，树影在窗纸上慢慢晃动。`,
        ).join('\n\n')
      return {
        library: {
          providers: [
            {
              id: 'prov-a',
              updated: t0,
              name: '云芽模型',
              baseUrl: mockBaseUrl,
              models: ['alpha-1'],
            },
          ],
          assistants: [
            {
              id: 'asst-1',
              updated: t0,
              name: '跟随回归助手',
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
              id: 'topic-branch',
              updated: t0 + 100_000,
              assistantId: 'asst-1',
              title: '顶部切短分支回归',
              leafId: 'ba1',
            },
            {
              id: 'topic-delete',
              updated: t0 + 90_000,
              assistantId: 'asst-1',
              title: '顶部删早期消息回归',
              leafId: 'da2',
            },
          ],
          messages: [
            // 话题 1：3 条同级根分支（超长 -> 仍长且末尾可重试 -> 短分支 2 条消息）
            {
              id: 'bu1a',
              updated: t0 + 10_000,
              sentAt: t0 + 10_000,
              topicId: 'topic-branch',
              parentId: null,
              role: 'user',
              text: '分支一提问（超长）',
              status: 'done',
              mode: 'chat',
            },
            {
              id: 'ba1',
              updated: t0 + 12_000,
              sentAt: t0 + 12_000,
              topicId: 'topic-branch',
              parentId: 'bu1a',
              role: 'assistant',
              text: makeLongText('分支一长回复', 24),
              status: 'done',
              mode: 'chat',
              providerId: 'prov-a',
              model: 'alpha-1',
            },
            {
              id: 'bu1b',
              updated: t0 + 14_000,
              sentAt: t0 + 14_000,
              topicId: 'topic-branch',
              parentId: null,
              role: 'user',
              text: '分支二提问（仍较长）',
              status: 'done',
              mode: 'chat',
            },
            {
              id: 'ba2',
              updated: t0 + 16_000,
              sentAt: t0 + 16_000,
              topicId: 'topic-branch',
              parentId: 'bu1b',
              role: 'assistant',
              text: makeLongText('分支二长回复', 20),
              status: 'done',
              mode: 'chat',
              providerId: 'prov-a',
              model: 'alpha-1',
            },
            {
              id: 'bu2b',
              updated: t0 + 16_500,
              sentAt: t0 + 16_500,
              topicId: 'topic-branch',
              parentId: 'ba2',
              role: 'user',
              text: '分支二追问',
              status: 'done',
              mode: 'chat',
            },
            {
              id: 'ba2_tail',
              updated: t0 + 17_000,
              sentAt: t0 + 17_000,
              topicId: 'topic-branch',
              parentId: 'bu2b',
              role: 'assistant',
              text: '分支二末尾回复。',
              status: 'done',
              mode: 'chat',
              providerId: 'prov-a',
              model: 'alpha-1',
            },
            {
              id: 'bu1c',
              updated: t0 + 18_000,
              sentAt: t0 + 18_000,
              topicId: 'topic-branch',
              parentId: null,
              role: 'user',
              text: '分支三提问（短）',
              status: 'done',
              mode: 'chat',
            },
            {
              id: 'ba3',
              updated: t0 + 20_000,
              sentAt: t0 + 20_000,
              topicId: 'topic-branch',
              parentId: 'bu1c',
              role: 'assistant',
              text: '分支三简短回复。',
              status: 'done',
              mode: 'chat',
              providerId: 'prov-a',
              model: 'alpha-1',
            },
            // 话题 2：前两条短消息 + 后续超长消息（顶部删除 du2 后剩 du1 + da1 两条短消息）
            {
              id: 'du1',
              updated: t0 + 30_000,
              sentAt: t0 + 30_000,
              topicId: 'topic-delete',
              parentId: null,
              role: 'user',
              text: '第一条简短提问',
              status: 'done',
              mode: 'chat',
            },
            {
              id: 'da1',
              updated: t0 + 32_000,
              sentAt: t0 + 32_000,
              topicId: 'topic-delete',
              parentId: 'du1',
              role: 'assistant',
              text: '第一条简短回复。',
              status: 'done',
              mode: 'chat',
              providerId: 'prov-a',
              model: 'alpha-1',
            },
            {
              id: 'du2',
              updated: t0 + 34_000,
              sentAt: t0 + 34_000,
              topicId: 'topic-delete',
              parentId: 'da1',
              role: 'user',
              text: '第二条提问（删除后缩短）',
              status: 'done',
              mode: 'chat',
            },
            {
              id: 'da2',
              updated: t0 + 36_000,
              sentAt: t0 + 36_000,
              topicId: 'topic-delete',
              parentId: 'du2',
              role: 'assistant',
              text: makeLongText('后续超长内容', 24),
              status: 'done',
              mode: 'chat',
              providerId: 'prov-a',
              model: 'alpha-1',
            },
          ],
        },
        ui: {
          assistantId: 'asst-1',
          topicId: 'topic-branch',
        },
      }
    }

    const enqueueLongStream = (label) => {
      const chunks = Array.from(
        { length: 22 },
        (_, i) => `${label}自动跟随段落 ${i + 1}：微风吹过庭院，云影从屋脊缓缓滑向远山。\n\n`,
      )
      mockA.enqueueStreamText(chunks, 12)
    }

    const verifyShortenAndFollow = async ({ viewport, btnSel, label, isNarrow }) => {
      const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
      try {
        const page = await context.newPage()
        const guards = attachPageGuards(page)
        await page.setViewportSize(viewport)
        await seedAndOpen(page, vite.url, buildShortenScrollSeed(mockA.baseUrl), { theme: 'light' })

        // 给 prov-a 填上内存 API Key，后续通过助手「重试」验证自动跟随状态恢复
        if (isNarrow) {
          await page.locator('button[aria-label="打开话题列表"]').click()
        }
        await page.locator('button[aria-label="设置"]').click()
        const settingsDialog = page.getByRole('dialog', { name: '设置' })
        await settingsDialog.waitFor({ state: 'visible' })
        await settingsDialog.getByRole('tab', { name: '模型服务' }).click()
        await settingsDialog.getByRole('group', { name: 'API Key' }).locator('input').fill(KEY_A)
        await settingsDialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
        await settingsDialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ state: 'visible' })
        await settingsDialog.locator('button[aria-label="关闭设置"]').click()
        await settingsDialog.waitFor({ state: 'hidden' })

        // 1. 长对话切到另一条仍长的分支：不得强制跳底，且回底按钮保持可见
        await page.locator('.ch-scroll').evaluate((el) => {
          el.scrollTop = 0
        })
        await page.locator(btnSel).waitFor({ state: 'visible', timeout: 5000 })
        await page.locator('article.ch-msg.is-user').first().locator('button[aria-label="下一版本"]').click()
        await page.locator('article.ch-msg.is-user', { hasText: '分支二提问（仍较长）' }).waitFor({ state: 'visible' })
        await page.waitForTimeout(160)
        const stillLongState = await page.locator('.ch-scroll').evaluate((el) => ({
          scrollTop: el.scrollTop,
          distance: el.scrollHeight - el.scrollTop - el.clientHeight,
        }))
        assert.ok(stillLongState.scrollTop <= 2, `${label} 长对话切到另一长分支不得强制跳底：scrollTop=${stillLongState.scrollTop}`)
        assert.ok(stillLongState.distance >= 200, `${label} 分支二应仍明显超出视口：distance=${stillLongState.distance}`)
        assert.equal(await page.locator(btnSel).isVisible(), true, `${label} 仍可滚动的长分支应继续显示回底按钮`)

        // 2. 长对话向上停留在阅读位置时新流式到达：不得强制跳底
        let releaseRest
        const restGate = new Promise((resolve) => {
          releaseRest = resolve
        })
        let firstChunkSent
        const firstChunkPromise = new Promise((resolve) => {
          firstChunkSent = resolve
        })
        mockA.enqueue(async ({ res, body, cors }) => {
          res.writeHead(200, {
            ...cors,
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
          })
          const sendChunk = (content) => {
            res.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl-long-stay',
                object: 'chat.completion.chunk',
                model: body.model,
                choices: [{ index: 0, delta: { content }, finish_reason: null }],
              })}\n\n`,
            )
          }
          sendChunk('流式首段：先输出一段内容。\n\n')
          firstChunkSent()
          await restGate
          for (let i = 1; i <= 14; i++) {
            sendChunk(`流式后续段落 ${i}：长对话未跟随时阅读位置保持不动。\n\n`)
            await new Promise((r) => setTimeout(r, 12))
          }
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-long-stay',
              object: 'chat.completion.chunk',
              model: body.model,
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            })}\n\n`,
          )
          res.write('data: [DONE]\n\n')
          res.end()
        })

        // 先滚到底部触发分支二末尾回复的受控流式重试，首段到达后再滚回顶部阅读位（scrollTop=120）
        await page.locator('.ch-scroll').evaluate((el) => {
          el.scrollTop = el.scrollHeight
        })
        await page.waitForTimeout(100)
        const ba2TailCard = page.locator('article.ch-msg.is-assistant').last()
        await ba2TailCard.hover()
        await ba2TailCard.locator('button[aria-label="重试"]').click()
        await firstChunkPromise
        await page.waitForTimeout(120)
        await page.locator('.ch-scroll').evaluate((el) => {
          el.scrollTop = 120
        })
        await page.locator(btnSel).waitFor({ state: 'visible', timeout: 5000 })
        const beforeLongStream = await page.locator('.ch-scroll').evaluate((el) => ({
          scrollTop: el.scrollTop,
          distance: el.scrollHeight - el.scrollTop - el.clientHeight,
        }))
        assert.ok(beforeLongStream.distance >= 200, `${label} 长对话流式前应明显距底：distance=${beforeLongStream.distance}`)
        releaseRest()
        await page.locator('button.ch-send.is-stop').waitFor({ state: 'hidden', timeout: 15_000 })
        await page.waitForTimeout(160)
        const afterLongStream = await page.locator('.ch-scroll').evaluate((el) => ({
          scrollTop: el.scrollTop,
          distance: el.scrollHeight - el.scrollTop - el.clientHeight,
        }))
        assert.ok(
          Math.abs(afterLongStream.scrollTop - beforeLongStream.scrollTop) <= 4,
          `${label} 长对话未跟随时流式更新不得强制跳底：before=${beforeLongStream.scrollTop}, after=${afterLongStream.scrollTop}`,
        )
        assert.equal(await page.locator(btnSel).isVisible(), true, `${label} 长对话未跟随时回底按钮应保持可见`)

        // 3. 在顶部切到短分支（2 条消息，不再可滚动，scrollTop 仍为 0 无 scroll 事件）：回底按钮隐藏且后续生成恢复跟随
        await scrollToTop(page)
        await page.locator(btnSel).waitFor({ state: 'visible', timeout: 5000 })
        await page.evaluate(() => {
          const el = document.querySelector('.ch-scroll')
          window.__sprigScrollEvents = 0
          window.__sprigScrollListener = () => {
            window.__sprigScrollEvents += 1
          }
          el?.addEventListener('scroll', window.__sprigScrollListener)
        })
        await page.locator('article.ch-msg.is-user').first().locator('button[aria-label="下一版本"]').click()
        await page.locator('article.ch-msg.is-user', { hasText: '分支三提问（短）' }).waitFor({ state: 'visible' })
        await page.waitForTimeout(160)
        const shortBranchMetrics = await page.evaluate(() => {
          const el = document.querySelector('.ch-scroll')
          if (el && window.__sprigScrollListener) {
            el.removeEventListener('scroll', window.__sprigScrollListener)
          }
          return {
            scrollTop: el?.scrollTop ?? -1,
            overflow: el ? el.scrollHeight - el.clientHeight : -1,
            scrollEvents: window.__sprigScrollEvents ?? -1,
          }
        })
        assert.equal(shortBranchMetrics.scrollTop, 0, `${label} 切到短分支后 scrollTop 应仍为 0`)
        assert.ok(shortBranchMetrics.overflow <= 2, `${label} 短分支应不再可滚动：overflow=${shortBranchMetrics.overflow}`)
        assert.equal(shortBranchMetrics.scrollEvents, 0, `${label} 切到短分支场景应复现无 scroll 事件`)
        assert.equal(await page.locator(btnSel).count(), 0, `${label} 顶部切到短分支后回底按钮不得残留`)

        // 编辑提问触发新一轮流式生成，回复完成后应停在底部
        enqueueLongStream(`${label}-短分支`)
        const shortQuestion = page.locator('article.ch-msg.is-user').first()
        await shortQuestion.hover()
        await shortQuestion.locator('button[aria-label="编辑"]').click()
        await shortQuestion.locator('textarea[aria-label="编辑提问"]').fill('分支三改写提问')
        await shortQuestion.locator('button', { hasText: '保存并发送' }).click()
        await page.locator('button.ch-send.is-stop').waitFor({ state: 'hidden', timeout: 15_000 })
        await page.waitForTimeout(160)
        const afterBranchFollow = await page.locator('.ch-scroll').evaluate((el) => ({
          scrollTop: el.scrollTop,
          overflow: el.scrollHeight - el.clientHeight,
          distance: el.scrollHeight - el.scrollTop - el.clientHeight,
        }))
        assert.ok(afterBranchFollow.overflow > 200, `${label} 短分支后续长流应超出视口：overflow=${afterBranchFollow.overflow}`)
        assert.ok(afterBranchFollow.distance < 16, `${label} 顶部切短分支后后续生成应恢复自动跟随到底部：distance=${afterBranchFollow.distance}`)
        assert.equal(await page.locator(btnSel).count(), 0, `${label} 恢复跟随到底部后回底按钮应保持隐藏`)

        // 4. 切换到 topic-delete：滚到顶部后删除早期消息 du2，留下 du1 + da1 两条短消息且不再可滚动（scrollTop 仍为 0 无 scroll 事件）
        if (isNarrow) {
          await page.locator('button[aria-label="打开话题列表"]').click()
        }
        await page.locator('.ch-topic-main', { hasText: '顶部删早期消息回归' }).click()
        await page.locator('article.ch-msg.is-user', { hasText: '第二条提问（删除后缩短）' }).waitFor({ state: 'visible' })
        await scrollToTop(page)
        await page.locator(btnSel).waitFor({ state: 'visible', timeout: 5000 })

        await page.evaluate(() => {
          const el = document.querySelector('.ch-scroll')
          window.__sprigScrollEvents = 0
          window.__sprigScrollListener = () => {
            window.__sprigScrollEvents += 1
          }
          el?.addEventListener('scroll', window.__sprigScrollListener)
        })
        const secondUserMsg = page.locator('article.ch-msg.is-user', { hasText: '第二条提问（删除后缩短）' })
        await secondUserMsg.hover()
        const delDialog = await askDeleteMessage(page, secondUserMsg)
        await delDialog.getByRole('button', { name: '删除' }).click()
        await secondUserMsg.waitFor({ state: 'hidden', timeout: 5000 })
        await page.waitForTimeout(160)

        const afterDeleteMetrics = await page.evaluate(() => {
          const el = document.querySelector('.ch-scroll')
          if (el && window.__sprigScrollListener) {
            el.removeEventListener('scroll', window.__sprigScrollListener)
          }
          return {
            scrollTop: el?.scrollTop ?? -1,
            overflow: el ? el.scrollHeight - el.clientHeight : -1,
            scrollEvents: window.__sprigScrollEvents ?? -1,
            msgCount: document.querySelectorAll('article.ch-msg').length,
          }
        })
        assert.equal(afterDeleteMetrics.msgCount, 2, `${label} 删除早期消息后应仍保留 2 条消息`)
        assert.equal(afterDeleteMetrics.scrollTop, 0, `${label} 顶部删除后 scrollTop 应仍为 0`)
        assert.ok(afterDeleteMetrics.overflow <= 2, `${label} 删除后话题应不再可滚动：overflow=${afterDeleteMetrics.overflow}`)
        assert.equal(afterDeleteMetrics.scrollEvents, 0, `${label} 顶部删除场景应复现无 scroll 事件`)
        assert.equal(await page.locator(btnSel).count(), 0, `${label} 顶部删除早期消息后回底按钮不得残留`)

        // 编辑留下的第一条提问触发新一轮流式生成，回复完成后应停在底部
        enqueueLongStream(`${label}-删除后`)
        const remainingQuestion = page.locator('article.ch-msg.is-user').first()
        await remainingQuestion.hover()
        await remainingQuestion.locator('button[aria-label="编辑"]').click()
        await remainingQuestion.locator('textarea[aria-label="编辑提问"]').fill('删除早期消息后改写提问')
        await remainingQuestion.locator('button', { hasText: '保存并发送' }).click()
        await page.locator('button.ch-send.is-stop').waitFor({ state: 'hidden', timeout: 15_000 })
        await page.waitForTimeout(160)
        const afterDeleteFollow = await page.locator('.ch-scroll').evaluate((el) => ({
          scrollTop: el.scrollTop,
          overflow: el.scrollHeight - el.clientHeight,
          distance: el.scrollHeight - el.scrollTop - el.clientHeight,
        }))
        assert.ok(afterDeleteFollow.overflow > 200, `${label} 删除后后续长流应超出视口：overflow=${afterDeleteFollow.overflow}`)
        assert.ok(afterDeleteFollow.distance < 16, `${label} 顶部删消息后后续生成应恢复自动跟随到底部：distance=${afterDeleteFollow.distance}`)
        assert.equal(await page.locator(btnSel).count(), 0, `${label} 恢复跟随到底部后回底按钮应保持隐藏`)

        guards.assertClean(getBlockedExternalUrls)
      } finally {
        await context.close()
      }
    }

    await verifyShortenAndFollow({
      viewport: { width: 1440, height: 900 },
      btnSel: '.ch-tobottom',
      label: '桌面端',
      isNarrow: false,
    })
    await verifyShortenAndFollow({
      viewport: { width: 390, height: 844 },
      btnSel: '.ch-tobottom',
      label: '390px 窄屏',
      isNarrow: true,
    })
  })

  it('6. 单独显示：切换版本和显示方式后切换器留在原处，在对话中间重试直接切到新回答，原来的后续留在旧回答的分支', async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1280, height: 760 })
      const at = new Date(2026, 2, 19, 16, 0, 0).getTime()
      const long = (name, count) => Array.from({ length: count }, (_, i) => `${name}第 ${i + 1} 段：雨停以后，巷子里只剩下屋檐滴水的声音。`).join('\n\n')
      const message = (id, parentId, text, i) => ({
        id, parentId, text, updated: at + i * 1000, sentAt: at + i * 1000, topicId: 'topic-1', role: /^q/.test(id) ? 'user' : 'assistant', status: 'done', mode: 'chat', providerId: 'prov-a', model: 'alpha-1',
      })
      const seed = buildCompareSeed(mockA.baseUrl)
      seed.library.topics[0].leafId = 'r2'
      seed.library.messages = [
        message('q1', null, '第一轮提问', 1),
        message('a1', 'q1', long('甲版', 14), 2), message('q2', 'a1', '接着甲版问', 3), message('r2', 'q2', long('甲版的后续', 14), 4),
        message('b1', 'q1', long('乙版', 9), 5), message('q3', 'b1', '接着乙版问', 6), message('r3', 'q3', long('乙版的后续', 14), 7),
      ]
      await seedAndOpen(page, vite.url, seed, { theme: 'light', answers: 'single' })
      const settings = await openSettings(page)
      await settings.getByRole('tab', { name: '模型服务' }).click()
      await settings.getByRole('group', { name: 'API Key' }).locator('input').fill(KEY_A)
      await settings.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
      await settings.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ state: 'visible' })
      await closeSettings(page)

      const switcher = page.locator('.ch-switch').first()
      const reply = page.locator('article.ch-msg.is-assistant').first()
      await switcher.evaluate((el) => el.scrollIntoView({ block: 'center' }))
      const { y } = await switcher.boundingBox()
      const press = async (name) => {
        await switcher.getByRole('button', { name }).click()
        await page.waitForTimeout(80)
        const now = (await switcher.boundingBox()).y
        assert.ok(Math.abs(now - y) <= 1.5, `点「${name}」后切换器应留在原处：${y} -> ${now}`)
      }
      assert.equal(await versionNumber(switcher), '1/2')
      await press('下一版本')
      assert.equal(await versionNumber(switcher), '2/2')
      assert.match(await reply.innerText(), /^乙版第 1 段/)
      assert.equal(await page.locator('article.ch-msg.is-user').nth(1).locator('.ch-user-text').innerText(), '接着乙版问')
      await press('并排')
      assert.equal(await page.locator('.sp-version').count(), 2)
      await press('上一版本')
      await press('单独')
      assert.match(await reply.innerText(), /^甲版第 1 段/)

      // 在对话中间重试：显示并选中新回答，页面停在它的末尾，接着聊就用它
      mockA.enqueueStreamText([long('丙版', 14)], 10)
      await reply.locator('button[aria-label="重试"]').click()
      await waitIdle(page)
      assert.match(await reply.innerText(), /^丙版第 1 段/)
      assert.equal(await versionNumber(switcher), '3/3')
      assert.equal(await page.locator('article.ch-msg').count(), 2)
      assert.ok(await page.locator('.ch-scroll').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight) < 4)
      mockA.enqueueStreamText(['丙版的后续'], 10)
      await sendAndWait(page, '接着丙版问')
      assert.deepEqual(mockA.chatRequests().at(-1).body.messages.filter((m) => m.role !== 'system').map((m) => m.content), ['第一轮提问', long('丙版', 14), '接着丙版问'])

      // 用键盘切换时焦点留在原来的按钮上。到了第一个版本，箭头不可用，焦点换到版本数字
      const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.trim())
      await switcher.getByRole('button', { name: '上一版本' }).focus()
      await page.keyboard.press('Enter')
      assert.equal(await versionNumber(switcher), '2/3')
      assert.equal(await focused(), '上一版本')
      await page.keyboard.press('Enter')
      assert.match(await focused(), /^第 1 个版本/)
      // 原来的后续还在甲版的分支里
      assert.equal(await page.locator('article.ch-msg.is-user').nth(1).locator('.ch-user-text').innerText(), '接着甲版问')
      // 从版本列表里选，关闭后焦点回到版本数字
      await page.keyboard.press('Enter')
      const list = page.getByRole('dialog', { name: /^同级版本列表/ })
      await list.waitFor()
      await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'option')
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('Enter')
      await list.waitFor({ state: 'hidden' })
      assert.equal(await versionNumber(switcher), '2/3')
      assert.match(await focused(), /^第 2 个版本/)
      await switcher.getByRole('button', { name: '并排' }).focus()
      await page.keyboard.press('Enter')
      assert.equal(await focused(), '单独')
      await page.keyboard.press('Enter')
      assert.equal(await focused(), '并排')

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('7. 生成回复时点「回到最新消息」，输出很快也停在底部', async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1440, height: 900 })
      await seedAndOpen(page, vite.url, buildCompareSeed(mockA.baseUrl), { theme: 'light' })
      const settings = await openSettings(page)
      await settings.getByRole('tab', { name: '模型服务' }).click()
      await settings.getByRole('group', { name: 'API Key' }).locator('input').fill(KEY_A)
      await settings.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
      await settings.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
      await closeSettings(page)

      const scroller = page.locator('.ch-scroll')
      const paragraph = '风过长廊，灯影微动，远山被薄雾轻轻拢住。\n\n'
      const gate = Promise.withResolvers()
      mockA.enqueue(async ({ res, body, cors }) => {
        res.writeHead(200, { ...cors, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' })
        const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: 'chatcmpl-fast', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
        send({ content: paragraph.repeat(60) })
        await gate.promise
        for (let i = 0; i < 100; i++) {
          send({ content: paragraph.repeat(2) })
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        send({}, 'stop')
        res.end('data: [DONE]\n\n')
      })
      await page.locator('form.ch-compose textarea').fill('写一段很长的景')
      await page.locator('button.ch-send[aria-label="发送"]').click()
      await page.waitForFunction(() => { const el = document.querySelector('.ch-scroll'); return el.scrollHeight > el.clientHeight * 3 })
      await page.waitForTimeout(200)
      await scroller.evaluate((el) => { el.scrollTop = 0 })
      const button = page.getByRole('button', { name: '回到最新消息' })
      // 平滑滚动要大半秒，新内容在滚到一半时才来
      await button.click()
      await page.waitForTimeout(120)
      gate.resolve()
      await page.locator('button.ch-send.is-stop').waitFor({ state: 'hidden', timeout: 15_000 })
      await page.waitForTimeout(1000)
      const gap = await scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)
      assert.ok(gap < 12, `应停在底部，实际距底 ${gap}`)
      assert.equal(await button.count(), 0)
      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('8. 模型没有写正文时，很长的原话在卡片里滚动，单独显示时全部显示', async () => {
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1440, height: 900 })
      const seed = buildCompareSeed(mockA.baseUrl)
      const said = Array.from({ length: 200 }, (_, i) => `第 ${i + 1} 条：这一段不适合继续写，换一个方向也许更好。`).join('\n\n') + '\n<b>' + 'x'.repeat(400) + '</b>'
      Object.assign(seed.library.messages.find((m) => m.id === 'a4'), {
        mode: 'gemini', error: '模型没有写入正文，直接回复了内容', trace: [{ role: 'assistant', content: said }],
      })
      for (const [answers, width] of [['side', 1440], ['single', 1440], ['side', 390], ['single', 390], ['side', 320]]) {
        const view = `${answers} ${width}px`
        await page.setViewportSize({ width, height: width === 1440 ? 900 : 780 })
        await seedAndOpen(page, vite.url, seed, { theme: 'light', answers })
        if (answers === 'single') {
          const foot = page.locator('.ch-switch', { has: page.locator('button[aria-label="下一版本"]') }).nth(1)
          while (await versionNumber(foot) !== '4/6') await foot.locator('button[aria-label="下一版本"]').click()
        }
        const reply = page.locator('article.ch-msg.is-assistant', { has: page.locator('.ch-msg-err') }).first()
        const error = reply.locator('.ch-msg-err')
        await error.scrollIntoViewIfNeeded()
        assert.equal(await error.textContent(), '模型没有写入正文，模型回复如下')
        assert.equal(await reply.locator('.ch-said').textContent(), said)
        const size = await reply.evaluate((el) => {
          const bottom = (target) => target.getBoundingClientRect().bottom
          const [err, quote] = ['.ch-msg-err', '.ch-said'].map((name) => el.querySelector(name))
          return {
            below: bottom(el.querySelector('.ch-tools')) - bottom(el.closest('.sp-version') ?? el),
            hidden: quote.scrollHeight - quote.clientHeight,
            height: quote.clientHeight,
            errHidden: err.scrollHeight - err.clientHeight,
            wide: Math.max(quote.scrollWidth - quote.clientWidth, el.scrollWidth - el.clientWidth),
            sameColor: getComputedStyle(quote).color === getComputedStyle(err).color,
          }
        })
        assert.ok(size.below <= 0, `${view}：按钮应在回答里面，实际超出 ${size.below}`)
        assert.equal(size.hidden > 0, answers === 'side', `${view}：只有卡片里的原话需要滚动`)
        assert.ok(size.height > 150, `${view}：原话区域过矮，实际 ${size.height}`)
        assert.equal(size.errHidden, 0, `${view}：错误说明应完整显示`)
        assert.ok(size.wide <= 0, `${view}：原话横向超出 ${size.wide}`)
        assert.equal(size.sameColor, false, '原话不用警告色')
        await maybeShot(page, `long-refusal-${answers}-${width}`)
      }
      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })
})
