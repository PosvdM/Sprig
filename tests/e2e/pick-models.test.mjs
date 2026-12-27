// 从服务商拉取模型后，在选择窗口中勾选要使用的。
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { createIsolatedContext, launchIsolatedBrowser } from './browser.mjs'
import { startMockOpenAI } from './mock-openai.mjs'
import { closeSettings, openPicker, openSettings } from './ui.mjs'
import { startViteServer } from './vite-server.mjs'

const API_KEY = 'sk-sprig-pick-models'
const LISTED = ['claude/opus', 'claude/sonnet', 'codex/luna', ...Array.from({ length: 20 }, (_, i) => `other/model-${String(i + 1).padStart(2, '0')}`)]

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

describe('选择要添加的模型', { concurrency: 1 }, () => {
  let vite
  let mock
  let browser

  before(async () => {
    mock = await startMockOpenAI({ expectedKey: API_KEY })
    vite = await startViteServer({ port: await freePort() })
    ;({ browser } = await launchIsolatedBrowser())
  })

  after(async () => {
    await browser?.close()
    await vite?.stop()
    await mock?.close()
  })

  /** 打开设置，添加一个手动填了 `models` 的服务商。 */
  async function withProvider(options, models, run) {
    mock.reset()
    mock.setModels(LISTED)
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser, options)
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(8000)
      const errors = []
      page.on('pageerror', (e) => errors.push(e.message))
      await page.goto(vite.url, { waitUntil: 'networkidle', timeout: 120_000 })
      const dialog = await openSettings(page)
      await dialog.getByRole('tab', { name: '模型服务' }).click()
      await dialog.getByRole('button', { name: /添加服务商/ }).click()
      await dialog.getByRole('group', { name: '名称' }).locator('input').fill('回环服务')
      await dialog.getByRole('group', { name: '接口地址' }).locator('input').fill(mock.baseUrl)
      await dialog.getByRole('group', { name: 'API Key' }).locator('input').fill(API_KEY)
      for (const model of models) {
        await dialog.getByPlaceholder(/手动填写模型名/).fill(model)
        await dialog.getByPlaceholder(/手动填写模型名/).press('Enter')
      }
      await save(dialog).click()
      await dialog.getByText('已保存', { exact: true }).waitFor()
      await run(page, dialog, context)
      assert.deepEqual(getBlockedExternalUrls(), [])
      assert.deepEqual(errors, [])
    } finally {
      await context.close()
    }
  }

  const save = (dialog) => dialog.locator('footer.sp-actions button.is-primary')
  const chips = async (dialog) => (await dialog.locator('.sp-chip').allInnerTexts()).map((text) => text.replace('×', '').trim())
  const note = (dialog) => dialog.locator('.sp-note').innerText()
  const rows = (picker) => picker.locator('.sp-pick-list label span').allInnerTexts()
  const row = (picker, name) => picker.getByRole('checkbox', { name })
  const height = async (target) => Math.round((await target.boundingBox()).height)
  const focused = (page) => page.evaluate(() => document.activeElement?.getAttribute('aria-label'))

  it('1. 只添加勾选的模型，已添加的预先勾选，取消勾选就移除，重载后保留', () => withProvider({}, ['claude/opus', '手填模型'], async (page, dialog) => {
    let picker = await openPicker(page)
    assert.equal(await focused(page), '搜索模型')
    // 已添加的在最前面，服务商没有列出的手填模型也在
    assert.deepEqual((await rows(picker)).slice(0, 4), ['claude/opus', '手填模型', 'claude/sonnet', 'codex/luna'])
    assert.equal(await picker.getByRole('checkbox', { checked: true }).count(), 2)
    assert.deepEqual(await picker.locator('label', { hasText: '服务商未列出' }).locator('span').allInnerTexts(), ['手填模型'])
    assert.deepEqual(await chips(dialog), ['claude/opus', '手填模型'])

    // 取消和 Esc 都不改动列表，也不关闭设置窗口
    await row(picker, 'codex/luna').check()
    await picker.getByRole('button', { name: '取消' }).click()
    await picker.waitFor({ state: 'hidden' })
    picker = await openPicker(page)
    assert.equal(await row(picker, 'codex/luna').isChecked(), false)
    await row(picker, 'claude/opus').uncheck()
    await page.keyboard.press('Escape')
    await picker.waitFor({ state: 'hidden' })
    assert.equal(await dialog.isVisible(), true)
    assert.deepEqual(await chips(dialog), ['claude/opus', '手填模型'])

    // 搜索不区分大小写，窗口高度不变，「全选」只作用于搜索结果
    picker = await openPicker(page)
    const tall = await height(picker)
    await picker.getByLabel('搜索模型').fill('CLAUDE')
    assert.deepEqual(await rows(picker), ['claude/opus', 'claude/sonnet'])
    assert.equal(await height(picker), tall)
    await picker.getByRole('button', { name: '全选', exact: true }).click()
    assert.equal(await picker.getByRole('status').innerText(), '已选 3 个')
    await picker.getByRole('button', { name: '全不选' }).click()
    assert.equal(await picker.getByRole('status').innerText(), '已选 1 个')
    await row(picker, 'claude/sonnet').check()
    await picker.getByLabel('搜索模型').fill('没有这个')
    await picker.getByText('没有匹配的模型').waitFor()
    assert.equal(await picker.getByRole('button', { name: '全选', exact: true }).isDisabled(), true)
    assert.equal(await height(picker), tall)
    await picker.getByLabel('搜索模型').fill('')
    await row(picker, 'codex/luna').check()
    await picker.getByRole('button', { name: '确定' }).click()
    await picker.waitFor({ state: 'hidden' })
    assert.equal(await note(dialog), '已添加 2 个、移除 1 个模型')
    assert.deepEqual(await chips(dialog), ['手填模型', 'claude/sonnet', 'codex/luna'])
    assert.equal(await save(dialog).isDisabled(), true)

    picker = await openPicker(page)
    await picker.getByRole('button', { name: '确定' }).click()
    await picker.waitFor({ state: 'hidden' })
    assert.equal(await note(dialog), '模型列表没有变化')

    await closeSettings(page)
    await page.getByRole('button', { name: '选择模型' }).first().click()
    const models = page.getByRole('dialog', { name: '选择当前话题模型' })
    await models.waitFor()
    assert.deepEqual(await models.locator('.sp-pop-option-name').filter({ hasNotText: '默认' }).allInnerTexts(), ['手填模型', 'claude/sonnet', 'codex/luna'])
    await page.reload({ waitUntil: 'networkidle' })
    const again = await openSettings(page)
    await again.getByRole('tab', { name: '模型服务' }).click()
    await again.locator('.sp-list button', { hasText: '回环服务' }).click()
    assert.deepEqual(await chips(again), ['手填模型', 'claude/sonnet', 'codex/luna'])
  }))

  it('2. 点击窗口外关闭，从搜索框拖选文字到窗口外不关闭', () => withProvider({}, [], async (page) => {
    const picker = await openPicker(page)
    const search = picker.getByLabel('搜索模型')
    await search.fill('claude')
    const { x, y, height: h } = await search.boundingBox()
    await page.mouse.move(x + 60, y + h / 2)
    await page.mouse.down()
    await page.mouse.move(40, y + h / 2, { steps: 5 })
    await page.mouse.up()
    assert.equal(await picker.isVisible(), true)
    await page.waitForTimeout(500)
    await page.mouse.click(40, 400)
    await picker.waitFor({ state: 'hidden' })
  }))

  it('3. 拉取期间不能增减模型，换到别的服务商或改动地址后作废，有确认框时等它关闭再弹出；服务商没有列出模型时提示手动填写', () => withProvider({}, ['claude/opus'], async (page, dialog) => {
    const picker = page.getByRole('dialog', { name: '选择模型' })
    const button = dialog.getByRole('button', { name: '拉取模型' })
    /** 点「拉取模型」，返回让服务商回答的函数。 */
    const pull = async () => {
      const gate = Promise.withResolvers()
      const done = Promise.withResolvers()
      await page.route(`${mock.baseUrl}/models`, async (route) => {
        await gate.promise
        await route.continue()
        done.resolve()
      }, { times: 1 })
      await button.click()
      return async () => {
        gate.resolve()
        await done.promise
        await page.waitForTimeout(300)
      }
    }
    let answer = await pull()
    const remove = dialog.getByRole('button', { name: '移除 claude/opus' })
    assert.equal(await remove.isDisabled(), true)
    const input = dialog.getByPlaceholder(/手动填写模型名/)
    await input.fill('claude/sonnet')
    assert.equal(await dialog.getByRole('button', { name: '添加', exact: true }).isDisabled(), true)
    await input.fill('')
    await dialog.locator('.sp-list button', { hasText: 'OpenAI 兼容服务' }).click()
    // 不用等前一个服务商回答
    assert.equal(await button.isEnabled(), true)
    await answer()
    assert.equal(await button.isEnabled(), true)
    assert.equal(await picker.count(), 0)
    assert.equal(await dialog.locator('.sp-note').count(), 0)

    await dialog.locator('.sp-list button', { hasText: '回环服务' }).click()
    const address = dialog.getByRole('group', { name: '接口地址' }).locator('input')
    answer = await pull()
    await address.fill(`${mock.baseUrl}/other`)
    assert.equal(await remove.isEnabled(), true)
    await answer()
    assert.equal(await picker.count(), 0)
    await address.fill(mock.baseUrl)
    assert.equal(await picker.count(), 0)
    assert.equal(await button.isEnabled(), true)

    const confirm = page.locator('dialog.sp-confirm[open]:not(.is-models)')
    for (const [ask, keep] of [
      [() => dialog.getByRole('button', { name: '删除', exact: true }).click(), '取消'],
      [async () => { await input.fill('claude/sonnet'); await dialog.getByRole('tab', { name: '助手' }).click() }, '继续编辑'],
    ]) {
      answer = await pull()
      await ask()
      await confirm.waitFor()
      await answer()
      assert.equal(await picker.count(), 0)
      await confirm.getByRole('button', { name: keep }).click()
      await picker.getByRole('button', { name: '取消' }).click()
      await picker.waitFor({ state: 'hidden' })
    }
    await input.fill('')

    mock.setModels([])
    await button.click()
    await dialog.locator('.sp-note.is-error', { hasText: '服务商没有列出模型' }).waitFor()
    assert.deepEqual(await chips(dialog), ['claude/opus'])
  }))

  it('4. 手机：是底部面板，不自动弹键盘，向下拖动关闭；弹出键盘后搜索框、列表和按钮都在键盘上方，横屏也一样', () => withProvider({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }, [], async (page, _dialog, context) => {
    const report = async (height) => {
      await page.evaluate((detail) => { window.dispatchEvent(new CustomEvent('sprig:keyboard', { detail })) }, height)
      await page.waitForTimeout(150)
    }
    const span = async (target) => { const box = await target.boundingBox(); return [Math.round(box.y), Math.round(box.y + box.height)] }
    let picker = await openPicker(page)
    await page.waitForTimeout(400)
    assert.equal(await focused(page), '模型')
    assert.equal((await span(picker))[1], 844)
    const apply = picker.getByRole('button', { name: '确定' })
    await picker.getByLabel('搜索模型').tap()
    await report(336)
    assert.equal((await span(picker))[1], 844 - 336)
    assert.ok((await span(picker))[0] >= 0)
    assert.ok((await span(apply))[1] <= 844 - 336)
    assert.ok(await picker.locator('.sp-pick-list').evaluate((el) => el.clientHeight) > 250)
    await picker.getByLabel('搜索模型').fill('luna')
    assert.equal((await span(picker))[1], 844 - 336)
    await row(picker, 'codex/luna').tap()
    await report(0)

    /** 从 0 到 `bottom` 这一段里，看得见搜索框、按钮和至少 `count` 行模型。 */
    const fits = async (bottom, count) => {
      await page.waitForTimeout(150)
      const parts = { 搜索框: await span(picker.locator('.sp-pick-search')), 列表: await span(picker.locator('.sp-pick-list')), 确定: await span(apply) }
      const line = await picker.locator('.sp-pick-list label').first().evaluate((el) => el.offsetHeight)
      const seen = Object.values(parts).every(([from, to]) => from >= 0 && to <= bottom)
      assert.ok(seen && parts.列表[1] - parts.列表[0] >= line * count, `${bottom}px 高的地方应看得见，实际 ${JSON.stringify(parts)}`)
    }
    // 横屏的手机：iPhone 由原生部分报告键盘的高度
    await picker.getByLabel('搜索模型').fill('')
    await page.setViewportSize({ width: 844, height: 390 })
    await fits(390, 3)
    await report(232)
    await fits(390 - 232, 1.5)
    // 搜索后点一次就勾选。按下时搜索框失去焦点，窗口里的内容不能移位，否则松开时手指下已是别的
    await picker.getByLabel('搜索模型').fill('sonnet')
    await row(picker, 'claude/sonnet').tap()
    assert.equal(await row(picker, 'claude/sonnet').isChecked(), true)
    await picker.getByLabel('搜索模型').fill('')
    await report(0)
    // 旧版 Android WebView 的页面跟着变矮
    await page.setViewportSize({ width: 844, height: 126 })
    await fits(126, 1)
    // 没有键盘也很矮的手机
    await page.setViewportSize({ width: 667, height: 320 })
    await picker.locator('.sp-pick-list').evaluate((el) => el.focus())
    await fits(320, 3)
    await picker.getByLabel('搜索模型').focus()
    await apply.tap()
    await picker.waitFor({ state: 'hidden' })
    await page.setViewportSize({ width: 390, height: 844 })

    // 列表在顶部时，从列表往下拖也能关闭
    await page.waitForTimeout(500)
    picker = await openPicker(page)
    await page.waitForTimeout(400)
    assert.equal(await row(picker, 'codex/luna').isChecked(), true)
    const cdp = await context.newCDPSession(page)
    const touch = (type, ...points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y]) => ({ x, y })) })
    const [, y] = await span(picker.getByLabel('搜索模型'))
    await touch('touchStart', [200, y + 40])
    for (let i = 1; i <= 12; i++) {
      await touch('touchMove', [200, y + 40 + i * 30])
      await page.waitForTimeout(16)
    }
    await touch('touchEnd')
    await picker.waitFor({ state: 'hidden' })
  }))

  it('5. 安卓横屏：键盘只缩小可视区域时，窗口也留在键盘上方', () => withProvider({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true }, [], async (page) => {
    const picker = await openPicker(page)
    await picker.getByLabel('搜索模型').tap()
    await page.evaluate(() => {
      for (const [name, value] of [['height', 158], ['offsetTop', 20]]) Object.defineProperty(visualViewport, name, { configurable: true, value })
      visualViewport.dispatchEvent(new Event('resize'))
    })
    await page.waitForTimeout(150)
    const box = await picker.boundingBox()
    assert.ok(box.y >= 20 && box.y + box.height <= 178, `窗口应在 20 到 178 之间，实际 ${box.y} 到 ${box.y + box.height}`)
    assert.ok(await picker.locator('.sp-pick-list').evaluate((el) => el.clientHeight) > 50)
  }))

  it('6. 新建服务商时填了还没点「添加」的模型名，保存后仍在输入框里', () => withProvider({}, [], async (page, dialog) => {
    await dialog.getByRole('button', { name: /添加服务商/ }).click()
    await dialog.getByRole('group', { name: '接口地址' }).locator('input').fill(mock.baseUrl)
    const input = dialog.getByPlaceholder(/手动填写模型名/)
    await input.fill('claude/opus')
    await save(dialog).click()
    await dialog.locator('.sp-note.is-ok').waitFor()
    assert.equal(await input.inputValue(), 'claude/opus')
    await dialog.getByRole('button', { name: '添加', exact: true }).click()
    assert.deepEqual(await chips(dialog), ['claude/opus'])
    assert.equal(await input.inputValue(), '')
  }))
})
