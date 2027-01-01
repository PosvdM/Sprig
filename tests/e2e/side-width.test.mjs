import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createIsolatedContext, launchIsolatedBrowser } from './browser.mjs'
import { startViteServer } from './vite-server.mjs'

const SHOT_DIR = process.env.SPRIG_SHOT_DIR || ''
async function maybeShot(page, name) {
  if (!SHOT_DIR) return
  await fs.mkdir(SHOT_DIR, { recursive: true })
  await page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`) })
}

/** 一个有 `turns` 轮长回复的话题，和足够让列表滚动的其他话题。 */
function seed(turns = 12) {
  const now = Date.now()
  const messages = []
  for (let i = 0; i < turns; i++) {
    const base = { topicId: 't0', updated: now - 1000 + i, mode: 'chat', status: 'done' }
    messages.push({ ...base, id: `q${i}`, parentId: i ? `a${i - 1}` : null, role: 'user', text: `第 ${i} 问` })
    messages.push({ ...base, id: `a${i}`, parentId: `q${i}`, role: 'assistant', model: 'm', providerId: 'p', text: Array.from({ length: 4 }, (_, n) => `第 ${i} 答第 ${n} 段。` + '海风从铁轨那头吹来，把长椅底下的落叶送到另一边。'.repeat(6)).join('\n\n') })
  }
  return {
    library: {
      providers: [{ id: 'p', updated: now, name: '测试服务', baseUrl: 'http://127.0.0.1:9', models: ['m'] }],
      assistants: [{ id: 'a', updated: now, name: '测试助手', system: '', providerId: 'p', model: 'm', mode: 'chat', presetId: 'preset-gemini' }],
      presets: [],
      topics: Array.from({ length: 40 }, (_, i) => ({ id: `t${i}`, updated: now - i, assistantId: 'a', title: `话题 ${i}`, leafId: i ? null : `a${turns - 1}` })),
      messages,
    },
    ui: { assistantId: 'a', topicId: 't0' },
  }
}

describe('侧栏宽度', { concurrency: 1 }, () => {
  let vite
  let browser

  before(async () => {
    vite = await startViteServer()
    browser = (await launchIsolatedBrowser()).browser
  }, { timeout: 120_000 })
  after(async () => {
    await browser?.close()
    await vite?.stop()
  })

  /** 打开准备好的数据，`run` 结束后检查没有外部请求和页面异常。 */
  async function open(options, run, prefs) {
    const { context, getBlockedExternalUrls } = await createIsolatedContext(browser, options)
    try {
      const page = await context.newPage()
      const errors = []
      page.on('pageerror', (e) => errors.push(e.message))
      await page.goto(vite.url, { waitUntil: 'networkidle', timeout: 90_000 })
      await page.evaluate(({ library, ui, prefs }) => {
        localStorage.clear()
        localStorage.setItem('sprig:library', JSON.stringify(library))
        localStorage.setItem('sprig:ui', JSON.stringify(ui))
        if (prefs) localStorage.setItem('sprig:prefs', JSON.stringify(prefs))
      }, { ...seed(), prefs })
      await page.reload({ waitUntil: 'networkidle' })
      await page.locator('#ch-m-a11').waitFor()
      await run(page, context)
      assert.deepEqual(getBlockedExternalUrls(), [])
      assert.deepEqual(errors, [])
    } finally {
      await context.close()
    }
  }

  const divider = (page) => page.getByRole('separator', { name: '侧栏宽度' })
  const sideWidth = (page) => page.locator('.ch-side').evaluate((el) => el.getBoundingClientRect().width)
  const saved = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('sprig:prefs') ?? '{}').sideWidth)
  const expectWidth = async (page, width) => {
    await divider(page).waitFor({ state: 'attached' })
    assert.equal(await sideWidth(page), width)
    await page.waitForFunction((w) => document.querySelector('.ch-side-divider').getAttribute('aria-valuenow') === String(w), width)
  }
  /** 在分隔条上按下，横向移动 `dx`，不松手。 */
  const grab = async (page, dx) => {
    const box = await divider(page).boundingBox()
    const x = box.x + box.width / 2
    await page.mouse.move(x, 400)
    await page.mouse.down()
    await page.mouse.move(x + dx, 420, { steps: 6 })
  }
  const dragBy = async (page, dx) => {
    await grab(page, dx)
    await page.mouse.up()
  }
  /** 聊天区、输入框和顶栏都完整留在窗口里。 */
  const assertUsable = async (page) => {
    const fits = await page.evaluate(() => {
      const main = document.querySelector('.ch-main').getBoundingClientRect()
      const inside = ['.ch-compose-box', '.ch-send', '.ch-branch-btn'].every((s) => {
        const box = document.querySelector(s).getBoundingClientRect()
        return box.width > 0 && box.left >= main.left && box.right <= main.right
      })
      return { main: main.width, inside, overflow: document.documentElement.scrollWidth > innerWidth }
    })
    assert.ok(fits.main >= 440, `聊天区宽 ${fits.main}px`)
    assert.equal(fits.inside, true)
    assert.equal(fits.overflow, false)
  }

  it('拖动改变宽度，重载和收起后保留，双击恢复默认，不改动聊天记录', () => open({ viewport: { width: 1366, height: 800 } }, async (page) => {
    await expectWidth(page, 292)
    assert.equal(await saved(page), undefined)
    const library = await page.evaluate(() => localStorage.getItem('sprig:library'))
    await maybeShot(page, 'divider-idle')

    // 平时看不见，悬停时略亮，不盖住列表的滚动条和顶栏的按钮。
    const line = () => divider(page).evaluate((el) => Number(getComputedStyle(el, '::after').opacity))
    assert.equal(await line(), 0)
    assert.equal(await divider(page).evaluate((el) => getComputedStyle(el).cursor), 'col-resize')
    const [handle, list, button] = await Promise.all([divider(page), page.locator('.ch-topics'), page.locator('.ch-bar > .ch-icon')].map((l) => l.boundingBox()))
    assert.ok(handle.width >= 5 && handle.x >= list.x + list.width && handle.x + handle.width <= button.x, JSON.stringify({ handle, list, button }))
    await divider(page).hover()
    await page.waitForTimeout(200)
    assert.ok(await line() > 0)
    await maybeShot(page, 'divider-hover')

    // 拖过正文也不选中文字，输入框的焦点和草稿还在。松手前不保存。
    const input = page.locator('.ch-compose textarea')
    await input.fill('草稿')
    await grab(page, 90)
    assert.equal(await sideWidth(page), 382)
    assert.equal(await saved(page), undefined)
    await maybeShot(page, 'divider-drag')
    await page.mouse.up()
    await expectWidth(page, 382)
    assert.equal(await saved(page), 382)
    assert.equal(await page.evaluate(() => getSelection().toString()), '')
    assert.equal(await input.evaluate((el) => el === document.activeElement && el.value), '草稿')
    // 松手后移动鼠标不再改变宽度。
    await page.mouse.move(700, 300)
    await expectWidth(page, 382)

    await page.reload({ waitUntil: 'networkidle' })
    await expectWidth(page, 382)
    await page.getByRole('button', { name: '收起侧栏' }).click()
    assert.equal(await divider(page).count(), 0)
    await page.getByRole('button', { name: '展开侧栏' }).click()
    await expectWidth(page, 382)

    await dragBy(page, -600)
    await expectWidth(page, 200)
    await assertUsable(page)
    await dragBy(page, 900)
    await expectWidth(page, 480)
    await assertUsable(page)

    await divider(page).dblclick()
    await expectWidth(page, 292)
    assert.equal(await saved(page), undefined)
    assert.equal(await page.evaluate(() => localStorage.getItem('sprig:library')), library)
  }))

  it('窗口变窄或打开分支面板时给聊天区让出位置，恢复后回到原来的宽度', () => open({ viewport: { width: 1366, height: 800 } }, async (page) => {
    await expectWidth(page, 470)
    await page.setViewportSize({ width: 1200, height: 800 })
    await page.getByRole('button', { name: /^展开分支树/ }).click()
    await page.waitForFunction(() => document.querySelector('.ch-tree').getBoundingClientRect().width === 300)
    await expectWidth(page, 460)
    await assertUsable(page)
    // 已到上限时再往外拖或按键，不会改掉原来的选择。
    await dragBy(page, 60)
    await divider(page).press('ArrowRight')
    assert.equal(await saved(page), 470)
    await page.getByRole('button', { name: /^收起分支树/ }).first().click()
    await expectWidth(page, 470)

    await page.setViewportSize({ width: 780, height: 800 })
    await expectWidth(page, 340)
    await assertUsable(page)
    await page.setViewportSize({ width: 390, height: 800 })
    assert.equal(await divider(page).count(), 0)
    await page.setViewportSize({ width: 1366, height: 800 })
    await expectWidth(page, 470)
    assert.equal(await saved(page), 470)
  }, { sideWidth: 470 }))

  it('保存的值无效或超出范围时仍能正常显示', async () => {
    for (const [value, width] of [['300', 292], [-5, 292], [null, 292], [99999, 480], [1, 200]]) {
      await open({ viewport: { width: 1366, height: 800 } }, (page) => expectWidth(page, width), { sideWidth: value })
    }
    await open({ viewport: { width: 1024, height: 800 } }, (page) => expectWidth(page, 256))
  })

  it('可用键盘调整，拖动中按 Esc 或被打断时回到原来的宽度', () => open({ viewport: { width: 1366, height: 800 } }, async (page) => {
    await page.getByRole('button', { name: '设置', exact: true }).focus()
    await page.keyboard.press('Tab')
    assert.equal(await divider(page).evaluate((el) => el === document.activeElement), true)
    await page.keyboard.press('ArrowRight')
    await expectWidth(page, 300)
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('ArrowLeft')
    await expectWidth(page, 284)
    await page.keyboard.press('Home')
    await expectWidth(page, 200)
    await page.keyboard.press('End')
    await expectWidth(page, 480)
    assert.equal(await saved(page), 480)

    await page.getByRole('button', { name: /^展开分支树/ }).click()
    await expectWidth(page, 480)
    await grab(page, -100)
    assert.equal(await sideWidth(page), 380)
    await page.keyboard.press('Escape')
    await expectWidth(page, 480)
    await page.mouse.move(300, 300)
    await page.mouse.up()
    await expectWidth(page, 480)
    assert.equal(await page.locator('.ch-tree.is-open').count(), 1, 'Esc 只取消拖动')

    await grab(page, -100)
    await divider(page).evaluate((el) => el.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1 })))
    await expectWidth(page, 480)
    await page.mouse.up()

    // 拖动途中变成窄屏，不再调整，也不保存。
    await grab(page, -100)
    await page.setViewportSize({ width: 600, height: 800 })
    await page.mouse.up()
    await page.setViewportSize({ width: 1366, height: 800 })
    await expectWidth(page, 480)
    assert.equal(await saved(page), 480)
    await dragBy(page, -50)
    await expectWidth(page, 430)
  }))

  it('拖动时停在原来阅读的位置，停在底部的继续停在底部', () => open({ viewport: { width: 1366, height: 800 } }, async (page) => {
    const gap = () => page.locator('.ch-scroll').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)
    const scrollBy = async (top) => {
      await page.locator('.ch-scroll').evaluate((el, top) => el.scrollBy(0, top), top)
      await page.waitForTimeout(80)
    }
    assert.ok(await gap() < 2)
    for (const dx of [150, -240]) {
      await dragBy(page, dx)
      await page.waitForTimeout(80)
      assert.ok(await gap() < 2, `离底部 ${await gap()}px`)
    }

    // 正文变短后离底部不到 96px，接着拖也不跳到底。
    await divider(page).press('End')
    await scrollBy(-250)
    await grab(page, -270)
    await page.waitForTimeout(80)
    const near = await gap()
    assert.ok(near > 20 && near < 96, `离底部 ${near}px`)
    await page.mouse.move(216, 420, { steps: 6 })
    await page.mouse.up()
    await page.waitForTimeout(80)
    assert.ok(await gap() > 20, `离底部 ${await gap()}px`)

    // 在中间阅读时，眼前的段落留在原处。
    await page.locator('#ch-m-a5').evaluate((el) => el.scrollIntoView({ block: 'start' }))
    await page.waitForTimeout(80)
    const top = () => page.locator('#ch-m-a5').evaluate((el) => el.getBoundingClientRect().top)
    const before = await top()
    await dragBy(page, 250)
    await page.waitForTimeout(80)
    assert.ok(Math.abs(await top() - before) < 40, `移动了 ${await top() - before}px`)
  }))

  it('平板上可用手指拖动和双击恢复，手机上没有分隔条，抽屉宽度不变', async () => {
    const touch = async (page, context) => {
      const cdp = await context.newCDPSession(page)
      return (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: x === undefined ? [] : [{ x, y }] })
    }
    await open({ viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true }, async (page, context) => {
      const send = await touch(page, context)
      await expectWidth(page, 256)
      const box = await divider(page).boundingBox()
      assert.ok(box.width >= 14)
      await send('touchStart', 254, 300)
      for (let x = 264; x <= 334; x += 10) await send('touchMove', x, 302)
      await send('touchEnd')
      await expectWidth(page, 336)
      assert.equal(await saved(page), 336)
      for (let i = 0; i < 2; i++) {
        await send('touchStart', 336, 300)
        await send('touchEnd')
      }
      await expectWidth(page, 256)
      assert.equal(await saved(page), undefined)
    })
    await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }, async (page, context) => {
      assert.equal(await divider(page).count(), 0)
      const send = await touch(page, context)
      await send('touchStart', 120, 300)
      for (let x = 140; x <= 340; x += 20) await send('touchMove', x, 300)
      await send('touchEnd')
      await page.locator('.ch-side.is-open').waitFor()
      // 动画收尾时左缘可能只差不到一像素，等它真正停在 0。
      await page.waitForFunction(() => document.querySelector('.ch-side.is-open')?.getBoundingClientRect().left === 0, undefined, { timeout: 5_000 })
      assert.equal(await sideWidth(page), 312)
      assert.equal(await saved(page), 470)
    }, { sideWidth: 470 })
  })
})
