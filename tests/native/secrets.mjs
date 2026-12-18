// Checks secrets and stored data in the isolated Sprig test build (identifier com.posvdm.sprig.e2etest),
// where WebDAV passwords and API Keys live in the system credential store and survive a restart:
// - an API Key kept for a provider's previous address: warning after sync, clearing it, syncing again;
// - an API Key conflict between two devices: warning without key text, clearing, syncing again;
// - plain secrets written by an older version: never sent, re-enter or clear prompts, clearing;
// - an unreadable or blank stored library stops the start and keeps the stored value.
// Device A is a headless Chromium on the Vite dev server; it changes the WebDAV data the way another
// device would. WebDAV, model services and Vite use free loopback ports; WebView2 CDP uses 9339.
// Starts from empty test data (run tests/native/clean-test-data.sh first) and leaves test data behind
// for that script to remove. Usage: node tests/native/secrets.mjs <exe> <shotDir> <logDir>
// Run it serially with native.mjs and single-instance.mjs; see src-tauri/README.md「原生窗口测试」.
import { createRequire } from 'node:module'
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { createIsolatedContext, launchIsolatedBrowser } from '../e2e/browser.mjs'
import { startViteServer } from '../e2e/vite-server.mjs'
const require = createRequire(new URL('../../package.json', import.meta.url))
const { chromium } = require('playwright-core')

const [EXE_ARG, SHOTS, LOGS] = process.argv.slice(2)
const EXE = path.resolve(EXE_ARG)
const IDENTIFIER = 'com.posvdm.sprig.e2etest'
const CDP_PORT = 9339
const USER = 'e2e-native-user'
const DAV_PASSWORD = 'FAKE-NATIVE-DAV-PASSWORD'
const VAULT = 'FAKE-NATIVE-VAULT'
const OLD_KEY = 'sk-fake-native-old-address'
const NEW_KEY = 'sk-fake-native-new-address'
const OTHER_KEY = 'sk-fake-native-other'
const CONFLICT_KEY_A = 'sk-fake-native-conflict-a'
const CONFLICT_KEY_B = 'sk-fake-native-conflict-b'
const LEGACY_PASSWORD = 'FAKE-NATIVE-LEGACY-PLAIN-PASSWORD'
const LEGACY_VAULT = 'FAKE-NATIVE-LEGACY-PLAIN-VAULT'
const MOVED = '迁移的服务'
const OTHER = '其他服务'
const CONFLICT = '冲突的服务'
const KEY_OK = 'API Key 已用同步密码加密同步。'
const MISMATCH = '以下服务商的 API Key 与当前服务地址不匹配，没有同步'
const KEY_CONFLICT = '有服务商在本机和云端保存了不同的 API Key'
const LEGACY_NOTE = '由旧版本保存，没有记录所属的服务器'
const LIBRARY_INVALID = '本机的聊天记录无法识别，可能已损坏'
const SECRET_TEXT = /sk-fake|FAKE-NATIVE/
const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const check = (cond, msg) => { if (!cond) throw new Error(msg) }
let app // { child, browser, page }
let deviceA // { context, page, dialog, errors, blocked }

function rec(step, ok, detail = '') {
  results.push({ step, ok, detail: String(detail).slice(0, 300) })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${step}${detail ? ' — ' + String(detail).slice(0, 200) : ''}`)
}
/** Runs one step; a failed step stops the run, as later steps depend on its state. */
async function step(name, fn) {
  try {
    rec(name, true, (await fn()) ?? '')
  } catch (e) {
    rec(name, false, e?.message ?? e)
    try { await app?.page?.screenshot({ path: path.join(LOGS, `secrets-fail-${results.length}.png`) }) } catch {}
    throw e
  }
}

const portOpen = (port) => new Promise((resolve) => {
  const s = net.connect({ host: '127.0.0.1', port })
  s.once('connect', () => { s.destroy(); resolve(true) })
  s.once('error', () => resolve(false))
})
async function freePort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}
async function listen(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve) }) }
}

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, cache-control, content-type, accept, if-match, if-none-match, if-unmodified-since',
  'Access-Control-Expose-Headers': 'ETag, Last-Modified',
}

/** WebDAV with GET and conditional PUT; overwriting replies 204. Records every request. */
async function startDav() {
  const files = new Map()
  const requests = []
  let seq = 0
  const server = await listen((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return }
      const body = Buffer.concat(chunks).toString('utf8')
      const [scheme, encoded] = (req.headers.authorization ?? '').split(' ')
      const [user, pass] = scheme === 'Basic' ? Buffer.from(encoded ?? '', 'base64').toString('utf8').split(':') : []
      const p = (req.url ?? '/').split('?')[0]
      const entry = { method: req.method, path: p, user, pass, body, status: 0 }
      requests.push(entry)
      const reply = (status, headers = {}, text) => { entry.status = status; res.writeHead(status, { ...cors, ...headers }); res.end(text) }
      if (user !== USER || pass !== DAV_PASSWORD) return reply(401)
      const existing = files.get(p)
      if (req.method === 'GET') return existing ? reply(200, { 'Content-Type': 'application/json', ETag: existing.etag }, existing.body) : reply(404)
      if (req.method === 'PUT') {
        const ifMatch = req.headers['if-match']
        if ((req.headers['if-none-match'] === '*' && existing) || (typeof ifMatch === 'string' && existing?.etag !== ifMatch)) return reply(412)
        const etag = `"n${++seq}"`
        files.set(p, { body, etag })
        return reply(existing ? 204 : 201, { ETag: etag })
      }
      reply(405)
    })
  })
  return { ...server, files, requests }
}

/** OpenAI-compatible model list; records the key of every request. */
async function startModels() {
  const keys = []
  const server = await listen((req, res) => {
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return }
    keys.push((req.headers.authorization ?? '').replace(/^Bearer /, ''))
    res.writeHead(200, { ...cors, 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'fake-model' }] }))
  })
  return { ...server, keys }
}

function running() {
  const quoted = EXE.replace(/'/g, "''")
  const out = execFileSync('powershell', ['-NoProfile', '-Command', `@(Get-Process | Where-Object { $_.Path -eq '${quoted}' }).Count`])
  return Number(out.toString().trim())
}

/** Starts the test build and connects over CDP. `ready` is a selector the page shows when started. */
async function launch(tag, ready = '.opus, .sprig-neon') {
  check(running() === 0, 'another instance of the test build is running')
  check(!(await portOpen(CDP_PORT)), `port ${CDP_PORT} is in use`)
  const env = { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}` }
  const child = spawn(EXE, [], { env, stdio: 'ignore' })
  const t0 = Date.now()
  let browser, page
  for (;;) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`)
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
  // 「清除 Key」 asks for confirmation.
  const dialogs = []
  page.on('dialog', (d) => { dialogs.push(d.message()); d.accept() })
  await page.waitForSelector(ready, { timeout: 20000 })
  app = { child, browser, page, dialogs }
  const info = await page.evaluate(() => ({ tauri: '__TAURI_INTERNALS__' in window, href: location.href }))
  check(info.tauri, 'not running inside Tauri')
  return `${Date.now() - t0}ms ${info.href}`
}

async function close() {
  const { child, browser } = app
  try { await browser.close() } catch {}
  try { execFileSync('taskkill', ['/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  const t0 = Date.now()
  while (child.exitCode === null && Date.now() - t0 < 15000) await sleep(200)
  let how = 'graceful exit ' + child.exitCode
  if (child.exitCode === null) {
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
    how = 'forced'
  }
  // Let WebView2 child processes release the data folder.
  await sleep(1500)
  app = undefined
  return how
}

const invoke = (cmd, args) => app.page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args])
const shot = (name) => app.page.screenshot({ path: path.join(SHOTS, name) })
const dialogOf = (page) => page.getByRole('dialog', { name: '设置' })
const field = (dialog, name) => dialog.getByRole('group', { name, exact: true })

async function openSettings(page, tab) {
  const dialog = dialogOf(page)
  if (!(await dialog.count())) {
    if (await page.locator('.opus').count()) await page.locator('[aria-label="设置"]').first().click()
    else await page.locator('[aria-label="打开设置"]').first().click()
    await dialog.waitFor()
  }
  if (tab) await dialog.getByRole('tab', { name: tab }).click()
  return dialog
}

async function addProvider(dialog, name, baseUrl, key) {
  await dialog.getByRole('tab', { name: '模型服务' }).click()
  await dialog.getByRole('button', { name: /添加服务商/ }).click()
  await field(dialog, '名称').locator('input').fill(name)
  await field(dialog, '接口地址').locator('input').fill(baseUrl)
  if (key) await field(dialog, 'API Key').locator('input').fill(key)
  await dialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
  await dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ timeout: 10000 })
}

async function openProvider(dialog, name, hint) {
  await dialog.getByRole('tab', { name: '模型服务' }).click()
  await dialog.locator('.sp-list button', { hasText: name }).click()
  const input = field(dialog, '名称').locator('input')
  const t0 = Date.now()
  while ((await input.inputValue()) !== name) {
    if (Date.now() - t0 > 10000) throw new Error(`provider ${name} not opened`)
    await sleep(50)
  }
  await field(dialog, 'API Key').locator('.sp-hint', { hasText: hint }).waitFor({ timeout: 10000 })
}

async function saveKey(dialog, key) {
  await field(dialog, 'API Key').locator('input').fill(key)
  await dialog.getByRole('button', { name: '保存 Key' }).click()
  await dialog.locator('.sp-note.is-ok', { hasText: 'API Key 已保存在本机' }).waitFor({ timeout: 10000 })
}

async function clearKey(dialog) {
  const asked = app.dialogs.length
  await dialog.getByRole('button', { name: '清除 Key' }).click()
  await dialog.locator('.sp-note.is-ok', { hasText: '已清除本机的 API Key' }).waitFor({ timeout: 10000 })
  check(app.dialogs.length === asked + 1, 'no confirmation before clearing')
  await field(dialog, 'API Key').locator('.sp-hint', { hasText: '未设置' }).waitFor({ timeout: 10000 })
}

/** Fills the sync form and clicks 「保存并立即同步」, then waits for the result. */
async function saveAndSync(dialog, { url, password, passphrase, expectOk = true } = {}) {
  await dialog.getByRole('tab', { name: '同步' }).click()
  const address = field(dialog, 'WebDAV 地址').locator('input')
  await address.waitFor()
  if (url) {
    await address.fill(url)
    await field(dialog, '用户名').locator('input').fill(USER)
  }
  if (password) await field(dialog, '密码').locator('input[type=password]').fill(password)
  if (passphrase) await field(dialog, '同步密码（可选）').locator('input[type=password]').fill(passphrase)
  // Record the status passing through syncing, which can be too short to poll for.
  const page = dialog.page()
  await page.evaluate(() => {
    const el = document.querySelector('[role=dialog] .sp-status')
    window.__sprigSawSync = false
    new MutationObserver(() => { if (el.classList.contains('is-syncing')) window.__sprigSawSync = true }).observe(el, { attributes: true })
  })
  await dialog.getByRole('button', { name: '保存并立即同步' }).click()
  await page.waitForFunction(() => window.__sprigSawSync && !document.querySelector('[role=dialog] .sp-status.is-syncing'), null, { timeout: 20000 })
  const done = dialog.locator('.sp-status.is-ok, .sp-status.is-error')
  await done.waitFor({ timeout: 20000 })
  const cls = await done.getAttribute('class')
  if (expectOk) check(/is-ok/.test(cls), 'sync failed: ' + (await done.innerText()))
  return done.innerText()
}

function assertNeverSent(dav, values) {
  for (const r of dav.requests) for (const v of values) check(r.pass !== v && !r.body.includes(v), `${r.method} ${r.path} carried a value it must not send`)
}

async function openDeviceA(browser, url) {
  const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (err) => errors.push(String(err)))
  page.on('dialog', (d) => d.accept())
  await page.goto(url, { waitUntil: 'networkidle', timeout: 120_000 })
  const dialog = await openSettings(page)
  return { context, page, dialog, errors, blocked: getBlockedExternalUrls }
}

async function main(dav, oldApi, newApi, vite, chromiumBrowser) {
  const dir = `${dav.base}/sprig-native-secrets/`
  const secretsPath = '/sprig-native-secrets/sprig/secrets.v1.json'

  await step('run1 launch test build with empty data', async () => launch('run1'))
  await step('device B (native): providers with keys at the old address, sync without passphrase', async () => {
    const d = await openSettings(app.page)
    await addProvider(d, MOVED, `${oldApi.base}/v1`, OLD_KEY)
    await addProvider(d, OTHER, `${oldApi.base}/v1`, OTHER_KEY)
    await saveAndSync(d, { url: dir, password: DAV_PASSWORD })
    await d.locator('.sp-note', { hasText: '未填写同步密码' }).waitFor({ timeout: 10000 })
  })
  await step('device A (browser): sync with passphrase, move provider to new address with a new key', async () => {
    deviceA = await openDeviceA(chromiumBrowser, vite.url)
    const d = deviceA.dialog
    await saveAndSync(d, { url: dir, password: DAV_PASSWORD, passphrase: VAULT })
    await d.locator('.sp-note.is-ok', { hasText: KEY_OK }).waitFor({ timeout: 10000 })
    await openProvider(d, MOVED, /已保存在本机|未设置/)
    await field(d, '接口地址').locator('input').fill(`${newApi.base}/v1`)
    await field(d, 'API Key').locator('input').fill(NEW_KEY)
    await d.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
    await d.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
    // A provider both devices get without a key, for the conflict below.
    await addProvider(d, CONFLICT, `${newApi.base}/v1`)
    await saveAndSync(d)
    check(dav.files.has(secretsPath), 'device A did not upload keys')
  })
  await step('device B: sync with passphrase warns about the old-address key only', async () => {
    const d = await openSettings(app.page)
    await saveAndSync(d, { passphrase: VAULT })
    const warning = d.locator('.sp-note.is-error', { hasText: MISMATCH })
    await warning.waitFor({ timeout: 10000 })
    const text = await warning.innerText()
    check(text.includes(MOVED) && !text.includes(OTHER) && !text.includes(KEY_OK), text)
    check(!SECRET_TEXT.test(await d.innerText()), 'secret text shown')
    return text.slice(0, 80)
  })
  await shot('secrets-01-origin-mismatch.png')
  await step('run1 close', async () => close())

  await step('run2 relaunch: warning, saved passwords and old key survive the restart', async () => {
    await launch('run2')
    const d = await openSettings(app.page, '同步')
    await d.locator('.sp-note.is-error', { hasText: MISMATCH }).waitFor({ timeout: 10000 })
    const pw = await field(d, '密码').locator('input[type=password]').getAttribute('placeholder')
    const pp = await field(d, '同步密码（可选）').locator('input[type=password]').getAttribute('placeholder')
    check(pw === '已保存，留空不修改' && pp === '已保存，留空不修改', `${pw} / ${pp}`)
  })
  await shot('secrets-02-after-restart.png')
  await step('device B: clear the old-address key from the warning, sync fetches the new key', async () => {
    const d = dialogOf(app.page)
    await d.getByRole('button', { name: '打开「模型服务」' }).click()
    await openProvider(d, MOVED, '属于原来的服务地址')
    await clearKey(d)
    await openProvider(d, OTHER, '已保存在本机')
    await saveAndSync(d)
    await d.locator('.sp-note.is-ok', { hasText: KEY_OK }).waitFor({ timeout: 10000 })
    check(!(await d.locator('.sp-note', { hasText: MISMATCH }).count()), 'mismatch warning still shown')
    await openProvider(d, MOVED, '已保存在本机')
    await d.getByRole('button', { name: '拉取模型' }).click()
    await d.locator('.sp-note.is-ok', { hasText: '拉取到 1 个模型' }).waitFor({ timeout: 10000 })
    check(JSON.stringify(newApi.keys) === JSON.stringify([NEW_KEY]), 'new address keys ' + newApi.keys.length)
    check(oldApi.keys.length === 0, 'old address received a request')
  })

  await step('key conflict: both devices set different keys for one provider', async () => {
    const b = dialogOf(app.page)
    await openProvider(b, CONFLICT, '未设置')
    await saveKey(b, CONFLICT_KEY_B)
    await openProvider(deviceA.dialog, CONFLICT, '未设置')
    await saveKey(deviceA.dialog, CONFLICT_KEY_A)
    await saveAndSync(deviceA.dialog)
    await deviceA.dialog.locator('.sp-note.is-ok', { hasText: KEY_OK }).waitFor({ timeout: 10000 })
    await saveAndSync(b)
    const warning = b.locator('.sp-note.is-error', { hasText: KEY_CONFLICT })
    await warning.waitFor({ timeout: 10000 })
    const text = await warning.innerText()
    check(text.includes(`涉及的服务商：${CONFLICT}`), text)
    check(!SECRET_TEXT.test(await b.innerText()), 'secret text shown')
  })
  await shot('secrets-03-key-conflict.png')
  await step('key conflict: clearing the local key and syncing takes the cloud key', async () => {
    const b = dialogOf(app.page)
    await openProvider(b, CONFLICT, '已保存在本机')
    await clearKey(b)
    await saveAndSync(b)
    await b.locator('.sp-note.is-ok', { hasText: KEY_OK }).waitFor({ timeout: 10000 })
    await openProvider(b, CONFLICT, '已保存在本机')
    await b.getByRole('button', { name: '拉取模型' }).click()
    await b.locator('.sp-note.is-ok', { hasText: '拉取到 1 个模型' }).waitFor({ timeout: 10000 })
    check(newApi.keys.at(-1) === CONFLICT_KEY_A, 'conflict provider did not use the cloud key')
    check(!newApi.keys.includes(CONFLICT_KEY_B), 'local conflicting key was sent')
    check(dav.requests.some((r) => r.method === 'PUT' && r.status === 204), 'no 204 overwrite')
  })

  await step('legacy: plain secrets written as an older version would', async () => {
    await invoke('secret_set', { name: 'sync:password', value: LEGACY_PASSWORD })
    await invoke('secret_set', { name: 'sync:passphrase', value: LEGACY_VAULT })
    check((await invoke('secret_get', { name: 'sync:password' })) === LEGACY_PASSWORD, 'plain password not stored')
    return close()
  })
  await step('run3 relaunch: legacy secrets are kept unused and the page asks to re-enter or clear them', async () => {
    await launch('run3')
    const d = await openSettings(app.page, '同步')
    const legacy = d.locator('.sp-note.is-error', { hasText: LEGACY_NOTE })
    await legacy.waitFor({ timeout: 10000 })
    check((await legacy.innerText()).includes('WebDAV 密码和同步密码'), await legacy.innerText())
    const pw = await field(d, '密码').locator('input[type=password]').getAttribute('placeholder')
    check(pw === '旧版本保存的密码暂不使用，请重新填写', pw)
    check((await d.locator('.sp-check').count()) === 2, 'clear boxes missing')
    check((await invoke('secret_get', { name: 'sync:password' })) === LEGACY_PASSWORD, 'legacy password removed at start')
  })
  await shot('secrets-04-legacy-prompt.png')
  await step('legacy: syncing does not send the plain password', async () => {
    const d = dialogOf(app.page)
    const before = dav.requests.length
    const status = await saveAndSync(d, { expectOk: false })
    check(status.includes('请在「设置 → 同步」中重新填写密码'), status)
    check(dav.requests.length === before, 'requests were sent')
    check(!SECRET_TEXT.test(await d.innerText()), 'secret text shown')
    assertNeverSent(dav, [LEGACY_PASSWORD, LEGACY_VAULT])
  })
  await step('legacy: clearing both removes them from the credential store', async () => {
    const d = dialogOf(app.page)
    for (const box of await d.locator('.sp-check input').all()) await box.check()
    await d.getByRole('button', { name: '保存', exact: true }).click()
    await d.locator('.sp-note.is-ok', { hasText: '没有保存 WebDAV 密码' }).waitFor({ timeout: 10000 })
    await d.locator('.sp-note', { hasText: LEGACY_NOTE }).waitFor({ state: 'detached' })
    check((await invoke('secret_get', { name: 'sync:password' })) === null, 'password still stored')
    check((await invoke('secret_get', { name: 'sync:passphrase' })) === null, 'passphrase still stored')
    await saveAndSync(d, { password: DAV_PASSWORD, passphrase: VAULT })
    await d.locator('.sp-note.is-ok', { hasText: KEY_OK }).waitFor({ timeout: 10000 })
    assertNeverSent(dav, [LEGACY_PASSWORD, LEGACY_VAULT])
  })
  await shot('secrets-05-legacy-cleared.png')

  for (const [tag, value] of [['run4', '{"providers": [ broken'], ['run5', '   ']]) {
    await step(`${tag} stored library ${JSON.stringify(value)} stops the start and is kept`, async () => {
      const original = await invoke('kv_get', { name: 'library' })
      check(JSON.parse(original).providers.length >= 3, 'library not stored before')
      await invoke('kv_set', { name: 'library', value })
      await close()
      const before = dav.requests.length
      await launch(tag, 'text=Sprig 启动失败')
      const text = await app.page.locator('body').innerText()
      check(text.includes(LIBRARY_INVALID), text.slice(0, 200))
      check(!text.includes(value.trim() || '\u0000'), 'stored text shown')
      await sleep(3000)
      check((await invoke('kv_get', { name: 'library' })) === value, 'stored library changed')
      check(dav.requests.length === before, 'sync ran')
      if (tag === 'run4') await shot('secrets-06-library-invalid.png')
      await invoke('kv_set', { name: 'library', value: original })
    })
  }
  await step('run6 relaunch with the original library restored', async () => {
    await close()
    await launch('run6')
    const d = await openSettings(app.page, '模型服务')
    for (const name of [MOVED, OTHER, CONFLICT]) await d.locator('.sp-list button', { hasText: name }).waitFor({ timeout: 10000 })
    return close()
  })
}

check(EXE_ARG && SHOTS && LOGS, 'usage: node tests/native/secrets.mjs <exe> <shotDir> <logDir>')
fs.mkdirSync(SHOTS, { recursive: true })
fs.mkdirSync(LOGS, { recursive: true })
const servers = []
let vite, chromiumBrowser
try {
  for (const base of [process.env.APPDATA, process.env.LOCALAPPDATA]) {
    check(!fs.existsSync(path.join(base, IDENTIFIER)), `test data exists in ${base}; run tests/native/clean-test-data.sh first`)
  }
  const [dav, oldApi, newApi] = await Promise.all([startDav(), startModels(), startModels()])
  servers.push(dav, oldApi, newApi)
  vite = await startViteServer({ port: await freePort() })
  chromiumBrowser = (await launchIsolatedBrowser()).browser
  await main(dav, oldApi, newApi, vite, chromiumBrowser)
  check(deviceA.blocked().length === 0 && deviceA.errors.length === 0, 'device A: blocked requests or page errors')
  rec('device A clean', true)
} catch (e) {
  if (!results.some((r) => !r.ok)) rec('fatal', false, e?.stack ?? e)
} finally {
  if (app) await close().catch(() => {})
  await deviceA?.context.close().catch(() => {})
  await chromiumBrowser?.close().catch(() => {})
  await vite?.stop().catch(() => {})
  await Promise.all(servers.map((s) => s.close().catch(() => {})))
}
fs.writeFileSync(path.join(LOGS, 'secrets-results.json'), JSON.stringify(results, null, 1))
const failed = results.filter((r) => !r.ok).length
console.log(`\n${results.length - failed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
