import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { createIsolatedContext, launchIsolatedBrowser } from './browser.mjs'
import { openAssistants, openSettings } from './ui.mjs'
import { startViteServer } from './vite-server.mjs'

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

const topicTitle = (page) => page.locator('h1.ch-title').innerText()
const focusedLabel = (page) => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.trim() ?? '')

describe('触屏、键盘与确认框（演示数据）', { concurrency: 1 }, () => {
  let vite
  let browser

  before(async () => {
    vite = await startViteServer({ port: await freePort() })
    ;({ browser } = await launchIsolatedBrowser())
  })

  after(async () => {
    await browser?.close()
    await vite?.stop()
  })

  async function withPage(options, run) {
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser, options)
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(8000)
      const errors = []
      page.on('pageerror', (e) => errors.push(e.message))
      await page.goto(`${vite.url}?demo=1`, { waitUntil: 'networkidle', timeout: 120_000 })
      await run(page, context)
      assert.deepEqual(getBlockedExternalUrls(), [])
      assert.deepEqual(errors, [])
    } finally {
      await context.close()
    }
  }
  const phone = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }

  it('1. 手机：点遮罩关闭助手列表，不切换下面的话题，抽屉保持打开', () => withPage(phone, async (page) => {
    const title = await topicTitle(page)
    await page.locator('button[aria-label="打开话题列表"]').tap()
    await page.getByRole('button', { name: /^切换助手，当前/ }).tap()
    const list = page.getByRole('dialog', { name: '切换助手' })
    await list.waitFor({ state: 'visible' })
    const row = await page.locator('.ch-topic-main').nth(2).boundingBox()
    await page.touchscreen.tap(row.x + 40, row.y + row.height / 2)
    await list.waitFor({ state: 'hidden' })
    await page.waitForTimeout(400)
    assert.equal(await topicTitle(page), title)
    assert.equal(await page.locator('aside.ch-side.is-open').count(), 1)
  }))

  it('2. 手机：长按助手打开编辑菜单，松手和迟到的 contextmenu 都不影响下面的话题', () => withPage({ ...phone, viewport: { width: 390, height: 560 } }, async (page, context) => {
    const title = await topicTitle(page)
    await page.locator('button[aria-label="打开话题列表"]').tap()
    await page.getByRole('button', { name: /^切换助手，当前/ }).tap()
    const target = page.locator('.ch-asst-main', { hasText: '通用助手' })
    await target.waitFor({ state: 'visible' })
    await page.waitForTimeout(300)
    const box = await target.boundingBox()
    const point = { x: box.x + 60, y: box.y + box.height / 2 }
    const cdp = await context.newCDPSession(page)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
    const menu = page.getByRole('menu', { name: '助手操作菜单' })
    await menu.waitFor({ state: 'visible' })
    await page.evaluate(({ x, y }) => {
      document.elementFromPoint(x, y)?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }))
    }, point)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await page.waitForTimeout(400)
    assert.equal(await page.getByRole('menu', { name: '话题操作菜单' }).count(), 0)
    assert.equal(await topicTitle(page), title)
    await menu.getByRole('menuitem', { name: '编辑助手' }).tap()
    const dialog = page.getByRole('dialog', { name: '设置' })
    await dialog.waitFor({ state: 'visible' })
    assert.equal(await dialog.getByRole('group', { name: '名称' }).locator('input').inputValue(), '通用助手')
  }))

  it('3. 键盘：助手列表和消息菜单打开后获得焦点，方向键移动，关闭后焦点回到触发按钮', () => withPage({}, async (page) => {
    const trigger = page.getByRole('button', { name: /^切换助手，当前/ })
    await trigger.focus()
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.activeElement?.closest('.ch-asst.is-on'))
    await page.keyboard.press('Escape')
    await page.getByRole('dialog', { name: '切换助手' }).waitFor({ state: 'hidden' })
    assert.match(await focusedLabel(page), /^切换助手/)
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.activeElement?.closest('.ch-asst.is-on'))
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    assert.equal(await trigger.getAttribute('aria-label'), '切换助手，当前 通用助手')

    const list = await openAssistants(page)
    await list.locator('.ch-asst-main', { hasText: '写作搭档' }).click()
    await page.locator('.ch-topic-main').first().click()
    const more = page.locator('article.ch-msg.is-user').first().locator('button[aria-label="更多操作"]')
    await more.focus()
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitem')
    assert.equal(await focusedLabel(page), '复制至新话题')
    await page.keyboard.press('End')
    assert.equal(await focusedLabel(page), '删除消息')
    await page.keyboard.press('Enter')
    const confirm = page.locator('dialog.sp-confirm[open]')
    await confirm.waitFor({ state: 'visible' })
    assert.equal(await focusedLabel(page), '取消')
    await page.keyboard.press('Escape')
    await confirm.waitFor({ state: 'hidden' })
    assert.equal(await focusedLabel(page), '更多操作')
    assert.equal(await page.locator('article.ch-msg.is-user').count(), 2)
  }))

  it('4. 确认框按 Esc 只关闭确认框，点内边距不关闭；重命名时右键不弹话题菜单', () => withPage({}, async (page) => {
    const dialog = await openSettings(page)
    await dialog.getByRole('tab', { name: '助手' }).click()
    await dialog.getByRole('button', { name: '删除', exact: true }).click()
    const confirm = page.locator('dialog.sp-confirm[open]')
    await confirm.waitFor({ state: 'visible' })
    const box = await confirm.boundingBox()
    await page.mouse.click(box.x + 6, box.y + box.height - 6)
    assert.equal(await confirm.count(), 1)
    await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur() })
    await page.keyboard.press('Escape')
    await confirm.waitFor({ state: 'hidden' })
    assert.equal(await dialog.isVisible(), true)
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })

    const row = page.locator('.ch-topic').nth(1)
    await row.locator('.ch-topic-main').click({ button: 'right' })
    await page.getByRole('menuitem', { name: '重命名' }).click()
    const input = page.locator('input[aria-label="话题名称"]')
    await input.click({ button: 'right' })
    assert.equal(await page.getByRole('menu', { name: '话题操作菜单' }).count(), 0)
    await input.fill('不保存的名称')
    await page.keyboard.press('Escape')
    assert.equal((await row.locator('.ch-topic-title').innerText()).trim(), '雨夜来信')
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), '雨夜来信')
  }))

  it('5. 再次点击触发按钮关闭浮层', () => withPage({}, async (page) => {
    const reply = page.locator('article.ch-msg.is-assistant').first()
    await reply.hover()
    for (const [button, layer] of [
      [reply.locator('button[aria-label="更多操作"]'), page.getByRole('menu', { name: '消息更多操作' })],
      [reply.locator('button[aria-label="切换模型回答"]'), page.getByRole('dialog', { name: '切换模型重新回答' })],
      [page.locator('.ch-topic.is-on button[aria-label^="话题操作"]'), page.getByRole('menu', { name: '话题操作菜单' })],
      [page.locator('button.ch-model'), page.getByRole('dialog', { name: '选择当前话题模型' })],
    ]) {
      await button.click()
      await layer.waitFor({ state: 'visible' })
      await button.click()
      await page.waitForTimeout(150)
      assert.equal(await layer.count(), 0)
    }
  }))

  it('6. 助手菜单叠在列表上时，Esc 和点击遮罩每次只关闭一层', () => withPage(phone, async (page) => {
    const title = await topicTitle(page)
    await page.locator('button[aria-label="打开话题列表"]').tap()
    await page.getByRole('button', { name: /^切换助手，当前/ }).tap()
    const list = page.getByRole('dialog', { name: '切换助手' })
    const menu = page.getByRole('menu', { name: '助手操作菜单' })
    const item = list.locator('.ch-asst-main', { hasText: '通用助手' })
    await item.click({ button: 'right' })
    await menu.waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })
    assert.equal(await list.isVisible(), true)
    await page.keyboard.press('Escape')
    await list.waitFor({ state: 'hidden' })
    assert.equal(await page.locator('aside.ch-side.is-open').count(), 1)

    await page.getByRole('button', { name: /^切换助手，当前/ }).tap()
    await item.click({ button: 'right' })
    await menu.waitFor({ state: 'visible' })
    const row = await page.locator('.ch-topic-main').nth(2).boundingBox()
    await page.touchscreen.tap(row.x + 40, row.y + row.height / 2)
    await menu.waitFor({ state: 'hidden' })
    await page.waitForTimeout(300)
    assert.equal(await list.isVisible(), true)
    await page.touchscreen.tap(row.x + 40, row.y + row.height / 2)
    await list.waitFor({ state: 'hidden' })
    await page.waitForTimeout(300)
    assert.equal(await topicTitle(page), title)
  }))

  it('7. 桌面：助手菜单叠在列表上时，点话题或另一个助手只关闭菜单', () => withPage({}, async (page) => {
    const title = await topicTitle(page)
    const list = await openAssistants(page)
    const menu = page.getByRole('menu', { name: '助手操作菜单' })
    const item = (name) => list.locator('.ch-asst-main', { hasText: name })
    // 菜单在光标下方展开，「写作搭档」在它上方，不会被盖住。
    for (const outside of [page.locator('.ch-topic-main').last(), item('写作搭档')]) {
      await item('通用助手').click({ button: 'right' })
      await menu.waitFor({ state: 'visible' })
      const box = await outside.boundingBox()
      await page.mouse.click(box.x + box.width - 20, box.y + box.height / 2)
      await menu.waitFor({ state: 'hidden' })
      await page.waitForTimeout(150)
      assert.equal(await list.isVisible(), true)
      assert.equal(await topicTitle(page), title)
    }
    await item('随手翻译').click()
    await list.waitFor({ state: 'hidden' })
    assert.equal(await page.locator('.ch-asst-current .ch-asst-name').innerText(), '随手翻译')
  }))

  it('8. 设置盖在浮动的分支面板上时，Esc 先关设置；抽屉和面板打开时焦点不落到下面', () => withPage({}, async (page) => {
    await page.locator('button.ch-branch-btn').click()
    const dialog = await openSettings(page)
    await page.setViewportSize({ width: 1000, height: 800 })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(await page.locator('aside.ch-tree.is-open').count(), 1)
    assert.equal(await page.locator('main.ch-main').evaluate((el) => el.inert), true)
    assert.equal(await page.locator('aside.ch-side').evaluate((el) => el.inert), true)
    await page.keyboard.press('Escape')
    await page.locator('aside.ch-tree').waitFor({ state: 'hidden' })
    assert.equal(await page.locator('main.ch-main').evaluate((el) => el.inert), false)

    // 从消息菜单打开面板，关闭后焦点回到「分支」按钮
    await page.locator('article.ch-msg.is-user').first().locator('button[aria-label="更多操作"]').focus()
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'menuitem')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.activeElement?.closest('.ch-tree'))
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => document.activeElement?.classList.contains('ch-branch-btn'))

    await page.setViewportSize({ width: 390, height: 844 })
    await page.locator('button[aria-label="打开话题列表"]').focus()
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.activeElement?.closest('.ch-side'))
    assert.equal(await page.locator('main.ch-main').evaluate((el) => el.inert), true)
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '打开话题列表')
  }))

  it('9. 触屏长按侧栏顶部的当前助手可直接编辑', () => withPage(phone, async (page, context) => {
    await page.locator('button[aria-label="打开话题列表"]').tap()
    await page.waitForTimeout(300)
    const box = await page.locator('.ch-asst-current').boundingBox()
    const cdp = await context.newCDPSession(page)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + 80, y: box.y + box.height / 2 }] })
    const menu = page.getByRole('menu', { name: '助手操作菜单' })
    await menu.waitFor({ state: 'visible' })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await page.waitForTimeout(300)
    assert.equal(await page.getByRole('dialog', { name: '切换助手' }).count(), 0)
    await menu.getByRole('menuitem', { name: '编辑助手' }).tap()
    const dialog = page.getByRole('dialog', { name: '设置' })
    await dialog.waitFor({ state: 'visible' })
    assert.equal(await dialog.getByRole('group', { name: '名称' }).locator('input').inputValue(), '写作搭档')
  }))
})
