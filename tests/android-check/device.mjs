// 用 adb 和 DevTools 协议操作模拟器里的应用。
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'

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

const SYN = 0; const KEY = 1; const ABS = 3
const packet = (events) => {
  const buffer = Buffer.alloc(24 * events.length)
  events.forEach(([type, code, value], i) => { buffer.writeUInt16LE(type, i * 24 + 16); buffer.writeUInt16LE(code, i * 24 + 18); buffer.writeInt32LE(value, i * 24 + 20) })
  return buffer
}
/**
 * 往触摸屏设备写原始事件，和真手指一样按时间报位置，不等应用处理。`input swipe` 每次移动都要等应用处理完，应用卡住时
 * 它也停下，少报移动。
 */
export const openFinger = async () => {
  if ((await sh('id -u')) !== '0') {
    await adb(['root'])
    await sleep(3000)
    await adb(['wait-for-device'])
  }
  const devices = (await sh('getevent -p')).split(/add device \d+: /).slice(1)
  const touch = devices.filter((d) => /\b0035\s*:/.test(d)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
  const pick = touch.find((d) => /multi_touch_1"/.test(d)) ?? touch[0]
  if (!pick) throw new Error(`没有找到触摸屏：${devices.map((d) => d.split('\n')[0]).join('、')}`)
  const file = pick.split('\n')[0].trim()
  const max = (code) => Number(pick.match(new RegExp(`\\b${code}\\s*:.*?max (\\d+)`))[1])
  const [maxX, maxY] = [max('0035'), max('0036')]
  const [width, height] = (await sh('wm size')).match(/(\d+)x(\d+)/).slice(1).map(Number)
  const pressure = /\b003a\s*:/.test(pick)
  const button = /\b014a\b/.test(pick)
  console.log('触摸屏', file, maxX, maxY, width, height, pressure, button, touch.length)
  const stream = spawn('adb', ['shell', `cat > ${file}`], { stdio: ['pipe', 'ignore', 'inherit'] })
  await sleep(500)
  let id = 100
  const at = (x, y) => [[ABS, 0x35, Math.round(x / width * maxX)], [ABS, 0x36, Math.round(y / height * maxY)]]
  return {
    /** 匀速滑动，每 8ms 报一次位置，坐标是竖屏的像素。 */
    async swipe(x1, y1, x2, y2, ms) {
      stream.stdin.write(packet([[ABS, 0x2f, 0], [ABS, 0x39, id++], ...at(x1, y1), ...(pressure ? [[ABS, 0x3a, 800]] : []), ...(button ? [[KEY, 0x14a, 1]] : []), [SYN, 0, 0]]))
      const begin = performance.now()
      for (;;) {
        await sleep(8)
        const t = Math.min(1, (performance.now() - begin) / ms)
        stream.stdin.write(packet([[ABS, 0x2f, 0], ...at(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t), [SYN, 0, 0]]))
        if (t === 1) break
      }
      stream.stdin.write(packet([[ABS, 0x2f, 0], ...(pressure ? [[ABS, 0x3a, 0]] : []), [ABS, 0x39, -1], ...(button ? [[KEY, 0x14a, 0]] : []), [SYN, 0, 0]]))
    },
    close: () => stream.stdin.end(),
  }
}
