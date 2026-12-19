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
          title: '对比区顶部切换器验收',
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

async function verifyCompareToolbarInView(page, ui, shotPrefix) {
  const userSel = ui === 'opus' ? 'article.op-msg.is-user' : 'article.sn-msg-user'
  const assistantSel = ui === 'opus' ? 'article.op-msg.is-assistant' : 'article.sn-msg-assistant'
  const toolbarSel = ui === 'opus' ? '.op-tools' : '.sn-msg-toolbar'
  const inlinePagerSel = ui === 'opus' ? '.op-ver' : '.sn-branch-pager'
  const scrollerSel = ui === 'opus' ? '.op-scroll' : '.sn-stream'

  const firstWrap = page.locator('.sp-compare-wrap').first()
  const firstRail = firstWrap.locator('.sp-compare')
  const firstCards = firstRail.locator('.sp-version')

  // 滚到顶部查看第一组 6 版本对比
  await page.locator(userSel).first().scrollIntoViewIfNeeded()
  await page.waitForTimeout(160)

  // 1. 切换器在卡片外最右端，无卡片内切换器，无重复横向箭头，用户提问切换器保留在末尾，单回复无切换器
  const structure = await page.evaluate(
    ({ userSel, assistantSel, toolbarSel, inlinePagerSel }) => {
      const wrap = document.querySelector('.sp-compare-wrap')
      const head = wrap?.querySelector('.sp-compare-head')
      const ctx = head?.querySelector('.sp-compare-context')
      const headRect = head?.getBoundingClientRect()
      const ctxRect = ctx?.getBoundingClientRect()
      const cards = Array.from(wrap?.querySelectorAll('.sp-compare .sp-version') ?? [])
      const cardInlinePagers = cards.reduce((n, c) => n + c.querySelectorAll(inlinePagerSel).length, 0)
      const dupNavCount = wrap?.querySelectorAll('.sp-compare-nav, .sp-compare-arrow').length ?? 0

      // 第一个用户提问有 2 个同级版本：原切换器仍在操作栏末尾（更多操作之后）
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
        hasCtx: Boolean(ctx),
        ctxLabel: ctx?.querySelector('.sp-compare-context-label')?.textContent?.trim() ?? '',
        ctxNum: ctx?.querySelector('.sp-compare-pager-num')?.textContent?.trim() ?? '',
        atRightEnd: Boolean(headRect && ctxRect && Math.abs(ctxRect.right - headRect.right) <= 4),
        cardCount: cards.length,
        cardInlinePagers,
        dupNavCount,
        userPagerAtEnd,
        singleCount: singleAssistants.length,
        singleHasPager,
      }
    },
    { userSel, assistantSel, toolbarSel, inlinePagerSel },
  )

  assert.equal(structure.hasCtx, true, `${ui} 对比区顶部应有上下文切换器`)
  assert.equal(structure.ctxLabel, '上下文', `${ui} 上下文切换器应标为「上下文」`)
  assert.equal(structure.ctxNum, '1/6', `${ui} 初始上下文应为 1/6`)
  assert.equal(structure.atRightEnd, true, `${ui} 上下文切换器应位于顶部最右端`)
  assert.equal(structure.cardCount, 6)
  assert.equal(structure.cardInlinePagers, 0, `${ui} 并排回答卡片内部不得保留版本切换器`)
  assert.equal(structure.dupNavCount, 0, `${ui} 顶部不应存在重复的横向滚动箭头`)
  assert.equal(structure.userPagerAtEnd, true, `${ui} 用户提问的原切换器应仍在操作栏末尾`)
  assert.equal(structure.singleCount, 1)
  assert.equal(structure.singleHasPager, false, `${ui} 单个助手回复不得显示切换器`)

  // 2. #1..#6 是纯浏览定位：点 #5 横滑定位但不改变上下文，且横滑后顶部上下文切换器始终可见
  await firstWrap.locator('.sp-compare-pill').nth(4).click()
  await page.waitForTimeout(350)
  const afterPillLocate = await firstWrap.evaluate((wrap) => {
    const rail = wrap.querySelector('.sp-compare')
    const ctx = wrap.querySelector('.sp-compare-context')
    const ctxRect = ctx?.getBoundingClientRect()
    const card5 = wrap.querySelectorAll('.sp-compare .sp-version')[4]
    const railRect = rail?.getBoundingClientRect()
    const card5Rect = card5?.getBoundingClientRect()
    return {
      scrollLeft: rail?.scrollLeft ?? 0,
      ctxNum: ctx?.querySelector('.sp-compare-pager-num')?.textContent?.trim() ?? '',
      activePill: wrap.querySelector('.sp-compare-pill[aria-current="true"]')?.textContent?.trim() ?? '',
      card1Ctx: wrap.querySelectorAll('.sp-compare .sp-version')[0]?.classList.contains('is-context') ?? false,
      card5InView: Boolean(railRect && card5Rect && card5Rect.left >= railRect.left - 4 && card5Rect.right <= railRect.right + 4),
      ctxVisible: Boolean(ctxRect && ctxRect.width > 60 && ctxRect.left >= 0 && ctxRect.right <= window.innerWidth + 1),
    }
  })
  assert.ok(afterPillLocate.scrollLeft > 40, `${ui} 点击 #5 应横向滚动对比区：${afterPillLocate.scrollLeft}`)
  assert.equal(afterPillLocate.card5InView, true, `${ui} 点击 #5 后卡片 #5 应进入可视区`)
  assert.equal(afterPillLocate.ctxNum, '1/6', `${ui} 点击 #5 纯浏览定位不得改变上下文`)
  assert.equal(afterPillLocate.activePill, '#1', `${ui} 点击 #5 后当前上下文编号仍为 #1`)
  assert.equal(afterPillLocate.card1Ctx, true, `${ui} 点击 #5 后卡片 #1 仍为当前上下文`)
  assert.equal(afterPillLocate.ctxVisible, true, `${ui} 卡片横滑后顶部上下文切换器必须始终可见`)
  assert.equal(await page.locator(userSel).count(), 3, `${ui} 纯浏览定位不得影响下方后续对话`)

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
  assert.equal((await firstWrap.locator('.sp-compare-pager-num').innerText()).trim(), '1/6')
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

  // 3. 顶部上下文切换器左右箭头切换上下文、数字打开版本列表且锚点正确、失败版本可查看
  await firstWrap.locator('button[aria-label="下一上下文版本"]').click()
  assert.equal((await firstWrap.locator('.sp-compare-pager-num').innerText()).trim(), '2/6')
  assert.equal((await firstWrap.locator('.sp-compare-pill[aria-current="true"]').innerText()).trim(), '#2')
  assert.ok(await firstCards.nth(1).evaluate((el) => el.classList.contains('is-context')))
  assert.equal(await page.locator(userSel).count(), 1, `${ui} 切到无后续的版本 2 后旧分支后续对话应隐藏`)

  // 点击 2/6 打开版本选择列表，验证锚点贴近右侧触发按钮且未超出视口，选失败版本 #4
  const pagerNumBtn = firstWrap.locator('.sp-compare-pager-num')
  await pagerNumBtn.click()
  const verDialog = page.getByRole('dialog', { name: /同级版本列表/ })
  await verDialog.waitFor({ state: 'visible' })
  const anchorCheck = await page.evaluate(() => {
    const trigger = document.querySelector('.sp-compare-wrap .sp-compare-pager-num')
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
          Math.abs(pr.right - tr.right) <= 40,
      ),
      tr,
      pr,
    }
  })
  assert.equal(anchorCheck.ok, true, `${ui} 版本列表弹窗应正确锚定在顶部上下文数字旁：${JSON.stringify(anchorCheck)}`)
  assert.equal(await verDialog.getByRole('option', { name: /版本 2 \/ 6/ }).getAttribute('aria-selected'), 'true')

  // 选择失败版本 4：可查看报错内容且状态显示 4/6
  await verDialog.getByRole('option', { name: /版本 4 \/ 6/ }).click()
  await verDialog.waitFor({ state: 'hidden' })
  assert.equal((await firstWrap.locator('.sp-compare-pager-num').innerText()).trim(), '4/6')
  assert.ok((await firstCards.nth(3).innerText()).includes('HTTP 502'), `${ui} 失败版本应可正常查看`)

  // 切回版本 1（验证卡片内「设为上下文」仍有效并恢复后续对话）
  await firstWrap.locator('.sp-compare-pill').nth(0).click()
  await page.waitForTimeout(300)
  await firstCards.nth(0).locator('button.sp-set-context', { hasText: '设为上下文' }).click()
  assert.equal((await firstWrap.locator('.sp-compare-pager-num').innerText()).trim(), '1/6')
  assert.equal(await page.locator(userSel).count(), 3)

  // 4. 窄屏 390×844：顶部不溢出/不重叠、6 个编号可独立滚动、超长模型名不溢出不孤立图标、回到底部浮层不遮挡输入栏或正文中间按钮
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(200)
  // 先滑到底部再回到顶部，触发回到底部按钮
  await page.locator(scrollerSel).evaluate((el) => {
    el.scrollTop = 0
  })
  await page.waitForTimeout(220)

  // 切换上下文到版本 6 验证多版本编号栏自动把 #6 滚入可视范围，再切回版本 1
  await firstWrap.locator('.sp-compare-pager-num').click()
  const narrowVerDialog = page.getByRole('dialog', { name: /同级版本列表/ })
  await narrowVerDialog.waitFor({ state: 'visible' })
  await narrowVerDialog.getByRole('option', { name: /版本 6 \/ 6/ }).click()
  await narrowVerDialog.waitFor({ state: 'hidden' })
  await page.waitForTimeout(180)
  const pill6Visible = await firstWrap.evaluate((wrap) => {
    const pills = wrap.querySelector('.sp-compare-pills')
    const p6 = wrap.querySelectorAll('.sp-compare-pill')[5]
    if (!pills || !p6) return false
    const pr = pills.getBoundingClientRect()
    const r6 = p6.getBoundingClientRect()
    return r6.left >= pr.left - 2 && r6.right <= pr.right + 2
  })
  assert.equal(pill6Visible, true, `${ui} 390px 窄屏切换到 #6 时编号栏应自动滚动露出 #6`)

  // 切回版本 1 并定位到卡片 #2 检查超长模型名与操作栏
  await firstWrap.locator('.sp-compare-pager-num').click()
  await narrowVerDialog.waitFor({ state: 'visible' })
  await narrowVerDialog.getByRole('option', { name: /版本 1 \/ 6/ }).click()
  await narrowVerDialog.waitFor({ state: 'hidden' })
  await page.waitForTimeout(200)
  await page.locator(scrollerSel).evaluate((el) => {
    el.scrollTop = 0
  })
  await page.waitForTimeout(220)

  const narrowMetrics = await page.evaluate(
    ({ viewUi, toolbarSel }) => {
      const pageOverflow = document.documentElement.scrollWidth - window.innerWidth
      const wrap = document.querySelector('.sp-compare-wrap')
      const head = wrap?.querySelector('.sp-compare-head')
      const pills = head?.querySelector('.sp-compare-pills')
      const ctx = head?.querySelector('.sp-compare-context')
      const headRect = head?.getBoundingClientRect()
      const pillsRect = pills?.getBoundingClientRect()
      const ctxRect = ctx?.getBoundingClientRect()

      // 卡片 #2 有超长模型名
      const card2 = wrap?.querySelectorAll('.sp-compare .sp-version')[1]
      const card2Rect = card2?.getBoundingClientRect()
      const idEl = card2?.querySelector(viewUi === 'opus' ? '.op-meta-id' : '.sn-assistant-id')
      const iconEl = card2?.querySelector(viewUi === 'opus' ? '.op-meta-id .op-sprig' : '.sn-assistant-glyph')
      const modelEl = card2?.querySelector(viewUi === 'opus' ? '.op-meta-model' : '.sn-assistant-model')
      const cacheEl = card2?.querySelector('.sp-message-cache')
      const idRect = idEl?.getBoundingClientRect()
      const iconRect = iconEl?.getBoundingClientRect()
      const modelRect = modelEl?.getBoundingClientRect()
      const cacheRect = cacheEl?.getBoundingClientRect()

      // 卡片 #1 操作栏单行无换行
      const card1 = wrap?.querySelectorAll('.sp-compare .sp-version')[0]
      const toolbar1 = card1?.querySelector(toolbarSel)
      const btns1 = toolbar1 ? Array.from(toolbar1.querySelectorAll(':scope > button')) : []
      const singleRowToolbar =
        btns1.length > 0 &&
        btns1.every((b) => Math.abs(b.getBoundingClientRect().top - btns1[0].getBoundingClientRect().top) < 8)

      // 回到底部按钮位置：不得遮挡正文滚动区（Opus 在顶栏，Neon 在输入栏底行空位），且在视口内
      const toBottomBtn = document.querySelector(viewUi === 'opus' ? '.op-bar-tobottom' : '.sn-scroll-bottom-inline')
      const floatingToBottom = document.querySelector(viewUi === 'opus' ? '.op-tobottom' : '.sn-scroll-bottom')
      const scrollerEl = document.querySelector(viewUi === 'opus' ? '.op-scroll' : '.sn-stream')
      const hostEl = document.querySelector(viewUi === 'opus' ? 'header.op-bar' : '.sn-composer-foot')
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
        headerFits: Boolean(
          headRect &&
            pillsRect &&
            ctxRect &&
            ctxRect.right <= window.innerWidth + 1 &&
            pillsRect.right <= ctxRect.left + 1,
        ),
        card2LongModelFits: Boolean(
          card2Rect &&
            idRect &&
            iconRect &&
            modelRect &&
            cacheRect &&
            idRect.right <= card2Rect.right + 1 &&
            modelRect.right <= card2Rect.right + 1 &&
            cacheRect.right <= card2Rect.right + 1 &&
            Math.abs(iconRect.top - modelRect.top) < 12,
        ),
        singleRowToolbar,
        toBottomVisible: Boolean(tbRect && tbRect.width > 0 && tbRect.height > 0),
        noFloatingOnNarrow: !floatingToBottom,
        noOverlapWithStream,
        insideHost,
        streamHeightBefore: scrollerRect?.height ?? 0,
      }
    },
    { viewUi: ui, toolbarSel },
  )

  assert.ok(narrowMetrics.pageOverflow <= 1, `${ui} 390px 窄屏不得横向溢出：${narrowMetrics.pageOverflow}`)
  assert.equal(narrowMetrics.headerFits, true, `${ui} 390px 窄屏顶部编号区与上下文切换器不得重叠或挤出屏幕`)
  assert.equal(narrowMetrics.card2LongModelFits, true, `${ui} 390px 窄屏超长模型名不得溢出或导致图标单独换行`)
  assert.equal(narrowMetrics.singleRowToolbar, true, `${ui} 390px 窄屏卡片操作栏应单行排布`)
  assert.equal(narrowMetrics.toBottomVisible, true, `${ui} 390px 窄屏滚离底部时应显示回到底部按钮`)
  assert.equal(narrowMetrics.noFloatingOnNarrow, true, `${ui} 390px 窄屏不得渲染悬浮在正文上的回到底部浮层`)
  assert.equal(narrowMetrics.noOverlapWithStream, true, `${ui} 390px 窄屏回到底部按钮不得遮挡正文区域`)
  assert.equal(narrowMetrics.insideHost, true, `${ui} 390px 窄屏回到底部按钮应位于预留栏位内`)

  // 悬停拍下 390px 窄屏预览图（展示顶部上下文切换器、单行卡片操作栏与不遮挡正文的回到底部按钮）
  await page.locator(userSel).first().hover()
  await page.waitForTimeout(200)
  await maybeShot(page, `${shotPrefix}-compare-narrow-390`)

  // 点击窄屏回到底部按钮：确认滚回底部、按钮隐藏且正文容器高度不跳动
  const narrowToBottomSel = ui === 'opus' ? '.op-bar-tobottom' : '.sn-scroll-bottom-inline'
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
  assert.ok(afterScrollBottom.distance < 12, `${ui} 点击窄屏回到底部应滚动到底部，剩余距离：${afterScrollBottom.distance}`)
  assert.ok(
    Math.abs(afterScrollBottom.height - narrowMetrics.streamHeightBefore) <= 1,
    `${ui} 回到底部按钮显隐不得造成正文区域高度跳动：before=${narrowMetrics.streamHeightBefore}, after=${afterScrollBottom.height}`,
  )
}

describe('Sprig 双界面对比区顶部上下文切换器与窄屏细节 E2E', { concurrency: 1 }, () => {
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

  it('1. Opus（浅色）：顶部上下文切换器、定位不混淆、横滑键盘浏览、失败版本可查看与 390px 窄屏验收', async () => {
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1440, height: 900 })
      await seedAndOpen(page, vite.url, buildCompareSeed(mockA.baseUrl), { ui: 'opus', theme: 'light' })
      await verifyCompareToolbarInView(page, 'opus', 'opus')
      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('2. Neon（深色）：顶部上下文切换器、定位不混淆、横滑键盘浏览、失败版本可查看与 390px 窄屏验收', async () => {
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1440, height: 900 })
      await seedAndOpen(page, vite.url, buildCompareSeed(mockA.baseUrl), { ui: 'neon', theme: 'dark' })
      await verifyCompareToolbarInView(page, 'neon', 'neon')
      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('3. 双界面：流式等待中禁用顶部上下文切换，定位编号可用，生成中卡片不渲染空操作栏，停止后恢复可切换', async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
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
      await page.locator('form.op-compose textarea[aria-label="消息"]').fill('验证生成中禁用切换')
      await page.locator('button.op-send[aria-label="发送"]').click()
      await page.locator('button.op-send.is-stop').waitFor({ state: 'hidden', timeout: 15_000 })

      // 触发重试并保持挂起流，检查 Opus 等待态
      const hungOpus = mockA.enqueueHungStream('正在流式输出的第二版片段…')
      await page.locator('article.op-msg.is-assistant').first().locator('button[aria-label="重试"]').click()
      await page.locator('.sp-compare .sp-version.is-pending').waitFor({ state: 'visible', timeout: 10_000 })

      const opusWrap = page.locator('.sp-compare-wrap').first()
      assert.equal(await opusWrap.locator('button[aria-label="上一上下文版本"]').isDisabled(), true)
      assert.equal(await opusWrap.locator('button[aria-label="下一上下文版本"]').isDisabled(), true)
      assert.equal(await opusWrap.locator('.sp-compare-pill').nth(1).isDisabled(), false, '生成中编号定位按钮应仍可点击')
      assert.equal(
        await opusWrap.locator('.sp-version.is-pending .op-tools').count(),
        0,
        'Opus 生成中对比卡片不应渲染空操作栏',
      )

      // 打开版本列表时，非当前项应禁用
      await opusWrap.locator('.sp-compare-pager-num').click()
      const opusVerDialog = page.getByRole('dialog', { name: /同级版本列表/ })
      await opusVerDialog.waitFor({ state: 'visible' })
      assert.equal(await opusVerDialog.getByRole('option', { name: /版本 2/ }).isDisabled(), true)
      await page.keyboard.press('Escape')
      await opusVerDialog.waitFor({ state: 'hidden' })

      // 停止生成后恢复可切换
      await page.locator('button.op-send.is-stop').click()
      await hungOpus.abortedPromise
      await page.locator('.sp-compare .sp-version.is-pending').waitFor({ state: 'hidden', timeout: 10_000 })
      assert.equal(await opusWrap.locator('button[aria-label="下一上下文版本"]').isDisabled(), false)
      await opusWrap.locator('button[aria-label="下一上下文版本"]').click()
      assert.equal((await opusWrap.locator('.sp-compare-pager-num').innerText()).trim(), '2/2')

      // 切到 Neon 同样验证等待态禁用切换与无空操作栏
      await page.locator('button[aria-label="设置"]').click()
      const settingsDialog = page.getByRole('dialog', { name: '设置' })
      await settingsDialog.waitFor({ state: 'visible' })
      await settingsDialog.getByRole('tab', { name: '外观' }).click()
      await settingsDialog.locator('.sp-card.is-neon').click()
      await settingsDialog.locator('button[aria-label="关闭设置"]').click()
      await settingsDialog.waitFor({ state: 'hidden' })
      await page.locator('.sprig-neon').waitFor({ state: 'visible' })

      const hungNeon = mockA.enqueueHungStream('霓光生成中第三版片段…')
      await page.locator('.sp-compare .sp-version').first().locator('button[aria-label="重试生成"]').click()
      await page.locator('.sp-compare .sp-version.is-pending').waitFor({ state: 'visible', timeout: 10_000 })

      const neonWrap = page.locator('.sp-compare-wrap').first()
      assert.equal(await neonWrap.locator('button[aria-label="上一上下文版本"]').isDisabled(), true)
      assert.equal(await neonWrap.locator('button[aria-label="下一上下文版本"]').isDisabled(), true)
      assert.equal(
        await neonWrap.locator('.sp-version.is-pending .sn-msg-toolbar').count(),
        0,
        'Neon 生成中对比卡片不应渲染空操作栏',
      )

      await page.locator('button.sn-stop-btn').click()
      await hungNeon.abortedPromise
      await page.locator('.sp-compare .sp-version.is-pending').waitFor({ state: 'hidden', timeout: 10_000 })
      assert.equal(await neonWrap.locator('button[aria-label="上一上下文版本"]').isDisabled(), false)
      await neonWrap.locator('button[aria-label="上一上下文版本"]').click()
      assert.equal((await neonWrap.locator('.sp-compare-pager-num').innerText()).trim(), '2/3')

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })
})
