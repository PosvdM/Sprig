import { after, afterEach, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createIsolatedContext, launchIsolatedBrowser } from './browser.mjs'
import { startMockOpenAI } from './mock-openai.mjs'
import { askDeleteMessage, chooseMode, closeSettings, openSettings, preferSideBySide, sendAndWait, versionNumber, waitIdle } from './ui.mjs'
import { startViteServer } from './vite-server.mjs'

const KEY = 'sk-sprig-question-retry'
const SHOT_DIR = process.env.SPRIG_SHOT_DIR || ''
const PHONE = { hasTouch: true, isMobile: true }
const ICONS = ['重试', '复制', '编辑', '更多操作']

const question = (page, i) => page.locator('article.ch-msg.is-user').nth(i)
const answer = (page, i) => page.locator('article.ch-msg.is-assistant').nth(i)
const retryOf = (message) => message.locator('button[aria-label="重试"]')
const textOf = async (message) => (await message.locator('.ch-md').innerText()).trim()
const idOf = (message) => message.evaluate((el) => el.id)
const labels = (message) => message.locator('.ch-tools > button').evaluateAll((all) => all.map((b) => b.getAttribute('aria-label')))
const questions = (page) => page.locator('.ch-user-text').allInnerTexts()

async function shot(page, name) {
  if (!SHOT_DIR) return
  await fs.mkdir(SHOT_DIR, { recursive: true })
  await page.screenshot({ path: path.join(SHOT_DIR, `question-retry-${name}.png`) })
}

/** 每条提问的「重试」都在操作栏最左侧，并且都可用或都不可用。 */
async function assertRetryButtons(page, { count, disabled }) {
  const found = await page.locator('article.ch-msg.is-user .ch-tools').evaluateAll((bars) => bars.map((bar) => {
    const first = bar.firstElementChild
    return { label: first.getAttribute('aria-label'), disabled: first.disabled, opacity: Number(getComputedStyle(first).opacity), width: first.getBoundingClientRect().width }
  }))
  assert.equal(found.length, count)
  for (const b of found) {
    assert.equal(b.label, '重试')
    assert.equal(b.disabled, disabled)
    assert.ok(b.width > 0, '按钮应一直占位')
    assert.ok(disabled ? b.opacity < 0.6 : b.opacity === 1, `按钮的不透明度：${b.opacity}`)
  }
}

describe('提问操作栏的「重试」 E2E', { concurrency: 1 }, () => {
  let vite
  let mock
  let browser
  let session

  before(async () => {
    mock = await startMockOpenAI({ expectedKey: KEY, models: ['alpha-1'] })
    vite = await startViteServer()
    ;({ browser } = await launchIsolatedBrowser())
  })

  after(async () => {
    await browser?.close()
    await vite?.stop()
    await mock?.close()
  })

  afterEach(async () => {
    await session?.context.close()
    session = undefined
  })

  /** 打开隔离的页面，并配置好使用模拟服务的助手。 */
  async function open({ side = false, ...options } = {}) {
    mock.reset()
    session = await createIsolatedContext(browser, options)
    if (side) await preferSideBySide(session.context)
    const page = await session.context.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(String(e)))
    await page.goto(vite.url, { waitUntil: 'networkidle' })

    const dialog = await openSettings(page)
    await dialog.getByRole('tab', { name: '模型服务' }).click()
    await dialog.getByRole('button', { name: /添加服务商/ }).click()
    await dialog.getByRole('group', { name: '名称' }).locator('input').fill('本地模拟')
    await dialog.getByRole('group', { name: '接口地址' }).locator('input').fill(mock.baseUrl)
    await dialog.getByRole('group', { name: 'API Key' }).locator('input').fill(KEY)
    const models = dialog.getByRole('group', { name: '模型' })
    await models.locator('input[placeholder*="手动填写模型名"]').fill('alpha-1')
    await models.getByRole('button', { name: '添加' }).click()
    await dialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
    await dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
    await dialog.getByRole('tab', { name: '助手' }).click()
    await dialog.getByRole('button', { name: /添加助手/ }).click()
    await dialog.getByRole('group', { name: '名称' }).locator('input').fill('重答助手')
    await dialog.getByRole('radio', { name: '普通对话' }).click()
    await dialog.getByRole('group', { name: '默认服务商' }).locator('select').selectOption({ label: '本地模拟' })
    await dialog.getByRole('group', { name: '默认模型' }).locator('input').fill('alpha-1')
    await dialog.locator('footer.sp-actions button', { hasText: '保存并使用' }).click()
    await dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
    await closeSettings(page)
    return {
      page,
      assertClean() {
        assert.deepEqual(session.getBlockedExternalUrls(), [])
        assert.deepEqual(errors, [])
      },
    }
  }

  async function ask(page, text, reply) {
    mock.enqueueStreamText([reply], 5)
    await sendAndWait(page, text)
  }

  it('1. 单独显示：重答历史提问时直接选中新回答，不重复提问，原回答和后续对话留在旧分支', async () => {
    const { page, assertClean } = await open()
    await ask(page, '第一问', '第一答')
    await ask(page, '第二问', '第二答')
    await ask(page, '第三问', '第三答')
    for (let i = 0; i < 3; i++) assert.deepEqual(await labels(question(page, i)), ICONS)
    assert.ok((await labels(answer(page, 0))).includes('重试'), '回答下方保留原来的按钮')
    const title = await retryOf(answer(page, 0)).getAttribute('title')
    assert.equal(await retryOf(question(page, 0)).getAttribute('title'), title)
    const asked = await idOf(question(page, 1))
    const sent = mock.chatRequests()[1].body

    mock.enqueueStreamText(['第二答的新版本'], 5)
    await retryOf(question(page, 1)).click()
    await waitIdle(page)

    assert.equal(mock.chatRequests().length, 4, '只发一次请求')
    assert.deepEqual(mock.chatRequests()[3].body, sent, '请求与第一次回答这条提问时相同')
    assert.deepEqual(await questions(page), ['第一问', '第二问'])
    assert.equal(await idOf(question(page, 1)), asked, '提问还是原来那条')
    assert.equal(await question(page, 1).locator('.ch-switch').count(), 0, '提问没有多出版本')
    assert.equal(await textOf(answer(page, 1)), '第二答的新版本')
    assert.equal(await versionNumber(answer(page, 1)), '2/2')

    // 新回答还没有后续，原回答的后续对话完整保留
    await answer(page, 1).locator('button[aria-label="上一版本"]').click()
    assert.deepEqual(await questions(page), ['第一问', '第二问', '第三问'])
    assert.equal(await textOf(answer(page, 1)), '第二答')
    assert.equal(await textOf(answer(page, 2)), '第三答')
    await page.reload({ waitUntil: 'networkidle' })
    assert.deepEqual(await questions(page), ['第一问', '第二问', '第三问'])
    assert.equal(await versionNumber(answer(page, 1)), '1/2')
    assertClean()
  })

  it('2. 生成期间各条提问的按钮仍显示但不可用，完成、停止或出错后恢复', async () => {
    const { page, assertClean } = await open()
    await ask(page, '第一问', '第一答')
    await assertRetryButtons(page, { count: 1, disabled: false })

    // 还没有正文的思考阶段
    let hung = mock.enqueueHungStream({ reasoning_content: '想一想' })
    await page.locator('form.ch-compose textarea').fill('第二问')
    await page.locator('button.ch-send[aria-label="发送"]').click()
    await page.locator('.sp-pending', { hasText: '模型正在思考' }).waitFor()
    await assertRetryButtons(page, { count: 2, disabled: true })
    await question(page, 1).hover()
    // 操作栏淡入结束后再截图
    await page.waitForFunction((bar) => getComputedStyle(bar).opacity === '1', await question(page, 1).locator('.ch-tools').elementHandle())
    await shot(page, 'thinking')
    await retryOf(question(page, 0)).click({ force: true })
    assert.equal(mock.chatRequests().length, 2, '不可用时点击不发请求')
    await page.locator('button.ch-send.is-stop').click()
    await hung.abortedPromise
    await waitIdle(page)
    await assertRetryButtons(page, { count: 2, disabled: false })

    // 从提问重答，途中同样不可用。停止后再答，都是同一提问的版本
    hung = mock.enqueueHungStream('写到一半')
    await retryOf(question(page, 1)).click()
    await page.locator('article.ch-msg.is-pending .ch-md', { hasText: '写到一半' }).waitFor()
    await assertRetryButtons(page, { count: 2, disabled: true })
    await page.locator('button.ch-send.is-stop').click()
    await hung.abortedPromise
    await waitIdle(page)
    await assertRetryButtons(page, { count: 2, disabled: false })

    // 出错后恢复（模拟服务没有排队的回复时返回 500）
    await retryOf(question(page, 1)).click()
    await waitIdle(page)
    assert.equal(await answer(page, 1).locator('.ch-msg-err').count(), 1)
    await assertRetryButtons(page, { count: 2, disabled: false })

    mock.enqueueStreamText(['第二答'], 5)
    await retryOf(question(page, 1)).click()
    await waitIdle(page)
    await assertRetryButtons(page, { count: 2, disabled: false })
    assert.deepEqual(await questions(page), ['第一问', '第二问'])
    assert.equal(await textOf(answer(page, 1)), '第二答')
    assert.equal(await versionNumber(answer(page, 1)), '4/4')

    // 其他话题正在生成时也不可用
    hung = mock.enqueueHungStream('另一个话题')
    await page.locator('button.ch-new').click()
    await page.locator('form.ch-compose textarea').fill('别处的提问')
    await page.locator('button.ch-send[aria-label="发送"]').click()
    await page.locator('article.ch-msg.is-pending .ch-md', { hasText: '另一个话题' }).waitFor()
    await page.locator('.ch-topic-main', { hasText: '第一问' }).click()
    await question(page, 1).waitFor()
    await assertRetryButtons(page, { count: 2, disabled: true })
    await page.locator('button.ch-send.is-stop').click()
    await hung.abortedPromise
    await waitIdle(page)
    await assertRetryButtons(page, { count: 2, disabled: false })
    assertClean()
  })

  it('3. 并排显示：新回答加入对比，原回答仍是上下文，后续对话不变', async () => {
    const { page, assertClean } = await open({ side: true })
    await ask(page, '第一问', '第一答')
    await ask(page, '第二问', '第二答')
    for (const text of ['第一答的版本二', '第一答的版本三']) {
      mock.enqueueStreamText([text], 5)
      await retryOf(question(page, 0)).click()
      await waitIdle(page)
    }
    const cards = page.locator('.sp-compare .sp-version')
    assert.deepEqual((await cards.locator('.ch-md').allInnerTexts()).map((s) => s.trim()), ['第一答', '第一答的版本二', '第一答的版本三'])
    assert.match(await cards.nth(0).getAttribute('class'), /is-context/)
    assert.deepEqual(await questions(page), ['第一问', '第二问'])
    assert.equal(await versionNumber(page.locator('.sp-compare-foot')), '1/3')
    assert.deepEqual(mock.chatRequests()[3].body.messages.filter((m) => m.role !== 'system'), [{ role: 'user', content: '第一问' }])

    // 换上下文后重答，仍然保留选中的那个
    await cards.nth(1).getByRole('button', { name: '设为上下文' }).click()
    assert.deepEqual(await questions(page), ['第一问'])
    mock.enqueueStreamText(['第一答的版本四'], 5)
    await retryOf(question(page, 0)).click()
    await waitIdle(page)
    assert.equal(await cards.count(), 4)
    assert.match(await cards.nth(1).getAttribute('class'), /is-context/)
    assertClean()
  })

  it('4. 提问有多个版本时重答显示的那个，写作模式按当前模式生成', async () => {
    const { page, assertClean } = await open()
    await ask(page, '原来的提问', '原来的回答')
    await question(page, 0).hover()
    await question(page, 0).locator('button[aria-label="编辑"]').click()
    await page.locator('.ch-edit textarea').fill('改过的提问')
    mock.enqueueStreamText(['改过的回答'], 5)
    await page.getByRole('button', { name: '保存并发送' }).click()
    await waitIdle(page)
    await question(page, 0).locator('button[aria-label="上一版本"]').click()
    assert.deepEqual(await questions(page), ['原来的提问'])

    await chooseMode(page, 'gemini')
    const before = mock.chatRequests().length
    mock.enqueueGeminiSuccess({ writeText: '写作的新回答' })
    await retryOf(question(page, 0)).click()
    await waitIdle(page)
    const sent = mock.chatRequests().slice(before)
    assert.equal(sent.length, 3)
    assert.ok(JSON.stringify(sent[1].body.messages).includes('原来的提问'))
    assert.ok(!JSON.stringify(sent).includes('改过的'), '不带其他版本的内容')
    assert.equal(await textOf(answer(page, 0)), '写作的新回答')
    assert.equal(await versionNumber(question(page, 0)), '1/2')
    assert.equal(await versionNumber(answer(page, 0)), '2/2')

    await question(page, 0).locator('button[aria-label="下一版本"]').click()
    assert.deepEqual(await questions(page), ['改过的提问'])
    assert.equal(await textOf(answer(page, 0)), '改过的回答')
    assertClean()
  })

  it('5. 未回答的提问只显示「重新回答」，同样在最左侧', async () => {
    const { page, assertClean } = await open()
    await ask(page, '第一问', '第一答')
    const dialog = await askDeleteMessage(page, answer(page, 0))
    await dialog.getByRole('button', { name: '删除' }).click()
    await dialog.waitFor({ state: 'hidden' })
    assert.deepEqual(await labels(question(page, 0)), ['重新回答', '复制', '切换模型回答', '编辑', '更多操作'])

    const hung = mock.enqueueHungStream('新回答')
    await question(page, 0).getByRole('button', { name: '重新回答' }).click()
    await page.locator('article.ch-msg.is-pending .ch-md', { hasText: '新回答' }).waitFor()
    assert.deepEqual(await labels(question(page, 0)), ICONS)
    await assertRetryButtons(page, { count: 1, disabled: true })
    await page.locator('button.ch-send.is-stop').click()
    await hung.abortedPromise
    await waitIdle(page)
    await assertRetryButtons(page, { count: 1, disabled: false })
    assertClean()
  })

  it('6. 从提问重答时的滚动与点回答的「重试」相同：并排显示停在原处，单独显示跟随新回答', async () => {
    const { page, assertClean } = await open({ side: true })
    const long = (name) => Array.from({ length: 30 }, (_, i) => `${name}第 ${i + 1} 段`).join('\n\n')
    const gap = () => page.locator('.ch-scroll').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)
    const top = () => page.locator('.ch-scroll').evaluate((el) => el.scrollTop)
    const view = (button) => button.evaluate((el) => el.scrollIntoView({ block: 'center' }))
    await ask(page, '第一问', '第一答')
    await ask(page, '第二问', long('第二答'))
    await ask(page, '第三问', long('第三答'))
    assert.ok(await gap() < 2, '发送后停在底部')

    for (const message of [question(page, 1), answer(page, 1)]) {
      await message.hover()
      await view(retryOf(message).first())
      await page.locator('.ch-tobottom').waitFor()
      const before = await top()
      mock.enqueueStreamText([long('新回答'), '完'], 50)
      await retryOf(message).first().click()
      await waitIdle(page)
      assert.ok(Math.abs(await top() - before) < 2, '并排显示时不应滚动')
      await page.locator('.ch-tobottom').waitFor()
      assert.ok(await gap() > 200)
    }

    await page.getByRole('button', { name: '单独' }).click()
    for (const message of [question(page, 1), answer(page, 1)]) {
      await view(retryOf(message))
      mock.enqueueStreamText([long('新回答'), long('接着写'), '完'], 50)
      await retryOf(message).click()
      await waitIdle(page)
      assert.ok(await gap() < 2, '单独显示时应跟随到底部')
      assert.equal(await page.locator('.ch-tobottom').count(), 0)
    }
    assertClean()
  })

  for (const width of [390, 320]) {
    it(`7. 手机 ${width}px：不悬停也显示，带版本切换器时仍排成一行，点一次就重答`, async () => {
      const { page, assertClean } = await open(PHONE)
      await page.setViewportSize({ width, height: 700 })
      await ask(page, '手机上的提问', '第一答')
      await question(page, 0).locator('button[aria-label="编辑"]').tap()
      await page.locator('.ch-edit textarea').fill('手机上改过的提问')
      mock.enqueueStreamText(['第二答'], 5)
      await page.getByRole('button', { name: '保存并发送' }).tap()
      await waitIdle(page)

      const measure = () => question(page, 0).locator('.ch-tools').evaluate((bar) => ({
        opacity: getComputedStyle(bar).opacity,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        bubbleBottom: bar.closest('article').querySelector('.ch-bubble').getBoundingClientRect().bottom,
        items: Array.from(bar.children, (el) => {
          const { left, right, top, bottom } = el.getBoundingClientRect()
          return { label: el.getAttribute('aria-label') ?? el.className, left, right, top, bottom }
        }),
      }))
      const assertLayout = ({ opacity, overflow, bubbleBottom, items }) => {
        assert.equal(opacity, '1')
        assert.ok(overflow <= 0, `整页横向溢出 ${overflow}px`)
        assert.deepEqual(items.map((b) => b.label), [...ICONS, 'ch-switch'])
        assert.ok(items[0].right - items[0].left >= 36 && items[0].bottom - items[0].top >= 36, '按钮应有 36px')
        for (const [i, b] of items.entries()) {
          assert.ok(b.top >= bubbleBottom && b.left >= 0 && b.right <= width, `${b.label} 应在气泡下方且不超出屏幕`)
          assert.ok(Math.abs(b.top + b.bottom - items[0].top - items[0].bottom) < 2, `${b.label} 应与其他按钮同行`)
          if (i) assert.ok(b.left >= items[i - 1].right, `${b.label} 不应与左侧的按钮重叠`)
        }
      }
      const idle = await measure()
      assertLayout(idle)
      await shot(page, `phone-${width}`)

      const hung = mock.enqueueHungStream({ reasoning_content: '想一想' })
      await retryOf(question(page, 0)).tap()
      await page.locator('.sp-pending', { hasText: '模型正在思考' }).waitFor()
      await assertRetryButtons(page, { count: 1, disabled: true })
      const busy = await measure()
      assertLayout(busy)
      assert.deepEqual(busy.items.map((b) => b.left), idle.items.map((b) => b.left), '生成期间按钮位置不变')
      await shot(page, `phone-${width}-thinking`)
      await page.locator('button.ch-send.is-stop').tap()
      await hung.abortedPromise
      await waitIdle(page)
      await assertRetryButtons(page, { count: 1, disabled: false })
      assert.deepEqual(await questions(page), ['手机上改过的提问'])
      assert.equal(await versionNumber(answer(page, 0)), '2/2')
      assertClean()
    })
  }
})
