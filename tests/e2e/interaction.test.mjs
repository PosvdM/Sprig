import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { createIsolatedContext, launchIsolatedBrowser } from './browser.mjs'
import { askDeleteMessage, openAssistants, openSettings } from './ui.mjs'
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
  // Chrome 会把页面没接住的右滑当成后退，应用的 WebView 没有这个手势。没有上一页就不会后退。
  await cdp.send('Page.resetNavigationHistory')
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

/**
 * 直接在页面里派发触摸事件，不经过浏览器的手势识别，也不花时间。用来检查时机、15px 以内的移动、取消不了的移动和
 * 没送到的移动。没有被页面取消时返回 true。
 */
async function installTouch(page) {
  await page.evaluate(() => {
    window.fireTouch = (target, type, x, y, cancelable = true) => {
      if (type === 'touchstart') target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', clientX: x, clientY: y }))
      const touch = new Touch({ identifier: 1, target, clientX: x, clientY: y })
      const touches = type === 'touchend' ? [] : [touch]
      return target.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable, touches, targetTouches: touches, changedTouches: [touch] }))
    }
  })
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

  it('4. 确认框按 Esc 只关闭确认框，点内边距不关闭；重命名时右键不弹话题菜单，按回车不切换话题', () => withPage({}, async (page) => {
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

    const current = await topicTitle(page)
    await row.locator('.ch-topic-main').click({ button: 'right' })
    await page.getByRole('menuitem', { name: '重命名' }).click()
    await input.fill('改过的名称')
    await page.keyboard.press('Enter')
    await page.locator('.ch-topic-title', { hasText: '改过的名称' }).waitFor()
    await page.waitForTimeout(100)
    assert.equal(await topicTitle(page), current)
  }))

  it('5. 再次点击触发按钮关闭浮层', () => withPage({}, async (page) => {
    const reply = page.locator('article.ch-msg.is-assistant').first()
    await reply.hover()
    for (const [button, layer] of [
      [reply.locator('button[aria-label="更多操作"]'), page.getByRole('menu', { name: '消息更多操作' })],
      [reply.locator('button[aria-label="切换模型回答"]'), page.getByRole('dialog', { name: '切换模型重新回答' })],
      [page.locator('.ch-topic.is-on button[aria-label^="话题操作"]'), page.getByRole('menu', { name: '话题操作菜单' })],
      [page.locator('button.ch-model'), page.getByRole('dialog', { name: '选择当前话题模型' })],
      [page.locator('button.ch-mode'), page.getByRole('dialog', { name: '对话模式' })],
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

    // 打着字转为横屏，键盘还在
    await page.setViewportSize({ width: 390, height: 500 })
    await options.waitFor({ state: 'hidden' })
    await page.setViewportSize({ width: 844, height: 200 })
    await page.waitForTimeout(150)
    assert.equal(await options.isVisible(), false)
    await page.setViewportSize({ width: 844, height: 390 })
    await options.waitFor({ state: 'visible' })

    // 没有在打字时，窗口变矮不算弹出键盘
    await page.setViewportSize({ width: 390, height: 844 })
    await page.evaluate(() => document.activeElement.blur())
    await page.setViewportSize({ width: 390, height: 500 })
    await page.waitForTimeout(150)
    assert.equal(await options.isVisible(), true)
  }))

  it('13. 手机：编辑末尾的提问时弹出键盘，编辑框留在屏幕里', () => withPage(phone, async (page) => {
    const question = page.locator('article.ch-msg.is-user').last()
    // 停在底部时，这条提问在屏幕上方
    const height = await question.evaluate((el) => {
      const view = document.querySelector('.ch-scroll')
      return Math.round(innerHeight - view.clientHeight + view.scrollHeight - (el.getBoundingClientRect().top - view.getBoundingClientRect().top + view.scrollTop) + 40)
    })
    await page.setViewportSize({ width: 390, height })
    await page.waitForTimeout(100)
    await question.locator('button[aria-label="编辑"]').tap()
    const box = page.locator('.ch-edit')
    await box.waitFor()
    await page.setViewportSize({ width: 390, height: height - 340 })
    await page.waitForTimeout(150)
    const view = await page.locator('.ch-scroll').boundingBox()
    const edit = await box.boundingBox()
    assert.ok(edit.y >= view.y - 1 && edit.y + edit.height <= view.y + view.height + 1, `编辑框应完整留在 ${view.y} 到 ${view.y + view.height} 之间，实际 ${edit.y} 到 ${edit.y + edit.height}`)
    await box.getByRole('button', { name: '取消' }).tap()

    // 编辑框比剩下的地方还高时，露出其中的文本框
    await page.setViewportSize(phone.viewport)
    await page.locator('article.ch-msg.is-assistant').last().locator('button[aria-label="编辑"]').tap()
    await box.locator('textarea').fill(Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 行`).join('\n'))
    await page.locator('.ch-scroll').evaluate((el) => { el.scrollTop = 0 })
    await page.waitForTimeout(100)
    await page.setViewportSize({ width: 390, height: 460 })
    await page.waitForTimeout(150)
    const small = await page.locator('.ch-scroll').boundingBox()
    assert.ok((await box.boundingBox()).height > small.height)
    const text = await box.locator('textarea').boundingBox()
    assert.ok(text.y >= small.y - 1 && text.y + text.height <= small.y + small.height + 1, `文本框应完整留在 ${small.y} 到 ${small.y + small.height} 之间，实际 ${text.y} 到 ${text.y + text.height}`)
  }))

  it('14. 手机：菜单或确认框打开时，以及长按弹出菜单后，滑动都不拖动话题列表', () => withPage(phone, async (page, context) => {
    const { down, drag, up } = await finger(context, page)
    const reply = page.locator('article.ch-msg.is-assistant').last()
    const swipeRight = async () => {
      await down(120, 300)
      await drag([[140, 300], [220, 300], [300, 300]])
      const { visible } = await drawer(page)
      await up()
      await page.waitForTimeout(100)
      assert.equal(visible, false)
      assert.equal(await page.locator('aside.ch-side.is-open').count(), 0)
    }

    await reply.locator('button[aria-label="更多操作"]').tap()
    const menu = page.getByRole('menu', { name: '消息更多操作' })
    await menu.waitFor()
    await swipeRight()
    await page.touchscreen.tap(195, 120)
    await menu.waitFor({ state: 'hidden' })

    const dialog = await askDeleteMessage(page, reply)
    await swipeRight()
    await dialog.getByRole('button', { name: '取消' }).tap()
    await dialog.waitFor({ state: 'hidden' })

    // 长按话题弹出菜单，手指不松开接着左滑
    await page.locator('button[aria-label="打开话题列表"]').tap()
    await drawerRests(page, true)
    const row = await page.locator('.ch-topic-main').nth(2).boundingBox()
    const y = row.y + row.height / 2
    await down(row.x + 200, y)
    const topicMenu = page.getByRole('menu', { name: '话题操作菜单' })
    await topicMenu.waitFor()
    await drag([[row.x + 180, y], [row.x + 100, y], [row.x + 10, y]])
    await up()
    await drawerRests(page, true)
    await topicMenu.getByRole('menuitem', { name: '重命名' }).tap()
    await page.locator('.ch-rename').waitFor()
    await page.keyboard.press('Escape')

    // 已经开始拖动时，停住不动也不会弹出长按菜单
    await installTouch(page)
    await page.evaluate(() => {
      const topic = document.querySelectorAll('.ch-topic-main')[2]
      const { left, top } = topic.getBoundingClientRect()
      window.fireTouch(topic, 'touchstart', left + 200, top + 10)
      window.fireTouch(topic, 'touchmove', left + 192, top + 10)
    })
    await page.waitForTimeout(600)
    assert.equal(await topicMenu.count(), 0)
  }))

  it('15. 手机：拖动收尾时点遮罩立即收起，从左缘重新接住不后退，手指下的内容被换掉后照常收尾，惯性滚动中起手也能拉出，放大后不响应', () => withPage(phone, async (page, context) => {
    await installTouch(page)
    const seen = await page.evaluate(async () => {
      const side = document.querySelector('.ch-side')
      const shown = () => Math.round(side.getBoundingClientRect().right)
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
      const { fireTouch } = window
      const thread = document.querySelector('.ch-thread')

      // 拖过一半松手，打开的动画刚开始就点遮罩
      fireTouch(thread, 'touchstart', 120, 400)
      for (const x of [140, 240, 340]) fireTouch(thread, 'touchmove', x, 400)
      await sleep(120)
      fireTouch(thread, 'touchend', 340, 400)
      await Promise.resolve()
      document.querySelector('.ch-scrim.is-side').click()
      await Promise.resolve()
      const inline = side.style.transform
      await sleep(400)
      const closed = shown() <= 0

      // 拖出 100px 松手退回，马上从左缘重新接住
      fireTouch(thread, 'touchstart', 120, 400)
      for (const x of [140, 240]) fireTouch(thread, 'touchmove', x, 400)
      await sleep(120)
      fireTouch(thread, 'touchend', 240, 400)
      fireTouch(thread, 'touchstart', 10, 500)
      fireTouch(thread, 'touchmove', 30, 500)
      const caught = shown()
      await sleep(120)
      fireTouch(thread, 'touchend', 30, 500)
      await sleep(400)

      // 起手的元素在拖动途中被移除
      const probe = thread.appendChild(document.createElement('p'))
      fireTouch(probe, 'touchstart', 120, 400)
      fireTouch(probe, 'touchmove', 140, 400)
      probe.remove()
      for (const x of [240, 340]) fireTouch(probe, 'touchmove', x, 400)
      const followed = shown()
      await sleep(120)
      fireTouch(probe, 'touchend', 340, 400)
      return { inline, closed, caught, followed }
    })
    assert.equal(seen.inline, '')
    assert.equal(seen.closed, true)
    assert.ok(Math.abs(seen.caught - 100) <= 2, `重新接住时应从约 100px 接着走，实际 ${seen.caught}`)
    assert.ok(Math.abs(seen.followed - 200) <= 2, `元素移除后应继续跟着手指，实际 ${seen.followed}`)
    await drawerRests(page, true)
    await page.touchscreen.tap(375, 420)
    await drawerRests(page, false)

    // 打断惯性滚动时触摸取消不了，多拖 24px 后照样拉出。页面自己滚动了就退回去
    const loose = await page.evaluate(async () => {
      const side = document.querySelector('.ch-side')
      const shown = () => Math.round(side.getBoundingClientRect().right)
      const { fireTouch } = window
      const thread = document.querySelector('.ch-thread')
      const pull = () => {
        fireTouch(thread, 'touchstart', 120, 400, false)
        for (const x of [140, 240, 340]) fireTouch(thread, 'touchmove', x, 400, false)
        return shown()
      }
      const dragged = pull()
      document.querySelector('.ch-scroll').dispatchEvent(new Event('scroll'))
      fireTouch(thread, 'touchend', 340, 400)
      await new Promise((resolve) => setTimeout(resolve, 400))
      const afterScroll = shown()
      pull()
      fireTouch(thread, 'touchend', 340, 400)
      return { dragged, afterScroll }
    })
    assert.ok(Math.abs(loose.dragged - 176) <= 2, `应露出约 176px，实际 ${loose.dragged}`)
    assert.ok(loose.afterScroll <= 0)
    await drawerRests(page, true)
    await page.touchscreen.tap(375, 420)
    await drawerRests(page, false)

    // 放大后一根手指用来移动画面
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 })
    await page.waitForFunction(() => visualViewport.scale > 1.5)
    const { down, drag, up } = await finger(context, page)
    await down(120, 400)
    await drag([[140, 400], [220, 400], [320, 400]])
    const { visible } = await drawer(page)
    await up()
    assert.equal(visible, false)
    assert.equal(await page.locator('aside.ch-side.is-open').count(), 0)
  }))

  it('16. 手机：设置先列出各项，点进去后可返回；从别处的入口打开时直接进入对应的一项；折叠屏开合时停在原处', () => withPage(phone, async (page) => {
    const dialog = await openSettings(page)
    const title = () => dialog.locator('h2').first().innerText()
    const tabs = dialog.getByRole('tab')
    assert.equal(await title(), '设置')
    assert.equal(await tabs.count(), 5)
    for (const tab of await tabs.all()) {
      const { x, width } = await tab.boundingBox()
      assert.ok(x >= 0 && x + width <= 390, '每一项都应完整显示在屏幕里')
    }
    await dialog.getByRole('tab', { name: '外观' }).tap()
    assert.equal(await title(), '外观')
    assert.equal(await tabs.count(), 0)
    // 换页后焦点仍在窗口里，按 Tab 到返回按钮
    assert.ok(await dialog.evaluate((el) => el === document.activeElement))
    await page.keyboard.press('Tab')
    assert.equal(await focusedLabel(page), '返回设置列表')
    await page.keyboard.press('Enter')
    assert.equal(await title(), '设置')
    await dialog.getByRole('button', { name: '关闭设置' }).tap()

    await page.locator('.ch-model').tap()
    await page.getByRole('button', { name: '配置模型与服务商' }).tap()
    assert.equal(await title(), '模型服务')
    // 展开折叠屏后，分类和内容并排
    await page.setViewportSize({ width: 820, height: 844 })
    await dialog.getByRole('tab', { name: '模型服务', selected: true }).waitFor()
    assert.equal(await dialog.getByRole('button', { name: '返回设置列表' }).count(), 0)
    await dialog.getByRole('button', { name: '关闭设置' }).tap()

    // 展开时打开设置，停在第一项。合上后仍在这一项，没保存的内容还在，可以接着输入
    await openSettings(page)
    const name = dialog.getByRole('group', { name: '名称' }).locator('input')
    await name.fill('没保存的名称')
    await page.setViewportSize(phone.viewport)
    await dialog.getByRole('button', { name: '返回设置列表' }).waitFor()
    assert.equal(await title(), '模型服务')
    assert.equal(await name.inputValue(), '没保存的名称')
    assert.ok(await name.evaluate((el) => el === document.activeElement))

    // 输入框正好在底部固定的保存栏后面，获得焦点后移到它上面
    await page.setViewportSize({ width: 390, height: 480 })
    const last = dialog.locator('.sp-body input').last()
    const covered = () => last.evaluate((el) => el.getBoundingClientRect().bottom > el.closest('.sp-dialog').querySelector('.sp-actions').getBoundingClientRect().top)
    await last.evaluate((el) => {
      const body = el.closest('.sp-body')
      body.scrollTop += el.getBoundingClientRect().bottom - body.getBoundingClientRect().bottom + 4
    })
    assert.equal(await covered(), true)
    await last.evaluate((el) => el.focus())
    assert.equal(await covered(), false)
  }))

  it('17. 手机：系统返回键每次关闭最后打开的一层', () => withPage(phone, async (page) => {
    // 返回键由安卓应用通知页面，这里直接调用收到通知后运行的函数
    const back = () => page.evaluate(async () => (await import('/src/shared/useBack.ts')).goBack())
    const dialog = await openSettings(page)
    const title = () => dialog.locator('h2').first().innerText()
    await dialog.getByRole('tab', { name: '外观' }).tap()
    assert.equal(await title(), '外观')
    await back()
    assert.equal(await title(), '设置')
    await back()
    await dialog.waitFor({ state: 'hidden' })

    await page.locator('button[aria-label="打开话题列表"]').tap()
    await drawerRests(page, true)
    const assistants = await openAssistants(page)
    // 弹出后马上又点同一处会算成连点
    await page.waitForTimeout(500)
    await back()
    await assistants.waitFor({ state: 'hidden' })
    await drawerRests(page, true)
    await back()
    await drawerRests(page, false)

    // 从选择面板进入设置后，面板已经关了，返回只处理设置
    await page.locator('.ch-model').tap()
    await page.getByRole('button', { name: '配置模型与服务商' }).tap()
    assert.equal(await title(), '模型服务')
    await back()
    await back()
    await dialog.waitFor({ state: 'hidden' })

    const confirm = await askDeleteMessage(page, page.locator('article.ch-msg.is-assistant').last())
    await back()
    await confirm.waitFor({ state: 'hidden' })

    await page.locator('.ch-branch-btn').tap()
    const tree = page.locator('.ch-scrim.is-tree')
    await tree.waitFor()
    await back()
    await tree.waitFor({ state: 'detached' })

    // 打开着浮层时旋转屏幕，先后顺序不变。改完尺寸后，页面可能还没切换布局，等侧栏的遮罩出现或消失
    const landscape = { width: 844, height: 390 }
    const rotate = async (viewport) => {
      await page.setViewportSize(viewport)
      await page.locator('.ch-scrim.is-side').waitFor({ state: viewport === landscape ? 'detached' : 'attached' })
    }
    await page.locator('button[aria-label="打开话题列表"]').tap()
    await drawerRests(page, true)
    const list = await openAssistants(page)
    await rotate(landscape)
    await rotate(phone.viewport)
    await back()
    await list.waitFor({ state: 'hidden' })
    await drawerRests(page, true)
    await back()
    await drawerRests(page, false)

    await rotate(landscape)
    await openSettings(page)
    await dialog.getByRole('button', { name: '删除', exact: true }).tap()
    await confirm.waitFor()
    await rotate(phone.viewport)
    await back()
    await confirm.waitFor({ state: 'hidden' })
    assert.equal(await title(), '模型服务')
  }))

  it('18. 手机：菜单和确认框也是底部面板，向下拖动关闭，拖得不远时弹回，列表没到顶时先滚动', () => withPage({ ...phone, viewport: { width: 390, height: 560 } }, async (page, context) => {
    const { down, drag, up } = await finger(context, page)
    const x = 195
    const pull = async (y, ...steps) => {
      await down(x, y)
      await drag(steps.map((dy) => [x, y + dy]))
    }
    /** 很快地一划。每步之间不等待，等待的时间常比要求的长，会慢到不算快。 */
    const flick = async (y, ...steps) => {
      await down(x, y)
      await drag(steps.map((dy) => [x, y + dy]), 0)
      await up()
    }
    const reply = page.locator('article.ch-msg.is-assistant').last()
    const menu = page.getByRole('menu', { name: '消息更多操作' })
    const openMenu = async () => {
      await reply.locator('button[aria-label="更多操作"]').tap()
      await menu.waitFor()
      await page.waitForTimeout(300)
      return menu.boundingBox()
    }
    const box = await openMenu()
    assert.equal(Math.round(box.y + box.height), 560, '面板贴着屏幕底边')
    assert.ok((await menu.innerText()).startsWith('门口响了两下'), '标题是这条消息的开头')

    // 拖得不远，停住再松手
    await pull(box.y + 10, 20, 40, 60)
    assert.ok(Math.abs((await menu.boundingBox()).y - box.y - 40) <= 2, '面板跟着手指')
    await page.waitForTimeout(160)
    await up()
    await page.waitForTimeout(300)
    assert.equal((await menu.boundingBox()).y, box.y)

    // 很快地往下一划
    await flick(box.y + 10, 20, 50, 80)
    await menu.waitFor({ state: 'hidden' })

    // 慢慢拖过三分之一，也可以从遮罩上往下拖
    const again = await openMenu()
    await pull(again.y - 60, 20, 60, 20 + Math.ceil(again.height / 3) + 5)
    await page.waitForTimeout(160)
    await up()
    await menu.waitFor({ state: 'hidden' })

    // 列表还能往上滚时，往下拖只滚列表
    await page.locator('.ch-under .sp-effort').tap()
    const effort = page.getByRole('dialog', { name: '思考等级' })
    await effort.waitFor()
    await page.waitForTimeout(300)
    const list = effort.locator('.sp-pop-body')
    const top = () => list.evaluate((el) => el.scrollTop)
    await list.evaluate((el) => { el.scrollTop = 20 })
    assert.equal(await top(), 20)
    const { y } = await list.boundingBox()
    await pull(y + 40, 30, 60, 90)
    await page.waitForTimeout(160)
    await up()
    await page.waitForTimeout(300)
    assert.equal(await effort.count(), 1)
    assert.equal(await top(), 0)
    await flick(y + 40, 20, 60, 100)
    await effort.waitFor({ state: 'hidden' })

    // 确认框往下拖等于取消
    const count = await page.locator('article.ch-msg').count()
    const confirm = await askDeleteMessage(page, reply)
    await page.waitForTimeout(300)
    const ask = await confirm.boundingBox()
    assert.equal(Math.round(ask.y + ask.height), 560)
    await flick(ask.y + 10, 20, 60, 100)
    await confirm.waitFor({ state: 'hidden' })
    assert.equal(await page.locator('article.ch-msg').count(), count)

    // 窗口很矮时，菜单和确认框自己滚动，往下拖也先滚动
    await openMenu()
    await page.setViewportSize({ width: 390, height: 200 })
    await pull(180, -20, -60, -100)
    await up()
    await page.waitForTimeout(300)
    const remove = menu.getByRole('menuitem', { name: '删除消息' })
    const last = await remove.boundingBox()
    assert.ok(last.height >= 48 && last.y + last.height <= 200, `最后一项应露出来，实际到 ${last.y + last.height}`)
    await remove.tap()
    await confirm.waitFor()
    await page.setViewportSize({ width: 390, height: 160 })
    await page.waitForTimeout(300)
    const scrolled = () => confirm.evaluate((el) => el.scrollTop)
    await confirm.evaluate((el) => { el.scrollTop = 30 })
    assert.equal(await scrolled(), 30)
    await pull(100, 20, 50, 80)
    await page.waitForTimeout(160)
    await up()
    await page.waitForTimeout(300)
    assert.equal(await confirm.count(), 1)
    assert.equal(await scrolled(), 0)
  }))

  it('19. 手机：画面卡顿时丢了几次移动，按松手的位置开合；点按时手指略有移动，点击照常', () => withPage(phone, async (page) => {
    await installTouch(page)
    const fire = (selector, ...events) => page.evaluate(async ([selector, events]) => {
      const target = document.querySelector(selector)
      let kept
      for (const [type, x, y] of events) {
        if (type === 'wait') await new Promise((resolve) => setTimeout(resolve, x))
        else kept = window.fireTouch(target, type, x, y)
      }
      return kept
    }, [selector, events])

    // 只收到开头的一次移动，露出不到一半，但一直在往右
    await fire('.ch-scroll', ['touchstart', 150, 400], ['touchmove', 170, 400], ['wait', 150], ['touchend', 290, 400])
    await drawerRests(page, true)
    // 一次移动也没收到
    await fire('.ch-side', ['touchstart', 250, 400], ['wait', 60], ['touchend', 60, 400])
    await drawerRests(page, false)
    await fire('.ch-scroll', ['touchstart', 150, 400], ['touchend', 170, 640])
    await drawerRests(page, false)
    assert.equal(await fire('.ch-scroll', ['touchstart', 150, 400], ['touchend', 170, 404]), true, '不拦下点击')
    await drawerRests(page, false)

    await page.locator('.ch-model').tap()
    const models = page.getByRole('dialog', { name: '选择当前话题模型' })
    await models.waitFor()
    await page.waitForTimeout(300)
    assert.equal(await fire('.sp-pop-title', ['touchstart', 150, 600], ['touchend', 150, 620]), true, '不拦下点击')
    assert.equal(await models.count(), 1)

    // 面板正在弹回时重新按住，从当时的位置接着拖
    const regrab = await page.evaluate(async () => {
      const title = document.querySelector('.sp-pop-title')
      const top = () => title.closest('.sp-pop').getBoundingClientRect().top
      const rest = top()
      window.fireTouch(title, 'touchstart', 150, 600)
      window.fireTouch(title, 'touchmove', 150, 660)
      await new Promise((resolve) => setTimeout(resolve, 150))
      window.fireTouch(title, 'touchend', 150, 660)
      const before = top()
      window.fireTouch(title, 'touchstart', 150, 660)
      window.fireTouch(title, 'touchmove', 150, 670)
      const after = top()
      await new Promise((resolve) => setTimeout(resolve, 150))
      window.fireTouch(title, 'touchend', 150, 670)
      return { pulled: Math.round(before - rest), jump: Math.round(after - before) }
    })
    assert.deepEqual(regrab, { pulled: 36, jump: 0 })
    await page.waitForTimeout(300)
    assert.equal(await models.count(), 1)

    await fire('.sp-pop-title', ['touchstart', 150, 600], ['touchend', 150, 760])
    await models.waitFor({ state: 'hidden' })
  }))

  it('20. 手机：弹出键盘时，底部面板和设置窗口留在键盘上方', () => withPage(phone, async (page) => {
    const keyboard = (top = 0, height = 336) => overlayKeyboard(page, top, height)
    const noKeyboard = () => overlayKeyboard(page)
    await page.locator('.ch-model').tap()
    const models = page.getByRole('dialog', { name: '选择当前话题模型' })
    await models.waitFor()
    await page.waitForTimeout(300)
    assert.equal((await span(models))[1], 844)
    await keyboard()
    assert.equal((await span(models))[1], 844 - 336)
    // 剩下的地方放不下整个列表
    await keyboard(200, 624)
    const [above, below] = await span(models)
    assert.equal(below, 844 - 624 + 200)
    assert.ok(above >= 200, `面板顶部应在可视区域内，实际 ${above}`)
    await noKeyboard()
    assert.equal((await span(models))[1], 844)
    await page.keyboard.press('Escape')
    await models.waitFor({ state: 'hidden' })

    const dialog = await openSettings(page)
    await dialog.getByRole('tab', { name: '模型服务' }).tap()
    const last = dialog.locator('.sp-body input').last()
    const shows = async () => {
      await page.waitForTimeout(100)
      return last.evaluate((el) => { const { left, top, bottom } = el.getBoundingClientRect(); return [top + 3, bottom - 3].every((y) => document.elementFromPoint(left + 20, y) === el) })
    }
    await last.evaluate((el) => { el.focus(); el.scrollIntoView({ block: 'end' }) })
    await keyboard(200)
    assert.deepEqual(await span(dialog), [200, 844 - 336 + 200])
    assert.equal(await shows(), true)
    await noKeyboard()
    assert.deepEqual(await span(dialog), [0, 844])

    // 分屏时窗口不高，键盘上方只剩一小条，保存栏跟着内容滚动
    await page.setViewportSize({ width: 390, height: 520 })
    await keyboard(0, 260)
    assert.deepEqual(await span(dialog), [0, 260])
    assert.equal(await dialog.locator('.sp-actions').evaluate((el) => getComputedStyle(el).position), 'static')
    assert.equal(await shows(), true)
    await noKeyboard()

    // 横屏时由原生让出键盘的位置，网页只剩一小条
    await page.setViewportSize({ width: 667, height: 351 })
    await page.setViewportSize({ width: 667, height: 160 })
    assert.equal(await shows(), true)
    await page.setViewportSize({ width: 914, height: 160 })
    assert.equal(await shows(), true)
  }))

  it('21. 手机：连点时，后面几下不会点中刚弹出的面板和确认框，也不会点中关闭后露出来的按钮，画面卡住时也一样', () => withPage(phone, async (page, context) => {
    const { down, up } = await finger(context, page)
    /**
     * 在同一处连点 0.6 秒。和真手机一样，不等页面处理完就点下一次：画面卡住时，几次触摸先一起送到，点击随后才来。
     * `frozen` 是画面从什么时候开始卡住。
     */
    const tapFast = async (x, y, frozen) => {
      await page.waitForTimeout(600)
      await page.evaluate((frozen) => {
        const busy = () => {
          const end = performance.now() + 600
          while (performance.now() < end);
        }
        if (frozen === '点之前') setTimeout(busy)
        // 第一下过 600ms 才处理完，再过 600ms 才画出来
        if (frozen === '点中后') window.addEventListener('click', () => { requestAnimationFrame(busy); busy() }, { capture: true, once: true })
      }, frozen)
      const sent = []
      const tap = () => sent.push(down(x, y), up())
      for (let i = 0; i < 12; i++) {
        tap()
        await page.waitForTimeout(50)
      }
      // 等得久了，新内容刚画出来时又点了一下
      if (frozen === '点中后') {
        await page.waitForTimeout(650)
        tap()
      }
      await Promise.all(sent)
      await page.waitForTimeout(300)
    }
    /** 上下两层重叠处的高度。不重叠的话，这项检查没有意义。 */
    const overlap = (a, b) => {
      const [top, bottom] = [Math.max(a.y, b.y), Math.min(a.y + a.height, b.y + b.height)]
      assert.ok(bottom > top, `两处应重叠，实际相距 ${top - bottom}`)
      return (top + bottom) / 2
    }
    const messages = page.locator('article.ch-msg')
    const total = await messages.count()
    const confirm = page.locator('dialog.sp-confirm[open]')
    const models = page.getByRole('dialog', { name: '选择当前话题模型' })
    const button = await page.locator('.ch-model').boundingBox()
    const x = button.x + button.width / 2
    const menuItem = page.getByRole('menuitem', { name: '删除消息' })
    const openMenu = async () => {
      await page.locator('article.ch-msg.is-user').last().locator('button[aria-label="更多操作"]').tap()
      await page.waitForTimeout(300)
    }

    // 先慢慢点一遍，记下各个按钮的位置
    await openMenu()
    const item = await menuItem.boundingBox()
    await menuItem.tap()
    await page.waitForTimeout(600)
    const cancel = await confirm.getByRole('button', { name: '取消' }).boundingBox()
    const remove = await confirm.getByRole('button', { name: '删除' }).boundingBox()
    await confirm.getByRole('button', { name: '取消' }).tap()
    await page.waitForTimeout(600)

    for (const frozen of ['', '点之前', '点中后']) {
      const when = frozen ? `画面在${frozen}卡住` : '平时'
      // 「删除消息」和确认框的「删除」
      await openMenu()
      await tapFast(remove.x + remove.width / 2, overlap(item, remove), frozen)
      assert.deepEqual([await confirm.count(), await messages.count()], [1, total], when)
      // 「取消」和下面的模型按钮
      await tapFast(x, overlap(button, cancel), frozen)
      assert.deepEqual([await confirm.count(), await models.count()], [0, 0], when)
    }

    // 「在分支树中查看」左端和分支面板左边露出的遮罩
    await openMenu()
    const inTree = await page.getByRole('menuitem', { name: '在分支树中查看' }).boundingBox()
    await tapFast(40, inTree.y + inTree.height / 2)
    const tree = page.locator('.ch-scrim.is-tree')
    assert.equal(await tree.count(), 1)
    await page.waitForTimeout(600)
    await page.touchscreen.tap(40, inTree.y + inTree.height / 2)
    await tree.waitFor({ state: 'detached' })

    // 模型按钮和列表末尾的「配置模型与服务商」
    const settings = page.getByRole('dialog', { name: '设置' })
    await tapFast(x, button.y + button.height / 2)
    assert.deepEqual([await models.count(), await settings.count()], [1, 0])

    // 列表里的模型和下面的输入框
    const input = await page.locator('form.ch-compose textarea').boundingBox()
    await tapFast(195, overlap(input, await models.getByRole('option').first().boundingBox()))
    assert.equal(await models.count(), 0)
    assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), 'TEXTAREA', '输入框不获得焦点')

    // 隔开再点照常打开设置
    for (let i = 0; i < 2; i++) {
      await page.waitForTimeout(600)
      await page.touchscreen.tap(x, button.y + button.height / 2)
    }
    await settings.waitFor()

    // 设置里的「删除」和确认框的「取消」
    const removeProvider = await settings.getByRole('button', { name: '删除', exact: true }).boundingBox()
    await tapFast(removeProvider.x + removeProvider.width / 2, overlap(removeProvider, cancel))
    assert.equal(await confirm.count(), 1)
  }))

  it('22. 连点侧栏开关时，后面几下不会点中「新话题」，收起时也不会点中露出来的按钮', async () => {
    const within = (box, x, y) => x > box.x && x < box.x + box.width && y > box.y && y < box.y + box.height
    const middle = (box) => [box.x + box.width / 2, box.y + box.height / 2]

    await withPage(phone, async (page, context) => {
      const { down, up } = await finger(context, page)
      const tapFast = async (x, y) => {
        const sent = []
        for (let i = 0; i < 4; i++) {
          sent.push(down(x, y), up())
          await page.waitForTimeout(80)
        }
        await Promise.all(sent)
      }
      const topics = page.locator('.ch-topic')
      const total = await topics.count()
      const [x, y] = middle(await page.locator('button[aria-label="打开话题列表"]').boundingBox())
      await tapFast(x, y)
      await drawerRests(page, true)
      assert.equal(await topics.count(), total)
      const create = page.getByRole('button', { name: '新话题' })
      assert.ok(within(await create.boundingBox(), x, y), '「新话题」应在开关的位置，否则这项检查没有意义')

      // 抽屉右边遮罩下面的「更多操作」
      const side = await page.locator('.ch-side').boundingBox()
      const under = (await page.locator('article button[aria-label="更多操作"]').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON())))
        .find((box) => box.x > side.x + side.width && box.y > 60 && box.y + box.height < 700)
      assert.ok(under, '遮罩下面应有「更多操作」')
      await page.waitForTimeout(600)
      await tapFast(...middle(under))
      await drawerRests(page, false)
      assert.equal(await page.getByRole('menu').count(), 0)

      // 隔开再点照常新建话题
      await page.waitForTimeout(600)
      await page.touchscreen.tap(x, y)
      await drawerRests(page, true)
      await page.waitForTimeout(600)
      await page.touchscreen.tap(x, y)
      await drawerRests(page, false)
      assert.equal(await topics.count(), total + 1)
    })

    // 桌面上双击「展开侧栏」
    await withPage({}, async (page) => {
      const topics = page.locator('.ch-topic')
      const total = await topics.count()
      await page.getByRole('button', { name: '收起侧栏' }).click()
      const open = page.getByRole('button', { name: '展开侧栏' })
      await open.waitFor()
      await page.waitForTimeout(600)
      const [x, y] = middle(await open.boundingBox())
      await page.mouse.dblclick(x, y, { delay: 40 })
      await page.waitForTimeout(600)
      assert.ok(within(await page.getByRole('button', { name: '新话题' }).boundingBox(), x, y))
      assert.equal(await topics.count(), total)
      await page.mouse.click(x, y)
      await page.waitForTimeout(300)
      assert.equal(await topics.count(), total + 1)
    })
  })
  /** 用假的可视区域代替安卓的键盘，`top` 是被推出屏幕的高度，`height` 是键盘的高度，不给时收起。 */
  const overlayKeyboard = (page, top = 0, height = 0) => page.evaluate(([top, height]) => {
    const vv = window.visualViewport
    delete vv.height
    delete vv.offsetTop
    if (height) {
      Object.defineProperty(vv, 'height', { configurable: true, value: innerHeight - height })
      Object.defineProperty(vv, 'offsetTop', { configurable: true, value: top })
    }
    vv.dispatchEvent(new Event('resize'))
  }, [top, height])
  /** iOS 上由原生部分报告键盘盖住的高度，网页的大小和可视区域都不变。 */
  const report = async (page, height) => {
    await page.evaluate((detail) => { window.dispatchEvent(new CustomEvent('sprig:keyboard', { detail })) }, height)
    await page.waitForTimeout(150)
  }
  /** 去掉演示模式的横条和外框，界面和应用里一样占满屏幕，高度可以改。 */
  const withoutDemoFrame = (page) => page.evaluate(() => {
    document.querySelector('.sp-demo-badge').style.display = 'none'
    document.querySelector('.sp-demo-frame').className = ''
  })
  const span = async (target) => { const box = await target.boundingBox(); return [Math.round(box.y), Math.round(box.y + box.height)] }
  /** 输入框的上下边缘都露在外面，没有被盖住，也没有滚出去。 */
  const shows = (target) => target.evaluate((el) => {
    const { left, top, bottom } = el.getBoundingClientRect()
    return [top + 3, bottom - 3].every((y) => document.elementFromPoint(left + 20, y) === el)
  })

  it('话题提示词：安卓横屏键盘和 iPhone 顶部安全区不遮挡编辑器和保存按钮', () => withPage(phone, async page => {
    await withoutDemoFrame(page)
    await page.locator('.ch-prompt-btn').tap()
    const dialog = page.getByRole('dialog', { name: '话题系统提示词' })
    await dialog.getByRole('radio', { name: '自定义' }).tap()
    const input = dialog.getByRole('textbox')
    const save = dialog.getByRole('button', { name: '保存' })
    await input.fill('正在编辑')
    const check = async (top, bottom) => {
      await dialog.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)))
      const [y, end] = await span(dialog)
      assert.ok(y >= top && end <= bottom, `弹窗范围 ${y} 到 ${end}，可用范围 ${top} 到 ${bottom}`)
      for (const field of [input, save]) assert.ok(await shows(field), `控件被遮挡：${await span(field)}`)
      assert.equal(await input.inputValue(), '正在编辑')
    }
    await page.setViewportSize({ width: 844, height: 390 })
    await overlayKeyboard(page, 0, 220)
    await check(0, 170)
    await overlayKeyboard(page)
    await page.setViewportSize({ width: 667, height: 160 })
    await check(0, 160)
    await page.setViewportSize(phone.viewport)
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34 } })
    await report(page, 336)
    await check(59, 844 - 336)
    assert.ok((await span(save))[1] >= 844 - 336 - 16)
  }))

  it('23. iPhone：按原生报告的高度让到键盘上方，聊天、重命名、底部面板和设置里正在输入的框都看得见', () => withPage(phone, async (page) => {
    await withoutDemoFrame(page)
    const chat = page.locator('.chat')
    const options = page.locator('.ch-under')
    const gap = () => page.locator('.ch-scroll').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)
    await page.locator('form.ch-compose textarea').tap()
    await report(page, 375)
    assert.deepEqual(await span(chat), [0, 844 - 375])
    const [, bottom] = await span(page.locator('.ch-compose-box'))
    assert.ok(bottom <= 844 - 375 && bottom > 844 - 375 - 16, `输入框应贴着键盘，实际底边 ${bottom}`)
    assert.equal((await span(page.locator('.ch-bar')))[0], 0)
    assert.equal(await options.isVisible(), false)
    assert.ok(await gap() < 4)
    // 换成矮一些的键盘
    await report(page, 300)
    assert.deepEqual(await span(chat), [0, 844 - 300])
    assert.ok(await gap() < 4)
    await report(page, 0)
    assert.deepEqual(await span(chat), [0, 844])
    assert.equal(await options.isVisible(), true)

    // 接着实体键盘时只露出一条工具栏，它已经盖住底部安全区
    const cdp = await page.context().newCDPSession(page)
    const below = async () => (await span(chat))[1] - (await span(options))[1]
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 34 } })
    assert.equal(await below(), 34 + 6)
    await report(page, 44)
    assert.deepEqual(await span(chat), [0, 844 - 44])
    assert.equal(await below(), 6)
    await report(page, 0)
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: {} })

    // 横屏时键盘上方放不下长草稿，压缩文本框，发送按钮仍看得见
    const text = page.locator('form.ch-compose textarea')
    const send = page.locator('.ch-send')
    await page.setViewportSize({ width: 844, height: 390 })
    await text.fill(Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 行`).join('\n'))
    await report(page, 232)
    assert.ok((await span(send))[1] <= 390 - 232, `发送按钮应在键盘上方，实际 ${await span(send)}`)
    assert.ok((await text.boundingBox()).height >= 40)
    await report(page, 0)
    assert.equal((await text.boundingBox()).height > 200, true)
    await text.fill('')
    await page.setViewportSize(phone.viewport)

    // 重命名列表靠下的话题
    await page.setViewportSize({ width: 390, height: 600 })
    await page.locator('button[aria-label="打开话题列表"]').tap()
    const row = page.locator('.ch-topic').last()
    await row.locator('.ch-topic-main').dispatchEvent('contextmenu', { bubbles: true, button: 2 })
    await page.getByRole('menuitem', { name: '重命名' }).tap()
    const rename = page.locator('.ch-rename')
    await rename.waitFor()
    const [, low] = await span(rename)
    assert.ok(low > 600 - 250, `键盘应盖住这个话题，实际底边 ${low}`)
    await report(page, 250)
    assert.equal(await shows(rename), true)
    await report(page, 0)
    await rename.press('Escape')
    await page.setViewportSize(phone.viewport)
    await page.keyboard.press('Escape')
    await page.locator('aside.ch-side.is-open').waitFor({ state: 'detached' })

    await page.locator('.ch-model').tap()
    const models = page.getByRole('dialog', { name: '选择当前话题模型' })
    await models.waitFor()
    await models.getByRole('textbox').tap()
    await report(page, 375)
    assert.equal((await span(models))[1], 844 - 375)
    assert.equal(await shows(models.getByRole('textbox')), true)
    await report(page, 0)
    assert.equal((await span(models))[1], 844)
    await page.keyboard.press('Escape')
    await models.waitFor({ state: 'hidden' })

    // 横屏时是浮层，键盘弹出后它的锚点收起来了，左右位置不变
    await page.setViewportSize({ width: 844, height: 390 })
    await page.locator('.ch-model').tap()
    await models.waitFor()
    await page.waitForTimeout(300)
    const { x } = await models.boundingBox()
    await models.getByRole('textbox').tap()
    await report(page, 232)
    assert.equal(await options.isVisible(), false)
    assert.equal((await models.boundingBox()).x, x)
    const [upper, lower] = await span(models)
    assert.ok(upper >= 0 && lower <= 390 - 232, `浮层应在键盘上方，实际 ${upper} 到 ${lower}`)
    assert.equal(await shows(models.getByRole('textbox')), true)
    await report(page, 0)
    await page.keyboard.press('Escape')
    await models.waitFor({ state: 'hidden' })
    await page.setViewportSize(phone.viewport)

    const dialog = await openSettings(page)
    await dialog.getByRole('tab', { name: '模型服务' }).tap()
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 34 } })
    assert.deepEqual(await span(dialog), [0, 844])
    assert.ok((await span(dialog.getByRole('button', { name: '保存', exact: true })))[1] <= 844 - 34)
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: {} })
    const field = dialog.locator('.sp-body input').last()
    await field.evaluate((el) => el.focus({ preventScroll: true }))
    await report(page, 375)
    assert.deepEqual(await span(dialog), [0, 844 - 375])
    assert.equal(await shows(field), true)
    // 转屏时先报 0，可视区域还是原来方向的高度，不能当成还有键盘
    await page.evaluate(() => Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 390 }))
    await report(page, 0)
    assert.deepEqual(await span(dialog), [0, 844])
    assert.deepEqual(await span(chat), [0, 844])
    await page.evaluate(() => { delete window.visualViewport.height })
    await report(page, 375)
    // 转屏时先收起，再按新方向的高度报告，剩下的地方只有一小条
    await report(page, 0)
    await page.setViewportSize({ width: 844, height: 390 })
    await report(page, 232)
    assert.deepEqual(await span(dialog), [0, 390 - 232])
    assert.equal(await shows(field), true)
    await report(page, 0)
    await page.setViewportSize(phone.viewport)
    await page.waitForTimeout(150)
    assert.deepEqual(await span(dialog), [0, 844])
  }))

  it('24. iPad：按原生报告的高度让到键盘上方，浮层和设置窗口跟着移动', () => withPage({ ...phone, viewport: { width: 820, height: 1180 } }, async (page) => {
    await withoutDemoFrame(page)
    // 空话题里没有内容滚动，浮层要自己跟着键盘移动
    await page.getByRole('button', { name: '新话题' }).tap()
    await page.locator('.ch-model').tap()
    const models = page.getByRole('dialog', { name: '选择当前话题模型' })
    await models.waitFor()
    await page.waitForTimeout(300)
    const before = await span(models)
    const search = models.getByRole('textbox')
    await search.tap()
    // 后一种剩下的地方放不下整个列表
    for (const height of [337, 940]) {
      await report(page, height)
      const [top, bottom] = await span(models)
      assert.ok(top >= 0 && bottom <= 1180 - height, `浮层应在键盘上方，实际 ${top} 到 ${bottom}`)
      assert.equal(await shows(search), true)
      assert.ok((await span(page.locator('.ch-compose-box')))[1] <= 1180 - height)
    }
    await report(page, 0)
    assert.deepEqual(await span(models), before)
    await page.keyboard.press('Escape')
    await models.waitFor({ state: 'hidden' })

    const dialog = await openSettings(page)
    await dialog.getByRole('tab', { name: '模型服务' }).tap()
    const field = dialog.locator('.sp-body input').last()
    await field.evaluate((el) => el.focus({ preventScroll: true }))
    await page.setViewportSize({ width: 1180, height: 820 })
    await report(page, 400)
    assert.deepEqual(await span(dialog), [24, 820 - 400 - 24])
    assert.equal(await shows(field), true)
  }))

  it('25. 安卓平板：可视区域变矮或被推动时，浮层留在看得见的地方', () => withPage({ ...phone, viewport: { width: 820, height: 1180 } }, async (page) => {
    await withoutDemoFrame(page)
    await page.getByRole('button', { name: '新话题' }).tap()
    await page.locator('.ch-model').tap()
    const models = page.getByRole('dialog', { name: '选择当前话题模型' })
    await models.waitFor()
    await page.waitForTimeout(300)
    const before = await span(models)
    const search = models.getByRole('textbox')
    await search.tap()
    // 后一种剩下的地方放不下整个列表
    for (const [top, height] of [[0, 450], [80, 880]]) {
      await overlayKeyboard(page, top, height)
      await page.waitForTimeout(150)
      const [upper, lower] = await span(models)
      assert.ok(upper >= top && lower <= 1180 - height + top, `浮层应在 ${top} 到 ${1180 - height + top} 之间，实际 ${upper} 到 ${lower}`)
      assert.equal(await shows(search), true)
    }
    await overlayKeyboard(page)
    await page.waitForTimeout(150)
    assert.deepEqual(await span(models), before)
  }))

  it('26. 重命名时直接点另一个话题，切换到点中的那个，改名照常保存；拖选文字时在别的行松开，仍在改名', async () => {
    for (const options of [{}, phone]) {
      await withPage(options, async (page) => {
        const touch = options === phone
        const row = (title) => page.locator('.ch-topic', { hasText: title })
        if (touch) {
          await page.locator('button[aria-label="打开话题列表"]').tap()
          await drawerRests(page, true)
        }
        const renamed = row('冬天的山间小屋').locator('.ch-topic-main')
        if (touch) await renamed.dispatchEvent('contextmenu', { bubbles: true, button: 2 })
        else await renamed.click({ button: 'right' })
        await page.getByRole('menuitem', { name: '重命名' }).click()
        const input = page.getByLabel('话题名称')
        await input.fill('冬天的小屋')
        await page.waitForTimeout(600)
        if (!touch) {
          const box = await input.boundingBox()
          await page.mouse.move(box.x + 70, box.y + box.height / 2)
          await page.mouse.down()
          await page.mouse.move(box.x + 20, box.y - 20, { steps: 5 })
          await page.mouse.up()
          await page.waitForTimeout(200)
          assert.equal(await input.count(), 1)
        }
        // 改名后话题移到最前，原来在它上面的各行下移，松开时手指下已是另一个话题
        const { x, y, height } = await row('雨夜来信').boundingBox()
        if (touch) await page.touchscreen.tap(x + 60, y + height / 2)
        else await page.mouse.click(x + 60, y + height / 2, { delay: 80 })
        await page.locator('.ch-topic-title', { hasText: '冬天的小屋' }).waitFor({ state: 'attached' })
        await page.waitForTimeout(200)
        assert.equal(await topicTitle(page), '雨夜来信')
        if (touch) await drawerRests(page, false)
        assert.equal((await page.locator('.ch-topic-title').first().textContent()).trim(), '冬天的小屋')
        assert.equal(await input.count(), 0)
      })
    }
  })

  it('27. 分支面板浮在聊天区上时，双击开关或遮罩，第二下不会点中换上来的按钮', () => withPage({ viewport: { width: 1000, height: 800 } }, async (page) => {
    const scrim = page.locator('.ch-scrim.is-tree')
    const under = (await page.locator('article button[aria-label="更多操作"]').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON())))
      .find((box) => box.x > 300 && box.x < 640 && box.y > 60 && box.y < 700)
    assert.ok(under, '遮罩下面应有「更多操作」')
    const [x, y] = [under.x + under.width / 2, under.y + under.height / 2]
    const button = await page.locator('.ch-branch-btn').boundingBox()
    await page.mouse.dblclick(button.x + button.width / 2, button.y + button.height / 2, { delay: 40 })
    await page.waitForTimeout(300)
    assert.equal(await scrim.count(), 1)

    await page.waitForTimeout(600)
    await page.mouse.dblclick(x, y, { delay: 40 })
    await scrim.waitFor({ state: 'detached' })
    await page.waitForTimeout(300)
    assert.equal(await page.getByRole('menu').count(), 0)
    // 隔开再点照常打开菜单
    await page.waitForTimeout(600)
    await page.mouse.click(x, y)
    await page.getByRole('menu', { name: '消息更多操作' }).waitFor()
  }))

  it('28. 设置里有没保存的修改时，离开前先确认', async () => {
    const confirmOf = (page) => page.locator('dialog.sp-confirm[open]')
    const nameOf = (dialog) => dialog.getByRole('group', { name: '名称' }).locator('input')
    const save = (dialog) => dialog.locator('footer.sp-actions button.is-primary')

    await withPage({}, async (page) => {
      const confirm = confirmOf(page)
      let dialog = await openSettings(page)
      const name = nameOf(dialog)
      // 没有修改时直接离开，新建后什么都没填也一样
      await dialog.getByRole('button', { name: /添加服务商/ }).click()
      assert.equal(await name.inputValue(), '新服务商')
      await dialog.getByRole('tab', { name: '助手' }).click()
      assert.equal(await confirm.count(), 0)
      await dialog.getByRole('tab', { name: '模型服务' }).click()

      const before = await name.inputValue()
      await name.fill('没保存的名称')
      const leaves = [
        () => page.keyboard.press('Escape'),
        () => dialog.getByRole('button', { name: '关闭设置' }).click(),
        () => page.mouse.click(8, 400),
        () => dialog.getByRole('tab', { name: '助手' }).click(),
        () => dialog.getByRole('button', { name: /添加服务商/ }).click(),
      ]
      for (const leave of leaves) {
        await leave()
        await confirm.waitFor()
        assert.match(await confirm.innerText(), /没有保存[^]*没保存的名称/)
        await confirm.getByRole('button', { name: '继续编辑' }).click()
        await confirm.waitFor({ state: 'hidden' })
        assert.equal(await name.inputValue(), '没保存的名称')
        await page.waitForTimeout(500)
      }
      // 改回原样就不再询问
      await name.fill(before)
      await dialog.getByRole('button', { name: '关闭设置' }).click()
      await dialog.waitFor({ state: 'hidden' })

      dialog = await openSettings(page)
      await name.fill('没保存的名称')
      await dialog.getByRole('button', { name: '关闭设置' }).click()
      await confirm.getByRole('button', { name: '放弃修改' }).click()
      await dialog.waitFor({ state: 'hidden' })
      dialog = await openSettings(page)
      assert.equal(await name.inputValue(), before)

      // 填了还没点「添加」的模型名也算没保存
      const model = dialog.getByPlaceholder('手动填写模型名，回车添加')
      await model.fill('demo-model')
      await dialog.getByRole('tab', { name: '助手' }).click()
      await confirm.getByRole('button', { name: '继续编辑' }).click()
      assert.equal(await model.inputValue(), 'demo-model')
      await model.fill('')

      // 只填了 API Key 也算没保存；保存后直接离开，保存时去掉的首尾空格不算修改
      const address = dialog.getByRole('group', { name: '接口地址' }).locator('input')
      await dialog.getByRole('group', { name: 'API Key' }).locator('input').fill('sk-demo')
      await dialog.getByRole('tab', { name: '助手' }).click()
      await confirm.getByRole('button', { name: '继续编辑' }).click()
      await name.fill(` ${before} `)
      await address.fill(`${await address.inputValue()} `)
      await save(dialog).click()
      await dialog.locator('.sp-note.is-ok').waitFor()
      assert.equal(await name.inputValue(), before)
      await dialog.getByRole('tab', { name: '写作预设' }).click()
      assert.equal(await confirm.count(), 0)

      // 可选的提示词填了又删空，不算修改
      const prefix = dialog.getByRole('group', { name: '文档前置提示词' }).locator('textarea')
      await prefix.fill('前置')
      await dialog.getByRole('tab', { name: '助手' }).click()
      await confirm.getByRole('button', { name: '继续编辑' }).click()
      await prefix.fill('')
      const preset = await name.inputValue()
      await name.fill(`${preset} `)
      await save(dialog).click()
      await dialog.locator('.sp-note.is-ok').waitFor()
      assert.equal(await name.inputValue(), preset)
      await dialog.getByRole('tab', { name: '助手' }).click()
      assert.equal(await confirm.count(), 0)

      // 换成列表里的另一个；复制出来的助手有内容，也要确认
      await dialog.getByRole('button', { name: '复制', exact: true }).click()
      assert.match(await name.inputValue(), /副本$/)
      // 用键盘走到窗口后面的「设置」按钮上再按回车，不换页
      await page.locator('.ch-side').getByRole('button', { name: '设置', exact: true }).focus()
      await page.keyboard.press('Enter')
      assert.match(await name.inputValue(), /副本$/)
      await dialog.locator('.sp-list button').nth(1).click()
      await confirm.getByRole('button', { name: '放弃修改' }).click()
      await confirm.waitFor({ state: 'hidden' })
      assert.doesNotMatch(await name.inputValue(), /副本$/)
      await dialog.getByRole('button', { name: '关闭设置' }).click()
      await dialog.waitFor({ state: 'hidden' })
    })

    await withPage(phone, async (page) => {
      const back = () => page.evaluate(async () => (await import('/src/shared/useBack.ts')).goBack())
      const confirm = confirmOf(page)
      const dialog = await openSettings(page)
      const title = () => dialog.locator('h2').first().innerText()
      await dialog.getByRole('tab', { name: '助手' }).tap()
      await nameOf(dialog).fill('没保存的名称')
      await dialog.getByRole('button', { name: '返回设置列表' }).tap()
      await confirm.waitFor()
      // 系统返回键先关确认框，再按又询问
      await back()
      await page.locator('dialog.sp-confirm').waitFor({ state: 'detached' })
      assert.equal(await title(), '助手')
      await back()
      await confirm.getByRole('button', { name: '放弃修改' }).tap()
      await confirm.waitFor({ state: 'hidden' })
      assert.equal(await title(), '设置')
      await back()
      await dialog.waitFor({ state: 'hidden' })
    })
  })

  it('29. 定位到并排显示的回答时，高亮在卡片背景上面', () => withPage({}, async (page) => {
    await page.evaluate(() => localStorage.setItem('sprig:prefs', JSON.stringify({ answers: 'side' })))
    await page.reload({ waitUntil: 'networkidle' })
    await page.locator('.sp-version .ch-msg').first().waitFor()
    // 停在高亮开始的一刻，取卡片内边距里没有文字的一点
    const { clip, expected } = await page.evaluate(() => {
      const el = document.querySelector('.sp-version .ch-msg')
      el.scrollIntoView({ block: 'center' })
      el.classList.add('is-flash')
      for (const animation of el.getAnimations({ subtree: true })) { animation.pause(); animation.currentTime = 0 }
      const { left, top } = el.getBoundingClientRect()
      const probe = document.body.appendChild(document.createElement('i'))
      probe.style.color = 'var(--c-leaf-soft)'
      const expected = getComputedStyle(probe).color.match(/\d+/g).slice(0, 3).map(Number)
      probe.remove()
      return { clip: { x: Math.round(left) - 5, y: Math.round(top) + 40, width: 1, height: 1 }, expected }
    })
    const shot = (await page.screenshot({ clip })).toString('base64')
    const actual = await page.evaluate(async (shot) => {
      const image = new Image()
      image.src = 'data:image/png;base64,' + shot
      await image.decode()
      const context = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d')
      context.drawImage(image, 0, 0)
      return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)]
    }, shot)
    assert.deepEqual(actual, expected)
  }))

  it('30. 话题的操作按钮随悬停出现，触屏上不随悬停出现，也不盖住时间', async () => {
    const look = (row) => row.evaluate((el) => ({
      button: getComputedStyle(el.querySelector(':scope > .ch-icon')).opacity === '1',
      time: getComputedStyle(el.querySelector('.ch-topic-end')).visibility === 'visible',
    }))
    for (const options of [{}, phone]) {
      await withPage(options, async (page) => {
        const touch = options === phone
        if (touch) {
          await page.locator('button[aria-label="打开话题列表"]').tap()
          await drawerRests(page, true)
        }
        const other = page.locator('.ch-topic', { hasText: '雨夜来信' })
        assert.deepEqual(await look(page.locator('.ch-topic.is-on')), { button: touch, time: true })
        assert.deepEqual(await look(other), { button: false, time: true })
        await other.hover()
        assert.equal(await other.evaluate((el) => el.matches(':hover')), true)
        assert.deepEqual(await look(other), { button: !touch, time: touch })
        // 菜单打开时，触屏上也换成操作按钮，标出是哪个话题
        await other.locator('.ch-topic-main').dispatchEvent('contextmenu', { bubbles: true, button: 2 })
        await page.getByRole('menu', { name: '话题操作菜单' }).waitFor()
        assert.deepEqual(await look(other), { button: true, time: false })
      })
    }
  })
})
