// Checks that the isolated Sprig test build (identifier com.posvdm.sprig.e2etest) runs one instance only:
// later launches exit and bring the existing window back, and the library survives a restart.
// Starts and stops tests/native/fake.mjs itself. Usage: node tests/native/single-instance.mjs <exe> <logDir>
// See src-tauri/README.md「原生窗口测试」.
import { createRequire } from 'node:module'
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const require = createRequire(new URL('../../package.json', import.meta.url))
const { chromium } = require('playwright-core')

const [EXE_ARG, LOGS] = process.argv.slice(2)
const EXE = path.resolve(EXE_ARG)
const KEY = 'sk-loopback-e2e-0000'
const CDP_PORT = 9339
const PORTS = [CDP_PORT, 18431]
const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const check = (cond, msg) => { if (!cond) throw new Error(msg) }
const baseEnv = { ...process.env }
delete baseEnv.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
const cdpEnv = { ...baseEnv, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}` }
const spawned = []
let fake
let app // { child, browser, page }

function rec(step, ok, detail = '') {
  results.push({ step, ok, detail: String(detail).slice(0, 300) })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${step}${detail ? ' — ' + String(detail).slice(0, 200) : ''}`)
}
async function step(name, fn) {
  try {
    rec(name, true, (await fn()) ?? '')
  } catch (e) {
    rec(name, false, e?.message ?? e)
    try { await app?.page?.screenshot({ path: path.join(LOGS, `single-fail-${results.length}.png`) }) } catch {}
  }
}

function start(env) {
  const child = spawn(EXE, [], { env, stdio: 'ignore' })
  spawned.push(child)
  return child
}
async function waitExit(child, ms) {
  const t0 = Date.now()
  while (child.exitCode === null && Date.now() - t0 < ms) await sleep(100)
  return child.exitCode
}
function kill(child) {
  if (child.exitCode !== null) return
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
}
function countRunning() {
  const quoted = EXE.replace(/'/g, "''")
  const out = execFileSync('powershell', ['-NoProfile', '-Command', `@(Get-Process | Where-Object { $_.Path -eq '${quoted}' }).Count`])
  return Number(out.toString().trim())
}
function windowState(child, action = 'state') {
  const script = fileURLToPath(new URL('./window-state.ps1', import.meta.url))
  const out = execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-ProcessId', String(child.pid), '-Action', action])
  return JSON.parse(out.toString().trim())
}
const portOpen = (port) => new Promise((resolve) => {
  const s = net.connect({ host: '127.0.0.1', port })
  s.once('connect', () => { s.destroy(); resolve(true) })
  s.once('error', () => resolve(false))
})

// Connects to a running instance started with cdpEnv.
async function attach(child, tag) {
  const t0 = Date.now()
  let browser, page
  for (;;) {
    try {
      // Without noDefaults, Playwright emulates a light system theme in the app window.
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`, { noDefaults: true })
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
  app = { child, browser, page }
  return Date.now() - t0
}
async function closeApp() {
  if (!app) return 'not running'
  const { child, browser } = app
  app = undefined
  try { await browser.close() } catch {}
  try { execFileSync('taskkill', ['/PID', String(child.pid)], { stdio: 'ignore' }) } catch {}
  if ((await waitExit(child, 15000)) === null) {
    kill(child)
    return 'forced'
  }
  // Let WebView2 child processes release the data folder.
  await sleep(1500)
  return 'graceful exit ' + child.exitCode
}

const settingsDialog = () => app.page.getByRole('dialog', { name: '设置' })
const field = (name) => settingsDialog().getByRole('group', { name, exact: true })
async function send(text) {
  const { page } = app
  const box = page.locator('textarea[aria-label="消息"]').last()
  await box.fill(text)
  await box.press('Enter')
  await page.locator('article.ch-msg.is-user', { hasText: text }).first().waitFor({ timeout: 10000 })
  await page.locator('article.ch-msg.is-pending').first().waitFor({ state: 'detached', timeout: 20000 }).catch(() => {})
  await page.locator('[aria-label="发送"]').waitFor({ timeout: 20000 })
  const reply = await page.locator('article.ch-msg.is-assistant').last().locator('.ch-md').innerText()
  check(reply.includes('回声：' + text), reply.slice(0, 120))
}
const userTexts = () => app.page.locator('article.ch-msg.is-user').allInnerTexts()

// A second launch while the first instance runs must exit within a few seconds and leave the first one running.
async function secondLaunchExits(count) {
  const children = Array.from({ length: count }, () => start(baseEnv))
  const codes = await Promise.all(children.map((c) => waitExit(c, 15000)))
  children.forEach(kill)
  check(codes.every((c) => c === 0), 'second launch still running or failed, exit codes ' + JSON.stringify(codes))
  check(app.child.exitCode === null, 'first instance exited')
  const n = countRunning()
  check(n === 1, `${n} processes running`)
  await sleep(500)
  return codes
}

async function main() {
  for (const p of PORTS) check(!(await portOpen(p)), `port ${p} already in use`)
  fake = spawn(process.execPath, [fileURLToPath(new URL('./fake.mjs', import.meta.url)), path.join(LOGS, 'single-fake.log')], { stdio: 'ignore' })
  for (let i = 0; i < 50 && !(await portOpen(18431)); i++) await sleep(100)

  await step('first launch with clean data', async () => {
    check(countRunning() === 0, 'test build already running')
    const ms = await attach(start(cdpEnv), 'first')
    const info = await app.page.evaluate(() => ({ tauri: '__TAURI_INTERNALS__' in window, text: document.body.innerText }))
    check(info.tauri, 'not running inside Tauri')
    check(!info.text.includes('多实例'), 'test data from an earlier run is present')
    return `${ms}ms`
  })
  await step('first instance: configure loopback provider and send a message', async () => {
    const { page } = app
    await page.locator('[aria-label="设置"]').first().click()
    await settingsDialog().waitFor()
    await settingsDialog().getByRole('tab', { name: '模型服务' }).click()
    await settingsDialog().getByRole('button', { name: '＋ 添加服务商' }).click()
    await field('名称').locator('input').fill('本机测试服务')
    await field('接口地址').locator('input').fill('http://127.0.0.1:18431/v1')
    await field('API Key').locator('input').fill(KEY)
    await settingsDialog().locator('.sp-actions .is-primary').click()
    await settingsDialog().getByText('已保存', { exact: true }).waitFor({ timeout: 10000 })
    await settingsDialog().getByRole('tab', { name: '助手' }).click()
    await field('默认服务商').locator('select').selectOption({ label: '本机测试服务' })
    await field('默认模型').locator('input').fill('fake-chat')
    await settingsDialog().getByRole('button', { name: '保存并使用' }).click()
    await settingsDialog().getByText('已保存并切换到该助手').waitFor({ timeout: 5000 })
    await settingsDialog().getByRole('button', { name: '关闭设置' }).click()
    await send('多实例之前的消息')
  })
  await step('second launch exits, first window stays visible', async () => {
    const codes = await secondLaunchExits(1)
    const s = windowState(app.child)
    check(s.visible && !s.minimized, JSON.stringify(s))
    return `exit ${codes} ${JSON.stringify(s)}`
  })
  await step('second launch restores a minimized first window', async () => {
    const before = windowState(app.child, 'minimize')
    check(before.minimized, 'window did not minimize: ' + JSON.stringify(before))
    const codes = await secondLaunchExits(1)
    const s = windowState(app.child)
    check(s.visible && !s.minimized, JSON.stringify(s))
    // Windows keeps the lock screen in front while the workstation is locked.
    const locked = s.foregroundOwner === 'LockApp'
    check(s.foreground || locked, 'restored window is not in the foreground: ' + JSON.stringify(s))
    return `exit ${codes} ${JSON.stringify(s)}${locked ? ' — workstation locked, foreground not checked' : ''}`
  })
  await step('three quick launches all exit', async () => {
    const codes = await secondLaunchExits(3)
    return `exit ${codes}`
  })
  await step('first instance still works after the launches', async () => {
    await send('多实例之后的消息')
    const texts = await userTexts()
    check(texts.some((t) => t.includes('多实例之前的消息')) && texts.some((t) => t.includes('多实例之后的消息')), JSON.stringify(texts))
  })
  await step('close first instance', closeApp)
  await step('relaunch keeps both messages', async () => {
    await attach(start(cdpEnv), 'relaunch')
    const texts = await userTexts()
    check(texts.some((t) => t.includes('多实例之前的消息')) && texts.some((t) => t.includes('多实例之后的消息')), JSON.stringify(texts))
    return `${texts.length} user messages`
  })
  await step('close relaunched instance', closeApp)
  await step('two simultaneous cold launches leave one instance', async () => {
    const pair = [start(cdpEnv), start(cdpEnv)]
    await sleep(8000)
    const alive = pair.filter((c) => c.exitCode === null)
    const exited = pair.filter((c) => c.exitCode !== null)
    check(alive.length === 1, `${alive.length} instances running`)
    check(exited[0].exitCode === 0, 'exit code ' + exited[0].exitCode)
    check(countRunning() === 1, 'process count ' + countRunning())
    await attach(alive[0], 'cold')
    const texts = await userTexts()
    check(texts.some((t) => t.includes('多实例之后的消息')), JSON.stringify(texts))
    const s = windowState(alive[0])
    check(s.visible && !s.minimized, JSON.stringify(s))
  })
  await step('close remaining instance', closeApp)
}

fs.mkdirSync(LOGS, { recursive: true })
try {
  await main()
} catch (e) {
  rec('fatal', false, e?.stack ?? e)
}
await closeApp().catch(() => {})
spawned.forEach(kill)
if (fake) { fake.kill(); await waitExit(fake, 5000) }
await sleep(1000)
await step('nothing left running or listening', async () => {
  const n = countRunning()
  const open = []
  for (const p of PORTS) if (await portOpen(p)) open.push(p)
  check(n === 0 && open.length === 0, `processes=${n} open ports=${open}`)
})
fs.writeFileSync(path.join(LOGS, 'single-instance-results.json'), JSON.stringify(results, null, 1))
const failed = results.filter((r) => !r.ok).length
console.log(`\n${results.length - failed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
