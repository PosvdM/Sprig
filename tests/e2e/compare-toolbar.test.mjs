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

  // 1. Opus（浅色）：顶部上下文切换器、定位不混淆、横滑键盘浏览、失败版本可查看、按钮计算样式与 390px 窄屏验收
  it('1. Opus（浅色）：顶部上下文切换器、定位不混淆、横滑键盘浏览、失败版本可查看、按钮计算样式与 390px 窄屏验收', async () => {
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1440, height: 900 })
      await seedAndOpen(page, vite.url, buildCompareSeed(mockA.baseUrl), { ui: 'opus', theme: 'light' })

      // 核实 Opus 基础按钮降权后，messages.css 中的字号、当前上下文不透明度和删除弹窗按钮样式均生效
      await page.locator('.sp-compare-wrap').first().scrollIntoViewIfNeeded()
      const opusStyles = await page.evaluate(() => {
        const wrap = document.querySelector('.sp-compare-wrap')
        const pill = wrap?.querySelector('.sp-compare-pill')
        const activeCtx = wrap?.querySelector('.sp-version.is-context button.sp-set-context')
        const inactiveCtx = wrap?.querySelector('.sp-version:not(.is-context) button.sp-set-context')
        const pagerNum = wrap?.querySelector('.sp-compare-pager-num')
        const disabledPrev = wrap?.querySelector('button[aria-label="上一上下文版本"]:disabled')
        return {
          pillFontSize: pill ? getComputedStyle(pill).fontSize : '',
          activeCtxOpacity: activeCtx ? getComputedStyle(activeCtx).opacity : '',
          activeCtxFontSize: activeCtx ? getComputedStyle(activeCtx).fontSize : '',
          activeCtxFontWeight: activeCtx ? getComputedStyle(activeCtx).fontWeight : '',
          inactiveCtxFontSize: inactiveCtx ? getComputedStyle(inactiveCtx).fontSize : '',
          inactiveCtxFontWeight: inactiveCtx ? getComputedStyle(inactiveCtx).fontWeight : '',
          pagerNumFontSize: pagerNum ? getComputedStyle(pagerNum).fontSize : '',
          pagerNumFontWeight: pagerNum ? getComputedStyle(pagerNum).fontWeight : '',
          disabledPrevOpacity: disabledPrev ? getComputedStyle(disabledPrev).opacity : '',
        }
      })
      assert.equal(opusStyles.pillFontSize, '11.5px', `Opus 编号按钮字号应为 11.5px，实际：${opusStyles.pillFontSize}`)
      assert.equal(opusStyles.activeCtxOpacity, '1', `Opus 当前上下文按钮（disabled）opacity 应为 1，实际：${opusStyles.activeCtxOpacity}`)
      assert.equal(opusStyles.activeCtxFontSize, '12px', `Opus 当前上下文按钮字号应为 12px，实际：${opusStyles.activeCtxFontSize}`)
      assert.equal(opusStyles.activeCtxFontWeight, '600', `Opus 当前上下文按钮字重应为 600，实际：${opusStyles.activeCtxFontWeight}`)
      assert.equal(opusStyles.inactiveCtxFontSize, '12px', `Opus 设为上下文按钮字号应为 12px，实际：${opusStyles.inactiveCtxFontSize}`)
      assert.equal(opusStyles.inactiveCtxFontWeight, '500', `Opus 设为上下文按钮字重应为 500，实际：${opusStyles.inactiveCtxFontWeight}`)
      assert.equal(opusStyles.pagerNumFontSize, '12px', `Opus 顶部上下文计数按钮字号应为 12px，实际：${opusStyles.pagerNumFontSize}`)
      assert.equal(opusStyles.pagerNumFontWeight, '600', `Opus 顶部上下文计数按钮字重应为 600，实际：${opusStyles.pagerNumFontWeight}`)
      assert.equal(opusStyles.disabledPrevOpacity, '0.36', `Opus 顶部禁用箭头 opacity 应为 0.36，实际：${opusStyles.disabledPrevOpacity}`)

      // 打开删除确认弹窗核实按钮字号、字重和主确认按钮文字色未被 .opus button 重置
      await page.locator('.sp-compare-wrap').first().locator('.sp-version.is-context button[aria-label="删除消息"]').click()
      const delDialog = page.locator('dialog.sp-delete-dialog[open]')
      await delDialog.waitFor({ state: 'visible' })
      const dialogBtnStyles = await delDialog.evaluate((dlg) => {
        const cancelBtn = dlg.querySelector('button.sp-delete-cancel')
        const confirmBtn = dlg.querySelector('button.sp-delete-confirm')
        return {
          dialogBg: getComputedStyle(dlg).backgroundColor,
          dialogColor: getComputedStyle(dlg).color,
          cancelFontSize: cancelBtn ? getComputedStyle(cancelBtn).fontSize : '',
          cancelFontWeight: cancelBtn ? getComputedStyle(cancelBtn).fontWeight : '',
          confirmFontSize: confirmBtn ? getComputedStyle(confirmBtn).fontSize : '',
          confirmFontWeight: confirmBtn ? getComputedStyle(confirmBtn).fontWeight : '',
          confirmColor: confirmBtn ? getComputedStyle(confirmBtn).color : '',
          confirmBg: confirmBtn ? getComputedStyle(confirmBtn).backgroundColor : '',
        }
      })
      assert.equal(dialogBtnStyles.cancelFontSize, '13.5px', `Opus 删除弹窗取消按钮字号应为 13.5px，实际：${dialogBtnStyles.cancelFontSize}`)
      assert.equal(dialogBtnStyles.cancelFontWeight, '500', `Opus 删除弹窗取消按钮字重应为 500，实际：${dialogBtnStyles.cancelFontWeight}`)
      assert.equal(dialogBtnStyles.confirmFontSize, '13.5px', `Opus 删除弹窗删除按钮字号应为 13.5px，实际：${dialogBtnStyles.confirmFontSize}`)
      assert.equal(dialogBtnStyles.confirmFontWeight, '500', `Opus 删除弹窗删除按钮字重应为 500，实际：${dialogBtnStyles.confirmFontWeight}`)
      assert.equal(
        dialogBtnStyles.confirmColor,
        dialogBtnStyles.dialogBg,
        `Opus 删除弹窗删除按钮文字应为反白表面色而非继承正文色：color=${dialogBtnStyles.confirmColor}, dialogBg=${dialogBtnStyles.dialogBg}`,
      )
      assert.notEqual(dialogBtnStyles.confirmColor, dialogBtnStyles.dialogColor)
      assert.notEqual(dialogBtnStyles.confirmBg, 'rgba(0, 0, 0, 0)')
      await delDialog.getByRole('button', { name: '取消' }).click()
      await delDialog.waitFor({ state: 'hidden' })

      await verifyCompareToolbarInView(page, 'opus', 'opus')

      // 长话题顶部切到新空话题时，Opus 窄屏与桌面端回底按钮均不应残留
      await page.locator('.op-scroll').evaluate((el) => {
        el.scrollTop = 0
      })
      await page.locator('.op-bar-tobottom').waitFor({ state: 'visible', timeout: 5000 })
      await page.locator('button[aria-label="打开话题列表"]').click()
      await page.locator('button.op-new').click()
      await page.locator('.op-blank').waitFor({ state: 'visible', timeout: 5000 })
      assert.equal(await page.locator('.op-bar-tobottom').count(), 0, 'Opus 窄屏从长话题顶部切空话题后顶栏回底按钮不得残留')

      // 桌面端同样复现检查：切回长话题滚到顶部，再切回空话题
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.locator('.op-topic-main', { hasText: '对比区顶部切换器验收' }).click()
      await page.locator('.sp-compare-wrap').first().waitFor({ state: 'visible', timeout: 5000 })
      await page.locator('.op-scroll').evaluate((el) => {
        el.scrollTop = 0
      })
      await page.locator('.op-tobottom').waitFor({ state: 'visible', timeout: 5000 })
      await page.locator('.op-topic-main', { hasText: '新话题' }).click()
      await page.locator('.op-blank').waitFor({ state: 'visible', timeout: 5000 })
      assert.equal(await page.locator('.op-tobottom').count(), 0, 'Opus 桌面端从长话题顶部切空话题后回底按钮不得残留')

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

      // Neon 从长话题顶部切空话题时，窄屏和桌面端回底按钮均不得残留
      await page.locator('.sn-stream').evaluate((el) => {
        el.scrollTop = 0
      })
      await page.locator('.sn-scroll-bottom-inline').waitFor({ state: 'visible', timeout: 5000 })
      await page.locator('button[aria-label="切换话题栏"]').click()
      await page.locator('button.sn-new-topic-btn').click()
      await page.locator('.sn-empty-stage').waitFor({ state: 'visible', timeout: 5000 })
      assert.equal(await page.locator('.sn-scroll-bottom-inline').count(), 0, 'Neon 窄屏从长话题顶部切空话题后回底按钮不得残留')

      await page.setViewportSize({ width: 1440, height: 900 })
      await page.locator('.sn-topic-select', { hasText: '对比区顶部切换器验收' }).click()
      await page.locator('.sp-compare-wrap').first().waitFor({ state: 'visible', timeout: 5000 })
      await page.locator('.sn-stream').evaluate((el) => {
        el.scrollTop = 0
      })
      await page.locator('.sn-scroll-bottom').waitFor({ state: 'visible', timeout: 5000 })
      await page.locator('.sn-topic-select', { hasText: '新话题' }).click()
      await page.locator('.sn-empty-stage').waitFor({ state: 'visible', timeout: 5000 })
      assert.equal(await page.locator('.sn-scroll-bottom').count(), 0, 'Neon 桌面端从长话题顶部切空话题后回底按钮不得残留')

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

  it('4. Neon 桌面与 390px 窄屏：向上滚动约 150px 停止跟随时即显示回底按钮、不遮正文、点击回底后恢复自动跟随', async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1440, height: 900 })
      await seedAndOpen(page, vite.url, buildCompareSeed(mockA.baseUrl), { ui: 'neon', theme: 'light' })

      // 给已有的 prov-a 填上内存 API Key，以便发送真实模拟流式回复验证自动跟随
      await page.locator('button[aria-label="打开设置"]').click()
      const settingsDialog = page.getByRole('dialog', { name: '设置' })
      await settingsDialog.waitFor({ state: 'visible' })
      await settingsDialog.getByRole('tab', { name: '模型服务' }).click()
      await settingsDialog.getByRole('group', { name: 'API Key' }).locator('input').fill(KEY_A)
      await settingsDialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
      await settingsDialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ state: 'visible' })
      await settingsDialog.locator('button[aria-label="关闭设置"]').click()
      await settingsDialog.waitFor({ state: 'hidden' })

      const verifyNeon150 = async ({ viewport, btnSel, label, assertNoOverlap }) => {
        await page.setViewportSize(viewport)
        await page.waitForTimeout(160)

        // 先滚到底部确认无回底按钮
        await page.locator('.sn-stream').evaluate((el) => {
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

        await page.locator('textarea.sn-composer-input[aria-label="输入消息"]').fill(`测试${label} 150px 回底与恢复跟随`)
        await page.locator('button.sn-send-btn[aria-label="发送消息"]').click()
        await firstSentPromise
        await page.waitForTimeout(120)

        // 流式进行中向上滚动约 150px（处于 96~240px 区间）
        const scrolled = await page.locator('.sn-stream').evaluate((el) => {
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
            const inlineBtn = document.querySelector('.sn-scroll-bottom-inline')
            const floatingBtn = document.querySelector('.sn-scroll-bottom')
            const scroller = document.querySelector('.sn-stream')
            const foot = document.querySelector('.sn-composer-foot')
            const br = inlineBtn?.getBoundingClientRect()
            const sr = scroller?.getBoundingClientRect()
            const fr = foot?.getBoundingClientRect()
            return {
              noFloating: !floatingBtn,
              noOverlap: Boolean(br && sr && br.top >= sr.bottom - 1),
              insideFoot: Boolean(br && fr && br.left >= fr.left - 1 && br.right <= fr.right + 1 && br.top >= fr.top - 1 && br.bottom <= fr.bottom + 1),
            }
          })
          assert.equal(layoutCheck.noFloating, true, `${label} 窄屏不得渲染悬浮回底按钮`)
          assert.equal(layoutCheck.noOverlap, true, `${label} 窄屏回底按钮不得遮挡正文区`)
          assert.equal(layoutCheck.insideFoot, true, `${label} 窄屏回底按钮应位于输入栏底行内`)
        }

        // 放行中间流式段落：确认此时已停止跟随（scrollTop 未被拉到底部，距底距离变大）
        releaseMid()
        await midSentPromise
        await page.waitForTimeout(160)
        const midState = await page.locator('.sn-stream').evaluate((el) => ({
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
            const el = document.querySelector('.sn-stream')
            return Boolean(el && el.scrollHeight - el.scrollTop - el.clientHeight < 12)
          },
          undefined,
          { timeout: 5000 },
        )
        await btn.waitFor({ state: 'hidden', timeout: 5000 })

        // 放行末尾流式段落：确认点击回底后已恢复自动跟随到底部
        releaseEnd()
        await page.locator('button.sn-stop-btn').waitFor({ state: 'hidden', timeout: 15_000 })
        await page.waitForTimeout(160)

        const afterFollow = await page.locator('.sn-stream').evaluate((el) => ({
          distance: el.scrollHeight - el.scrollTop - el.clientHeight,
        }))
        assert.ok(afterFollow.distance < 12, `${label} 点回底后应恢复自动跟随到底部，当前距底：${afterFollow.distance}`)
        assert.equal(await page.locator(btnSel).count(), 0, `${label} 恢复跟随到底部后回底按钮应保持隐藏`)
      }

      await verifyNeon150({
        viewport: { width: 1440, height: 900 },
        btnSel: '.sn-scroll-bottom',
        label: 'Neon 桌面端',
        assertNoOverlap: false,
      })
      await verifyNeon150({
        viewport: { width: 390, height: 844 },
        btnSel: '.sn-scroll-bottom-inline',
        label: 'Neon 390px 窄屏',
        assertNoOverlap: true,
      })

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('5. Neon 桌面与 390px 窄屏：顶部删早期消息或切短分支后隐藏回底并恢复跟随，长对话仍不强制跳底', async () => {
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
        await seedAndOpen(page, vite.url, buildShortenScrollSeed(mockA.baseUrl), { ui: 'neon', theme: 'light' })

        // 给 prov-a 填上内存 API Key，后续通过助手「重试生成」验证自动跟随状态恢复
        if (isNarrow) {
          await page.locator('button[aria-label="切换话题栏"]').click()
        }
        await page.locator('button[aria-label="打开设置"]').click()
        const settingsDialog = page.getByRole('dialog', { name: '设置' })
        await settingsDialog.waitFor({ state: 'visible' })
        await settingsDialog.getByRole('tab', { name: '模型服务' }).click()
        await settingsDialog.getByRole('group', { name: 'API Key' }).locator('input').fill(KEY_A)
        await settingsDialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
        await settingsDialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ state: 'visible' })
        await settingsDialog.locator('button[aria-label="关闭设置"]').click()
        await settingsDialog.waitFor({ state: 'hidden' })

        // 1. 长对话切到另一条仍长的分支：不得强制跳底，且回底按钮保持可见
        await page.locator('.sn-stream').evaluate((el) => {
          el.scrollTop = 0
        })
        await page.locator(btnSel).waitFor({ state: 'visible', timeout: 5000 })
        await page.locator('article.sn-msg-user').first().locator('button[aria-label="下一分支版本"]').click()
        await page.locator('article.sn-msg-user', { hasText: '分支二提问（仍较长）' }).waitFor({ state: 'visible' })
        await page.waitForTimeout(160)
        const stillLongState = await page.locator('.sn-stream').evaluate((el) => ({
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
        await page.locator('.sn-stream').evaluate((el) => {
          el.scrollTop = el.scrollHeight
        })
        await page.waitForTimeout(100)
        const ba2TailCard = page.locator('article.sn-msg-assistant').last()
        await ba2TailCard.hover()
        await ba2TailCard.locator('button[aria-label="重试生成"]').click()
        await firstChunkPromise
        await page.waitForTimeout(120)
        await page.locator('.sn-stream').evaluate((el) => {
          el.scrollTop = 120
        })
        await page.locator(btnSel).waitFor({ state: 'visible', timeout: 5000 })
        const beforeLongStream = await page.locator('.sn-stream').evaluate((el) => ({
          scrollTop: el.scrollTop,
          distance: el.scrollHeight - el.scrollTop - el.clientHeight,
        }))
        assert.ok(beforeLongStream.distance >= 200, `${label} 长对话流式前应明显距底：distance=${beforeLongStream.distance}`)
        releaseRest()
        await page.locator('button.sn-stop-btn').waitFor({ state: 'hidden', timeout: 15_000 })
        await page.waitForTimeout(160)
        const afterLongStream = await page.locator('.sn-stream').evaluate((el) => ({
          scrollTop: el.scrollTop,
          distance: el.scrollHeight - el.scrollTop - el.clientHeight,
        }))
        assert.ok(
          Math.abs(afterLongStream.scrollTop - beforeLongStream.scrollTop) <= 4,
          `${label} 长对话未跟随时流式更新不得强制跳底：before=${beforeLongStream.scrollTop}, after=${afterLongStream.scrollTop}`,
        )
        assert.equal(await page.locator(btnSel).isVisible(), true, `${label} 长对话未跟随时回底按钮应保持可见`)

        // 3. 在顶部切到短分支（2 条消息，不再可滚动，scrollTop 仍为 0 无 scroll 事件）：回底按钮隐藏且后续生成恢复跟随
        await page.locator('.sn-stream').evaluate((el) => {
          el.scrollTop = 0
        })
        await page.locator(btnSel).waitFor({ state: 'visible', timeout: 5000 })
        await page.evaluate(() => {
          const el = document.querySelector('.sn-stream')
          window.__sprigScrollEvents = 0
          window.__sprigScrollListener = () => {
            window.__sprigScrollEvents += 1
          }
          el?.addEventListener('scroll', window.__sprigScrollListener)
        })
        await page.locator('article.sn-msg-user').first().locator('button[aria-label="下一分支版本"]').click()
        await page.locator('article.sn-msg-user', { hasText: '分支三提问（短）' }).waitFor({ state: 'visible' })
        await page.waitForTimeout(160)
        const shortBranchMetrics = await page.evaluate(() => {
          const el = document.querySelector('.sn-stream')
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

        // 通过编辑提问触发新一轮流式生成（handleEditMessage 不强制重置 isNearBottomRef），验证已恢复自动跟随
        enqueueLongStream(`${label}-短分支`)
        const shortQuestion = page.locator('article.sn-msg-user').first()
        await shortQuestion.hover()
        await shortQuestion.locator('button[aria-label="编辑消息"]').click()
        await shortQuestion.locator('textarea[aria-label="编辑提问内容"]').fill('分支三改写提问（验证恢复自动跟随）')
        await shortQuestion.locator('button', { hasText: '保存并发送' }).click()
        await page.locator('button.sn-stop-btn').waitFor({ state: 'hidden', timeout: 15_000 })
        await page.waitForTimeout(160)
        const afterBranchFollow = await page.locator('.sn-stream').evaluate((el) => ({
          scrollTop: el.scrollTop,
          overflow: el.scrollHeight - el.clientHeight,
          distance: el.scrollHeight - el.scrollTop - el.clientHeight,
        }))
        assert.ok(afterBranchFollow.overflow > 200, `${label} 短分支后续长流应超出视口：overflow=${afterBranchFollow.overflow}`)
        assert.ok(afterBranchFollow.distance < 16, `${label} 顶部切短分支后后续生成应恢复自动跟随到底部：distance=${afterBranchFollow.distance}`)
        assert.equal(await page.locator(btnSel).count(), 0, `${label} 恢复跟随到底部后回底按钮应保持隐藏`)

        // 4. 切换到 topic-delete：滚到顶部后删除早期消息 du2，留下 du1 + da1 两条短消息且不再可滚动（scrollTop 仍为 0 无 scroll 事件）
        if (isNarrow) {
          await page.locator('button[aria-label="切换话题栏"]').click()
        }
        await page.locator('.sn-topic-select', { hasText: '顶部删早期消息回归' }).click()
        await page.locator('article.sn-msg-user', { hasText: '第二条提问（删除后缩短）' }).waitFor({ state: 'visible' })
        await page.locator('.sn-stream').evaluate((el) => {
          el.scrollTop = 0
        })
        await page.locator(btnSel).waitFor({ state: 'visible', timeout: 5000 })

        await page.evaluate(() => {
          const el = document.querySelector('.sn-stream')
          window.__sprigScrollEvents = 0
          window.__sprigScrollListener = () => {
            window.__sprigScrollEvents += 1
          }
          el?.addEventListener('scroll', window.__sprigScrollListener)
        })
        const secondUserMsg = page.locator('article.sn-msg-user', { hasText: '第二条提问（删除后缩短）' })
        await secondUserMsg.hover()
        await secondUserMsg.locator('button[aria-label="删除消息"]').click()
        const delDialog = page.locator('.sp-delete-dialog[open]')
        await delDialog.waitFor({ state: 'visible', timeout: 5000 })
        await delDialog.locator('button.sp-delete-confirm').click()
        await secondUserMsg.waitFor({ state: 'hidden', timeout: 5000 })
        await page.waitForTimeout(160)

        const afterDeleteMetrics = await page.evaluate(() => {
          const el = document.querySelector('.sn-stream')
          if (el && window.__sprigScrollListener) {
            el.removeEventListener('scroll', window.__sprigScrollListener)
          }
          return {
            scrollTop: el?.scrollTop ?? -1,
            overflow: el ? el.scrollHeight - el.clientHeight : -1,
            scrollEvents: window.__sprigScrollEvents ?? -1,
            msgCount: document.querySelectorAll('article.sn-msg').length,
          }
        })
        assert.equal(afterDeleteMetrics.msgCount, 2, `${label} 删除早期消息后应仍保留 2 条消息`)
        assert.equal(afterDeleteMetrics.scrollTop, 0, `${label} 顶部删除后 scrollTop 应仍为 0`)
        assert.ok(afterDeleteMetrics.overflow <= 2, `${label} 删除后话题应不再可滚动：overflow=${afterDeleteMetrics.overflow}`)
        assert.equal(afterDeleteMetrics.scrollEvents, 0, `${label} 顶部删除场景应复现无 scroll 事件`)
        assert.equal(await page.locator(btnSel).count(), 0, `${label} 顶部删除早期消息后回底按钮不得残留`)

        // 通过编辑留下的第一条提问触发新一轮流式生成（不走 handleSend 强制置位），验证自动跟随已恢复
        enqueueLongStream(`${label}-删除后`)
        const remainingQuestion = page.locator('article.sn-msg-user').first()
        await remainingQuestion.hover()
        await remainingQuestion.locator('button[aria-label="编辑消息"]').click()
        await remainingQuestion.locator('textarea[aria-label="编辑提问内容"]').fill('删除早期消息后改写提问（验证恢复自动跟随）')
        await remainingQuestion.locator('button', { hasText: '保存并发送' }).click()
        await page.locator('button.sn-stop-btn').waitFor({ state: 'hidden', timeout: 15_000 })
        await page.waitForTimeout(160)
        const afterDeleteFollow = await page.locator('.sn-stream').evaluate((el) => ({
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
      btnSel: '.sn-scroll-bottom',
      label: 'Neon 桌面端',
      isNarrow: false,
    })
    await verifyShortenAndFollow({
      viewport: { width: 390, height: 844 },
      btnSel: '.sn-scroll-bottom-inline',
      label: 'Neon 390px 窄屏',
      isNarrow: true,
    })
  })
})
