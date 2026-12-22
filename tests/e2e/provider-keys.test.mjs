// 服务商地址在另一台设备上变更后，本机为原地址保存的 API Key 的提示、清除和重新同步。
// 两个隔离的浏览器上下文分别充当设备 A 和 B，经回环端口上的内存 WebDAV 服务同步；
// Vite、WebDAV 和两个模型服务都使用操作系统分配的空闲端口。账号、密码和 Key 都是假数据。
import http from 'node:http'
import net from 'node:net'
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createIsolatedContext, launchIsolatedBrowser } from './browser.mjs'
import { acceptConfirm } from './ui.mjs'
import { startViteServer } from './vite-server.mjs'

const USER = 'e2e-keys-user'
const DAV_PASSWORD = 'FAKE-E2E-DAV-PASSWORD'
const VAULT = 'FAKE-E2E-VAULT-PASSPHRASE'
const OLD_KEY = 'sk-fake-e2e-old-address'
const TEMP_KEY_A = 'sk-fake-e2e-unsaved-for-old-origin'
const DRAFT_KEY_A = 'sk-fake-e2e-dirty-draft-old-origin'
const NEW_KEY = 'sk-fake-e2e-new-address'
const OTHER_KEY = 'sk-fake-e2e-other-provider'
const MOVED = '迁移的服务'
const OTHER = '其他服务'
const MISMATCH = '以下服务商的 API Key 与当前服务地址不匹配，没有同步'
const KEY_OK = 'API Key 已用同步密码加密同步。'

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
  'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, cache-control, content-type, accept, if-match, if-none-match, if-unmodified-since',
  'Access-Control-Expose-Headers': 'ETag, Last-Modified',
}

/** 内存 WebDAV：只实现同步用到的 GET 与带前置条件的 PUT。 */
async function startDav() {
  const files = new Map()
  /** 每次成功 PUT 的状态码。 */
  const puts = []
  let seq = 0
  const server = await listen((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return }
      const [scheme, encoded] = (req.headers.authorization ?? '').split(' ')
      const [user, pass] = scheme === 'Basic' ? Buffer.from(encoded ?? '', 'base64').toString('utf8').split(':') : []
      if (user !== USER || pass !== DAV_PASSWORD) { res.writeHead(401, cors); res.end(); return }
      const path = (req.url ?? '/').split('?')[0]
      const existing = files.get(path)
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
        files.set(path, { body: Buffer.concat(chunks).toString('utf8'), etag })
        // 覆盖时按常见 WebDAV 服务（如 Nextcloud）回复 204 No Content，新建时回复 201。
        const status = existing ? 204 : 201
        puts.push(status)
        res.writeHead(status, { ...cors, ETag: etag })
        res.end()
        return
      }
      res.writeHead(405, cors)
      res.end()
    })
  })
  return { ...server, files, puts }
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

async function openDevice(browser, url) {
  const { context, getBlockedExternalUrls } = await createIsolatedContext(browser)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (err) => errors.push(String(err)))
  await page.goto(url, { waitUntil: 'networkidle', timeout: 120_000 })
  await page.locator('button[aria-label="设置"]').click()
  const dialog = page.getByRole('dialog', { name: '设置' })
  await dialog.waitFor({ state: 'visible' })
  return {
    context,
    page,
    dialog,
    assertClean() {
      assert.deepEqual(getBlockedExternalUrls(), [])
      assert.deepEqual(errors, [])
    },
  }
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

/** 打开服务商，等到「API Key」的说明符合 `expected`。 */
async function openProvider(dialog, name, expected) {
  await dialog.getByRole('tab', { name: '模型服务' }).click()
  await dialog.locator('.sp-list button', { hasText: name }).click()
  const input = dialog.getByRole('group', { name: '名称' }).locator('input')
  await waitFor(async () => (await input.inputValue()) === name, `打开服务商 ${name}`)
  await keyHint(dialog, expected)
}

async function keyHint(dialog, expected) {
  await dialog.getByRole('group', { name: 'API Key' }).locator('.sp-hint', { hasText: expected }).waitFor()
}

/** 在同步页填写设置后点「保存并立即同步」。 */
async function saveAndSync(dialog, { url, passphrase, auto } = {}) {
  await dialog.getByRole('tab', { name: '同步' }).click()
  const address = dialog.getByRole('group', { name: 'WebDAV 地址' }).locator('input')
  await address.waitFor()
  if (url) {
    await address.fill(url)
    await dialog.getByRole('group', { name: '用户名', exact: true }).locator('input').fill(USER)
    await dialog.getByRole('group', { name: '密码', exact: true }).locator('input[type="password"]').fill(DAV_PASSWORD)
  }
  if (passphrase) await dialog.getByRole('group', { name: '同步密码（可选）' }).locator('input[type="password"]').fill(passphrase)
  if (auto !== undefined) await dialog.locator('.sp-switch input').setChecked(auto)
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

describe('服务商地址远端变更后的本机旧 Key', { concurrency: 1 }, () => {
  let vite
  let browser
  let dav
  let oldApi
  let newApi

  before(async () => {
    ;[dav, oldApi, newApi] = await Promise.all([startDav(), startModels(), startModels()])
    vite = await startViteServer({ port: await freePort() })
    browser = (await launchIsolatedBrowser()).browser
  })

  after(async () => {
    await browser?.close().catch(() => {})
    await vite?.stop().catch(() => {})
    await Promise.all([dav, oldApi, newApi].map((s) => s?.close().catch(() => {})))
  })

  it('同步页提示未同步的服务商，服务商页可清除旧 Key，再次同步取回新地址的 Key', async () => {
    const davUrl = `${dav.base}/sprig-e2e-keys/`
    const secretsPath = '/sprig-e2e-keys/sprig/secrets.v1.json'
    const b = await openDevice(browser, vite.url)
    const a = await openDevice(browser, vite.url)
    try {
      // 设备 B：两个服务商都在原地址填写了 Key，不填同步密码同步。
      await addProvider(b.dialog, MOVED, `${oldApi.base}/v1`, OLD_KEY)
      await addProvider(b.dialog, OTHER, `${oldApi.base}/v1`, OTHER_KEY)
      await saveAndSync(b.dialog, { url: davUrl })
      await b.dialog.locator('.sp-note', { hasText: '未填写同步密码' }).waitFor()

      // 设备 A：用同步密码同步，把服务商改到新地址并填写新 Key，再同步上传。
      await saveAndSync(a.dialog, { url: davUrl, passphrase: VAULT })
      await synced(a.dialog)
      await a.dialog.locator('.sp-note.is-ok', { hasText: KEY_OK }).waitFor()
      await openProvider(a.dialog, MOVED, /已保存在本机|未设置/)
      await a.dialog.getByRole('group', { name: '接口地址' }).locator('input').fill(`${newApi.base}/v1`)
      await a.dialog.getByRole('group', { name: 'API Key' }).locator('input').fill(NEW_KEY)
      await a.dialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
      await a.dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
      await saveAndSync(a.dialog)
      await waitFor(() => dav.files.has(secretsPath), '设备 A 上传加密的 API Key')
      await synced(a.dialog)

      // 设备 B：填写同步密码同步。原地址的 Key 不发往新地址，同步页给出提示而不是全部成功。
      await saveAndSync(b.dialog, { passphrase: VAULT })
      const warning = b.dialog.locator('.sp-note.is-error', { hasText: MISMATCH })
      await warning.waitFor()
      const text = await warning.innerText()
      assert.ok(text.includes(MOVED), text)
      assert.ok(!text.includes(OTHER), text)
      assert.ok(!text.includes(KEY_OK), text)
      assert.ok(!/sk-fake|[0-9a-f]{8}-[0-9a-f]{4}-/.test(text), text)
      assert.equal(await b.dialog.locator('.sp-note.is-ok', { hasText: KEY_OK }).count(), 0)

      // 从同步页进入服务商页：旧 Key 可以清除，其他服务商的 Key 不受影响。
      await b.dialog.getByRole('button', { name: '打开「模型服务」' }).click()
      await openProvider(b.dialog, MOVED, '属于原来的服务地址')
      await b.dialog.getByRole('button', { name: '清除 Key' }).click()
      await acceptConfirm(b.page, '清除')
      await b.dialog.locator('.sp-note.is-ok', { hasText: '已清除本机的 API Key' }).waitFor()
      await keyHint(b.dialog, '未设置')
      assert.equal(await b.dialog.getByRole('button', { name: '清除 Key' }).count(), 0)
      await openProvider(b.dialog, OTHER, '已保存在本机')
      assert.equal(await b.dialog.getByRole('button', { name: '清除 Key' }).count(), 1)

      // 再次同步：取回设备 A 为新地址保存的 Key，提示恢复为成功。
      await saveAndSync(b.dialog)
      await b.dialog.locator('.sp-note.is-ok', { hasText: KEY_OK }).waitFor()
      assert.equal(await b.dialog.locator('.sp-note', { hasText: MISMATCH }).count(), 0)
      await openProvider(b.dialog, MOVED, '已保存在本机')
      await b.dialog.getByRole('button', { name: '拉取模型' }).click()
      await b.dialog.locator('.sp-note.is-ok', { hasText: '拉取到 1 个模型' }).waitFor()

      // 覆盖已有文件的 PUT 都收到了 204，且同步照常完成。
      assert.ok(dav.puts.filter((s) => s === 204).length >= 2, JSON.stringify(dav.puts))
      assert.deepEqual(newApi.keys, [NEW_KEY])
      assert.deepEqual(oldApi.keys, [])
      for (const [path, file] of dav.files) if (path !== secretsPath) assert.ok(!file.body.includes('sk-fake'), path)
      a.assertClean()
      b.assertClean()
    } finally {
      await a.context.close()
      await b.context.close()
    }
  })

  it('保持模型服务页打开时：同源后台刷新保留输入；异源后台变更即时刷新提示并清空旧 Key 输入，不误绑定到新来源', async () => {
    const davUrl = `${dav.base}/sprig-e2e-live-open/`
    const beforeNewKeys = newApi.keys.length
    const beforeOldKeys = oldApi.keys.length
    const b = await openDevice(browser, vite.url)
    const a = await openDevice(browser, vite.url)
    try {
      // 设备 B 新建服务商（故意先填 API Key 再填地址，确认新建不受限制），并开启自动同步。
      await b.dialog.getByRole('tab', { name: '模型服务' }).click()
      await b.dialog.getByRole('button', { name: /添加服务商/ }).click()
      await b.dialog.getByRole('group', { name: '名称' }).locator('input').fill(MOVED)
      await b.dialog.getByRole('group', { name: 'API Key' }).locator('input').fill(OLD_KEY)
      await b.dialog.getByRole('group', { name: '接口地址' }).locator('input').fill(`${oldApi.base}/v1`)
      await b.dialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
      await b.dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
      await keyHint(b.dialog, '已保存在本机')

      // 设备 B 先不填同步密码并开启自动同步（不建立密钥基线，后续异源变更时保留本机旧 Key 供不匹配提示验证）。
      await saveAndSync(b.dialog, { url: davUrl, auto: true })
      await synced(b.dialog)
      await saveAndSync(a.dialog, { url: davUrl, passphrase: VAULT })
      await synced(a.dialog)

      // 设备 B 回到「模型服务」选中该服务商并保持页面打开，输入尚未保存的新 Key（面向 oldApi）和模型草稿。
      await openProvider(b.dialog, MOVED, '已保存在本机')
      const urlInput = b.dialog.getByRole('group', { name: '接口地址' }).locator('input')
      const keyInput = b.dialog.getByRole('group', { name: 'API Key' }).locator('input')
      const modelInput = b.dialog.getByRole('group', { name: '模型' }).locator('input')
      const saveKeyBtn = b.dialog.getByRole('button', { name: '保存 Key' })
      const saveBtn = b.dialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' })

      await keyInput.fill(TEMP_KEY_A)
      await modelInput.fill('draft-model-keep')

      // 阶段 1：设备 A 在同源下把路径改为 /v2 并同步；设备 B 保持「模型服务」打开并通过 visibilitychange 后台同步。
      await openProvider(a.dialog, MOVED, /已保存在本机|未设置/)
      await a.dialog.getByRole('group', { name: '接口地址' }).locator('input').fill(`${oldApi.base}/v2`)
      await a.dialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
      await a.dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
      await saveAndSync(a.dialog)
      await synced(a.dialog)

      await b.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
      await waitFor(async () => (await urlInput.inputValue()) === `${oldApi.base}/v2`, '同源路径更新同步到设备 B')

      // 同源刷新后：未保存的 Key、模型输入和 Key 可用提示全部保留。
      assert.equal(await keyInput.inputValue(), TEMP_KEY_A)
      assert.equal(await modelInput.inputValue(), 'draft-model-keep')
      await keyHint(b.dialog, '已保存在本机')
      assert.equal(await b.dialog.locator('.sp-note.is-error').count(), 0)

      // 阶段 2：设备 A 把服务商地址改为异源 newApi 并保存 NEW_KEY 后同步；
      // 设备 B 仍停留在「模型服务」且输入框里还有为 oldApi 填写的 TEMP_KEY_A。
      await openProvider(a.dialog, MOVED, /已保存在本机|未设置/)
      await a.dialog.getByRole('group', { name: '接口地址' }).locator('input').fill(`${newApi.base}/v1`)
      await a.dialog.getByRole('group', { name: 'API Key' }).locator('input').fill(NEW_KEY)
      await a.dialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
      await a.dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
      await saveAndSync(a.dialog)
      await synced(a.dialog)

      await b.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
      await waitFor(async () => (await urlInput.inputValue()) === `${newApi.base}/v1`, '异源地址更新同步到设备 B')

      // 页面未切换：Key 状态立即刷新为「属于原来的服务地址」，旧输入 TEMP_KEY_A 已清空并提示重新填写，两个保存按钮均禁用。
      await keyHint(b.dialog, '属于原来的服务地址')
      assert.equal(await keyInput.getAttribute('placeholder'), '粘贴 API Key')
      assert.equal(await keyInput.inputValue(), '')
      await b.dialog.locator('.sp-note.is-error', { hasText: '服务地址已变更，已清空尚未保存的 API Key，请重新填写。' }).waitFor()
      assert.equal(await saveKeyBtn.isDisabled(), true)
      assert.equal(await saveBtn.isDisabled(), true)

      // 此时拉取模型必须被拦截，oldApi/newApi 均未收到 TEMP_KEY_A 或错源 Key。
      await b.dialog.getByRole('button', { name: '拉取模型' }).click()
      await b.dialog.locator('.sp-note.is-error', { hasText: '服务地址已变更，请重新填写 API Key' }).waitFor()
      assert.deepEqual(newApi.keys.slice(beforeNewKeys), [])
      assert.deepEqual(oldApi.keys.slice(beforeOldKeys), [])

      // 阶段 3：清除旧 Key，填入同步密码后回到「模型服务」保持打开，由后台自动同步取回云端 NEW_KEY，提示实时刷新为「已保存在本机」。
      await b.dialog.getByRole('button', { name: '清除 Key' }).click()
      await acceptConfirm(b.page, '清除')
      await b.dialog.locator('.sp-note.is-ok', { hasText: '已清除本机的 API Key' }).waitFor()
      await keyHint(b.dialog, '未设置')

      await b.dialog.getByRole('tab', { name: '同步' }).click()
      await b.dialog.getByRole('group', { name: '同步密码（可选）' }).locator('input[type="password"]').fill(VAULT)
      await b.dialog.getByRole('button', { name: '保存', exact: true }).click()
      await b.dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
      await openProvider(b.dialog, MOVED, '未设置')

      await b.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
      await keyHint(b.dialog, '已保存在本机')
      assert.equal(await keyInput.getAttribute('placeholder'), '••••••••（已保存）')

      await b.dialog.getByRole('button', { name: '拉取模型' }).click()
      await b.dialog.locator('.sp-note.is-ok', { hasText: '拉取到 1 个模型' }).waitFor()
      assert.deepEqual(newApi.keys.slice(beforeNewKeys), [NEW_KEY])
      assert.ok(!newApi.keys.includes(TEMP_KEY_A))
      assert.ok(!newApi.keys.includes(OLD_KEY))

      a.assertClean()
      b.assertClean()
    } finally {
      await a.context.close()
      await b.context.close()
    }
  })

  it('已有服务商地址无效时禁用 Key 输入；先填 Key 再主动改异源应清空；脏草稿遇后台异源更新保存时只绑定草稿来源', async () => {
    const davUrl = `${dav.base}/sprig-e2e-origin-rules/`
    const GUARDED = '空地址防护服务'
    const MANUAL = '主动改源服务'
    const DIRTY_NAME = '脏草稿优先服务'
    const beforeNewKeys = newApi.keys.length
    const beforeOldKeys = oldApi.keys.length
    const b = await openDevice(browser, vite.url)
    const a = await openDevice(browser, vite.url)
    try {
      // 设备 B 准备三个已有服务商并开启自动同步（不填同步密码）。
      await addProvider(b.dialog, GUARDED, `${oldApi.base}/v1`, OLD_KEY)
      await addProvider(b.dialog, MANUAL, `${oldApi.base}/v1`, OLD_KEY)
      await addProvider(b.dialog, DIRTY_NAME, `${oldApi.base}/v1`, OLD_KEY)
      await saveAndSync(b.dialog, { url: davUrl, auto: true })
      await synced(b.dialog)
      await saveAndSync(a.dialog, { url: davUrl, passphrase: VAULT })
      await synced(a.dialog)

      const nameInput = b.dialog.getByRole('group', { name: '名称' }).locator('input')
      const urlInput = b.dialog.getByRole('group', { name: '接口地址' }).locator('input')
      const keyInput = b.dialog.getByRole('group', { name: 'API Key' }).locator('input')
      const saveKeyBtn = b.dialog.getByRole('button', { name: '保存 Key' })
      const saveBtn = b.dialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' })

      // 缺口 1：已有服务商地址为空或无效时禁用 Key 输入并提示先填有效地址；恢复 A 后再后台同步到 B 不会跨来源绑定。
      await openProvider(b.dialog, GUARDED, '已保存在本机')
      await urlInput.fill('')
      assert.equal(await keyInput.isDisabled(), true)
      assert.equal(await keyInput.getAttribute('placeholder'), '请先填写有效的接口地址')
      await keyHint(b.dialog, '请先填写有效的接口地址，再填写 API Key。')
      assert.equal(await saveKeyBtn.isDisabled(), true)

      // 非法非回环 HTTP 同样禁用 Key 输入。
      await urlInput.fill('http://example.com/v1')
      assert.equal(await keyInput.isDisabled(), true)
      await keyHint(b.dialog, '请先填写有效的接口地址，再填写 API Key。')

      // 恢复到地址 A：Key 输入恢复可用且保持为空；若在 A 填过 Key 再清空地址，旧输入立即被清空且输入框禁用。
      await urlInput.fill(`${oldApi.base}/v1`)
      assert.equal(await keyInput.isDisabled(), false)
      assert.equal(await keyInput.inputValue(), '')
      await keyInput.fill(TEMP_KEY_A)
      await urlInput.fill('')
      assert.equal(await keyInput.isDisabled(), true)
      assert.equal(await keyInput.inputValue(), '')
      await b.dialog.locator('.sp-note.is-error', { hasText: '服务地址已变更，已清空尚未保存的 API Key，请重新填写。' }).waitFor()

      // 恢复 A 后重新输入面向 A 的 Key，然后设备 A 远端把地址改为 B 并同步；设备 B 后台同步后清空旧输入并阻止提交。
      await urlInput.fill(`${oldApi.base}/v1`)
      assert.equal(await keyInput.isDisabled(), false)
      await keyInput.fill(TEMP_KEY_A)

      await openProvider(a.dialog, GUARDED, /已保存在本机|未设置/)
      await a.dialog.getByRole('group', { name: '接口地址' }).locator('input').fill(`${newApi.base}/v1`)
      await a.dialog.getByRole('group', { name: 'API Key' }).locator('input').fill(NEW_KEY)
      await a.dialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
      await a.dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
      await saveAndSync(a.dialog)
      await synced(a.dialog)

      await b.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
      await waitFor(async () => (await urlInput.inputValue()) === `${newApi.base}/v1`, '空地址恢复后异源更新同步到设备 B')
      await keyHint(b.dialog, '属于原来的服务地址')
      assert.equal(await keyInput.inputValue(), '')
      assert.equal(await saveKeyBtn.isDisabled(), true)
      assert.equal(await saveBtn.isDisabled(), true)
      assert.deepEqual(newApi.keys.slice(beforeNewKeys), [])

      // 缺口 2：已有 A 先填 Key，再主动把接口地址改成 B 时应清空旧 Key；不填新 Key 保存后不会把旧 Key 绑给 B；
      // 随后主动改到合法地址再填 Key 仍可正常保存。
      await openProvider(b.dialog, MANUAL, '已保存在本机')
      await keyInput.fill(TEMP_KEY_A)
      await urlInput.fill(`${newApi.base}/v1`)
      await waitFor(async () => (await keyInput.inputValue()) === '', '主动改为异源后清空旧 Key')
      await b.dialog.locator('.sp-note.is-error', { hasText: '服务地址已变更，已清空尚未保存的 API Key，请重新填写。' }).waitFor()

      await saveBtn.click()
      await b.dialog.locator('.sp-note.is-ok', { hasText: '已保存。还没有可用的 API Key，请填写后再使用。' }).waitFor()
      await keyHint(b.dialog, '未设置')
      await b.dialog.getByRole('button', { name: '拉取模型' }).click()
      await b.dialog.locator('.sp-note.is-error', { hasText: '请先填写 API Key' }).waitFor()
      assert.deepEqual(newApi.keys.slice(beforeNewKeys), [])

      // 保留路径：先主动改到合法新地址，再填写 Key 并保存。
      await urlInput.fill(`${oldApi.base}/v1`)
      assert.equal(await keyInput.isDisabled(), false)
      await keyInput.fill(OLD_KEY)
      await saveBtn.click()
      await b.dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
      await keyHint(b.dialog, '已保存在本机')

      // 缺口 3：修改名称等脏草稿（地址草稿仍为 A，已填面向 A 的 Key），遇后台同步把引擎地址改为 B 后点保存：
      // 草稿优先写回 A 并只把 Key 绑定到 A，不发往 B。
      await openProvider(b.dialog, DIRTY_NAME, '已保存在本机')
      await nameInput.fill(`${DIRTY_NAME} 本地版`)
      await keyInput.fill(DRAFT_KEY_A)
      assert.equal(await saveKeyBtn.isDisabled(), true)
      assert.equal(await saveBtn.isDisabled(), false)

      await openProvider(a.dialog, DIRTY_NAME, /已保存在本机|未设置/)
      await a.dialog.getByRole('group', { name: '接口地址' }).locator('input').fill(`${newApi.base}/v1`)
      await a.dialog.getByRole('group', { name: 'API Key' }).locator('input').fill(NEW_KEY)
      await a.dialog.locator('footer.sp-actions button.is-primary', { hasText: '保存' }).click()
      await a.dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
      await saveAndSync(a.dialog)
      await synced(a.dialog)

      await b.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
      // Key 状态刷新为「属于原来的服务地址」说明后台同步已把引擎中的保存地址更新为 B，但脏草稿与草稿 Key 保持不变。
      await keyHint(b.dialog, '属于原来的服务地址')
      assert.equal(await nameInput.inputValue(), `${DIRTY_NAME} 本地版`)
      assert.equal(await urlInput.inputValue(), `${oldApi.base}/v1`)
      assert.equal(await keyInput.inputValue(), DRAFT_KEY_A)
      assert.equal(await saveKeyBtn.isDisabled(), true)
      assert.equal(await saveBtn.isDisabled(), false)

      // 保存脏草稿：服务商地址写回草稿 A，Key 绑定到 A，拉取模型只发往 A，B 未收到任何 Key。
      await saveBtn.click()
      await b.dialog.locator('.sp-note.is-ok', { hasText: '已保存' }).waitFor()
      await keyHint(b.dialog, '已保存在本机')
      assert.equal(await nameInput.inputValue(), `${DIRTY_NAME} 本地版`)
      assert.equal(await urlInput.inputValue(), `${oldApi.base}/v1`)

      await b.dialog.getByRole('button', { name: '拉取模型' }).click()
      await b.dialog.locator('.sp-note.is-ok', { hasText: '拉取到 1 个模型' }).waitFor()
      assert.deepEqual(oldApi.keys.slice(beforeOldKeys), [DRAFT_KEY_A])
      assert.deepEqual(newApi.keys.slice(beforeNewKeys), [])
      assert.ok(!newApi.keys.includes(DRAFT_KEY_A))
      assert.ok(!newApi.keys.includes(TEMP_KEY_A))

      a.assertClean()
      b.assertClean()
    } finally {
      await a.context.close()
      await b.context.close()
    }
  })

  it('删除确认框打开时，对象被后台同步修改则不删除，被删除则自动取消确认框，之后不再出现', async () => {
    const davUrl = `${dav.base}/sprig-e2e-confirm/`
    const a = await openDevice(browser, vite.url)
    const b = await openDevice(browser, vite.url)
    try {
      await saveAndSync(a.dialog, { url: davUrl })
      await synced(a.dialog)
      await saveAndSync(b.dialog, { url: davUrl, auto: true })
      await synced(b.dialog)

      await b.dialog.getByRole('tab', { name: '涩涩预设' }).click()
      const remove = b.dialog.getByRole('button', { name: '删除', exact: true })
      const confirm = b.page.locator('dialog.sp-confirm')
      const syncB = () => b.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
      await remove.click()
      await confirm.waitFor({ state: 'visible' })

      // 设备 A 改名：设备 B 确认的是旧版本，不删除
      await a.dialog.getByRole('tab', { name: '涩涩预设' }).click()
      await a.dialog.getByRole('group', { name: '名称' }).locator('input').fill('远端改过的预设')
      await a.dialog.getByRole('button', { name: '保存', exact: true }).click()
      await saveAndSync(a.dialog)
      await synced(a.dialog)
      await syncB()
      const renamed = b.dialog.locator('.sp-list button', { hasText: '远端改过的预设' })
      await renamed.waitFor()
      await acceptConfirm(b.page, '删除')
      await b.dialog.locator('.sp-note.is-error', { hasText: '没有删除' }).waitFor()
      assert.equal(await renamed.count(), 1)

      // 设备 A 删除：设备 B 的确认框自动取消
      await remove.click()
      await confirm.waitFor({ state: 'visible' })
      await a.dialog.getByRole('tab', { name: '涩涩预设' }).click()
      await a.dialog.getByRole('button', { name: '删除', exact: true }).click()
      await acceptConfirm(a.page, '删除')
      await saveAndSync(a.dialog)
      await synced(a.dialog)

      await syncB()
      await b.dialog.getByText('还没有涩涩预设').waitFor()
      assert.equal(await confirm.count(), 0)
      await b.dialog.getByRole('button', { name: /添加预设/ }).click()
      await b.dialog.getByRole('group', { name: '名称' }).locator('input').waitFor()
      await b.page.waitForTimeout(200)
      assert.equal(await confirm.count(), 0)
      a.assertClean()
      b.assertClean()
    } finally {
      await a.context.close()
      await b.context.close()
    }
  })
})
