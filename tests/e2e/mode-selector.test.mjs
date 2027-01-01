import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { createIsolatedContext, launchIsolatedBrowser } from './browser.mjs'
import { startMockOpenAI } from './mock-openai.mjs'
import { chooseAssistant, chooseMode, closeSettings, openSettings, waitIdle } from './ui.mjs'
import { startViteServer } from './vite-server.mjs'

const API_KEY = 'sk-sprig-mode-e2e'

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

function attachGuards(page) {
  const pageErrors = []
  page.on('pageerror', (err) => pageErrors.push(String(err)))
  return {
    assertClean(getBlocked) {
      assert.deepEqual(getBlocked(), [], `发起了未允许的外部请求：${JSON.stringify(getBlocked())}`)
      assert.deepEqual(pageErrors, [], `页面发生未捕获异常：${pageErrors.join('\n')}`)
    },
  }
}

async function seedAndReload(page, url, library, ui) {
  await page.goto(url, { waitUntil: 'networkidle' })
  await page.evaluate(
    ({ library, ui }) => {
      localStorage.setItem('sprig:library', JSON.stringify(library))
      localStorage.setItem('sprig:ui', JSON.stringify(ui))
    },
    { library, ui },
  )
  await page.reload({ waitUntil: 'networkidle' })
}

async function saveProviderKey(page) {
  const dialog = await openSettings(page)
  await dialog.getByRole('tab', { name: '模型服务' }).click()
  await dialog.getByRole('group', { name: 'API Key' }).locator('input').fill(API_KEY)
  await dialog.getByRole('button', { name: '保存 Key' }).click()
  await dialog.getByText('已保存').first().waitFor()
  await closeSettings(page)
}

describe('对话模式选择器、设置页与内置预设命名回归', { concurrency: 1 }, () => {
  let vite
  let mock
  let browser

  before(async () => {
    const port = await freePort()
    mock = await startMockOpenAI({ port, expectedKey: API_KEY, models: ['mock-1'] })
    vite = await startViteServer()
    const launched = await launchIsolatedBrowser()
    browser = launched.browser

    // 预热首次页面编译，避免后续用例触发超时
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachGuards(page)
      await page.goto(vite.url, { waitUntil: 'networkidle', timeout: 120_000 })
      await page.locator('.ch-scroll').waitFor({ state: 'visible', timeout: 120_000 })
      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  after(async () => {
    await browser?.close()
    await vite?.stop()
    await mock?.close()
  })

  it('1. 输入框只显示当前短标签，下拉菜单注明助手级范围且不显示预设名，支持键盘操作与跨话题生效', async () => {
    mock.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachGuards(page)
      await seedAndReload(
        page,
        vite.url,
        {
          providers: [{ id: 'p1', updated: 1, name: '本地模拟', baseUrl: mock.baseUrl, models: ['mock-1'] }],
          assistants: [
            { id: 'a1', updated: 1, name: '写作搭档', system: '', providerId: 'p1', model: 'mock-1', mode: 'chat', presetId: 'preset-custom' },
            { id: 'a2', updated: 1, name: '日常助手', system: '', providerId: 'p1', model: 'mock-1', mode: 'chat', presetId: 'preset-gemini' },
          ],
          presets: [
            {
              id: 'preset-custom',
              updated: 10,
              name: '独有预设名XYZ',
              system: 's',
              instruction: '请处理本轮文档。',
              template: '{{input}}',
              readDescription: 'r',
              writeDescription: 'w',
              textDescription: 't',
              expected: 'OK',
            },
          ],
          topics: [{ id: 't1', updated: 1, assistantId: 'a1', title: '话题一', leafId: null }],
          messages: [],
        },
        { assistantId: 'a1', topicId: 't1' },
      )

      const modeBtn = page.locator('button.ch-mode')
      const underText = (await page.locator('.ch-under').innerText()).trim()
      assert.equal((await modeBtn.innerText()).trim(), '普通')
      assert.ok(!underText.includes('写作'), `空闲普通模式下不应显示另一项，实际：${underText}`)
      assert.equal(await modeBtn.locator('.ch-mode-caret').count(), 1)
      assert.equal(await modeBtn.locator('.ch-mode-lock').count(), 0)
      assert.equal(await modeBtn.getAttribute('aria-haspopup'), 'dialog')
      assert.equal(await modeBtn.getAttribute('aria-expanded'), 'false')

      // 键盘打开菜单并检查范围说明、无预设名、方向键与 Esc 关闭归还焦点
      await modeBtn.focus()
      await page.keyboard.press('Enter')
      const dialog = page.getByRole('dialog', { name: '对话模式' })
      await dialog.waitFor({ state: 'visible' })
      assert.equal(await modeBtn.getAttribute('aria-expanded'), 'true')

      const dialogText = await dialog.innerText()
      assert.match(dialogText, /当前助手/, `选择菜单应注明助手级适用范围，实际：${dialogText}`)
      assert.ok(!dialogText.includes('独有预设名XYZ'), `选择菜单不得显示自定义预设名，实际：${dialogText}`)
      assert.ok(!dialogText.includes('色色'), `选择菜单不得显示内置预设名，实际：${dialogText}`)

      const chatItem = dialog.getByRole('menuitemradio', { name: /^普通对话/ })
      const writeItem = dialog.getByRole('menuitemradio', { name: /^写作模式/ })
      assert.equal(await chatItem.getAttribute('aria-checked'), 'true')
      assert.equal(await writeItem.getAttribute('aria-checked'), 'false')

      await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitemradio' && document.activeElement?.getAttribute('aria-checked') === 'true')
      await page.keyboard.press('ArrowDown')
      await page.waitForFunction(() => document.activeElement?.textContent?.includes('写作模式'))
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      await page.waitForFunction(() => document.activeElement?.classList.contains('ch-mode'))
      assert.equal((await modeBtn.innerText()).trim(), '普通')

      // 再次用键盘打开并用 Enter 切换到写作模式
      await page.keyboard.press('Enter')
      await dialog.waitFor({ state: 'visible' })
      await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitemradio')
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('Enter')
      await dialog.waitFor({ state: 'hidden' })
      await page.waitForFunction(() => document.activeElement?.classList.contains('ch-mode'))

      assert.equal((await modeBtn.innerText()).trim(), '写作')
      const underAfter = (await page.locator('.ch-under').innerText()).trim()
      assert.ok(!underAfter.includes('普通'), `写作模式下不应显示另一项，实际：${underAfter}`)

      // 新建话题仍沿用助手级模式，另一助手不受影响，重载后保留
      await page.locator('button.ch-new').click()
      assert.equal((await modeBtn.innerText()).trim(), '写作')
      await chooseAssistant(page, '日常助手')
      assert.equal((await modeBtn.innerText()).trim(), '普通')
      await chooseAssistant(page, '写作搭档')
      assert.equal((await modeBtn.innerText()).trim(), '写作')

      await page.reload({ waitUntil: 'networkidle' })
      assert.equal((await modeBtn.innerText()).trim(), '写作')

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('2. 生成中锁定清晰只读且无箭头，后台修改当前助手模式时仍锁定显示本轮实际模式，结束后生效', async () => {
    mock.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachGuards(page)
      await seedAndReload(
        page,
        vite.url,
        {
          providers: [{ id: 'p1', updated: 1, name: '本地模拟', baseUrl: mock.baseUrl, models: ['mock-1'] }],
          assistants: [
            { id: 'a1', updated: 1, name: '测试助手', system: '', providerId: 'p1', model: 'mock-1', mode: 'chat', presetId: 'preset-gemini' },
          ],
          presets: [],
          topics: [{ id: 't1', updated: 1, assistantId: 'a1', title: '锁定回归', leafId: null }],
          messages: [],
        },
        { assistantId: 'a1', topicId: 't1' },
      )
      await saveProviderKey(page)

      const modeBtn = page.locator('button.ch-mode')

      // 2a. 普通对话生成中 -> 后台在设置改为写作模式 -> 忙时锁定显示「普通」，结束后变为「写作」
      const hungChat = mock.enqueueHungStream('正在回复中…')
      await page.locator('form.ch-compose textarea').fill('第一句普通提问')
      await page.locator('button.ch-send[aria-label="发送"]').click()
      await page.locator('button.ch-send.is-stop').waitFor({ state: 'visible' })

      assert.equal(await modeBtn.isDisabled(), true)
      assert.equal((await modeBtn.innerText()).trim(), '普通')
      assert.equal(await modeBtn.locator('.ch-mode-lock').count(), 1)
      assert.equal(await modeBtn.locator('.ch-mode-caret').count(), 0)
      assert.equal(await modeBtn.evaluate((el) => getComputedStyle(el).opacity), '1')
      assert.ok(!(await page.locator('.ch-under').innerText()).includes('写作'))

      // 打开设置把当前助手改为写作模式并保存
      const settings1 = await openSettings(page)
      await settings1.getByRole('tab', { name: '助手' }).click()
      await settings1.getByRole('radio', { name: '写作模式' }).click()
      await settings1.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
      await settings1.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
      await closeSettings(page)

      // 本轮仍在生成，继续锁定显示本轮实际的「普通」
      assert.equal(await modeBtn.isDisabled(), true)
      assert.equal((await modeBtn.innerText()).trim(), '普通')
      assert.equal(await modeBtn.locator('.ch-mode-lock').count(), 1)
      assert.equal(await modeBtn.locator('.ch-mode-caret').count(), 0)

      // 停止生成后解锁，恢复箭头并显示最新助手模式「写作」
      await page.locator('button.ch-send.is-stop').click()
      await hungChat.abortedPromise
      await waitIdle(page)

      assert.equal(await modeBtn.isDisabled(), false)
      assert.equal((await modeBtn.innerText()).trim(), '写作')
      assert.equal(await modeBtn.locator('.ch-mode-caret').count(), 1)
      assert.equal(await modeBtn.locator('.ch-mode-lock').count(), 0)

      // 2b. 反向：写作模式生成中 -> 后台改为普通对话 -> 忙时锁定显示「写作」，结束后变为「普通」
      mock.enqueueToolCall({ id: 'r1', name: 'read_document', argumentsText: '{}' })
      const hungWrite = mock.enqueueHungStream('')
      await page.locator('form.ch-compose textarea').fill('第二句写作提问')
      await page.locator('button.ch-send[aria-label="发送"]').click()
      await page.locator('button.ch-send.is-stop').waitFor({ state: 'visible' })

      assert.equal(await modeBtn.isDisabled(), true)
      assert.equal((await modeBtn.innerText()).trim(), '写作')
      assert.equal(await modeBtn.locator('.ch-mode-lock').count(), 1)
      assert.equal(await modeBtn.locator('.ch-mode-caret').count(), 0)

      const settings2 = await openSettings(page)
      await settings2.getByRole('tab', { name: '助手' }).click()
      await settings2.getByRole('radio', { name: '普通对话' }).click()
      await settings2.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
      await settings2.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
      await closeSettings(page)

      assert.equal(await modeBtn.isDisabled(), true)
      assert.equal((await modeBtn.innerText()).trim(), '写作')
      assert.equal(await modeBtn.locator('.ch-mode-lock').count(), 1)

      await page.locator('button.ch-send.is-stop').click()
      await hungWrite.abortedPromise
      await waitIdle(page)

      assert.equal(await modeBtn.isDisabled(), false)
      assert.equal((await modeBtn.innerText()).trim(), '普通')
      assert.equal(await modeBtn.locator('.ch-mode-caret').count(), 1)

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('3. 设置页一致显示「写作模式」「写作预设」「色色」，仅选择写作模式时显示预设设置，并兼容存量内置预设名', async () => {
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachGuards(page)

      // 3a. 全新启动：内置预设为「色色」，设置页入口与助手编辑器联动一致
      await page.goto(vite.url, { waitUntil: 'networkidle' })
      const dialog = await openSettings(page)

      const tabText = await dialog.getByRole('tablist').innerText()
      assert.ok(tabText.includes('写作预设'), `设置导航应显示「写作预设」，实际：${tabText}`)
      assert.ok(!tabText.includes('涩涩'), `设置导航不应再出现「涩涩」，实际：${tabText}`)

      await dialog.getByRole('tab', { name: '写作预设' }).click()
      await dialog.locator('.sp-list button').filter({ hasText: /^色色$/ }).waitFor({ state: 'visible' })
      assert.equal(await dialog.getByRole('group', { name: '名称', exact: true }).locator('input').inputValue(), '色色')

      await dialog.getByRole('tab', { name: '助手' }).click()
      assert.equal(await dialog.getByRole('group', { name: '写作预设' }).count(), 0, '普通对话模式下不应显示写作预设选择框')
      await dialog.getByRole('radio', { name: '写作模式' }).click()
      const presetField = dialog.getByRole('group', { name: '写作预设' })
      await presetField.waitFor({ state: 'visible' })
      assert.match(await presetField.locator('select').innerText(), /色色/)
      await dialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
      await dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
      await dialog.locator('.sp-list .sp-tag', { hasText: '写作' }).waitFor({ state: 'visible' })

      await dialog.getByRole('tab', { name: '同步' }).click()
      const syncText = await dialog.innerText()
      assert.ok(syncText.includes('写作预设'))
      assert.ok(!syncText.includes('涩涩'))
      await closeSettings(page)

      // 3b. 启动路径存量兼容：未改过的「涩涩模式」和早期「Gemini 模式」自动显示为「色色」
      const defaultPresetSnap = await page.evaluate(() => JSON.parse(localStorage.getItem('sprig:library') || '{}').presets[0])
      for (const oldName of ['涩涩模式', 'Gemini 模式']) {
        await seedAndReload(
          page,
          vite.url,
          {
            providers: [],
            assistants: [],
            presets: [{ ...defaultPresetSnap, updated: 0, name: oldName }],
            topics: [],
            messages: [],
          },
          {},
        )
        const d = await openSettings(page)
        await d.getByRole('tab', { name: '写作预设' }).click()
        await d.locator('.sp-list button').filter({ hasText: /^色色$/ }).waitFor({ state: 'visible' })
        await closeSettings(page)
      }

      // 3c. 用户编辑过（updated > 0）或改名的预设保留原名和内容，不被覆盖
      await seedAndReload(
        page,
        vite.url,
        {
          providers: [],
          assistants: [],
          presets: [
            { ...defaultPresetSnap, updated: 100, name: '涩涩模式', documentPrefix: '保留自定义前置' },
            { ...defaultPresetSnap, id: 'preset-mine', updated: 0, name: '我的自定义预设' },
          ],
          topics: [],
          messages: [],
        },
        {},
      )
      const dCustom = await openSettings(page)
      await dCustom.getByRole('tab', { name: '写作预设' }).click()
      await dCustom.locator('.sp-list button').filter({ hasText: /^涩涩模式$/ }).waitFor({ state: 'visible' })
      await dCustom.locator('.sp-list button').filter({ hasText: /^我的自定义预设$/ }).waitFor({ state: 'visible' })
      assert.equal(await dCustom.getByRole('group', { name: '文档前置提示词' }).locator('textarea').inputValue(), '保留自定义前置')
      await closeSettings(page)

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('4. 窄屏下对话模式菜单以底部面板打开，支持切换与点击遮罩关闭', async () => {
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser, {
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    })
    try {
      const page = await context.newPage()
      const guards = attachGuards(page)
      await page.goto(vite.url, { waitUntil: 'networkidle' })

      const modeBtn = page.locator('button.ch-mode')
      assert.equal((await modeBtn.innerText()).trim(), '普通')
      await modeBtn.tap()

      const sheet = page.locator('.sp-pop.is-mode.is-sheet')
      await sheet.waitFor({ state: 'visible' })
      await page.locator('.sp-sheet-scrim').waitFor({ state: 'visible' })
      assert.equal(await sheet.locator('.sp-sheet-handle').count(), 1)

      // 点击遮罩关闭
      await page.locator('.sp-sheet-scrim').click({ position: { x: 20, y: 20 } })
      await sheet.waitFor({ state: 'hidden' })
      assert.equal((await modeBtn.innerText()).trim(), '普通')

      // 再次打开并切换到写作模式
      await chooseMode(page, 'gemini')
      assert.equal((await modeBtn.innerText()).trim(), '写作')

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })
})
