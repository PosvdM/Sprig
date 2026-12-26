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

/**
 * 用一根手指操作。拖动时每步间隔 `gap` 毫秒，松手前停一会儿就没有速度。
 * 离起点 15px 以内的移动，Chrome 不通知页面，第一步要超过这个距离。
 */
async function finger(context, page) {
  const cdp = await context.newCDPSession(page)
  const send = (type, ...points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y]) => ({ x, y })) })
  return {
    down: (x, y) => send('touchStart', [x, y]),
    drag: async (points, gap = 16) => {
      for (const point of points) {
        await send('touchMove', point)
        if (gap) await page.waitForTimeout(gap)
      }
    },
    up: () => send('touchEnd'),
    cancel: () => send('touchCancel'),
  }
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
    assert.equal(await page.evaluate(() => document.activeElement?.querySelector('.ch-topic-title')?.textContent), '雨夜来信')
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

    // 平时不显示的关闭按钮，按 Tab 移到它上面时显示
    const closeWidth = async () => (await page.locator('.ch-side-close').boundingBox()).width
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.activeElement?.matches('.ch-side'))
    assert.ok(await closeWidth() <= 1)
    await page.keyboard.press('Tab')
    assert.equal(await focusedLabel(page), '关闭')
    assert.ok(await closeWidth() >= 24)
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '打开话题列表')
  }))

  it('9. 触屏长按侧栏底部的当前助手可直接编辑', () => withPage(phone, async (page, context) => {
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

  const drawer = (page) => page.locator('aside.ch-side').evaluate((el) => ({
    right: Math.round(el.getBoundingClientRect().right), width: el.offsetWidth, visible: getComputedStyle(el).visibility === 'visible',
  }))
  const drawerRests = (page, open) => page.waitForFunction((open) => {
    const el = document.querySelector('.ch-side')
    const { left, right } = el.getBoundingClientRect()
    return el.classList.contains('is-open') === open && !el.style.transform && (open ? left === 0 : right <= 0 && getComputedStyle(el).visibility === 'hidden')
  }, open)

  it('10. 手机：右滑拉出话题列表，左滑收回，列表和遮罩跟着手指', () => withPage(phone, async (page, context) => {
    const title = await topicTitle(page)
    const { down, drag, up, cancel } = await finger(context, page)

    // 慢慢拖出不到一半，停住再松手，列表退回去
    await down(120, 400)
    await drag([[140, 401], [180, 403], [260, 405]])
    let now = await drawer(page)
    assert.equal(now.visible, true)
    assert.ok(Math.abs(now.right - 120) <= 2, `列表应跟着手指露出约 120px，实际 ${now.right}`)
    const dim = Number(await page.locator('.ch-scrim.is-side').evaluate((el) => getComputedStyle(el).opacity))
    assert.ok(Math.abs(dim - 120 / now.width) < 0.02, `遮罩应按露出的比例变深，实际 ${dim}`)
    await page.waitForTimeout(160)
    await up()
    await drawerRests(page, false)

    // 拖过一半后打开，下面的聊天区不能操作
    await down(120, 400)
    await drag([[140, 400], [220, 402], [320, 404]])
    await page.waitForTimeout(160)
    await up()
    await drawerRests(page, true)
    assert.equal(await page.locator('main.ch-main').evaluate((el) => el.inert), true)
    await page.waitForFunction(() => document.activeElement?.matches('.ch-side'))
    assert.ok((await page.locator('.ch-side-close').boundingBox()).width <= 1, '滑动打开时不应显示关闭按钮')

    // 在列表上左滑收回，不会点到话题
    const row = await page.locator('.ch-topic-main').nth(2).boundingBox()
    await down(row.x + 200, row.y + 10)
    await drag([[row.x + 180, row.y + 10], [row.x + 100, row.y + 12], [row.x + 10, row.y + 14]])
    now = await drawer(page)
    assert.ok(Math.abs(now.right - (now.width - 170)) <= 2, `列表应跟着手指收回，实际露出 ${now.right}`)
    await page.waitForTimeout(160)
    await up()
    await drawerRests(page, false)
    assert.equal(await topicTitle(page), title)

    // 快速一划，不到一半也打开。点遮罩关闭
    await down(120, 400)
    await drag([[140, 400], [155, 400], [175, 401]], 0)
    await up()
    await drawerRests(page, true)
    await page.touchscreen.tap(375, 420)
    await drawerRests(page, false)

    // 从屏幕左缘起手时多拖一段才露出。系统接手后退回
    await down(8, 400)
    await drag([[28, 400], [48, 401]])
    assert.ok((await drawer(page)).right <= 0)
    await drag([[112, 402]])
    now = await drawer(page)
    assert.ok(Math.abs(now.right - 60) <= 2, `从左缘拖到 112px 时应露出约 60px，实际 ${now.right}`)
    await cancel()
    await drawerRests(page, false)
  }))

  it('11. 手机：上下滚动、横滑对比卡片、在输入框里拖动和打开分支面板时，右滑都不拉出话题列表', () => withPage(phone, async (page, context) => {
    const { down, drag, up } = await finger(context, page)
    const swipe = async (x, y, dy = 0) => {
      await down(x, y)
      await drag([[x + 12, y + dy / 4], [x + 80, y + dy / 2], [x + 160, y + dy]])
      const { visible } = await drawer(page)
      await up()
      await page.waitForTimeout(100)
      assert.equal(visible, false)
      assert.equal(await page.locator('aside.ch-side.is-open').count(), 0)
    }
    await swipe(120, 300, 200)

    await page.getByRole('button', { name: '并排' }).tap()
    const rail = page.locator('.sp-compare')
    const card = await rail.boundingBox()
    const before = await rail.evaluate((el) => el.scrollLeft)
    await swipe(card.x + 60, card.y + 80)
    assert.ok(await rail.evaluate((el) => el.scrollLeft) < before, '横滑应留给对比卡片')

    const input = await page.locator('form.ch-compose textarea').boundingBox()
    await swipe(input.x + 40, input.y + input.height / 2)

    await page.locator('button.ch-branch-btn').tap()
    await page.locator('aside.ch-tree.is-open').waitFor()
    await page.waitForTimeout(260)
    await swipe(120, 400)
  }))

  it('12. 手机：弹出键盘时收起输入框下的选项，对话停在底部，收起键盘后恢复', () => withPage(phone, async (page) => {
    const options = page.locator('.ch-under')
    const gap = () => page.locator('.ch-scroll').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)
    assert.equal(await options.isVisible(), true)
    await page.locator('form.ch-compose textarea').tap()
    await page.setViewportSize({ width: 390, height: 500 })
    await options.waitFor({ state: 'hidden' })
    await page.waitForTimeout(100)
    assert.ok(await gap() < 4)
    await page.setViewportSize({ width: 390, height: 844 })
    await options.waitFor({ state: 'visible' })

    // 没有在打字时，窗口变矮不算弹出键盘
    await page.evaluate(() => document.activeElement.blur())
    await page.setViewportSize({ width: 390, height: 500 })
    await page.waitForTimeout(150)
    assert.equal(await options.isVisible(), true)
  }))
})
