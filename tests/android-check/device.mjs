// 用 adb 和 DevTools 协议操作模拟器里的应用。
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

export const PKG = 'com.posvdm.sprig'
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const adb = (args, timeout = 60_000) => new Promise((done, fail) => execFile('adb', args, { timeout, maxBuffer: 64e6, encoding: 'buffer' }, (e, stdout) => (e?.killed ? fail(new Error(`超时：adb ${args.join(' ').slice(0, 80)}`)) : done(stdout))))
export const sh = async (cmd) => (await adb(['shell', cmd])).toString().trim()
export const pid = async () => (await sh(`pidof ${PKG}`)).split(' ')[0]
export const foreground = async () => (await sh('dumpsys activity activities | grep -E "topResumedActivity|ResumedActivity:"')).includes(PKG)
export const start = () => sh(`am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n ${PKG}/.MainActivity`)
export const launch = async () => {
  await start()
  for (let i = 0; i < 10 && !(await foreground()); i++) await sleep(1000)
  await sleep(1500)
}

const FIND = ({ css, role, name, exact }) => {
  const label = (el) => (el.getAttribute('aria-label') ?? el.textContent).trim()
  const all = [...document.querySelectorAll(css ?? (role === 'button' ? 'button, [role=button]' : `[role=${role}]`))]
  return name === undefined ? all : all.filter((el) => (exact ? label(el) === name : label(el).includes(name)))
}

class Locator {
  constructor(page, query, index = 0) { Object.assign(this, { page, query, index }) }
  first() { return new Locator(this.page, this.query, 0) }
  last() { return new Locator(this.page, this.query, -1) }
  nth(i) { return new Locator(this.page, this.query, i) }
  count() { return this.page.evaluate(`(${FIND})(${JSON.stringify(this.query)}).length`) }
  run(body) { return this.page.evaluate(`((el) => { ${body} })((${FIND})(${JSON.stringify(this.query)}).at(${this.index}))`) }
  async evaluate(fn) {
    for (let i = 0; !(await this.run('return Boolean(el)')); i++) {
      if (i === 40) throw new Error(`没有找到 ${JSON.stringify(this.query)}`)
      await sleep(250)
    }
    return this.run(`return (${fn})(el)`)
  }
  boundingBox() { return this.evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height } }) }
  isVisible() { return this.run('if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"') }
  click() { return this.evaluate((el) => el.click()) }
  scrollIntoViewIfNeeded() { return this.evaluate((el) => el.scrollIntoViewIfNeeded()) }
}

const PORT = 9333
class Page {
  static open(url) {
    return new Promise((done, fail) => {
      const page = new Page()
      page.waiting = new Map()
      page.socket = new WebSocket(url)
      const timer = setTimeout(() => { page.socket.close(); fail(new Error('连接网页超时')) }, 5000)
      page.socket.onopen = () => { clearTimeout(timer); done(page) }
      page.socket.onerror = () => { clearTimeout(timer); fail(new Error('连不上网页')) }
      page.socket.onmessage = (e) => {
        const m = JSON.parse(e.data)
        const wait = page.waiting.get(m.id)
        page.waiting.delete(m.id)
        if (wait) m.error ? wait.fail(new Error(m.error.message)) : wait.done(m.result)
      }
      page.socket.onclose = () => { for (const wait of page.waiting.values()) wait.fail(new Error('网页已关闭')); page.waiting.clear() }
    })
  }
  isClosed() { return this.socket.readyState !== WebSocket.OPEN }
  close() { this.socket.close() }
  send(method, params = {}, timeout = 15_000) {
    if (this.isClosed()) return Promise.reject(new Error('网页已关闭'))
    const id = (this.id = (this.id ?? 0) + 1)
    return new Promise((done, fail) => {
      const timer = setTimeout(() => { this.waiting.delete(id); fail(new Error(`网页没有响应：${method}`)) }, timeout)
      this.waiting.set(id, { done: (v) => { clearTimeout(timer); done(v) }, fail: (e) => { clearTimeout(timer); fail(e) } })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }
  async evaluate(fn, arg, timeout) {
    const expression = typeof fn === 'string' ? fn : `(${fn})(${arg === undefined ? '' : JSON.stringify(arg)})`
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, timeout)
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception?.description ?? r.exceptionDetails.text).split('\n')[0])
    return r.result.value
  }
  locator(css) { return new Locator(this, { css }) }
  getByRole(role, { name, exact } = {}) { return new Locator(this, { role, name, exact }) }
  async press(key, code) {
    for (const type of ['keyDown', 'keyUp']) await this.send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code })
  }
}

const watch = () => {
  window.touches = []
  const side = () => document.querySelector('.ch-side')
  const look = () => [side()?.style.transform ?? '', Math.round(performance.now())]
  const log = (phase) => (e) => { const t = e.changedTouches[0]; window.touches.push([phase + e.type.slice(5), Math.round(t.clientX), Math.round(t.clientY), e.cancelable ? '可取消' : '不可取消', e.defaultPrevented ? '已取消' : '', Math.round(e.timeStamp), ...look()]) }
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
    addEventListener(type, log('>'), { capture: true, passive: true })
    addEventListener(type, log('<'), { passive: true })
  }
}
/** 连接看得见的网页。系统重建 Activity 后，同一个进程里会有新旧两个。 */
export const attach = async () => {
  let why = ''
  for (let i = 0; i < 80; i++) {
    const id = await pid()
    if (id) {
      await adb(['forward', `tcp:${PORT}`, `localabstract:webview_devtools_remote_${id}`])
      const targets = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json()).catch((e) => { why = `取不到网页列表 ${e.message}`; return [] })
      for (const target of targets.filter((t) => t.type === 'page')) {
        const page = await Page.open(target.webSocketDebuggerUrl).catch((e) => { why = e.message })
        if (!page) continue
        const ready = await page.evaluate(() => document.visibilityState === 'visible' && Boolean(document.querySelector('.ch-scroll')), undefined, 3000).catch((e) => { why = e.message })
        if (ready) { await page.evaluate(watch); return page }
        why ||= `网页还没准备好，共 ${targets.length} 个`
        page.close()
      }
    } else why = '应用没有运行'
    await sleep(300)
  }
  throw new Error(`连接不到网页：${why}`)
}
/** 等画面不再卡顿：连续 10 帧都在 100ms 以内，最多等 10 秒。 */
export const calm = (page) => page.evaluate(() => new Promise((done) => {
  let last = performance.now(); let good = 0
  setTimeout(done, 10_000)
  const tick = (now) => { good = now - last < 100 ? good + 1 : 0; last = now; good >= 10 ? done() : requestAnimationFrame(tick) }
  requestAnimationFrame(tick)
}))
export const screenshot = async (file) => fs.writeFileSync(file, await adb(['exec-out', 'screencap', '-p'], 30_000))

/** 用模拟器控制台直接发触摸屏的硬件事件，和真手指一样，不等应用处理。 */
export const openFinger = async () => {
  const socket = net.connect(5554, '127.0.0.1')
  let text = ''
  socket.on('data', (d) => { text += d })
  const ok = async () => { for (let i = 0; i < 50 && !/OK\r?\n/.test(text); i++) await sleep(100); const all = text; text = ''; if (!/OK/.test(all)) throw new Error(`模拟器控制台没有响应：${all}`); return all }
  await ok()
  socket.write(`auth ${fs.readFileSync(path.join(os.homedir(), '.emulator_console_auth_token'), 'utf8').trim()}\n`)
  await ok()
  const put = (x, y, down) => socket.write(`event mouse ${Math.round(x)} ${Math.round(y)} 0 ${down}\n`)
  return {
    /** 匀速滑动，每 8ms 报一次位置。 */
    async swipe(x1, y1, x2, y2, ms) {
      const begin = performance.now()
      put(x1, y1, 1)
      for (;;) {
        await sleep(8)
        const at = Math.min(1, (performance.now() - begin) / ms)
        put(x1 + (x2 - x1) * at, y1 + (y2 - y1) * at, 1)
        if (at === 1) break
      }
      put(x2, y2, 0)
    },
    close: () => socket.end(),
  }
}
