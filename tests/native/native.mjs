// Drives the isolated Sprig test build (identifier com.posvdm.sprig.e2etest) through WebView2 CDP.
// Needs tests/native/fake.mjs running. Usage: node tests/native/native.mjs <exe> <shotDir> <logDir>
// See src-tauri/README.md「原生窗口测试」.
import { createRequire } from 'node:module'
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMockDav } from '../e2e/mock-dav.mjs'
import { noise, png } from '../e2e/png.mjs'
import { acceptConfirm, askDeleteMessage, pullModels } from '../e2e/ui.mjs'
const require = createRequire(new URL('../../package.json', import.meta.url))
const { chromium } = require('playwright-core')

const [EXE, SHOTS, LOGS] = process.argv.slice(2)
const KEY = 'sk-loopback-e2e-0000'
const PORT = 9339
const DAV = { user: 'e2e', password: 'dav-pass' }
const IMAGES = path.join(process.env.APPDATA, 'com.posvdm.sprig.e2etest', 'images')
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
/** As large as a photo of a phone. */
const PHOTO = noise(1600, 1200)
const PHOTO_FILE = `${sha256(PHOTO)}.png`
const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let browser, page, child, dav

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
      // Without noDefaults, Playwright emulates a light system theme in the app window.
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`, { noDefaults: true })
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
  await page.waitForSelector('.chat', { timeout: 20000 })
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

async function idle() {
  await page.locator('article.ch-msg.is-pending').first().waitFor({ state: 'detached', timeout: 20000 }).catch(() => {})
  await page.locator('[aria-label="发送"]').waitFor({ timeout: 20000 })
}
async function send(text) {
  const box = page.locator('textarea[aria-label="消息"]').last()
  await box.fill(text)
  await box.press('Enter')
  await page.locator('article.ch-msg.is-user', { hasText: text }).first().waitFor({ timeout: 10000 })
  await idle()
}
const lastAssistant = () => page.locator('article.ch-msg.is-assistant').last()
async function waitFor(what, fn) {
  for (const deadline = Date.now() + 20000; !(await fn()); await sleep(100)) check(Date.now() < deadline, 'timeout: ' + what)
}
/** Picks a file for the message being written and waits until its thumbnail has loaded. */
async function attach(buffer) {
  await page.locator('form.ch-compose input[type="file"]').setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer })
  return loaded('form.ch-compose .ch-thumb img')
}
async function loaded(css) {
  await page.waitForFunction((css) => document.querySelector(css)?.naturalWidth, css, { timeout: 20000 })
  return page.locator(css).first().evaluate((img) => `${img.naturalWidth} ${new URL(img.src).origin}`)
}
const syncNow = () => page.locator('.ch-sync:enabled').click()
const davImages = () => [...dav.files.keys()].filter((name) => name.startsWith('/dav/sprig/images/')).map((name) => path.basename(name))

async function openSettings(tab) {
  await page.locator('[aria-label="设置"]').first().click()
  await settingsDialog().waitFor()
  if (tab) await settingsDialog().getByRole('tab', { name: tab }).click()
}
const closeSettings = () => settingsDialog().getByRole('button', { name: '关闭设置' }).click()

async function run1() {
  await step('run1 launch real app with clean data', async () => {
    const ms = await launch('run1')
    const info = await page.evaluate(() => ({ href: location.href, title: document.title, tauri: '__TAURI_INTERNALS__' in window, demo: !!document.querySelector('.sp-demo-badge'), text: document.body.innerText.slice(0, 400) }))
    check(info.tauri, 'not running inside Tauri')
    check(!info.demo, 'demo bar visible')
    check(!info.text.includes('海边的旧车站'), 'sample data shown')
    return `${ms}ms ${info.href} title=${info.title}`
  })
  await sleep(800)
  await shot('01-first-run.png')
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
    await pullModels(page)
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
    await send('你好，Sprig')
    const t1 = await lastAssistant().locator('.ch-md').innerText()
    check(t1.includes('回声：你好，Sprig') && t1.includes('上下文 0 条'), t1)
    await send('第二句')
    const t2 = await lastAssistant().locator('.ch-md').innerText()
    check(t2.includes('上下文 2 条'), t2)
    return t2.split('\n')[0]
  })
  await step('chat: edit first user message creates sibling version', async () => {
    const first = page.locator('article.ch-msg.is-user').first()
    await first.hover()
    await first.getByRole('button', { name: '编辑' }).click()
    const box = first.locator('textarea')
    await box.fill('你好，改过的问题')
    await box.press('Control+Enter')
    await idle()
    const ver = await page.locator('article.ch-msg.is-user').first().locator('.ch-ver .ch-ver-num').innerText()
    check(ver.trim() === '2 / 2', 'version ' + ver)
    check((await page.locator('article.ch-msg.is-user').count()) === 1, 'other branch still shown')
    const t = await lastAssistant().locator('.ch-md').innerText()
    check(t.includes('回声：你好，改过的问题') && t.includes('上下文 0 条'), t)
  })
  await step('chat: retry selects the new reply, both show side by side, set as context switches', async () => {
    const number = async () => (await page.locator('.ch-switch').last().locator('.ch-ver-num').innerText()).replace(/\s/g, '')
    const a = lastAssistant()
    await a.hover()
    await a.getByRole('button', { name: '重试' }).click()
    await idle()
    check((await number()) === '2/2', 'version after retry ' + (await number()))
    check(!(await page.locator('.sp-compare').count()), 'side by side without asking')
    await page.getByRole('button', { name: '并排' }).click()
    const cards = page.locator('.sp-compare .sp-version')
    check((await cards.count()) === 2, 'compare cards ' + (await cards.count()))
    for (let i = 0; i < 2; i++) {
      const t = await cards.nth(i).locator('.ch-md').innerText()
      check(t.includes('回声：你好，改过的问题'), `card ${i + 1}: ${t}`)
    }
    check(await cards.nth(1).evaluate((el) => el.classList.contains('is-context')), 'new reply not the context')
    await cards.nth(0).getByRole('button', { name: '设为上下文' }).click()
    await page.waitForFunction(() => document.querySelector('.sp-version')?.classList.contains('is-context'), null, { timeout: 5000 }).catch(() => {})
    const chosen = await number()
    check(chosen === '1/2', 'context after 设为上下文 ' + chosen)
    await page.getByRole('button', { name: '单独' }).click()
    check(!(await page.locator('.sp-compare').count()), 'still side by side')
    return chosen
  })
  await step('error recovery: HTTP 500 shown without server text, retry succeeds', async () => {
    await send('失败一次的问题')
    const err = await lastAssistant().locator('.ch-msg-err').innerText()
    check(err.includes('HTTP 500') && !err.includes('sk-'), err)
    const a = lastAssistant()
    await a.hover()
    await a.getByRole('button', { name: '重试' }).click()
    await idle()
    const t = await lastAssistant().locator('.ch-md').innerText()
    check(t.includes('回声：失败一次的问题'), t)
    return err
  })
  await step('cancel: stop keeps partial text', async () => {
    const box = page.locator('textarea[aria-label="消息"]').last()
    await box.fill('慢一点')
    await box.press('Enter')
    await page.waitForFunction(() => {
      const all = document.querySelectorAll('article.ch-msg.is-assistant .ch-md')
      return (all[all.length - 1]?.textContent ?? '').length > 20
    }, null, { timeout: 15000 })
    await page.locator('[aria-label="停止生成"]').click()
    await idle()
    const a = lastAssistant()
    const text = await a.innerText()
    check(text.includes('已停止'), text.slice(0, 120))
    check(text.includes('这是一段很慢的回复'), 'partial text lost')
    check(!text.includes('请求已取消') && !text.includes('AbortError'), 'cancel shown as error')
    return `${(await a.locator('.ch-md').innerText()).length} chars kept`
  })
  await step('images: a picked photo is shown and sent byte for byte', async () => {
    await page.locator('button', { hasText: '新话题' }).first().click()
    const shown = await attach(PHOTO)
    check(shown === '1600 http://sprig-image.localhost', shown)
    await send('看图')
    const t = await lastAssistant().locator('.ch-md').innerText()
    check(t.includes(PHOTO_FILE.slice(0, 12)) && t.includes('上下文 0 条'), t)
    check(fs.readFileSync(path.join(IMAGES, PHOTO_FILE)).equals(PHOTO), 'stored file differs')
    await loaded('article.ch-msg.is-user .ch-thumb img')
    await send('接着看')
    check((await lastAssistant().locator('.ch-md').innerText()).includes('上下文 2 条'), 'follow-up failed')
    return `${PHOTO.length} bytes`
  })
  await shot('09-image.png')
  await step('images: stopping a reply closes its connection and keeps the partial text', async () => {
    const closed = async () => Number(await (await fetch('http://127.0.0.1:18431/__closed')).text())
    const before = await closed()
    await attach(png(64, 48, [200, 40, 90]))
    const box = page.locator('textarea[aria-label="消息"]').last()
    await box.fill('慢一点看图')
    await box.press('Enter')
    await page.waitForFunction(() => [...document.querySelectorAll('article.ch-msg.is-assistant .ch-md')].at(-1)?.textContent.includes('很慢的回复'), null, { timeout: 15000 })
    await page.locator('[aria-label="停止生成"]').click()
    await idle()
    const text = await lastAssistant().innerText()
    check(text.includes('已停止') && text.includes('这是一段很慢的回复'), text.slice(0, 120))
    await waitFor('connection closed', async () => (await closed()) > before)
  })
  await step('写作模式 · read → write → OK shows document text', async () => {
    await page.locator('button.ch-mode').click()
    await page.getByRole('dialog', { name: '对话模式' }).getByRole('menuitemradio', { name: /^写作模式/ }).click()
    await send('写一段春天')
    const a = lastAssistant()
    const t = (await a.locator('.ch-md').innerText()).replace(/\s+/g, ' ').trim()
    check(t === '春日小记 写一段春天。 风从河面吹来，柳枝刚冒出新芽。', 'not only document text: ' + t)
    check(!(await a.locator('.ch-msg-err').count()), 'error shown')
    const all = await a.innerText()
    for (const hidden of ['read_document', 'write_document', '工具', 'OK']) check(!all.includes(hidden), `reply shows ${hidden}: ${all.slice(0, 200)}`)
    return t
  })
  await shot('03-gemini.png')
  await step('涩涩模式 · OK without write is an error', async () => {
    await send('跳过写入的请求')
    const a = lastAssistant()
    const err = (await a.locator('.ch-msg-err').innerText()).trim()
    check(err === '模型没有写入正文，模型回复如下', err)
    const said = (await a.locator('.ch-said').innerText()).trim()
    check(said === 'OK', said)
    const all = await a.innerText()
    for (const leak of ['直接回复了内容', 'write_document', 'read_document', '工具']) check(!all.includes(leak), `internal error shown (${leak}): ${all.slice(0, 200)}`)
    return err
  })

  await step('switch to dark theme and chat there', async () => {
    await openSettings('外观')
    await settingsDialog().getByRole('radio', { name: '深色' }).click()
    await closeSettings()
    check(await page.evaluate(() => document.documentElement.dataset.theme) === 'dark', 'theme not applied')
    await send('深色下的问题')
    const t = await page.locator('article.ch-msg.is-assistant').last().innerText()
    check(t.includes('深色下的问题') && t.includes('春日小记'), t.slice(0, 200))
  })
  await shot('04-dark.png')

  await step('sync: WebDAV with passphrase uploads library, encrypted key and images', async () => {
    await openSettings('同步')
    await field('WebDAV 地址').locator('input').fill(`${dav.base}/dav/`)
    await field('用户名').locator('input').fill(DAV.user)
    await field('密码').locator('input').fill(DAV.password)
    await field('同步密码（可选）').locator('input[type=password]').fill('sync-pass-e2e')
    await settingsDialog().getByRole('button', { name: '保存并立即同步' }).click()
    await settingsDialog().locator('.sp-status.is-ok').waitFor({ timeout: 20000 })
    await settingsDialog().getByText('API Key 已用同步密码加密同步。').waitFor({ timeout: 10000 })
    const names = [...dav.files.keys()]
    const all = [...dav.files.values()].map(({ body }) => body.toString()).join()
    check(names.length === 4 && dav.hasDir('/dav/sprig/images/'), 'files ' + names)
    check(all.includes('本机测试服务'), 'library missing provider')
    check(!all.includes(KEY), 'plaintext API key on server')
    check(!all.includes('sync-pass-e2e') && !all.includes(DAV.password), 'password on server')
    check(dav.files.get(`/dav/sprig/images/${PHOTO_FILE}`).body.equals(PHOTO), 'uploaded image differs')
    return names.map((name) => name.replace(/[0-9a-f]{56}\./, '….')).join(',')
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
    check(![...dav.files.values()].some(({ body }) => body.includes(KEY)), 'plaintext key uploaded')
    await closeSettings()
  })
  await step('sync: images of deleted questions leave the server, missing ones are downloaded again', async () => {
    await askDeleteMessage(page, page.locator('article.ch-msg.is-user', { hasText: '慢一点看图' }))
    await acceptConfirm(page, '删除')
    await syncNow()
    await waitFor('image deleted on the server', () => davImages().join() === PHOTO_FILE)
    const file = path.join(IMAGES, PHOTO_FILE)
    fs.rmSync(file)
    await syncNow()
    await waitFor('image downloaded', () => fs.existsSync(file))
    check(fs.readFileSync(file).equals(PHOTO), 'downloaded image differs')
    await loaded('article.ch-msg.is-user .ch-thumb img')
    // Never sent, so the next start removes it.
    await attach(png(80, 60, [40, 90, 200]))
    check(fs.readdirSync(IMAGES).length === 3, 'files ' + fs.readdirSync(IMAGES))
  })
  await step('run1 close', async () => close())
}

async function run2() {
  await step('run2 relaunch: theme pref, history and key persisted', async () => {
    await launch('run2')
    check(await page.evaluate(() => document.documentElement.dataset.theme) === 'dark', 'theme pref lost')
    const n = await page.locator('article.ch-msg').count()
    check(n >= 2, 'history lost, messages=' + n)
    await loaded('article.ch-msg.is-user .ch-thumb img')
    check(fs.readdirSync(IMAGES).join() === PHOTO_FILE, 'unused images kept: ' + fs.readdirSync(IMAGES))
    await openSettings('模型服务')
    await settingsDialog().locator('.sp-list button', { hasText: '本机测试服务' }).click()
    await field('API Key').getByText('已保存在本机').waitFor({ timeout: 5000 })
    await closeSettings()
    return `${n} messages on path`
  })
  await shot('06-after-restart.png')
  await step('run2 chat after restart uses stored key', async () => {
    await send('重启后的问题')
    const t = await page.locator('article.ch-msg.is-assistant').last().innerText()
    check(t.includes('重启后的问题') && !t.includes('API Key'), t.slice(0, 200))
  })
  await step('run2 close while a reply is streaming', async () => {
    await page.locator('button.ch-mode').click()
    await page.getByRole('dialog', { name: '对话模式' }).getByRole('menuitemradio', { name: /^普通对话/ }).click()
    const box = page.locator('textarea[aria-label="消息"]')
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
    const t = await page.locator('article.ch-msg.is-assistant').last().innerText()
    check(t.includes('应用关闭时回复未完成'), t.slice(0, 200))
    check(t.includes('这是一段很慢的回复'), 'partial text lost')
  })
  await shot('07-interrupted-recovery.png')
  await step('run3 back to system theme', async () => {
    await openSettings('外观')
    await settingsDialog().getByRole('radio', { name: '跟随系统' }).click()
    await closeSettings()
  })
  await shot('08-history.png')
  await step('run3 close', async () => close())
}

fs.mkdirSync(SHOTS, { recursive: true })
fs.mkdirSync(LOGS, { recursive: true })
try {
  dav = await startMockDav(DAV)
  dav.useDirs(['/dav/'])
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
