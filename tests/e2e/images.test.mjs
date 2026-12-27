import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import path from 'node:path'
import { createIsolatedContext, launchIsolatedBrowser } from './browser.mjs'
import { startMockDav } from './mock-dav.mjs'
import { startMockOpenAI } from './mock-openai.mjs'
import { png } from './png.mjs'
import { acceptConfirm, askDeleteMessage, chooseAssistant, closeSettings, openSettings, waitIdle } from './ui.mjs'
import { startViteServer } from './vite-server.mjs'

const KEY = 'sk-sprig-images'
const SHOTS = process.env.SPRIG_SHOT_DIR

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

const file = (name, buffer, mimeType = 'image/png') => ({ name, mimeType, buffer })
const wide = file('wide.png', png(2400, 1200, [240, 150, 90], [60, 90, 160]))
const tall = file('tall.png', png(600, 1800, [120, 190, 120], [30, 60, 40]))
const small = file('small.png', png(60, 40, [200, 40, 90]))
const dataUrl = ({ mimeType, buffer }) => `data:${mimeType};base64,${buffer.toString('base64')}`
const part = (image) => ({ type: 'image_url', image_url: { url: dataUrl(image) } })

const composer = 'form.ch-compose'
const question = 'article.ch-msg.is-user'
const reply = 'article.ch-msg.is-assistant'

describe('图片', () => {
  let vite
  let browser
  let mock
  let context
  let page
  let blocked
  let errors

  before(async () => {
    vite = await startViteServer({ port: await freePort() })
    ;({ browser } = await launchIsolatedBrowser())
    mock = await startMockOpenAI({ expectedKey: KEY })
    const warm = await browser.newPage()
    await warm.goto(vite.url, { timeout: 120_000 })
    await warm.locator('.ch-thread').waitFor({ timeout: 120_000 })
    await warm.close()
  })
  after(async () => {
    await browser?.close()
    await mock?.close()
    await vite?.stop()
  })
  const open = async (options) => {
    await context?.close()
    const isolated = await createIsolatedContext(browser, options)
    ;({ context } = isolated)
    blocked = isolated.getBlockedExternalUrls
    page = await context.newPage()
    errors = []
    page.on('pageerror', (e) => errors.push(e.message))
  }
  beforeEach(async () => {
    mock.reset()
    await open()
  })

  const setup = async (mode = '普通') => {
    await page.goto(vite.url)
    await page.evaluate((baseUrl) => {
      const row = (id, rest) => ({ id, updated: 1, ...rest })
      const library = {
        providers: [row('p', { name: '本地模拟', baseUrl, models: ['m'] })],
        assistants: [row('a', { name: '核验助手', system: '', providerId: 'p', model: 'm', mode: 'chat', presetId: 'preset-gemini' })],
        presets: [], topics: [], messages: [],
      }
      localStorage.setItem('sprig:library', JSON.stringify(library))
      localStorage.setItem('sprig:ui', JSON.stringify({ assistantId: 'a', topicId: '' }))
    }, mock.baseUrl)
    await page.reload()
    await saveKey()
    if (mode !== '普通') await page.getByRole('radio', { name: mode }).click()
  }
  const saveKey = async () => {
    const dialog = await openSettings(page)
    await dialog.getByRole('tab', { name: '模型服务' }).click()
    await dialog.getByRole('group', { name: 'API Key' }).locator('input').fill(KEY)
    await dialog.getByRole('button', { name: '保存 Key' }).click()
    await dialog.getByText('已保存').first().waitFor()
    await dialog.locator('button[aria-label="关闭设置"]').click()
    await dialog.waitFor({ state: 'hidden' })
  }
  const attach = (files, scope = composer) => page.locator(`${scope} input[type="file"]`).setInputFiles(files)
  const thumbs = (scope) => page.locator(`${scope} .ch-thumb img`)
  const type = (text) => page.locator(`${composer} textarea`).fill(text)
  const send = async () => {
    await page.locator('button.ch-send[aria-label="发送"]').click()
    await waitIdle(page)
  }
  /** 各张缩略图实际显示的图片宽度，用来认出是哪一张。 */
  const widths = async (scope, count) => {
    await thumbs(scope).nth(count - 1).waitFor()
    await page.waitForFunction((css) => [...document.querySelectorAll(css)].every((img) => img.naturalWidth), `${scope} .ch-thumb img`)
    return thumbs(scope).evaluateAll((all) => all.map((img) => img.naturalWidth))
  }
  /** 在元素上派发带文件的粘贴或拖放事件，返回页面是否取消了默认行为。 */
  const transfer = (selector, kind, files, text = '') =>
    page.locator(selector).evaluate((el, { kind, files, text }) => {
      const data = new DataTransfer()
      for (const { name, mimeType, base64 } of files) data.items.add(new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], name, { type: mimeType }))
      if (text) data.setData('text/plain', text)
      const init = { bubbles: true, cancelable: true }
      const event = kind === 'paste' ? new ClipboardEvent(kind, { ...init, clipboardData: data }) : new DragEvent(kind, { ...init, dataTransfer: data })
      return !el.dispatchEvent(event)
    }, { kind, text, files: files.map(({ buffer, ...rest }) => ({ ...rest, base64: buffer.toString('base64') })) })
  const shot = (name) => SHOTS && page.screenshot({ path: path.join(SHOTS, `images-${name}.png`) })
  const finish = () => {
    assert.deepEqual(blocked(), [])
    assert.deepEqual(errors, [])
  }

  it('图片在文字之前发送，重载后还在，后续请求原样重复', async () => {
    await setup()
    const sendButton = page.locator('button.ch-send')
    assert.equal(await sendButton.isDisabled(), true)
    await attach([wide, tall, small])
    assert.deepEqual(await widths(composer, 3), [2400, 600, 60])
    await page.locator(composer).getByRole('button', { name: '移除第 2 张图片' }).click()
    assert.deepEqual(await widths(composer, 2), [2400, 60])
    // 同一张图只留一份。
    await attach([small])
    await page.locator('.ch-thumbs .is-adding').waitFor({ state: 'detached' })
    assert.deepEqual(await widths(composer, 2), [2400, 60])
    await type('图里是什么？')
    await shot('composer')

    mock.enqueueStreamText(['黄昏。'])
    await send()
    const first = { role: 'user', content: [part(wide), part(small), { type: 'text', text: '图里是什么？' }] }
    assert.deepEqual(mock.chatRequests()[0].body.messages, [first])
    assert.equal(await page.locator(`${composer} .ch-thumb`).count(), 0)
    assert.deepEqual(await widths(question, 2), [2400, 60])

    await page.reload()
    assert.deepEqual(await widths(question, 2), [2400, 60])
    await saveKey()
    mock.enqueueStreamText(['还是黄昏。'])
    await type('再看一次')
    await send()
    assert.deepEqual(mock.chatRequests()[1].body.messages, [first, { role: 'assistant', content: '黄昏。' }, { role: 'user', content: '再看一次' }])
    await shot('sent')
    finish()
  })

  it('可以只发图片，列表里写明是图片', async () => {
    await setup('涩涩')
    await attach([tall])
    await widths(composer, 1)
    mock.enqueueGeminiSuccess({ writeText: '草地上有风。' })
    await send()
    await page.locator(reply, { hasText: '草地上有风。' }).waitFor()
    const [read, write, end] = mock.chatRequests().map(({ body }) => body.messages)
    const turn = read.at(-1)
    assert.equal(turn.role, 'user')
    assert.deepEqual(turn.content[0], part(tall))
    assert.equal(turn.content.length, 2)
    assert.deepEqual(write.slice(0, read.length), read)
    assert.deepEqual(end.slice(0, write.length), write)
    assert.equal(JSON.parse(write.at(-1).content).request, '请根据本轮的图片创作。')

    assert.equal(await page.locator('h1.ch-title').innerText(), '图片')
    assert.equal(await page.locator(`${question} .ch-user-text`).count(), 0)
    assert.equal(await page.locator(question).getByRole('button', { name: '复制' }).count(), 0)
    // 另建一个带两张图的版本。
    await page.locator(question).hover()
    await page.locator(question).getByRole('button', { name: '编辑' }).click()
    await attach([wide], '.ch-edit')
    assert.deepEqual(await widths('.ch-edit', 2), [600, 2400])
    await page.locator('.ch-edit textarea').fill('把两张图连起来写')
    mock.enqueueGeminiSuccess({ writeText: '风从草地吹向黄昏。' })
    await page.locator('.ch-edit').getByRole('button', { name: '保存并发送' }).click()
    await page.locator(reply, { hasText: '风从草地吹向黄昏。' }).waitFor()
    await waitIdle(page)
    await page.locator(`${question} .ch-ver-num`).click()
    assert.deepEqual(await page.locator('.sp-ver-preview').allInnerTexts(), ['[图片]', '[2 张图片] 把两张图连起来写'])
    await page.keyboard.press('Escape')
    await page.locator('.ch-branch-btn').click()
    await page.locator('.ch-tree.is-open').waitFor()
    const rows = await page.locator('.ch-tree .ch-row-text').allInnerTexts()
    assert.ok(rows.includes('[图片]') && rows.includes('[2 张图片] 把两张图连起来写'), rows.join('|'))
    finish()
  })

  it('编辑提问时可以增减图片，复制到新话题时带着图片', async () => {
    await setup()
    await attach([wide, small])
    await widths(composer, 2)
    await type('描述一下')
    mock.enqueueStreamText(['黄昏和红色。'])
    await send()
    const edit = page.locator('.ch-edit')
    const open = async () => {
      await page.locator(question).hover()
      await page.locator(question).getByRole('button', { name: '编辑' }).click()
      await edit.waitFor()
    }

    await open()
    await edit.getByRole('button', { name: '移除第 1 张图片' }).click()
    await edit.getByRole('button', { name: '取消' }).click()
    assert.deepEqual(await widths(question, 2), [2400, 60])
    await open()
    await shot('edit')
    await edit.getByRole('button', { name: '移除第 1 张图片' }).click()
    await edit.getByRole('button', { name: '移除第 1 张图片' }).click()
    await edit.locator('textarea').fill('')
    assert.equal(await edit.getByRole('button', { name: '保存并发送' }).isDisabled(), true)
    await attach([tall], '.ch-edit')
    assert.deepEqual(await widths('.ch-edit', 1), [600])
    mock.enqueueStreamText(['草地。'])
    await edit.getByRole('button', { name: '保存并发送' }).click()
    await page.locator(reply, { hasText: '草地。' }).waitFor()
    await waitIdle(page)
    assert.deepEqual(mock.chatRequests()[1].body.messages, [{ role: 'user', content: [part(tall)] }])

    await page.locator(question).getByRole('button', { name: '上一版本' }).click()
    await page.locator(reply, { hasText: '黄昏和红色。' }).waitFor()
    assert.deepEqual(await widths(question, 2), [2400, 60])
    await page.locator(question).getByRole('button', { name: '更多操作' }).click()
    await page.getByRole('menuitem', { name: '复制至新话题' }).click()
    assert.deepEqual(await widths(composer, 2), [2400, 60])
    assert.equal(await page.locator(`${composer} textarea`).inputValue(), '描述一下')
    // 草稿按话题保存。
    await page.locator('.ch-topic-main', { hasText: /^描述一下/ }).click()
    await page.locator(reply).waitFor()
    assert.equal(await page.locator(`${composer} .ch-thumb`).count(), 0)
    await page.locator('.ch-topic-main', { hasText: '分支 · 描述一下' }).click()
    assert.deepEqual(await widths(composer, 2), [2400, 60])
    finish()
  })

  it('粘贴、拖入图片，以及不能添加时的提示', async () => {
    await setup()
    const box = `${composer} textarea`
    const alert = page.getByRole('alert')
    assert.equal(await transfer(box, 'paste', [wide]), true)
    assert.deepEqual(await widths(composer, 1), [2400])
    // 从表格复制的内容既有文字又有截图，只要文字。复制网页图片时带的地址不算文字。
    assert.equal(await transfer(box, 'paste', [tall], '一\t二'), false)
    assert.equal(await transfer(box, 'paste', [], '只有文字'), false)
    assert.equal(await transfer(box, 'paste', [small], 'https://example.com/a.png'), true)
    assert.deepEqual(await widths(composer, 2), [2400, 60])

    assert.equal(await transfer('.ch-scroll', 'dragover', [tall]), true)
    await page.locator('.ch-compose-box.is-drop').waitFor()
    await shot('drop')
    assert.equal(await transfer('.ch-scroll', 'drop', [tall]), true)
    assert.deepEqual(await widths(composer, 3), [2400, 60, 600])
    assert.equal(await page.locator('.is-drop').count(), 0)

    await transfer(box, 'paste', [file('照片.heic', Buffer.from('ftypheic'), 'image/heic'), file('说明.txt', Buffer.from('x'), 'text/plain')])
    await alert.getByText('「照片.heic」的格式不支持').waitFor()
    assert.match(await alert.innerText(), /「说明\.txt」的格式不支持，请使用 JPEG、PNG、WebP 或 GIF/)
    assert.equal(await page.locator(`${composer} .ch-thumb`).count(), 3)
    await attach(Array.from({ length: 9 }, (_, i) => file(`${i}.png`, png(20 + i, 20, [i * 20, 0, 0]))))
    await alert.getByText('一条消息最多带 10 张图片').waitFor()
    assert.deepEqual(await widths(composer, 10), [2400, 60, 600, 20, 21, 22, 23, 24, 25, 26])

    mock.enqueueStreamText(['好。'])
    await send()
    assert.equal(mock.chatRequests()[0].body.messages[0].content.length, 10)
    // 编辑框自己接收拖到它上面的图片。
    await page.locator(question).hover()
    await page.locator(question).getByRole('button', { name: '编辑' }).click()
    await page.locator('.ch-edit').getByRole('button', { name: '移除第 1 张图片' }).click()
    assert.equal(await transfer('.ch-edit textarea', 'dragover', [wide]), true)
    await page.locator('.ch-edit.is-drop').waitFor()
    assert.equal(await page.locator('.is-drop').count(), 1)
    await transfer('.ch-edit textarea', 'drop', [wide])
    assert.equal((await widths('.ch-edit', 10)).at(-1), 2400)
    assert.equal(await page.locator(`${composer} .ch-thumb`).count(), 0)
    await page.locator('.ch-edit').getByRole('button', { name: '取消' }).click()

    // 设置窗口盖着时不添加，也不让浏览器打开文件。
    await openSettings(page)
    assert.equal(await transfer('.sp-dialog', 'dragover', [wide]), true)
    assert.equal(await page.locator('.is-drop').count(), 0)
    assert.equal(await transfer('.sp-dialog', 'drop', [wide]), true)
    assert.equal(await page.locator(`${composer} .ch-thumb`).count(), 0)
    finish()
  })

  it('看大图：切换、放大、关闭', async () => {
    await setup()
    await attach([wide, tall, small])
    await widths(composer, 3)
    mock.enqueueStreamText(['好。'])
    await send()
    const thumb = page.locator(`${question} .ch-thumb`)
    const layer = page.locator('.ch-viewer')
    const count = layer.locator('.ch-viewer-bar span').first()
    const slide = (i) => layer.locator('.ch-slide img').nth(i)
    const settled = (i) => page.waitForFunction((i) => {
      const track = document.querySelector('.ch-viewer-track')
      return Math.abs(track.scrollLeft - i * track.clientWidth) < 1
    }, i)

    await thumb.nth(1).click()
    await layer.waitFor()
    await settled(1)
    assert.equal(await count.innerText(), '2 / 3')
    const frame = await layer.locator('.ch-viewer-track').boundingBox()
    const fitted = await slide(1).boundingBox()
    assert.ok(Math.abs(fitted.height - frame.height) < 1 && Math.abs(fitted.width - frame.height / 3) < 1, JSON.stringify(fitted))
    await page.keyboard.press('ArrowRight')
    await settled(2)
    await count.getByText('3 / 3').waitFor()
    // 小图按原来的大小显示，不拉大。
    assert.equal((await slide(2).boundingBox()).width, 60)
    await page.keyboard.press('ArrowRight')
    assert.equal(await layer.getByRole('button', { name: '下一张' }).isDisabled(), true)
    await layer.getByRole('button', { name: '上一张' }).click()
    await settled(1)
    await layer.getByRole('button', { name: '上一张' }).click()
    await settled(0)
    await count.getByText('1 / 3').waitFor()
    await shot('viewer')

    // 点中的地方放大后留在原处。
    const before = await slide(0).boundingBox()
    const spot = { x: before.x + before.width * 0.25, y: before.y + before.height * 0.75 }
    await page.waitForTimeout(450)
    await page.mouse.click(spot.x, spot.y)
    await layer.locator('.is-zoomed').waitFor()
    const zoomed = await slide(0).boundingBox()
    assert.equal(zoomed.width, before.width * 2)
    assert.ok(Math.abs((spot.x - zoomed.x) / zoomed.width - 0.25) < 0.01, JSON.stringify(zoomed))
    assert.ok(Math.abs((spot.y - zoomed.y) / zoomed.height - 0.75) < 0.01, JSON.stringify(zoomed))
    await page.mouse.click(spot.x, spot.y)
    await layer.locator('.is-zoomed').waitFor({ state: 'detached' })

    await page.keyboard.press('Escape')
    await layer.waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '查看第 2 张图片')
    await page.waitForTimeout(450)
    await thumb.nth(1).click()
    await layer.waitFor()
    await page.waitForTimeout(450)
    await page.mouse.click(frame.x + 20, frame.y + frame.height / 2)
    await layer.waitFor({ state: 'detached' })
    finish()
  })

  it('经 WebDAV 同步到另一台设备，云端缺图时先显示占位，删除提问后云端的图片也删除', async () => {
    const dav = await startMockDav({ user: 'u', password: 'p' })
    dav.useDirs(['/dav/'])
    const until = async (check, what) => {
      for (const deadline = Date.now() + 15_000; !check(); await page.waitForTimeout(50)) assert.ok(Date.now() < deadline, what)
    }
    const connect = async () => {
      const dialog = await openSettings(page)
      await dialog.getByRole('tab', { name: '同步' }).click()
      const field = (name) => dialog.getByRole('group', { name, exact: true }).locator('input')
      await field('WebDAV 地址').fill(`${dav.base}/dav/`)
      await field('用户名').fill('u')
      await field('密码').fill('p')
      await dialog.getByRole('button', { name: '保存并立即同步' }).click()
      const done = dialog.locator('.sp-status.is-ok, .sp-status.is-error')
      await done.waitFor()
      assert.match(await done.getAttribute('class'), /is-ok/, await done.innerText())
      await closeSettings(page)
    }
    try {
      await setup()
      await attach([wide, small])
      await widths(composer, 2)
      await type('看图')
      mock.enqueueStreamText(['黄昏和红色。'])
      await send()
      await connect()
      const stored = () => [...dav.files].filter(([name]) => name.startsWith('/dav/sprig/images/'))
      const images = stored()
      assert.deepEqual(images.map(([, { body }]) => body.length).sort(), [wide, small].map(({ buffer }) => buffer.length).sort())
      const [name, content] = images.find(([, { body }]) => body.equals(wide.buffer))
      assert.match(name, /\/[0-9a-f]{64}\.png$/)

      // 另一台设备先同步到对话，这时第一张图还没传到云端。
      dav.files.delete(name)
      await open()
      await page.goto(vite.url)
      await connect()
      await chooseAssistant(page, '核验助手')
      await page.locator('.ch-topic-main', { hasText: '看图' }).click()
      const missing = page.locator(`${question} .ch-thumb[title="图片不在这台设备上"]`)
      await missing.waitFor()
      assert.deepEqual(await widths(question, 1), [60])
      await shot('missing')
      dav.files.set(name, content)
      await page.locator('.ch-sync').click()
      assert.deepEqual(await widths(question, 2), [2400, 60])
      assert.equal(await missing.count(), 0)

      await askDeleteMessage(page, page.locator(question))
      await acceptConfirm(page, '删除')
      await page.locator('.ch-sync:enabled').click()
      await until(() => !stored().length, '删除云端的图片')
      finish()
    } finally {
      await dav.close()
    }
  })

  it('手机上：缩略图横向滚动，滑动换大图，点按放大', async () => {
    await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 3 })
    await setup()
    const cdp = await context.newCDPSession(page)
    const swipe = async (y, from, to) => {
      const touch = (type, x) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: x === undefined ? [] : [{ x, y }] })
      await touch('touchStart', from)
      for (let i = 1; i <= 8; i++) await touch('touchMove', from + ((to - from) * i) / 8)
      await touch('touchEnd')
    }
    const many = [wide, tall, small, ...Array.from({ length: 5 }, (_, i) => file(`${i}.png`, png(300 + i, 300, [i * 40, 90, 160])))]
    await attach(many)
    await widths(composer, 8)
    const strip = page.locator(`${composer} .ch-thumbs`)
    const box = await strip.boundingBox()
    assert.equal(box.height, 76)
    await swipe(box.y + 32, 300, 60)
    await page.waitForFunction((css) => document.querySelector(css).scrollLeft > 100, `${composer} .ch-thumbs`)
    await swipe(box.y + 32, 60, 300)
    await page.waitForFunction((css) => document.querySelector(css).scrollLeft === 0, `${composer} .ch-thumbs`)
    assert.equal(await page.locator('.ch-side.is-open').count(), 0)
    await shot('phone-composer')

    // 横屏时弹出键盘，仍看得见缩略图、一行文字和发送按钮。
    await page.setViewportSize({ width: 844, height: 390 })
    await page.locator(`${composer} textarea`).focus()
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('sprig:keyboard', { detail: 209 })))
    await page.locator('.chat[data-keyboard]').waitFor()
    await shot('phone-landscape')
    const at = async (css) => page.locator(css).boundingBox()
    const [strip2, text, sendButton] = [await at(`${composer} .ch-thumbs`), await at(`${composer} textarea`), await at('button.ch-send')]
    assert.ok(strip2.y >= 50 && text.height >= 25 && text.y >= strip2.y + strip2.height && sendButton.y >= text.y + text.height && sendButton.y + sendButton.height <= 181, JSON.stringify([strip2, text, sendButton]))
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('sprig:keyboard', { detail: 0 })))
    await page.locator(`${composer} textarea`).blur()
    await page.setViewportSize({ width: 390, height: 844 })

    mock.enqueueStreamText(['好。'])
    await send()
    await shot('phone-sent')
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    assert.equal(overflow, 0)
    await page.locator(`${question} .ch-thumb`).first().tap()
    const layer = page.locator('.ch-viewer')
    const count = layer.locator('.ch-viewer-bar span').first()
    await layer.waitFor()
    await page.waitForTimeout(450)
    await shot('phone-viewer')
    await swipe(420, 320, 60)
    await count.getByText('2 / 8').waitFor()
    await swipe(420, 60, 320)
    await count.getByText('1 / 8').waitFor()
    await page.waitForTimeout(450)

    // 放大后在图片里移动，不换到下一张。
    await page.touchscreen.tap(195, 440)
    await layer.locator('.is-zoomed').waitFor()
    assert.equal((await layer.locator('.is-zoomed').boundingBox()).width, 800)
    const inner = () => layer.locator('.ch-slide').first().evaluate((el) => Math.round(el.scrollLeft))
    assert.equal(await inner(), 205)
    await swipe(420, 320, 200)
    await page.waitForFunction(() => document.querySelector('.ch-slide').scrollLeft > 300)
    await swipe(420, 340, 20)
    await page.waitForFunction(() => document.querySelector('.ch-slide').scrollLeft === 410)
    await swipe(420, 340, 20)
    await page.waitForTimeout(300)
    assert.equal(await count.innerText(), '1 / 8')
    await page.touchscreen.tap(195, 440)
    await layer.locator('.is-zoomed').waitFor({ state: 'detached' })
    await page.waitForTimeout(450)
    await page.touchscreen.tap(195, 780)
    await layer.waitFor({ state: 'detached' })
    finish()
  })
})
