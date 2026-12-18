import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createIsolatedContext, launchIsolatedBrowser } from './browser.mjs'
import { startViteServer } from './vite-server.mjs'

test('横屏宽度在两套界面实时生效，重载后保留，重置后恢复默认', async t => {
  const vite = await startViteServer()
  t.after(() => vite.stop())
  const { browser } = await launchIsolatedBrowser()
  t.after(() => browser.close())
  const { context, getBlockedExternalUrls } = await createIsolatedContext(browser, { viewport: { width: 1568, height: 882 } })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const settings = page.getByRole('dialog', { name: '设置' })
  const range = settings.getByRole('slider', { name: '横屏聊天宽度' })
  for (const [ui, messages, input] of [['opus', '.op-thread', '.op-compose-box'], ['neon', '.sn-stream-inner', '.sn-composer']]) {
    await page.goto(`${vite.url}?ui=${ui}`, { timeout: 90_000 })
    const open = async () => {
      await page.locator(ui === 'opus' ? 'button[aria-label="设置"]' : 'button[aria-label="打开设置"]').click({ timeout: 90_000 })
      await settings.getByRole('tab', { name: '外观' }).click()
    }
    const measure = async () => {
      const column = await page.locator(messages).boundingBox()
      const box = await page.locator(input).boundingBox()
      assert.ok(column && box)
      assert.ok(Math.abs(column.width - box.width) <= 2, `${ui} 消息和输入框宽度 ${column.width} / ${box.width}`)
      return box.width
    }
    await open()
    assert.equal(await range.inputValue(), '90')
    const initial = await measure()
    await range.press('End')
    const full = await measure()
    assert.ok(Math.abs(initial - full * 0.9) <= 2)
    await range.fill('67')
    assert.equal(await settings.locator('output').innerText(), '67%')
    assert.ok(Math.abs(await measure() - full * 0.67) <= 2)
    await page.reload()
    await open()
    assert.equal(await range.inputValue(), '67')
    assert.ok(Math.abs(await measure() - full * 0.67) <= 2)
    await range.press('Home')
    assert.ok(Math.abs(await measure() - full / 2) <= 2)
    await settings.getByRole('button', { name: '重置', exact: true }).click()
    assert.equal(await range.inputValue(), '90')
    assert.equal(await measure(), initial)
    t.diagnostic(`${ui} 1568×882，默认 ${initial}px，全宽 ${full}px`)
  }
  assert.deepEqual(getBlockedExternalUrls(), [])
  assert.deepEqual(errors, [])
})
