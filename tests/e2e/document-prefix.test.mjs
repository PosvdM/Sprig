import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createIsolatedContext, launchIsolatedBrowser } from './browser.mjs'
import { startViteServer } from './vite-server.mjs'

test('文档前置提示词可独立保存、复制和恢复默认', async t => {
  const vite = await startViteServer()
  t.after(() => vite.stop())
  const { browser } = await launchIsolatedBrowser()
  t.after(() => browser.close())
  const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const dialog = page.getByRole('dialog', { name: '设置' })
  const open = async () => {
    await page.getByRole('button', { name: '设置', exact: true }).click({ timeout: 90_000 })
    await dialog.getByRole('tab', { name: '涩涩预设' }).click()
  }
  const field = name => dialog.getByRole('group', { name, exact: true }).locator('textarea')
  const prefix = field('文档前置提示词')
  const save = async () => {
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await dialog.locator('footer .is-primary:disabled').waitFor()
  }
  await page.goto(vite.url + '?ui=opus', { timeout: 90_000 })
  await open()
  assert.equal(await prefix.inputValue(), '')
  const system = await field('系统提示词').inputValue()
  const input = '先交代场景，再写对话。\n保留字面量 {{input}}。'
  await prefix.fill(input)
  await save()
  await page.reload()
  await open()
  assert.equal(await prefix.inputValue(), input)
  assert.equal(await field('系统提示词').inputValue(), system)
  await dialog.getByRole('button', { name: '复制', exact: true }).click()
  assert.equal(await prefix.inputValue(), input)
  await save()
  page.once('dialog', d => d.accept())
  await dialog.getByRole('button', { name: '恢复默认' }).click()
  assert.equal(await prefix.inputValue(), '')
  await save()
  await dialog.locator('.sp-list button').filter({ hasText: /^涩涩模式$/ }).click()
  assert.equal(await prefix.inputValue(), input)
  assert.deepEqual(getBlockedExternalUrls(), [])
  assert.deepEqual(errors, [])
})
