// Drives the isolated Sprig test build (identifier com.posvdm.sprig.e2etest) through WebView2 CDP.
// Needs tests/native/fake.mjs running. Usage: node tests/native/native.mjs <exe> <shotDir> <logDir>
// See src-tauri/README.md「原生窗口测试」.
import { createRequire } from 'node:module'
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const require = createRequire(new URL('../../package.json', import.meta.url))
const { chromium } = require('playwright-core')

const [EXE, SHOTS, LOGS] = process.argv.slice(2)
const KEY = 'sk-loopback-e2e-0000'
const PORT = 9339
const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let browser, page, child

function rec(step, ok, detail = '') {
  results.push({ step, ok, detail: String(detail).slice(0, 300) })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${step}${detail ? ' — ' + String(detail).slice(0, 200) : ''}`)
}
async function step(name, fn) {
  try {
    const d = await fn()
    rec(name, true, d ?? '')
  } catch (e) {
    rec(name, false, e?.message ?? e)
    try { await page?.screenshot({ path: path.join(LOGS, `fail-${results.length}.png`) }) } catch {}
  }
}
const check = (cond, msg) => { if (!cond) throw new Error(msg) }

async function launch(tag) {
  child = spawn(EXE, [], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` }, stdio: 'ignore' })
  const t0 = Date.now()
  for (;;) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
      break
    } catch {
      if (Date.now() - t0 > 30000) throw new Error('CDP not reachable')
      await sleep(500)
    }
  }
  for (;;) {
    page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith('http://tauri.localhost'))
    if (page) break
    if (Date.now() - t0 > 30000) throw new Error('app page not found')
    await sleep(300)
  }
  page.on('pageerror', (e) => rec(`${tag} pageerror`, false, e.message))
  await page.waitForSelector('.opus, .sprig-neon', { timeout: 20000 })
  return Date.now() - t0
}

async function close() {
  try { await browser?.close() } catch {}
  try { execFileSync('taskkill', ['/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  const t0 = Date.now()
  while (child.exitCode === null && Date.now() - t0 < 15000) await sleep(200)
  if (child.exitCode === null) {
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
    return 'forced'
  }
  // Let WebView2 child processes release the data folder.
  await sleep(1500)
  return 'graceful exit ' + child.exitCode
}

const shot = (name) => page.screenshot({ path: path.join(SHOTS, name) })
const settingsDialog = () => page.getByRole('dialog', { name: '设置' })
const field = (name) => settingsDialog().getByRole('group', { name, exact: true })

async function opusIdle() {
  await page.locator('article.op-msg.is-pending').first().waitFor({ state: 'detached', timeout: 20000 }).catch(() => {})
  await page.locator('[aria-label="发送"]').waitFor({ timeout: 20000 })
}
async function opusSend(text) {
  const box = page.locator('textarea[aria-label="消息"]').last()
  await box.fill(text)
  await box.press('Enter')
  await page.locator('article.op-msg.is-user', { hasText: text }).first().waitFor({ timeout: 10000 })
  await opusIdle()
}
const lastAssistant = () => page.locator('article.op-msg.is-assistant').last()

async function openSettings(tab) {
  if (await page.locator('.opus').count()) await page.locator('[aria-label="设置"]').first().click()
  else await page.locator('[aria-label="打开设置"]').first().click()
  await settingsDialog().waitFor()
  if (tab) await settingsDialog().getByRole('tab', { name: tab }).click()
}
const closeSettings = () => settingsDialog().getByRole('button', { name: '关闭设置' }).click()

async function neonIdle() {
  await page.locator('[aria-label="发送消息"]').waitFor({ timeout: 20000 })
}
async function neonSend(text) {
  const box = page.locator('textarea[aria-label="输入消息"]')
  await box.fill(text)
  await box.press('Enter')
  await page.locator('article.sn-msg-user', { hasText: text }).first().waitFor({ timeout: 10000 })
  await sleep(300)
  await neonIdle()
}

async function run1() {
  await step('run1 launch real app with clean data', async () => {
    const ms = await launch('run1')
    const info = await page.evaluate(() => ({ href: location.href, title: document.title, tauri: '__TAURI_INTERNALS__' in window, ui: document.documentElement.dataset.ui, demo: !!document.querySelector('.sp-demo-badge'), text: document.body.innerText.slice(0, 400) }))
    check(info.tauri, 'not running inside Tauri')
    check(!info.demo, 'demo bar visible')
    check(info.ui === 'opus', 'default ui is not opus')
    check(!info.text.includes('海边的旧车站'), 'sample data shown')
    return `${ms}ms ${info.href} title=${info.title}`
  })
  await sleep(800)
  await shot('01-opus-first-run.png')
  await step('run1 native window capture', async () => {
    const out = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('./shot-window.ps1', import.meta.url)), '-ProcessId', String(child.pid), '-Out', path.join(SHOTS, '00-native-window.png')]).toString().trim()
    return out
  })

  await step('settings: add loopback provider with key, fetch models', async () => {
    await openSettings('模型服务')
    await settingsDialog().getByRole('button', { name: '＋ 添加服务商' }).click()
    await field('名称').locator('input').fill('本机测试服务')
    await field('接口地址').locator('input').fill('http://127.0.0.1:18431/v1')
    await field('API Key').locator('input').fill(KEY)
    await settingsDialog().locator('.sp-actions .is-primary').click()
    await settingsDialog().getByText('已保存', { exact: true }).waitFor({ timeout: 10000 })
    const fetchBtn = settingsDialog().getByRole('button', { name: '拉取模型', exact: true })
    check(await fetchBtn.isEnabled(), '拉取模型 disabled after save')
    await fetchBtn.click()
    await settingsDialog().getByText('拉取到 2 个模型').waitFor({ timeout: 10000 })
    const chips = await settingsDialog().locator('.sp-chip').allInnerTexts()
    check(chips.join().includes('fake-chat'), 'models missing: ' + chips)
    check(await settingsDialog().locator('.sp-actions .is-primary').isDisabled(), 'form still dirty after fetching models')
    return chips.map((c) => c.replace('×', '').trim()).join(',')
  })
  await shot('02-settings-models.png')
  await step('settings: IPv6 loopback rejected in form', async () => {
    await settingsDialog().getByRole('button', { name: '＋ 添加服务商' }).click()
    await field('接口地址').locator('input').fill('http://[::1]:18431/v1')
    const hint = await field('接口地址').innerText()
    check(hint.includes('只支持 HTTPS'), 'no address warning: ' + hint)
    await settingsDialog().getByRole('button', { name: '放弃' }).click()
  })
  await step('settings: default assistant uses loopback provider', async () => {
    await settingsDialog().getByRole('tab', { name: '助手' }).click()
    await field('默认服务商').locator('select').selectOption({ label: '本机测试服务' })
    await field('默认模型').locator('input').fill('fake-chat')
    await settingsDialog().getByRole('button', { name: '保存并使用' }).click()
    await settingsDialog().getByText('已保存并切换到该助手').waitFor({ timeout: 5000 })
    await closeSettings()
  })

  await step('chat: streaming reply with context', async () => {
    await opusSend('你好，Sprig')
    const t1 = await lastAssistant().locator('.op-md').innerText()
    check(t1.includes('回声：你好，Sprig') && t1.includes('上下文 0 条'), t1)
    await opusSend('第二句')
    const t2 = await lastAssistant().locator('.op-md').innerText()
    check(t2.includes('上下文 2 条'), t2)
    return t2.split('\n')[0]
  })
  await step('chat: edit first user message creates sibling version', async () => {
    const first = page.locator('article.op-msg.is-user').first()
    await first.hover()
    await first.getByRole('button', { name: '编辑' }).click()
    const box = first.locator('textarea')
    await box.fill('你好，改过的问题')
    await box.press('Control+Enter')
    await opusIdle()
    const ver = await page.locator('article.op-msg.is-user').first().locator('.op-ver .op-ver-num').innerText()
    check(ver.trim() === '2 / 2', 'version ' + ver)
    check((await page.locator('article.op-msg.is-user').count()) === 1, 'other branch still shown')
    const t = await lastAssistant().locator('.op-md').innerText()
    check(t.includes('回声：你好，改过的问题') && t.includes('上下文 0 条'), t)
  })
  await step('chat: retry shows both versions side by side, set as context switches', async () => {
    const a = lastAssistant()
    await a.hover()
    await a.getByRole('button', { name: '重试' }).click()
    await opusIdle()
    const wrap = page.locator('.sp-compare-wrap').last()
    const cards = wrap.locator('.sp-compare .sp-version')
    check((await cards.count()) === 2, 'compare cards ' + (await cards.count()))
    for (let i = 0; i < 2; i++) {
      const t = await cards.nth(i).locator('.op-md').innerText()
      check(t.includes('回声：你好，改过的问题'), `card ${i + 1}: ${t}`)
    }
    const pager = wrap.locator('.sp-compare-context .sp-compare-pager-num')
    let num = (await pager.innerText()).trim()
    check(num === '1/2', 'context after retry ' + num)
    check(await cards.nth(0).evaluate((el) => el.classList.contains('is-context')), 'original reply not kept as context')
    await cards.nth(1).getByRole('button', { name: '设为上下文' }).click()
    await page.waitForFunction(() => {
      const all = document.querySelectorAll('.sp-compare-wrap')
      return all[all.length - 1]?.querySelector('.sp-compare-context .sp-compare-pager-num')?.textContent?.trim() === '2/2'
    }, null, { timeout: 5000 }).catch(() => {})
    num = (await pager.innerText()).trim()
    check(num === '2/2', 'context after 设为上下文 ' + num)
    check(await cards.nth(1).evaluate((el) => el.classList.contains('is-context')), 'second reply not context')
    return num
  })
  await step('error recovery: HTTP 500 shown without server text, retry succeeds', async () => {
    await opusSend('失败一次的问题')
    const err = await lastAssistant().locator('.op-msg-err').innerText()
    check(err.includes('HTTP 500') && !err.includes('sk-'), err)
    const a = lastAssistant()
    await a.hover()
    await a.getByRole('button', { name: '重试' }).click()
    await opusIdle()
    const t = await lastAssistant().locator('.op-md').innerText()
    check(t.includes('回声：失败一次的问题'), t)
    return err
  })
  await step('cancel: stop keeps partial text', async () => {
    const box = page.locator('textarea[aria-label="消息"]').last()
    await box.fill('慢一点')
    await box.press('Enter')
    await page.waitForFunction(() => {
      const all = document.querySelectorAll('article.op-msg.is-assistant .op-md')
      return (all[all.length - 1]?.textContent ?? '').length > 20
    }, null, { timeout: 15000 })
    await page.locator('[aria-label="停止生成"]').click()
    await opusIdle()
    const a = lastAssistant()
    const text = await a.innerText()
    check(text.includes('已停止'), text.slice(0, 120))
    check(text.includes('这是一段很慢的回复'), 'partial text lost')
    check(!text.includes('请求已取消') && !text.includes('AbortError'), 'cancel shown as error')
    return `${(await a.locator('.op-md').innerText()).length} chars kept`
  })
  await step('涩涩模式 · read → write → OK shows document text', async () => {
    await page.getByRole('radiogroup', { name: '对话模式' }).getByRole('radio', { name: '涩涩', exact: true }).click()
    await opusSend('写一段春天')
    const a = lastAssistant()
    const t = (await a.locator('.op-md').innerText()).replace(/\s+/g, ' ').trim()
    check(t === '春日小记 写一段春天。 风从河面吹来，柳枝刚冒出新芽。', 'not only document text: ' + t)
    check(!(await a.locator('.op-msg-err').count()), 'error shown')
    check(!(await a.locator('.op-trace').count()), 'tool trace shown')
    const all = await a.innerText()
    for (const hidden of ['read_document', 'write_document', '工具', 'OK']) check(!all.includes(hidden), `reply shows ${hidden}: ${all.slice(0, 200)}`)
    return t
  })
  await shot('03-opus-gemini.png')
  await step('涩涩模式 · OK without write is an error', async () => {
    await opusSend('跳过写入的请求')
    const a = lastAssistant()
    const err = (await a.locator('.op-msg-err').innerText()).trim()
    check(err === '回复未完成，请重试。', err)
    const all = await a.innerText()
    for (const leak of ['写入正文', '直接回复了内容', 'write_document', 'read_document', '工具', 'OK']) check(!all.includes(leak), `internal error shown (${leak}): ${all.slice(0, 200)}`)
    return err
  })

  await step('switch to Neon and chat there', async () => {
    await openSettings('外观')
    await settingsDialog().locator('.sp-card.is-neon').click()
    await closeSettings()
    await page.locator('.sprig-neon').waitFor({ timeout: 10000 })
    await neonSend('霓虹下的问题')
    const t = await page.locator('article.sn-msg-assistant').last().innerText()
    check(t.includes('霓虹下的问题') && t.includes('春日小记'), t.slice(0, 200))
  })
  await shot('04-neon.png')

  await step('sync: WebDAV with passphrase uploads library and encrypted key', async () => {
    await openSettings('同步')
    await field('WebDAV 地址').locator('input').fill('http://127.0.0.1:18432/sprig/')
    await field('用户名').locator('input').fill('e2e')
    await field('密码').locator('input').fill('dav-pass')
    await field('同步密码（可选）').locator('input[type=password]').fill('sync-pass-e2e')
    await settingsDialog().getByRole('button', { name: '保存并立即同步' }).click()
    await settingsDialog().locator('.sp-status.is-ok').waitFor({ timeout: 20000 })
    await settingsDialog().getByText('API Key 已用同步密码加密同步。').waitFor({ timeout: 10000 })
    const dump = await (await fetch('http://127.0.0.1:18432/__dump')).json()
    const names = Object.keys(dump)
    const all = JSON.stringify(dump)
    check(names.length === 2, 'files ' + names)
    check(all.includes('本机测试服务'), 'library missing provider')
    check(!all.includes(KEY), 'plaintext API key on server')
    check(!all.includes('sync-pass-e2e') && !all.includes('dav-pass'), 'password on server')
    return names.join(',')
  })
  await shot('05-sync.png')
  await step('sync: wrong passphrase keeps data sync, reports key status', async () => {
    await field('同步密码（可选）').locator('input[type=password]').fill('wrong-pass')
    await settingsDialog().getByRole('button', { name: '保存并立即同步' }).click()
    await settingsDialog().getByText('同步密码与云端不一致').waitFor({ timeout: 20000 })
    check(await settingsDialog().locator('.sp-status.is-ok').count(), 'library sync not ok')
    await field('同步密码（可选）').locator('.sp-check input').check()
    await settingsDialog().getByRole('button', { name: '保存并立即同步' }).click()
    await settingsDialog().getByText('未填写同步密码，API Key 没有同步').waitFor({ timeout: 20000 })
    const dump = JSON.stringify(await (await fetch('http://127.0.0.1:18432/__dump')).json())
    check(!dump.includes(KEY), 'plaintext key uploaded')
    await closeSettings()
  })
  await step('run1 close', async () => close())
}

async function run2() {
  await step('run2 relaunch: Neon pref, history and key persisted', async () => {
    await launch('run2')
    check(await page.locator('.sprig-neon').count(), 'ui pref lost')
    const n = await page.locator('article.sn-msg').count()
    check(n >= 2, 'history lost, messages=' + n)
    await openSettings('模型服务')
    await settingsDialog().locator('.sp-list button', { hasText: '本机测试服务' }).click()
    await field('API Key').getByText('已保存在本机').waitFor({ timeout: 5000 })
    await closeSettings()
    return `${n} messages on path`
  })
  await shot('06-neon-after-restart.png')
  await step('run2 chat after restart uses stored key', async () => {
    await neonSend('重启后的问题')
    const t = await page.locator('article.sn-msg-assistant').last().innerText()
    check(t.includes('重启后的问题') && !t.includes('API Key'), t.slice(0, 200))
  })
  await step('run2 close while a reply is streaming', async () => {
    await page.getByRole('group', { name: '对话模式' }).getByRole('button', { name: '普通' }).click()
    const box = page.locator('textarea[aria-label="输入消息"]')
    await box.fill('慢一点，关窗')
    await box.press('Enter')
    await page.locator('[aria-label="停止生成"]').waitFor({ timeout: 5000 })
    await sleep(2000)
    return close()
  })
}

async function run3() {
  await step('run3 interrupted reply recovered as error', async () => {
    await launch('run3')
    const t = await page.locator('article.sn-msg-assistant').last().innerText()
    check(t.includes('应用关闭时回复未完成'), t.slice(0, 200))
    check(t.includes('这是一段很慢的回复'), 'partial text lost')
  })
  await shot('07-interrupted-recovery.png')
  await step('run3 back to Opus', async () => {
    await openSettings('外观')
    await settingsDialog().locator('.sp-card.is-opus').click()
    await closeSettings()
    await page.locator('.opus').waitFor()
  })
  await shot('08-opus-history.png')
  await step('run3 close', async () => close())
}

fs.mkdirSync(SHOTS, { recursive: true })
fs.mkdirSync(LOGS, { recursive: true })
try {
  await run1()
  await run2()
  await run3()
} catch (e) {
  rec('fatal', false, e?.stack ?? e)
  await close().catch(() => {})
}
fs.writeFileSync(path.join(LOGS, 'native-results.json'), JSON.stringify(results, null, 1))
const failed = results.filter((r) => !r.ok).length
console.log(`\n${results.length - failed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
