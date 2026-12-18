// 「同步」设置页的状态提示：切换到同源同账号的新目录后不再显示原目录的 API Key 同步结果，
// 旧版本保存的未绑定密码不使用、提示重填或清除，Key 冲突和同步密码错误的提示不含秘密。
// 浏览器开发版的 WebDAV 密码、同步密码和 API Key 只存内存，重载页面后消失；普通数据（含上次 Key 同步结果）
// 存 localStorage，重载后保留。系统安全存储里的持久秘密由 tests/native/ 的原生测试在隔离测试版中验证。
// Vite、WebDAV 和模型服务都使用操作系统分配的回环空闲端口。账号、密码和 Key 都是假数据。
import http from 'node:http'
import net from 'node:net'
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createIsolatedContext, launchIsolatedBrowser } from './browser.mjs'
import { startViteServer } from './vite-server.mjs'

const USER = 'e2e-sync-user'
const DAV_PASSWORD = 'FAKE-E2E-SYNC-DAV-PASSWORD'
const VAULT = 'FAKE-E2E-SYNC-VAULT'
const WRONG_VAULT = 'FAKE-E2E-SYNC-WRONG-VAULT'
const KEY_A = 'sk-fake-e2e-sync-device-a'
const KEY_B = 'sk-fake-e2e-sync-device-b'
const LEGACY_PASSWORD = 'FAKE-E2E-LEGACY-PLAIN-PASSWORD'
const LEGACY_VAULT = 'FAKE-E2E-LEGACY-PLAIN-VAULT'
const PROVIDER = '冲突的服务'
const KEY_OK = 'API Key 已用同步密码加密同步。'
const KEY_CONFLICT = '有服务商在本机和云端保存了不同的 API Key'
const KEY_WRONG = '同步密码与云端不一致'
const LEGACY_NOTE = '由旧版本保存，没有记录所属的服务器'
const SECRET_TEXT = /sk-fake|FAKE-E2E/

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
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, MKCOL, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, cache-control, content-type, accept, if-match, if-none-match, if-unmodified-since',
  'Access-Control-Expose-Headers': 'ETag, Last-Modified',
}

/**
 * 内存 WebDAV：只实现同步用到的 GET、带前置条件的 PUT 和 MKCOL，记录每个请求的路径、口令、请求体和状态码。
 * `dirs` 为 null 时不检查目录，任何路径都能写入；设为目录集合后按 RFC 4918 检查：
 * 写入不存在的目录回复 409，MKCOL 只建一级，目标已存在回复 405、上级不存在回复 409。
 */
async function startDav() {
  const files = new Map()
  const requests = []
  const state = { dirs: null }
  const parentOf = (path) => path.replace(/[^/]*\/?$/, '')
  let seq = 0
  const server = await listen((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return }
      const body = Buffer.concat(chunks).toString('utf8')
      const [scheme, encoded] = (req.headers.authorization ?? '').split(' ')
      const [user, pass] = scheme === 'Basic' ? Buffer.from(encoded ?? '', 'base64').toString('utf8').split(':') : []
      const path = (req.url ?? '/').split('?')[0]
      const request = { method: req.method, path, user, pass, body, status: 0 }
      requests.push(request)
      const writeHead = res.writeHead.bind(res)
      res.writeHead = (status, headers) => { request.status = status; return writeHead(status, headers) }
      if (user !== USER || pass !== DAV_PASSWORD) { res.writeHead(401, cors); res.end(); return }
      const existing = files.get(path)
      if (req.method === 'MKCOL') {
        if (!state.dirs || state.dirs.has(path) || files.has(path)) { res.writeHead(405, cors); res.end(); return }
        if (!state.dirs.has(parentOf(path))) { res.writeHead(409, cors); res.end(); return }
        state.dirs.add(path)
        res.writeHead(201, cors); res.end(); return
      }
      if (req.method === 'PUT' && state.dirs && !state.dirs.has(parentOf(path))) { res.writeHead(409, cors); res.end(); return }
      if (req.method === 'GET') {
        if (!existing) { res.writeHead(404, cors); res.end(); return }
        res.writeHead(200, { ...cors, 'Content-Type': 'application/json', ETag: existing.etag })
        res.end(existing.body)
        return
      }
      if (req.method === 'PUT') {
        const ifMatch = req.headers['if-match']
        if ((req.headers['if-none-match'] === '*' && existing) || (typeof ifMatch === 'string' && existing?.etag !== ifMatch)) {
          res.writeHead(412, cors); res.end(); return
        }
        const etag = `"e${++seq}"`
        files.set(path, { body, etag })
        // 覆盖时按常见 WebDAV 服务回复 204 No Content，新建时回复 201。
        res.writeHead(existing ? 204 : 201, { ...cors, ETag: etag })
        res.end()
        return
      }
      res.writeHead(405, cors)
      res.end()
    })
  })
  return {
    ...server,
    files,
    requests,
    /** 开始按目录检查，`paths` 是已存在的目录；传 null 恢复为不检查。 */
    useDirs(paths) { state.dirs = paths && new Set(['/', ...paths]) },
    hasDir: (path) => !!state.dirs?.has(path),
  }
}

/** OpenAI 兼容的模型列表，记录每个请求携带的 Key。 */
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

async function openDevice(browser, url, setup) {
  const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
  const page = await context.newPage()
  if (setup) await setup(page)
  const errors = []
  page.on('pageerror', (err) => errors.push(String(err)))
  page.on('dialog', (dialog) => dialog.accept())
  const device = {
    context,
    page,
    dialog: page.getByRole('dialog', { name: '设置' }),
    async open() {
      await page.locator('button[aria-label="设置"]').click()
      await device.dialog.waitFor({ state: 'visible' })
    },
    async reload() {
      await page.reload({ waitUntil: 'networkidle', timeout: 120_000 })
      await device.open()
    },
    assertClean() {
      assert.deepEqual(getBlockedExternalUrls(), [])
      assert.deepEqual(errors, [])
    },
  }
  await page.goto(url, { waitUntil: 'networkidle', timeout: 120_000 })
  await device.open()
  return device
}

async function addProvider(dialog, name, baseUrl, key) {
  await dialog.getByRole('tab', { name: '模型服务' }).click()
  await dialog.getByRole('button', { name: /添加服务商/ }).click()
  await dialog.getByRole('group', { name: '名称' }).locator('input').fill(name)
  await dialog.getByRole('group', { name: '接口地址' }).locator('input').fill(baseUrl)
  await dialog.getByRole('group', { name: 'API Key' }).locator('input').fill(key)
  await dialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
  await dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor({ state: 'visible' })
}

async function openProvider(dialog, name, expected) {
  await dialog.getByRole('tab', { name: '模型服务' }).click()
  await dialog.locator('.sp-list button', { hasText: name }).click()
  const input = dialog.getByRole('group', { name: '名称' }).locator('input')
  await waitFor(async () => (await input.inputValue()) === name, `打开服务商 ${name}`)
  await dialog.getByRole('group', { name: 'API Key' }).locator('.sp-hint', { hasText: expected }).waitFor()
}

const syncField = (dialog, name) => dialog.getByRole('group', { name, exact: true })
const addressInput = (dialog) => syncField(dialog, 'WebDAV 地址').locator('input')
const passwordInput = (dialog) => syncField(dialog, '密码').locator('input[type="password"]')
const passphraseInput = (dialog) => syncField(dialog, '同步密码（可选）').locator('input[type="password"]')

async function syncTab(dialog) {
  await dialog.getByRole('tab', { name: '同步' }).click()
  await addressInput(dialog).waitFor()
}

/** 在同步页填写设置后点「保存并立即同步」。 */
async function saveAndSync(dialog, { url, password, passphrase } = {}) {
  await syncTab(dialog)
  if (url) {
    await addressInput(dialog).fill(url)
    await syncField(dialog, '用户名').locator('input').fill(USER)
  }
  if (password) await passwordInput(dialog).fill(password)
  if (passphrase) await passphraseInput(dialog).fill(passphrase)
  await dialog.getByRole('button', { name: '保存并立即同步' }).click()
}

/** 等到同步结束；同步失败时带上页面显示的原因。 */
async function synced(dialog) {
  const done = dialog.locator('.sp-status.is-ok, .sp-status.is-error')
  await done.waitFor()
  assert.match(await done.getAttribute('class'), /is-ok/, await done.innerText())
}

async function waitFor(check, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`等待超时：${what}`)
}

/** 在 `ms` 内反复确认 `locator` 不存在，确认提示没有被迟到的异步读取写回。 */
async function staysAbsent(locator, ms = 1500) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    assert.equal(await locator.count(), 0)
    await new Promise((r) => setTimeout(r, 100))
  }
}

/** 所有 WebDAV 请求的口令和请求体都不含 `values` 中的任何一个。 */
function assertNeverSent(dav, values) {
  for (const r of dav.requests) {
    for (const v of values) {
      assert.ok(r.pass !== v && !r.body.includes(v), `${r.method} ${r.path} 带上了不应发送的值`)
    }
  }
}

describe('同步设置页的状态与本机密码', { concurrency: 1 }, () => {
  let vite
  let browser
  let dav
  let api

  before(async () => {
    ;[dav, api] = await Promise.all([startDav(), startModels()])
    vite = await startViteServer({ port: await freePort() })
    browser = (await launchIsolatedBrowser()).browser
  })

  after(async () => {
    await browser?.close().catch(() => {})
    await vite?.stop().catch(() => {})
    await Promise.all([dav, api].map((s) => s?.close().catch(() => {})))
  })

  it('Key 冲突提示不泄漏 Key；重载后只把地址改为同源同账号的新目录并保存，原目录的提示立即消失；回到原目录同步取回云端 Key', async () => {
    const dirA = `${dav.base}/sprig-e2e-dir-a/`
    const dirB = `${dav.base}/sprig-e2e-dir-b/`
    const b = await openDevice(browser, vite.url)
    const a = await openDevice(browser, vite.url)
    try {
      // 设备 B 填写 Key，不填同步密码同步；设备 A 取得服务商后填写另一个 Key，用同步密码上传。
      await addProvider(b.dialog, PROVIDER, `${api.base}/v1`, KEY_B)
      await saveAndSync(b.dialog, { url: dirA, password: DAV_PASSWORD })
      await synced(b.dialog)
      await saveAndSync(a.dialog, { url: dirA, password: DAV_PASSWORD, passphrase: VAULT })
      await synced(a.dialog)
      await openProvider(a.dialog, PROVIDER, '未设置')
      await a.dialog.getByRole('group', { name: 'API Key' }).locator('input').fill(KEY_A)
      await a.dialog.getByRole('button', { name: '保存 Key' }).click()
      await a.dialog.locator('.sp-note.is-ok', { hasText: 'API Key 已保存在本机' }).waitFor()
      await saveAndSync(a.dialog)
      await waitFor(() => dav.files.has('/sprig-e2e-dir-a/sprig/secrets.v1.json'), '设备 A 上传加密的 API Key')
      await synced(a.dialog)

      // 设备 B 先用错误的同步密码同步：Key 不动，提示不含密码。
      await saveAndSync(b.dialog, { passphrase: WRONG_VAULT })
      const wrong = b.dialog.locator('.sp-note.is-error', { hasText: KEY_WRONG })
      await wrong.waitFor()
      assert.doesNotMatch(await b.dialog.innerText(), SECRET_TEXT)

      // 再用正确的同步密码同步：双方 Key 不同且没有基线，两边都保留，提示冲突。
      await passphraseInput(b.dialog).fill(VAULT)
      await b.dialog.getByRole('button', { name: '保存并立即同步' }).click()
      const conflict = b.dialog.locator('.sp-note.is-error', { hasText: KEY_CONFLICT })
      await conflict.waitFor()
      const text = await conflict.innerText()
      assert.ok(text.includes(`涉及的服务商：${PROVIDER}`), text)
      assert.doesNotMatch(text, SECRET_TEXT)
      assert.equal(await b.dialog.locator('.sp-note.is-ok', { hasText: KEY_OK }).count(), 0)

      // 浏览器重载：上次 Key 同步结果存在 localStorage 中保留，两种密码只存内存而丢失。
      // 同步状态为「已同步」且没有时间，自动同步关闭。
      await b.reload()
      await syncTab(b.dialog)
      await conflict.waitFor()
      await b.dialog.locator('.sp-status.is-ok').waitFor()
      assert.equal(await b.dialog.locator('.sp-status span').count(), 1, await b.dialog.locator('.sp-status').innerText())
      assert.equal(await b.dialog.locator('.sp-switch input').isChecked(), false)
      assert.equal(await passwordInput(b.dialog).getAttribute('placeholder'), '')
      assert.equal(await b.dialog.locator('.sp-check').count(), 0)

      // 只改地址、尚未保存时，提示仍属于已保存的目录，保持显示。
      await addressInput(b.dialog).fill(dirB)
      await new Promise((r) => setTimeout(r, 500))
      assert.equal(await conflict.count(), 1)

      // 保存同源同账号的新目录（不同步）：原目录的冲突提示立即消失，且不会被之后的读取写回。
      const before = dav.requests.length
      await b.dialog.getByRole('button', { name: '保存', exact: true }).click()
      await b.dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
      await conflict.waitFor({ state: 'detached', timeout: 5000 })
      await staysAbsent(b.dialog.locator('.sp-note', { hasText: /API Key/ }).filter({ hasNotText: '已保存' }))
      await b.dialog.locator('.sp-status.is-ok').waitFor()
      assert.deepEqual(dav.requests.slice(before), [])

      // 浏览器的 API Key 也只存内存，重载后本机没有 Key。回到原目录并重新填写两种密码，同步取回设备 A 的 Key。
      await openProvider(b.dialog, PROVIDER, '未设置')
      await saveAndSync(b.dialog, { url: dirA, password: DAV_PASSWORD, passphrase: VAULT })
      await b.dialog.locator('.sp-note.is-ok', { hasText: KEY_OK }).waitFor()
      assert.equal(await conflict.count(), 0)
      await openProvider(b.dialog, PROVIDER, '已保存在本机')
      await b.dialog.getByRole('button', { name: '拉取模型' }).click()
      await b.dialog.locator('.sp-note.is-ok', { hasText: '拉取到 1 个模型' }).waitFor()
      assert.deepEqual(api.keys, [KEY_A])

      for (const [path, file] of dav.files) if (!path.endsWith('secrets.v1.json')) assert.ok(!file.body.includes('sk-fake'), path)
      assertNeverSent(dav, [VAULT, WRONG_VAULT])
      a.assertClean()
      b.assertClean()
    } finally {
      await a.context.close()
      await b.context.close()
    }
  })

  it('旧版本保存的未绑定密码不发送也不使用，页面提示重新填写或清除', async () => {
    const dir = `${dav.base}/sprig-e2e-legacy/`
    // 浏览器开发版没有持久的秘密存储。这里改写开发服务器返回的 src/platform/browser.ts，
    // 让第二次加载页面时内存秘密以旧版本的明文格式开始，模拟系统安全存储里的旧值。
    let patched = false
    const c = await openDevice(browser, vite.url, async (page) => {
      await page.route(/\/src\/platform\/browser\.ts(\?|$)/, async (route) => {
        const response = await route.fetch()
        const source = await response.text()
        const pattern = /const secrets = (\/\* @__PURE__ \*\/ )?new Map\(\)/
        assert.match(source, pattern, '开发服务器返回的 browser.ts 结构变了，请更新测试')
        patched = true
        await route.fulfill({ response, body: source.replace(pattern, 'const secrets = new Map(globalThis.__sprigE2eLegacySecrets ?? [])') })
      })
      await page.addInitScript(([password, vault]) => {
        if (localStorage.getItem('sprig:sync:settings') && !sessionStorage.getItem('sprig-e2e-legacy-seeded')) {
          sessionStorage.setItem('sprig-e2e-legacy-seeded', '1')
          globalThis.__sprigE2eLegacySecrets = [['sync:password', password], ['sync:passphrase', vault]]
        }
      }, [LEGACY_PASSWORD, LEGACY_VAULT])
    })
    try {
      assert.ok(patched)
      await syncTab(c.dialog)
      await addressInput(c.dialog).fill(dir)
      await syncField(c.dialog, '用户名').locator('input').fill(USER)
      await c.dialog.getByRole('button', { name: '保存', exact: true }).click()
      await c.dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()

      await c.reload()
      await syncTab(c.dialog)
      const legacy = c.dialog.locator('.sp-note.is-error', { hasText: LEGACY_NOTE })
      await legacy.waitFor()
      assert.ok((await legacy.innerText()).includes('WebDAV 密码和同步密码'))
      assert.equal(await passwordInput(c.dialog).getAttribute('placeholder'), '旧版本保存的密码暂不使用，请重新填写')
      assert.equal(await passphraseInput(c.dialog).getAttribute('placeholder'), '旧版本保存的同步密码暂不使用，请重新填写')
      assert.equal(await c.dialog.locator('.sp-check').count(), 2)

      // 不重新填写直接同步：旧密码不发往服务器，同步在发请求前停止，提示不含密码。
      const before = dav.requests.length
      await c.dialog.getByRole('button', { name: '保存并立即同步' }).click()
      await c.dialog.locator('.sp-note.is-ok', { hasText: '旧版本保存的 WebDAV 密码仍未确认' }).waitFor()
      await c.dialog.locator('.sp-status.is-error .sp-status-error', { hasText: '请在「设置 → 同步」中重新填写密码' }).waitFor()
      assert.doesNotMatch(await c.dialog.innerText(), SECRET_TEXT)
      assert.deepEqual(dav.requests.slice(before), [])
      await legacy.waitFor()

      // 只重新填写 WebDAV 密码：数据照常同步，旧的同步密码不用于 API Key，仍提示重填或清除。
      await saveAndSync(c.dialog, { password: DAV_PASSWORD })
      await synced(c.dialog)
      await c.dialog.locator('.sp-note.is-error', { hasText: '未填写同步密码，API Key 没有同步' }).waitFor()
      await c.dialog.locator('.sp-note.is-error', { hasText: `本机的同步密码${LEGACY_NOTE}` }).waitFor()
      assert.equal(await passwordInput(c.dialog).getAttribute('placeholder'), '已保存，留空不修改')
      assert.ok(dav.requests.some((r) => r.path.startsWith('/sprig-e2e-legacy/') && r.pass === DAV_PASSWORD))
      assert.ok(![...dav.files.keys()].some((path) => path.startsWith('/sprig-e2e-legacy/sprig/secrets')))
      assert.ok(dav.files.has('/sprig-e2e-legacy/sprig/library.v1.json'))

      // 勾选同步密码的「清除」后保存：提示消失，同步密码改为未设置。
      await syncField(c.dialog, '同步密码（可选）').locator('.sp-check input').check()
      await c.dialog.getByRole('button', { name: '保存', exact: true }).click()
      await c.dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
      await legacy.waitFor({ state: 'detached' })
      assert.equal(await syncField(c.dialog, '同步密码（可选）').locator('.sp-check').count(), 0)
      assert.equal(await passphraseInput(c.dialog).getAttribute('placeholder'), '不加密')
      assertNeverSent(dav, [LEGACY_PASSWORD, LEGACY_VAULT])
      c.assertClean()
    } finally {
      await c.context.close()
    }
  })

  it('读取同步设置失败时不显示空表单且禁止保存；重试读取、后台恢复与主动关闭和损坏重配均正常', async () => {
    const dir = `${dav.base}/sprig-e2e-read-fault/`
    const target = JSON.stringify([new URL(dir).origin, USER])
    const boundPassword = JSON.stringify({ kind: 'sprig.sync-secret', target, value: DAV_PASSWORD })
    const boundVault = JSON.stringify({ kind: 'sprig.sync-secret', target, value: VAULT })
    const storedSettings = JSON.stringify({ url: dir, username: USER, auto: false })

    // 改写开发服务器返回的 browser.ts 与 sync.ts：支持可控的 sync:settings 读失败、
    // 持久检查内存秘密，以及在页面打开时触发真实的后台 SyncController 重读。
    let patchedBrowser = false
    let patchedSync = false
    const dev = await openDevice(browser, vite.url, async (page) => {
      await page.route(/\/src\/platform\/browser\.ts(\?|$)/, async (route) => {
        const response = await route.fetch()
        const source = await response.text()
        const mapPattern = /const secrets = (\/\* @__PURE__ \*\/ )?new Map\(\)/
        const getPattern = /async get\(name\) \{/
        assert.match(source, mapPattern, 'browser.ts 的 secrets 定义变了，请更新测试')
        assert.match(source, getPattern, 'browser.ts 的 get 定义变了，请更新测试')
        patchedBrowser = true
        const next = source
          .replace(mapPattern, 'const secrets = new Map(globalThis.__sprigE2eSecrets ?? []); globalThis.__sprigE2eLiveSecrets = secrets')
          .replace(getPattern, 'async get(name) { if (name === "sync:settings" && globalThis.__sprigE2eFailSyncRead) throw new Error("SQLITE_BUSY");')
        await route.fulfill({ response, body: next })
      })
      await page.route(/\/src\/app\/sync\.ts(\?|$)/, async (route) => {
        const response = await route.fetch()
        const source = await response.text()
        const ctorPattern = /this\.options = \{ \.\.\.defaults, \.\.\.options \}/
        assert.match(source, ctorPattern, 'sync.ts 构造函数结构变了，请更新测试')
        patchedSync = true
        const next = source.replace(ctorPattern, 'this.options = { ...defaults, ...options }; globalThis.__sprigE2eSync = this')
        await route.fulfill({ response, body: next })
      })
      await page.addInitScript(([settings, pw, vault]) => {
        const mode = sessionStorage.getItem('sprig-e2e-read-mode')
        if (!mode) return
        globalThis.__sprigE2eSecrets = [['sync:password', pw], ['sync:passphrase', vault]]
        if (mode === 'fail') {
          localStorage.setItem('sprig:sync:settings', settings)
          globalThis.__sprigE2eFailSyncRead = true
        } else if (mode === 'corrupt') {
          localStorage.setItem('sprig:sync:settings', '{corrupt')
          globalThis.__sprigE2eFailSyncRead = false
        }
      }, [storedSettings, boundPassword, boundVault])
    })

    const readSecrets = () => dev.page.evaluate(() => Object.fromEntries(globalThis.__sprigE2eLiveSecrets.entries()))
    const openSyncBlocked = async () => {
      await dev.dialog.getByRole('tab', { name: '同步' }).click()
      await dev.dialog.getByRole('button', { name: '重试读取' }).waitFor()
    }

    try {
      assert.ok(patchedBrowser && patchedSync)

      // 场景 1：读 sync:settings 持续失败 -> 打开同步页不渲染伪空表单和保存按钮；点重试仍失败也不清密码；
      // 存储恢复后点「重试读取」以真实状态显示，点保存不丢密码，主动留空关闭才清除两个密码。
      await dev.page.evaluate(() => { sessionStorage.setItem('sprig-e2e-read-mode', 'fail') })
      await dev.reload()
      await openSyncBlocked()
      await dev.dialog.locator('.sp-status.is-error .sp-status-error', { hasText: '读取同步设置失败' }).waitFor()
      await dev.dialog.locator('.sp-note.is-error', { hasText: '未能读取同步设置' }).waitFor()
      assert.equal(await addressInput(dev.dialog).count(), 0)
      assert.equal(await dev.dialog.getByRole('button', { name: '保存', exact: true }).count(), 0)
      assert.equal(await dev.dialog.getByRole('button', { name: '保存并立即同步' }).count(), 0)

      // 存储仍报错时点击「重试读取」：依然阻塞保存，且原设置与两个密码保持不动。
      await dev.dialog.getByRole('button', { name: '重试读取' }).click()
      await dev.dialog.locator('.sp-note.is-error', { hasText: '重试读取失败' }).waitFor()
      assert.equal(await addressInput(dev.dialog).count(), 0)
      assert.equal(await dev.dialog.getByRole('button', { name: '保存', exact: true }).count(), 0)
      assert.equal(await dev.page.evaluate(() => localStorage.getItem('sprig:sync:settings')), storedSettings)
      assert.deepEqual(await readSecrets(), { 'sync:password': boundPassword, 'sync:passphrase': boundVault })

      // 存储恢复但尚未重试：表单仍被阻塞；点击「重试读取」后回填真实设置与已保存密码状态。
      await dev.page.evaluate(() => { globalThis.__sprigE2eFailSyncRead = false })
      assert.equal(await dev.dialog.getByRole('button', { name: '保存', exact: true }).count(), 0)
      await dev.dialog.getByRole('button', { name: '重试读取' }).click()
      await addressInput(dev.dialog).waitFor()
      assert.equal(await addressInput(dev.dialog).inputValue(), dir)
      assert.equal(await syncField(dev.dialog, '用户名').locator('input').inputValue(), USER)
      assert.equal(await passwordInput(dev.dialog).getAttribute('placeholder'), '已保存，留空不修改')
      assert.equal(await passphraseInput(dev.dialog).getAttribute('placeholder'), '已保存，留空不修改')
      assert.equal(await dev.dialog.locator('.sp-check').count(), 2)
      await dev.dialog.locator('.sp-status.is-ok').waitFor()

      // 直接点「保存」不会误清设置或密码。
      await dev.dialog.getByRole('button', { name: '保存', exact: true }).click()
      await dev.dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
      assert.equal(await addressInput(dev.dialog).inputValue(), dir)
      assert.deepEqual(await readSecrets(), { 'sync:password': boundPassword, 'sync:passphrase': boundVault })

      // 主动留空地址并点「保存」：正常关闭同步并清除两个密码。
      await addressInput(dev.dialog).fill('')
      await dev.dialog.getByRole('button', { name: '保存', exact: true }).click()
      await dev.dialog.locator('.sp-note.is-ok', { hasText: '已关闭同步，并清除了本机保存的 WebDAV 密码和同步密码' }).waitFor()
      await dev.dialog.locator('.sp-status.is-off').waitFor()
      assert.deepEqual(await readSecrets(), {})

      // 场景 2：读失败时打开同步页，存储恢复且后台先重读成功 -> 页面自动刷新为真实设置而非旧空表单，
      // 再点「保存」不会误关同步或删掉两个密码。
      await dev.page.evaluate(() => { sessionStorage.setItem('sprig-e2e-read-mode', 'fail') })
      await dev.reload()
      await openSyncBlocked()
      assert.equal(await addressInput(dev.dialog).count(), 0)

      await dev.page.evaluate(async () => {
        globalThis.__sprigE2eFailSyncRead = false
        await globalThis.__sprigE2eSync.ready()
      })
      await addressInput(dev.dialog).waitFor()
      assert.equal(await addressInput(dev.dialog).inputValue(), dir)
      assert.equal(await syncField(dev.dialog, '用户名').locator('input').inputValue(), USER)
      assert.equal(await passwordInput(dev.dialog).getAttribute('placeholder'), '已保存，留空不修改')
      assert.equal(await passphraseInput(dev.dialog).getAttribute('placeholder'), '已保存，留空不修改')

      await dev.dialog.getByRole('button', { name: '保存', exact: true }).click()
      await dev.dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
      assert.equal(await dev.page.evaluate(() => JSON.parse(localStorage.getItem('sprig:sync:settings')).url), dir)
      assert.deepEqual(await readSecrets(), { 'sync:password': boundPassword, 'sync:passphrase': boundVault })

      // 场景 3：sync:settings 损坏（非读失败）时仍允许在页面重新配置并保留匹配目标的两个密码。
      await dev.page.evaluate(() => { sessionStorage.setItem('sprig-e2e-read-mode', 'corrupt') })
      await dev.reload()
      await syncTab(dev.dialog)
      await dev.dialog.locator('.sp-status.is-error .sp-status-error', { hasText: '同步设置已损坏' }).waitFor()
      await addressInput(dev.dialog).fill(dir)
      await syncField(dev.dialog, '用户名').locator('input').fill(USER)
      await dev.dialog.getByRole('button', { name: '保存', exact: true }).click()
      await dev.dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
      await dev.dialog.locator('.sp-status.is-ok').waitFor()
      assert.equal(await passwordInput(dev.dialog).getAttribute('placeholder'), '已保存，留空不修改')
      assert.equal(await passphraseInput(dev.dialog).getAttribute('placeholder'), '已保存，留空不修改')
      assert.deepEqual(await readSecrets(), { 'sync:password': boundPassword, 'sync:passphrase': boundVault })

      dev.assertClean()
    } finally {
      await dev.context.close()
    }
  })

  it('地址填父目录：输入框不显示 sprig/，粘贴带 sprig/ 的地址不重复，缺少的 sprig 文件夹只创建一级；旧版本的自定义目录保持不变', async () => {
    const parent = `${dav.base}/sprig-e2e-parent`
    const folder = `${parent}/sprig/`
    const custom = `${dav.base}/sprig-e2e-custom`
    const hint = (dialog) => syncField(dialog, 'WebDAV 地址').locator('.sp-hint')
    const storedUrl = (d) => d.page.evaluate(() => JSON.parse(localStorage.getItem('sprig:sync:settings')).url)
    dav.useDirs(['/sprig-e2e-parent/', '/sprig-e2e-custom/'])
    const d = await openDevice(browser, vite.url)
    try {
      // 填父目录（没有尾斜杠）：提示实际使用的 sprig 文件夹，同步时只 MKCOL 这一级，然后写入。
      await syncTab(d.dialog)
      await addressInput(d.dialog).fill(parent)
      await syncField(d.dialog, '用户名').locator('input').fill(USER)
      assert.ok((await hint(d.dialog).innerText()).includes(folder), await hint(d.dialog).innerText())
      await saveAndSync(d.dialog, { password: DAV_PASSWORD })
      await synced(d.dialog)
      assert.equal(await storedUrl(d), folder)
      assert.equal(await addressInput(d.dialog).inputValue(), `${parent}/`)
      assert.deepEqual(dav.requests.filter((r) => r.method === 'MKCOL').map((r) => `${r.path} ${r.status}`), ['/sprig-e2e-parent/sprig/ 201'])
      assert.ok(dav.files.has('/sprig-e2e-parent/sprig/library.v1.json'))

      // 粘贴带 sprig/ 的完整地址保存：目录不变、不重复追加，密码仍然保存。
      await addressInput(d.dialog).fill(folder)
      await d.dialog.getByRole('button', { name: '保存', exact: true }).click()
      await d.dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
      assert.equal(await storedUrl(d), folder)
      assert.equal(await addressInput(d.dialog).inputValue(), `${parent}/`)
      assert.equal(await passwordInput(d.dialog).getAttribute('placeholder'), '已保存，留空不修改')

      // 重载后输入框仍显示父目录。
      await d.reload()
      await syncTab(d.dialog)
      assert.equal(await addressInput(d.dialog).inputValue(), `${parent}/`)

      // 旧版本保存的自定义目录：原样显示，原样保存并同步，不创建也不访问其中的 sprig/。
      await d.page.evaluate((url) => {
        localStorage.setItem('sprig:sync:settings', JSON.stringify({ ...JSON.parse(localStorage.getItem('sprig:sync:settings')), url }))
      }, custom)
      await d.reload()
      await syncTab(d.dialog)
      assert.equal(await addressInput(d.dialog).inputValue(), custom)
      await hint(d.dialog).filter({ hasText: '旧版本设置的同步目录' }).waitFor()
      const beforeCustom = dav.requests.length
      await saveAndSync(d.dialog, { password: DAV_PASSWORD })
      await synced(d.dialog)
      assert.equal(await storedUrl(d), custom)
      assert.equal(await addressInput(d.dialog).inputValue(), custom)
      const customRequests = dav.requests.slice(beforeCustom)
      assert.ok(customRequests.some((r) => r.path === '/sprig-e2e-custom/library.v1.json' && r.method === 'PUT'))
      assert.ok(!customRequests.some((r) => r.method === 'MKCOL' || r.path.startsWith('/sprig-e2e-custom/sprig')))

      // 父目录不存在：只尝试创建 sprig 这一级，失败后提示检查地址，不创建父目录。
      const beforeMissing = dav.requests.length
      await saveAndSync(d.dialog, { url: `${dav.base}/sprig-e2e-nowhere/` })
      await d.dialog.locator('.sp-status.is-error .sp-status-error', { hasText: '所填目录在服务器上不存在' }).waitFor()
      assert.deepEqual(dav.requests.slice(beforeMissing).filter((r) => r.method === 'MKCOL').map((r) => `${r.path} ${r.status}`), ['/sprig-e2e-nowhere/sprig/ 409'])
      assert.equal(dav.hasDir('/sprig-e2e-nowhere/'), false)
      assertNeverSent(dav, [VAULT])
      d.assertClean()
    } finally {
      dav.useDirs(null)
      await d.context.close()
    }
  })
})
