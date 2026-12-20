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

const KEY_A = 'sk-sprig-ux-a'
const KEY_B = 'sk-sprig-ux-b'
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

async function addAssistant(dialog, { name, providerName, model = '', mode = 'chat', system = '', useNow = true }) {
  await dialog.getByRole('tab', { name: '助手' }).click()
  await dialog.getByRole('button', { name: /添加助手/ }).click()
  await dialog.getByRole('group', { name: '名称' }).locator('input').fill(name)
  const modeLabel = mode === 'gemini' ? '涩涩模式' : '普通对话'
  await dialog.getByRole('radio', { name: modeLabel }).click()
  if (providerName) {
    await dialog.getByRole('group', { name: '默认服务商' }).locator('select').selectOption({ label: providerName })
  }
  await dialog.getByRole('group', { name: '默认模型' }).locator('input').fill(model)
  if (system) {
    await dialog.getByRole('group', { name: '系统提示词' }).locator('textarea').fill(system)
  }
  if (useNow) {
    await dialog.locator('footer.sp-actions button', { hasText: '保存并使用' }).click()
  } else {
    await dialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
  }
  await dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ state: 'visible' })
}

async function switchUiAndTheme(page, { currentUi = 'opus', targetUi, theme }) {
  const dialog = await openSettingsDialog(page, currentUi)
  await dialog.getByRole('tab', { name: '外观' }).click()
  if (targetUi) {
    await dialog.locator(`.sp-card.is-${targetUi}`).click()
  }
  if (theme) {
    const label = theme === 'dark' ? '深色' : '浅色'
    await dialog.getByRole('radio', { name: label }).click()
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
    await page.locator('.sn-streaming-empty').waitFor({ state: 'hidden', timeout: 15_000 })
  }
}

describe('Sprig 聊天体验扩展端到端测试（双界面）', { concurrency: 1 }, () => {
  let vite
  let mockA
  let mockB
  let browser

  before(async () => {
    mockA = await startMockOpenAI({ expectedKey: KEY_A, models: ['alpha-1', 'alpha-2'] })
    mockB = await startMockOpenAI({ expectedKey: KEY_B, models: ['beta-pro', 'beta-fast'] })
    vite = await startViteServer({ port: await freePort() })
    browser = (await launchIsolatedBrowser()).browser

    // 预热两套界面，避免首个用例冷编译超时
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      for (const ui of ['opus', 'neon']) {
        await page.goto(`${vite.url}?ui=${ui}`, { waitUntil: 'networkidle', timeout: 120_000 })
        await page.locator(ui === 'opus' ? '.op-thread' : '.sprig-neon').waitFor({ state: 'visible', timeout: 120_000 })
      }
      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  after(async () => {
    await browser?.close()
    await vite?.stop()
    await mockA?.close()
    await mockB?.close()
  })

  it('思考等级 · 拉取模型时改名、清除失效选择和保存助手', async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    const model = 'alpha-1'
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(8000)
      const guards = attachPageGuards(page)
      await page.goto(vite.url, { waitUntil: 'networkidle' })
      const dialog = await openSettingsDialog(page)
      const save = dialog.locator('footer.sp-actions button.is-primary')
      const name = dialog.getByRole('group', { name: '名称' }).locator('input')
      const close = () => dialog.getByRole('button', { name: '关闭设置' }).click()
      await addProvider(dialog, { name: '云芽', baseUrl: mockA.baseUrl, apiKey: KEY_A, models: [model] })
      await addAssistant(dialog, { name: '旅行助手', providerName: '云芽', model })
      const effort = dialog.getByRole('combobox', { name: '默认思考等级' })
      await effort.selectOption('low')
      await save.click()
      await close()
      const trigger = page.getByRole('button', { name: /^思考等级，当前/ })
      await trigger.click()
      await page.getByRole('menuitemradio', { name: /^高/ }).click()
      const address = dialog.getByRole('group', { name: '接口地址' }).locator('input')
      async function refresh(levels, edit) {
        await openSettingsDialog(page)
        await dialog.getByRole('tab', { name: '模型服务' }).click()
        await dialog.locator('.sp-list button', { hasText: '云芽' }).click()
        const extra = edit === 'address' ? 'alpha-3' : 'alpha-2'
        mockA.setModels([{ id: model, reasoning_levels: levels }, { id: extra, reasoning: false }])
        const fetch = dialog.getByRole('button', { name: '拉取模型' })
        if (edit) {
          const gate = Promise.withResolvers()
          await page.route(mockA.baseUrl + '/models', async route => {
            await gate.promise
            await route.continue()
          }, { times: 1 })
          await fetch.click()
          try {
            if (edit === 'address') await address.fill(mockA.baseUrl + '/other')
            else await name.fill('云芽新版')
          } finally { gate.resolve() }
        } else await fetch.click()
        await dialog.getByText(/拉取到 2 个模型/).waitFor()
      }
      await refresh(['low'])
      await close()
      await trigger.click()
      await page.getByRole('menuitemradio', { name: /^跟随助手/, checked: true }).click()
      await refresh(['low', 'high'])
      await close()
      const restored = await trigger.getAttribute('aria-label')
      await refresh(['high'])
      await dialog.getByRole('tab', { name: '助手' }).click()
      await dialog.locator('.sp-list button', { hasText: '旅行助手' }).click()
      await name.fill('徒步助手')
      await save.click()
      await dialog.getByText('已保存', { exact: true }).waitFor()
      const savedCleanly = await save.isDisabled()
      await close()
      await refresh(['low'], 'name')
      await save.click()
      await dialog.locator('.sp-list button', { hasText: '云芽新版' }).waitFor()
      await close()
      await trigger.click()
      const options = await page.getByRole('menuitemradio').locator('span:first-child').allTextContents()
      assert.deepEqual({ restored, savedCleanly, options }, {
        restored: '思考等级，当前低', savedCleanly: true, options: ['默认', '低'],
      })
      await page.keyboard.press('Escape')
      await refresh(['low'], 'address')
      await address.fill(mockA.baseUrl)
      await dialog.locator('.sp-chip', { hasText: 'alpha-3' }).waitFor()
      assert.ok(await save.isDisabled())
      await close()
      await page.getByRole('button', { name: /^切换模型，当前/ }).click()
      await page.getByRole('option', { name: /alpha-3/ }).click()
      assert.equal(await trigger.count(), 0)
      guards.assertClean(getBlockedExternalUrls)
    } finally {
      mockA.setModels(['alpha-1', 'alpha-2'])
      await context.close()
    }
  })

  for (const ui of ['opus', 'neon']) {
    it(`思考等级 · ${ui} · 默认、话题覆盖、键盘选模、重启与窄屏`, async () => {
      mockA.reset()
      const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
      const model = 'agy-cli/gemini-4-neon'
      const theme = ui === 'opus' ? 'dark' : 'light'
      try {
        const page = await context.newPage()
        page.setDefaultTimeout(8000)
        const guards = attachPageGuards(page)
        await page.setViewportSize({ width: 1440, height: 880 })
        await page.goto(vite.url, { waitUntil: 'networkidle' })
        const dialog = await openSettingsDialog(page)
        await addProvider(dialog, { name: '云芽', baseUrl: mockA.baseUrl, apiKey: KEY_A, models: [model] })
        mockA.setModels([
          { id: 'alpha-fast', supported_reasoning_levels: [{ effort: 'none' }, { effort: 'low' }] },
          { id: 'alpha-basic', reasoning: false },
        ])
        await dialog.getByRole('button', { name: '拉取模型' }).click()
        await dialog.locator('.sp-chip', { hasText: 'alpha-fast' }).waitFor()
        await addAssistant(dialog, { name: '旅行助手', providerName: '云芽', model })
        const defaults = dialog.getByLabel('默认思考等级', { exact: true }).locator('option')
        assert.deepEqual(await defaults.evaluateAll(opts => opts.map(o => o.value)), ['', 'low', 'medium', 'high', 'xhigh'])
        await dialog.getByRole('combobox', { name: '默认思考等级' }).selectOption('medium')
        await dialog.locator('footer.sp-actions button.is-primary').click()
        await dialog.getByRole('button', { name: '关闭设置' }).click()
        await switchUiAndTheme(page, { targetUi: ui, theme })
        const trigger = page.getByRole('button', { name: /^思考等级，当前/ })
        const menu = page.getByRole('dialog', { name: '思考等级', exact: true })
        const selected = async () => {
          // 等浮层滑入，再测边界和截图，避免看到动画中间帧。
          await menu.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)))
          return menu.getByRole('menuitemradio', { checked: true }).innerText()
        }
        const pick = (name) => menu.getByRole('menuitemradio', { name }).click()
        const composer = page.locator('form.op-compose textarea, .sn-composer-input')
        const showModels = () => page.getByRole('button', { name: /^切换模型，当前/ }).click()
        const search = page.getByRole('textbox', { name: '搜索模型或服务商' })
        await trigger.click()
        assert.match(await selected(), /跟随助手/)
        await page.keyboard.press('Escape')
        assert.equal(await menu.count(), 0)
        mockA.enqueueStreamText(['从南门出发，沿湖岸向北走。早上湖边人少，适合在茶室休息。'])
        await sendAndWait(page, ui, '帮我安排一条沿湖散步的路线。')
        assert.equal(mockA.chatRequests().at(-1).body.reasoning_effort, 'medium')
        await composer.fill('想在日落前走到湖边，再推荐两个停留点。')
        await trigger.click()
        await menu.getByRole('menuitemradio', { checked: true }).press('End')
        await page.keyboard.press('ArrowUp')
        await page.keyboard.press('Enter')
        assert.equal(await composer.inputValue(), '想在日落前走到湖边，再推荐两个停留点。')
        mockA.enqueueStreamText(['**湖畔书店**\n\n从茶室沿步道往西，书店的落地窗正对水面。可以在这里读一会儿书，等阳光柔和下来再出发。\n\n**木栈桥**\n\n日落前半小时走到栈桥尽头。向西能看见落日，回头还能看见岸边陆续亮起的灯。'])
        await sendAndWait(page, ui, await composer.inputValue())
        assert.equal(mockA.chatRequests().at(-1).body.reasoning_effort, 'high')
        assert.deepEqual(await page.locator('.sp-effort-tag').allTextContents(), ['中', '高'])
        await trigger.click()
        assert.match(await selected(), /高/)
        await maybeShot(page, `thinking-${ui}-desktop`)
        await pick(/^默认/)
        mockA.enqueueStreamText(['可以在栈桥附近等到日落。'])
        await sendAndWait(page, ui, '在哪里看日落？')
        assert.ok(!('reasoning_effort' in mockA.chatRequests().at(-1).body))
        await trigger.click()
        await pick(/^超高/)
        await showModels()
        await search.fill('alpha-fast')
        await search.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
        assert.ok(await search.isVisible())
        await search.press('Enter')
        await trigger.click()
        assert.deepEqual(await menu.getByRole('menuitemradio').locator('span:first-child').allTextContents(), ['默认', '关闭', '低'])
        await pick(/^关闭/)
        mockA.enqueueStreamText(['带上薄外套和饮用水。'])
        await sendAndWait(page, ui, '需要带什么？')
        assert.equal(mockA.chatRequests().at(-1).body.reasoning_effort, 'none')
        await showModels()
        await search.fill('alpha-basic')
        await search.press('ArrowDown')
        await page.keyboard.press('Enter')
        await search.waitFor({ state: 'hidden' })
        assert.equal(await trigger.count(), 0)
        await showModels()
        await page.getByRole('button', { name: '恢复默认' }).click()
        await page.getByRole('button', { name: '思考等级，当前超高' }).waitFor()
        await page.reload({ waitUntil: 'networkidle' })
        await page.getByRole('button', { name: '思考等级，当前超高' }).waitFor()
        for (const width of [1181, 960, 761, 680, 390, 320]) {
          await page.setViewportSize({ width, height: 844 })
          await trigger.waitFor()
          if (width === 390) await maybeShot(page, `thinking-${ui}-toolbar`)
          await trigger.click()
          await menu.waitFor()
          assert.match(await selected(), /超高/)
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
          const box = await menu.boundingBox()
          assert.ok(box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= 844, JSON.stringify(box))
          if (width === 390) await maybeShot(page, `thinking-${ui}-mobile`)
          await page.keyboard.press('Escape')
        }
        await trigger.click()
        await pick(/^跟随助手/)
        await page.getByRole('button', { name: '思考等级，当前中' }).waitFor()
        guards.assertClean(getBlockedExternalUrls)
      } finally {
        mockA.setModels(['alpha-1', 'alpha-2'])
        await context.close()
      }
    })
  }

  it('1. 助手编辑器默认模型与涩涩提示、无默认模型顶部直选、草稿保留与恢复默认', async () => {
    mockA.reset()
    mockB.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.goto(vite.url, { waitUntil: 'networkidle' })

      const dialog = await openSettingsDialog(page, 'opus')
      await addProvider(dialog, { name: '服务商甲', baseUrl: mockA.baseUrl, apiKey: KEY_A, models: ['alpha-1', 'alpha-2'] })
      await addProvider(dialog, { name: '服务商乙', baseUrl: mockB.baseUrl, apiKey: KEY_B, models: ['beta-pro', 'beta-fast'] })

      // 验证助手编辑器标明默认服务商/默认模型，并在涩涩模式下给出准确的文档+预设提示
      await dialog.getByRole('tab', { name: '助手' }).click()
      await dialog.getByRole('button', { name: /添加助手/ }).click()
      await dialog.getByRole('group', { name: '默认服务商' }).waitFor({ state: 'visible' })
      await dialog.getByRole('group', { name: '默认模型' }).waitFor({ state: 'visible' })
      await dialog.getByRole('radio', { name: '涩涩模式' }).click()
      const sysHint = await dialog.getByRole('group', { name: '系统提示词' }).locator('.sp-hint').innerText()
      assert.match(sysHint, /本轮文档/, `涩涩模式系统提示词提示应说明随本轮文档交给模型，实际：${sysHint}`)
      assert.match(sysHint, /预设/, `涩涩模式系统提示词提示应说明预设负责工具流程，实际：${sysHint}`)

      // 创建无默认模型的普通助手并保存使用
      await dialog.getByRole('radio', { name: '普通对话' }).click()
      await dialog.getByRole('group', { name: '名称' }).locator('input').fill('无默认助手')
      await dialog.getByRole('group', { name: '默认模型' }).locator('input').fill('')
      await dialog.locator('footer.sp-actions button', { hasText: '保存并使用' }).click()
      await dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ state: 'visible' })

      // 再创建一个有默认模型的助手备用
      await addAssistant(dialog, { name: '默认甲助手', providerName: '服务商甲', model: 'alpha-1', useNow: false })

      await dialog.locator('button[aria-label="关闭设置"]').click()
      await dialog.waitFor({ state: 'hidden' })

      // 无默认模型时仍可先输入草稿，无需进设置，直接从顶部选跨服务商模型发送
      const input = page.locator('form.op-compose textarea[aria-label="消息"]')
      await input.fill('先打好的草稿内容')
      await page.locator('header.op-bar button.op-model').click()

      const picker = page.getByRole('dialog', { name: '选择当前话题模型' })
      await picker.waitFor({ state: 'visible' })
      await picker.getByRole('textbox', { name: '搜索模型或服务商' }).fill('beta-pro')
      await picker.getByRole('option', { name: /beta-pro/ }).click()
      await picker.waitFor({ state: 'hidden' })

      // 草稿必须完整保留
      assert.equal(await input.inputValue(), '先打好的草稿内容')
      mockB.enqueueStreamText(['来自服务商乙的回答'], 10)
      await page.locator('button.op-send[aria-label="发送"]').click()
      await page.locator('article.op-msg.is-pending').waitFor({ state: 'hidden', timeout: 15_000 })
      assert.equal(mockB.chatRequests().length, 1)
      assert.equal(mockB.chatRequests()[0].body.model, 'beta-pro')

      // 切到「默认甲助手」，覆盖当前话题到 beta-pro，新建话题应动态继承 alpha-1，原话题可恢复默认
      await page.locator('.op-asst-main', { hasText: '默认甲助手' }).click()
      await page.locator('header.op-bar button.op-model').click()
      const picker2 = page.getByRole('dialog', { name: '选择当前话题模型' })
      await picker2.getByRole('option', { name: /beta-pro/ }).click()
      await picker2.waitFor({ state: 'hidden' })

      mockB.enqueueStreamText(['话题覆盖乙回答'], 10)
      await sendAndWait(page, 'opus', '测试话题覆盖')
      assert.equal(mockB.chatRequests().length, 2)

      // 新话题应继承助手默认 alpha-1
      await page.locator('button.op-new').click()
      assert.match(await page.locator('header.op-bar button.op-model').innerText(), /alpha-1/)
      mockA.enqueueStreamText(['新话题默认甲回答'], 10)
      await sendAndWait(page, 'opus', '新话题提问')
      assert.equal(mockA.chatRequests().length, 1)
      assert.equal(mockA.chatRequests()[0].body.model, 'alpha-1')

      // 切回上一个被覆盖的话题，点「恢复默认」
      await page.locator('.op-topic-main', { hasText: '测试话题覆盖' }).click()
      assert.match(await page.locator('header.op-bar button.op-model').innerText(), /beta-pro/)
      await page.locator('header.op-bar button.op-model').click()
      const picker3 = page.getByRole('dialog', { name: '选择当前话题模型' })
      await picker3.getByRole('button', { name: '恢复默认' }).click()
      await picker3.waitFor({ state: 'hidden' })
      assert.match(await page.locator('header.op-bar button.op-model').innerText(), /alpha-1/)

      mockA.enqueueStreamText(['恢复默认后的甲回答'], 10)
      await sendAndWait(page, 'opus', '恢复默认后追问')
      assert.equal(mockA.chatRequests().length, 2)
      assert.equal(mockA.chatRequests()[1].body.model, 'alpha-1')

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('2. 切换模型回答（普通与涩涩）、版本号预览列表一键切换、更多菜单复制至新话题（双界面）', async () => {
    mockA.reset()
    mockB.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.goto(vite.url, { waitUntil: 'networkidle' })

      const dialog = await openSettingsDialog(page, 'opus')
      await addProvider(dialog, { name: '服务商甲', baseUrl: mockA.baseUrl, apiKey: KEY_A, models: ['alpha-1'] })
      await addProvider(dialog, { name: '服务商乙', baseUrl: mockB.baseUrl, apiKey: KEY_B, models: ['beta-pro'] })
      await addAssistant(dialog, { name: '对比助手', providerName: '服务商甲', model: 'alpha-1', useNow: true })
      await dialog.locator('button[aria-label="关闭设置"]').click()
      await dialog.waitFor({ state: 'hidden' })

      // Opus：首轮由 alpha-1 回答
      mockA.enqueueStreamText(['甲模型原版回答内容'], 10)
      await sendAndWait(page, 'opus', '写一句春天的句子')
      assert.equal(mockA.chatRequests().length, 1)

      // 点击消息下方「切换模型回答」选择 beta-pro（仅本次重答，不改变话题默认，并进入并排对比）
      const assistantMsg = page.locator('article.op-msg.is-assistant').nth(0)
      await assistantMsg.locator('button[aria-label="切换模型回答"]').click()
      const retryPicker = page.getByRole('dialog', { name: '切换模型重新回答' })
      await retryPicker.waitFor({ state: 'visible' })
      mockB.enqueueStreamText(['乙模型重答的新版本'], 10)
      await retryPicker.getByRole('option', { name: /beta-pro/ }).click()
      await page.locator('article.op-msg.is-pending').waitFor({ state: 'hidden', timeout: 15_000 })

      assert.equal(mockB.chatRequests().length, 1)
      assert.equal(mockB.chatRequests()[0].body.model, 'beta-pro')
      assert.match(await page.locator('header.op-bar button.op-model').innerText(), /alpha-1/)

      const compareWrap = page.locator('.sp-compare-wrap').first()
      const compareCards = compareWrap.locator('.sp-compare .sp-version')
      assert.equal(await compareCards.count(), 2)
      assert.match(await compareCards.nth(1).locator('.op-meta').innerText(), /服务商乙/)
      assert.ok(await compareCards.nth(0).evaluate((el) => el.classList.contains('is-context')), '重答后默认保留原回答为上下文')
      assert.equal((await compareWrap.locator('.sp-compare-pager-num').innerText()).trim(), '1/2')

      // 点击第二张卡的「设为上下文」切换分支
      await compareCards.nth(1).locator('button.sp-set-context', { hasText: '设为上下文' }).click()
      assert.ok(await compareCards.nth(1).evaluate((el) => el.classList.contains('is-context')))
      assert.equal((await compareWrap.locator('.sp-compare-pager-num').innerText()).trim(), '2/2')

      // 点击顶部上下文版本号打开带预览的同级版本列表并一键切换回版本 1
      await compareWrap.locator('.sp-compare-pager-num').click()
      const verDialog = page.getByRole('dialog', { name: /同级版本列表/ })
      await verDialog.waitFor({ state: 'visible' })
      const verText = await verDialog.innerText()
      assert.match(verText, /甲模型原版回答内容/)
      assert.match(verText, /乙模型重答的新版本/)
      await verDialog.getByRole('option', { name: /版本 1/ }).click()
      await verDialog.waitFor({ state: 'hidden' })
      assert.ok(await compareCards.nth(0).evaluate((el) => el.classList.contains('is-context')))
      assert.equal((await page.locator('.sp-version.is-context .op-md').innerText()).trim(), '甲模型原版回答内容')

      // Esc 关闭更多菜单验证，再点击「复制至新话题」
      const activeCard = page.locator('.sp-version.is-context')
      await activeCard.locator('button[aria-label="更多操作"]').click()
      const moreMenu = page.getByRole('menu', { name: '消息更多操作' })
      await moreMenu.waitFor({ state: 'visible' })
      await page.keyboard.press('Escape')
      await moreMenu.waitFor({ state: 'hidden' })

      const topicCountBefore = await page.locator('.op-topic').count()
      await activeCard.locator('button[aria-label="更多操作"]').click()
      await page.getByRole('menuitem', { name: '复制至新话题' }).click()
      await page.waitForFunction(
        (beforeCount) => document.querySelectorAll('.op-topic').length === beforeCount + 1,
        topicCountBefore,
      )
      assert.equal((await page.locator('article.op-msg.is-assistant').nth(0).locator('.op-md').innerText()).trim(), '甲模型原版回答内容')

      // 涩涩模式下也验证「切换模型回答」与并排对比
      await page.locator('.op-mode').getByRole('radio', { name: '涩涩', exact: true }).click()
      mockA.enqueueGeminiSuccess({ writeText: '涩涩甲正文', expected: 'OK', readId: 'r1', writeId: 'w1' })
      await sendAndWait(page, 'opus', '来一段涩涩描写')
      const gemMsg = page.locator('article.op-msg.is-assistant').last()
      assert.equal((await gemMsg.locator('.op-md').innerText()).trim(), '涩涩甲正文')

      await gemMsg.locator('button[aria-label="切换模型回答"]').click()
      const gemPicker = page.getByRole('dialog', { name: '切换模型重新回答' })
      await gemPicker.waitFor({ state: 'visible' })
      mockB.enqueueGeminiSuccess({ writeText: '涩涩乙重答正文', expected: 'OK', readId: 'r2', writeId: 'w2' })
      await gemPicker.getByRole('option', { name: /beta-pro/ }).click()
      await page.locator('article.op-msg.is-pending').waitFor({ state: 'hidden', timeout: 15_000 })
      const gemWrap = page.locator('.sp-compare-wrap').last()
      const gemCompare = gemWrap.locator('.sp-compare .sp-version')
      assert.equal(await gemCompare.count(), 2)
      assert.equal((await gemCompare.nth(1).locator('.op-md').innerText()).trim(), '涩涩乙重答正文')
      await gemCompare.nth(1).locator('button.sp-set-context', { hasText: '设为上下文' }).click()
      assert.equal((await gemWrap.locator('.sp-compare-pager-num').innerText()).trim(), '2/2')

      // 切换到 Neon 界面，验证 Neon 的对比卡片、版本列表和复制至新话题
      await switchUiAndTheme(page, { currentUi: 'opus', targetUi: 'neon', theme: 'light' })
      await page.locator('.sprig-neon').waitFor({ state: 'visible' })
      await page.locator('.sp-compare-wrap').last().locator('.sp-compare-pager-num').click()
      const neonVer = page.getByRole('dialog', { name: /同级版本列表/ })
      await neonVer.waitFor({ state: 'visible' })
      await neonVer.getByRole('option', { name: /版本 1/ }).click()
      await neonVer.waitFor({ state: 'hidden' })
      assert.ok((await page.locator('.sp-compare').last().locator('.sp-version.is-context').innerText()).includes('涩涩甲正文'))

      const neonTopicsBefore = await page.locator('.sn-topic-item').count()
      await page.locator('.sp-compare').last().locator('.sp-version.is-context button[aria-label="更多操作"]').click()
      await page.getByRole('menuitem', { name: '复制至新话题' }).click()
      await page.waitForFunction(
        (beforeCount) => document.querySelectorAll('.sn-topic-item').length === beforeCount + 1,
        neonTopicsBefore,
      )

      // 从提问分支时，提问留在新话题输入框，用户确认后再发送。
      for (const ui of ['neon', 'opus']) {
        if (ui === 'opus') await switchUiAndTheme(page, { currentUi: 'neon', targetUi: 'opus' })
        const question = page.locator(ui === 'opus' ? 'article.op-msg.is-user' : 'article.sn-msg-user').last()
        await question.locator('button[aria-label="更多操作"]').click()
        await page.getByRole('menuitem', { name: '复制至新话题' }).click()
        const input = page.locator(ui === 'opus' ? 'form.op-compose textarea' : 'textarea.sn-composer-input')
        assert.equal(await input.inputValue(), ui === 'opus' ? '写一句春天的句子' : '来一段涩涩描写')
      }

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('3. 等待状态含秒数更新、空消息隐藏无效复制/重试、等待时可停止，以及助手右键/长按编辑不切聊天不丢草稿', async () => {
    mockA.reset()
    mockB.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.goto(vite.url, { waitUntil: 'networkidle' })

      const dialog = await openSettingsDialog(page, 'opus')
      await addProvider(dialog, { name: '服务商甲', baseUrl: mockA.baseUrl, apiKey: KEY_A, models: ['alpha-1'] })
      await addAssistant(dialog, { name: '助手一', providerName: '服务商甲', model: 'alpha-1', useNow: true })
      await addAssistant(dialog, { name: '助手二', providerName: '服务商甲', model: 'alpha-1', useNow: false })
      await dialog.locator('button[aria-label="关闭设置"]').click()
      await dialog.waitFor({ state: 'hidden' })

      // 3a. 助手列表右击非当前助手：不切换助手、不丢草稿、不建新话题，点「编辑助手」打开设置
      const composer = page.locator('form.op-compose textarea[aria-label="消息"]')
      await composer.fill('助手一的未发送草稿')
      const topicCountBefore = await page.locator('.op-topic').count()

      await page.locator('.op-asst-main', { hasText: '助手二' }).click({ button: 'right' })
      const asstMenu = page.getByRole('menu', { name: '助手操作菜单' })
      await asstMenu.waitFor({ state: 'visible' })
      assert.equal(await page.locator('.op-asst.is-on .op-asst-name').innerText(), '助手一')
      assert.equal(await composer.inputValue(), '助手一的未发送草稿')

      await asstMenu.getByRole('menuitem', { name: '编辑助手' }).click()
      const editDialog = page.getByRole('dialog', { name: '设置' })
      await editDialog.waitFor({ state: 'visible' })
      await editDialog.locator('button[aria-label="关闭设置"]').click()
      await editDialog.waitFor({ state: 'hidden' })

      assert.equal(await page.locator('.op-asst.is-on .op-asst-name').innerText(), '助手一')
      assert.equal(await composer.inputValue(), '助手一的未发送草稿')
      assert.equal(await page.locator('.op-topic').count(), topicCountBefore)

      // 无需右键的可访问编辑入口同样不切走助手
      await page.locator('button[aria-label="编辑助手 助手二"]').click()
      await editDialog.waitFor({ state: 'visible' })
      await editDialog.locator('button[aria-label="关闭设置"]').click()
      await editDialog.waitFor({ state: 'hidden' })
      assert.equal(await page.locator('.op-asst.is-on .op-asst-name').innerText(), '助手一')
      assert.equal(await composer.inputValue(), '助手一的未发送草稿')

      // 3b. 挂起空首字流：验证友好等待状态、秒数更新（0 秒 -> >=1 秒）、空 pending 不显示复制/重试，并支持停止
      mockA.enqueueHungStream('')
      await page.locator('button.op-send[aria-label="发送"]').click()
      const pendingEl = page.locator('article.op-msg.is-pending .sp-pending')
      await pendingEl.waitFor({ state: 'visible', timeout: 10_000 })
      assert.match(await pendingEl.innerText(), /正在等待回复/)
      assert.match(await pendingEl.innerText(), /\d+\s*秒/)
      // 空 pending 消息不得显示复制和重试按钮
      assert.equal(await page.locator('article.op-msg.is-pending button[aria-label="复制"]').count(), 0)
      assert.equal(await page.locator('article.op-msg.is-pending button[aria-label="重试"]').count(), 0)

      // 等待 1.2 秒确认秒数递增
      await page.waitForTimeout(1200)
      const afterTick = await pendingEl.innerText()
      assert.match(afterTick, /[1-9]\d*\s*秒/, `等待秒数应随时间递增，实际：${afterTick}`)

      // 点击等待条内的停止按钮
      await pendingEl.locator('button.sp-pending-stop').click()
      await page.locator('article.op-msg.is-pending').waitFor({ state: 'hidden', timeout: 10_000 })
      // 空的已停止消息不显示复制，但允许重试
      assert.equal(await page.locator('article.op-msg.is-assistant button[aria-label="复制"]').count(), 0)
      assert.equal(await page.locator('article.op-msg.is-assistant button[aria-label="重试"]').count(), 1)

      // 3c. 切到 Neon 验证助手栏右键编辑同样不切走助手不丢草稿
      await switchUiAndTheme(page, { currentUi: 'opus', targetUi: 'neon', theme: 'dark' })
      await page.locator('.sprig-neon').waitFor({ state: 'visible' })
      const neonInput = page.locator('textarea.sn-composer-input[aria-label="输入消息"]')
      await neonInput.fill('Neon草稿保留检查')
      await page.locator('.sn-rail-item[aria-label="助手二"]').click({ button: 'right' })
      const neonAsstMenu = page.getByRole('menu', { name: '助手操作菜单' })
      await neonAsstMenu.waitFor({ state: 'visible' })
      await neonAsstMenu.getByRole('menuitem', { name: '编辑助手' }).click()
      await editDialog.waitFor({ state: 'visible' })
      await editDialog.locator('button[aria-label="关闭设置"]').click()
      await editDialog.waitFor({ state: 'hidden' })
      assert.equal(await neonInput.inputValue(), 'Neon草稿保留检查')
      assert.equal(await page.locator('.sn-sidebar-assistant-name').innerText(), '助手一')

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })

  it('4. 宽屏 --sp-chat-width 响应（1568 / 1920 / 分支树展开）、长行代码不溢出与手机 390 适配（含截图）', async () => {
    mockA.reset()
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
    try {
      const page = await context.newPage()
      const guards = attachPageGuards(page)
      await page.setViewportSize({ width: 1568, height: 882 })
      await page.goto(vite.url, { waitUntil: 'networkidle' })

      const dialog = await openSettingsDialog(page, 'opus')
      await addProvider(dialog, { name: '服务商甲', baseUrl: mockA.baseUrl, apiKey: KEY_A, models: ['alpha-1'] })
      await addAssistant(dialog, { name: '宽屏助手', providerName: '服务商甲', model: 'alpha-1', useNow: true })
      await dialog.locator('button[aria-label="关闭设置"]').click()
      await dialog.waitFor({ state: 'hidden' })

      const longCode = 'const veryLongIdentifier = "' + 'x'.repeat(220) + '";'
      mockA.enqueueStreamText([
        `宽屏阅读测试段落：在 1568px 和 1920px 宽屏下，消息列与输入框按可用聊天区比例自适应展开，并保持对齐。\n\n\`\`\`ts\n${longCode}\n\`\`\``,
      ], 10)
      await sendAndWait(page, 'opus', '检查宽屏布局和长行代码溢出')

      // Opus 1568×882 默认 90%
      const opus1568 = await page.evaluate(() => {
        const thread = document.querySelector('.op-thread')?.getBoundingClientRect().width ?? 0
        const compose = document.querySelector('.op-compose-box')?.getBoundingClientRect().width ?? 0
        const overflow = document.documentElement.scrollWidth - window.innerWidth
        return { thread, compose, overflow }
      })
      assert.ok(opus1568.thread >= 1080 && opus1568.thread <= 1220, `Opus 1568 宽度应在 1080-1220，实际：${opus1568.thread}`)
      assert.ok(Math.abs(opus1568.thread - opus1568.compose) <= 2, `Opus 消息列与输入框应对齐：${JSON.stringify(opus1568)}`)
      assert.ok(opus1568.overflow <= 1, `Opus 1568 不得横向溢出：${opus1568.overflow}`)
      await maybeShot(page, 'opus-1568-light')

      // 展开分支树时应自适应收窄
      await page.locator('header.op-bar button.op-branch-btn').click()
      await page.locator('aside.op-tree.is-open').waitFor({ state: 'visible' })
      await page.waitForTimeout(260)
      const opus1568Tree = await page.evaluate(() => document.querySelector('.op-thread')?.getBoundingClientRect().width ?? 0)
      assert.ok(opus1568Tree < opus1568.thread - 150, `展开分支树后应自适应收窄：${opus1568Tree} vs ${opus1568.thread}`)
      await page.locator('aside.op-tree button[aria-label="收起分支树"]').click()
      await page.waitForTimeout(260)

      // 响应 --sp-chat-width：100% 和 50%
      await page.evaluate(() => document.documentElement.style.setProperty('--sp-chat-width', '100%'))
      const opus100 = await page.evaluate(() => document.querySelector('.op-thread')?.getBoundingClientRect().width ?? 0)
      assert.ok(opus100 > opus1568.thread + 60, `--sp-chat-width: 100% 应突破原宽度：${opus100} vs ${opus1568.thread}`)
      await page.evaluate(() => document.documentElement.style.setProperty('--sp-chat-width', '50%'))
      const opus50 = await page.evaluate(() => document.querySelector('.op-thread')?.getBoundingClientRect().width ?? 0)
      assert.ok(opus50 < opus1568.thread - 300, `--sp-chat-width: 50% 应收窄：${opus50} vs ${opus1568.thread}`)
      await page.evaluate(() => document.documentElement.style.removeProperty('--sp-chat-width'))

      // Opus 1920×1080 继续增宽
      await page.setViewportSize({ width: 1920, height: 1080 })
      const opus1920 = await page.evaluate(() => ({
        thread: document.querySelector('.op-thread')?.getBoundingClientRect().width ?? 0,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      }))
      assert.ok(opus1920.thread > opus1568.thread + 200, `Opus 1920 应继续增宽：${opus1920.thread} vs ${opus1568.thread}`)
      assert.ok(opus1920.overflow <= 1)
      await maybeShot(page, 'opus-1920-light')

      // Opus 手机 390×844 不受 --sp-chat-width: 50% 影响，且无溢出
      await page.setViewportSize({ width: 390, height: 844 })
      await page.evaluate(() => document.documentElement.style.setProperty('--sp-chat-width', '50%'))
      const opusMobile = await page.evaluate(() => ({
        thread: document.querySelector('.op-thread')?.getBoundingClientRect().width ?? 0,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      }))
      assert.ok(opusMobile.thread >= 340, `Opus 手机竖屏不受 50% 影响，实际：${opusMobile.thread}`)
      assert.ok(opusMobile.overflow <= 1, `Opus 手机长行代码不得溢出：${opusMobile.overflow}`)
      await maybeShot(page, 'opus-mobile-390-light')
      await page.evaluate(() => document.documentElement.style.removeProperty('--sp-chat-width'))

      // 切换 Neon 深色主题并测试 1568 / 1920 / 390
      await page.setViewportSize({ width: 1568, height: 882 })
      await switchUiAndTheme(page, { currentUi: 'opus', targetUi: 'neon', theme: 'dark' })
      await page.locator('.sprig-neon').waitFor({ state: 'visible' })

      const neon1568 = await page.evaluate(() => {
        const stream = document.querySelector('.sn-stream-inner')?.getBoundingClientRect().width ?? 0
        const compose = document.querySelector('.sn-composer')?.getBoundingClientRect().width ?? 0
        const overflow = document.documentElement.scrollWidth - window.innerWidth
        return { stream, compose, overflow }
      })
      assert.ok(neon1568.stream >= 1060 && neon1568.stream <= 1220, `Neon 1568 宽度应在 1060-1220，实际：${neon1568.stream}`)
      assert.ok(Math.abs(neon1568.stream - neon1568.compose) <= 2, `Neon 消息列与输入框应对齐：${JSON.stringify(neon1568)}`)
      assert.ok(neon1568.overflow <= 1, `Neon 1568 不得横向溢出：${neon1568.overflow}`)
      await maybeShot(page, 'neon-1568-dark')

      // Neon 1920×1080
      await page.setViewportSize({ width: 1920, height: 1080 })
      const neon1920 = await page.evaluate(() => ({
        stream: document.querySelector('.sn-stream-inner')?.getBoundingClientRect().width ?? 0,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      }))
      assert.ok(neon1920.stream > neon1568.stream + 200, `Neon 1920 应继续增宽：${neon1920.stream} vs ${neon1568.stream}`)
      assert.ok(neon1920.overflow <= 1)
      await maybeShot(page, 'neon-1920-dark')

      // Neon 390×844 手机竖屏不受 --sp-chat-width: 50% 影响，无溢出
      await page.setViewportSize({ width: 390, height: 844 })
      await page.evaluate(() => document.documentElement.style.setProperty('--sp-chat-width', '50%'))
      const neonMobile = await page.evaluate(() => ({
        stream: document.querySelector('.sn-stream-inner')?.getBoundingClientRect().width ?? 0,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      }))
      assert.ok(neonMobile.stream >= 340, `Neon 手机竖屏不受 50% 影响，实际：${neonMobile.stream}`)
      assert.ok(neonMobile.overflow <= 1, `Neon 手机长行代码不得溢出：${neonMobile.overflow}`)
      await maybeShot(page, 'neon-mobile-390-dark')

      guards.assertClean(getBlockedExternalUrls)
    } finally {
      await context.close()
    }
  })
})
