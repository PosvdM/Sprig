// 在安卓模拟器里检查返回键、右滑和软键盘。用法：node tests/android-check/check.mjs <输出目录>
import fs from 'node:fs'
import path from 'node:path'
import { _android as android } from 'playwright-core'
import { createServer } from 'vite'

const PKG = 'com.posvdm.sprig'
const out = process.argv[2] ?? 'out'
fs.mkdirSync(out, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 演示话题，和 ?demo=1 相同
const vite = await createServer({ configFile: false, logLevel: 'silent', appType: 'custom', server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true, include: [] } })
const { createEngine } = await vite.ssrLoadModule('/src/engine/index.ts')
const { demoEngine } = await vite.ssrLoadModule('/src/app/demo.ts')
const { platform } = await demoEngine(createEngine)
const seed = { library: await platform.get('library'), ui: await platform.get('ui') }
await vite.close()

const [device] = await android.devices()
device.setDefaultTimeout(60_000)
const sh = async (cmd) => (await device.shell(cmd)).toString().trim()
const foreground = async () => (await sh('dumpsys activity activities | grep -E "topResumedActivity|ResumedActivity:"')).includes(PKG)
const launch = async () => { await sh(`am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n ${PKG}/.MainActivity`); for (let i = 0; i < 10 && !(await foreground()); i++) await sleep(1000); await sleep(1500) }

let page
let scale = 1
let top = 0
const connect = async () => {
  // 按进程号选，刚结束的旧进程可能还在列表里
  let view
  for (let i = 0; i < 30 && !view; i++) {
    const pid = Number((await sh(`pidof ${PKG}`).catch(() => '')).split(' ')[0])
    view = device.webViews().find((v) => v.pkg() === PKG && v.pid() === pid)
    if (!view) await sleep(500)
  }
  if (!view) throw new Error(`没有找到网页，现有 ${device.webViews().map((v) => `${v.pkg()}:${v.pid()}`).join('、')}，应用进程 ${await sh(`pidof ${PKG}`).catch(() => '没有')}`)
  // 系统重建 Activity 后，同一个进程里会有新旧两个网页，取看得见的
  const context = (await view.page()).context()
  let page
  for (let i = 0; i < 40 && !page; i++) {
    for (const p of context.pages().reverse()) {
      if (page || p.isClosed()) continue
      const ready = await Promise.race([p.evaluate(() => document.visibilityState === 'visible' && Boolean(document.querySelector('.ch-scroll'))).catch(() => false), sleep(3000).then(() => false)])
      if (ready) page = p
    }
    if (!page) await sleep(500)
  }
  if (!page) throw new Error(`没有看得见的网页，共 ${context.pages().length} 个`)
  page.setDefaultTimeout(10_000)
  await page.evaluate(() => {
    window.touches = []
    const side = () => document.querySelector('.ch-side')
    const look = () => [side()?.style.transform ?? '', side()?.classList.contains('is-open') ? 'open' : '', Math.round(performance.now())]
    const log = (phase) => (e) => { const t = e.changedTouches[0]; window.touches.push([phase + e.type.slice(5), Math.round(t.clientX), Math.round(t.clientY), e.cancelable ? '可取消' : '不可取消', e.defaultPrevented ? '已取消' : '', Math.round(e.timeStamp), ...look()]) }
    for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
      addEventListener(type, log('>'), { capture: true, passive: true })
      addEventListener(type, log('<'), { passive: true })
    }
    addEventListener('scroll', (e) => window.touches.push(['scroll', e.target.className ?? 'doc', ...look()]), { capture: true, passive: true })
    new MutationObserver(() => window.touches.push(['side', ...look()])).observe(side(), { attributes: true })
  })
  return page
}
/** 连接网页，有时会一直没有响应，重试几次。 */
const attach = async () => {
  for (let i = 1; ; i++) {
    let timer
    try {
      page = await Promise.race([connect(), new Promise((_, fail) => { timer = setTimeout(() => fail(new Error('没有响应')), 25_000) })])
      return
    } catch (e) {
      console.log('连接网页失败', i, String(e.message).split('\n')[0])
      if (i === 4) throw e
      await sleep(2000)
    } finally { clearTimeout(timer) }
  }
}
/** 换导航方式。系统会重建窗口，网页要重新连接。 */
const navigation = async (mode) => {
  if (await sh('settings get secure navigation_mode') === (mode === 'gestural' ? '2' : '0')) return
  await sh(`cmd overlay enable-exclusive --category com.android.internal.systemui.navbar.${mode}`)
  for (let i = 0; i < 30 && await sh('settings get secure navigation_mode') !== (mode === 'gestural' ? '2' : '0'); i++) await sleep(1000)
  await sleep(4000)
  if (!(await foreground())) await launch()
  await attach()
  await calm()
}
/** 等画面不再卡顿：连续 10 帧都在 100ms 以内。 */
const calm = () => Promise.race([sleep(10_000), page.evaluate(() => new Promise((done) => {
  let last = performance.now(); let good = 0
  const tick = (now) => { good = now - last < 100 ? good + 1 : 0; last = now; good >= 10 ? done() : requestAnimationFrame(tick) }
  requestAnimationFrame(tick)
}))])
/** 页面坐标换算成屏幕坐标：点一下，看页面收到的位置。 */
const calibrate = async () => {
  scale = await page.evaluate(() => devicePixelRatio)
  await page.evaluate(() => { addEventListener('pointerdown', (e) => { window.lastPress = [e.clientX, e.clientY] }, { capture: true, once: true }) })
  await sh('input tap 540 1000')
  await sleep(300)
  const [, y] = await page.evaluate(() => window.lastPress)
  top = 1000 - y * scale
}
const px = (x, y) => `${Math.round(x * scale)} ${Math.round(y * scale + top)}`
const swipe = async (x1, y1, x2, y2, ms = 250) => { await sh(`input swipe ${px(x1, y1)} ${px(x2, y2)} ${ms}`); await sleep(600) }
const tap = async (target) => {
  const box = await (typeof target === 'string' ? page.locator(target).first() : target).boundingBox()
  await sh(`input tap ${px(box.x + box.width / 2, box.y + box.height / 2)}`)
  await sleep(500)
}
const back = async (times = 1) => { await sh(Array(times).fill('input keyevent 4').join('; ')); await sleep(700) }
const state = () => page.evaluate(() => ({
  drawer: Boolean(document.querySelector('.ch-side.is-open')),
  settings: document.querySelector('.sp-dialog h2')?.textContent ?? null,
  layer: [...document.querySelectorAll('[role=menu], [role=dialog]:not(.sp-dialog), dialog[open]')].map((e) => e.getAttribute('aria-label') ?? e.className),
  tree: Boolean(document.querySelector('.ch-scrim.is-tree')),
  keyboard: Boolean(document.querySelector('.chat')?.hasAttribute('data-keyboard')),
  height: innerHeight,
}))

const results = []
let n = 0
const shot = async (name) => { fs.writeFileSync(path.join(out, `${String(++n).padStart(2, '0')}-${name}.png`), await device.screenshot()) }
const eq = (actual, expected, what) => { if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what}：应为 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`) }
/** 每项之前回到没有任何一层打开的状态。 */
const reset = async () => {
  if (!(await foreground())) await launch()
  if (page.isClosed()) await attach()
  await page.evaluate(() => { window.touches.length = 0 })
  await page.evaluate(() => { document.querySelector('button[aria-label="关闭设置"]')?.click(); document.querySelector('dialog[open]')?.close() })
  for (let i = 0; i < 4; i++) {
    const s = await state()
    if (!s.drawer && !s.layer.length && !s.tree) break
    await page.keyboard.press('Escape')
    await sleep(300)
  }
}
const step = async (name, run) => {
  let line
  try {
    console.log('开始', name)
    const late = new Promise((_, fail) => setTimeout(() => fail(new Error('90 秒没做完')), 90_000).unref())
    const note = await Promise.race([reset().then(run), late])
    line = `通过  ${name}${note ? '：' + (typeof note === 'string' ? note : JSON.stringify(note)) : ''}`
  } catch (e) {
    const touches = await Promise.race([page.evaluate(() => { const t = window.touches; return [t.length, ...t.slice(0, 4), ...t.slice(-2)] }).catch(() => []), sleep(5000)])
    line = `失败  ${name}：${String(e.message ?? e).split('\n')[0]}  触摸 ${JSON.stringify(touches)}`
    await shot('失败-' + name.slice(0, 12).replace(/[\\/:*?"<>|\s]/g, '_')).catch(() => undefined)
  }
  results.push(line)
  console.log(line)
  fs.writeFileSync(path.join(out, 'results.txt'), results.join('\n') + '\n')
}

const about = `系统 ${await sh('getprop ro.build.version.release')}，${(await sh('dumpsys webviewupdate | grep "Current WebView package"')).trim()}`
console.log(about)
results.push(about)
await sh('settings put secure show_ime_with_hard_keyboard 1')
await launch()
await attach()
await page.evaluate(async (seed) => { for (const [name, value] of Object.entries(seed)) await window.__TAURI_INTERNALS__.invoke('kv_set', { name, value }) }, seed)
await sh(`am force-stop ${PKG}`)
await sleep(1000)
await launch()
await attach()
await shot('启动')

// 冷启动后隔不同时间右滑
scale = await page.evaluate(() => devicePixelRatio)
for (const wait of [0, 500, 1500, 3000]) {
  await sh(`am force-stop ${PKG}`)
  await sleep(1000)
  await sh(`am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n ${PKG}/.MainActivity`)
  await attach()
  await sleep(wait)
  await page.evaluate(() => { window.touches.length = 0; window.touches.push(['info', visualViewport.scale, visualViewport.height, innerWidth, matchMedia('(max-width: 760px)').matches, getSelection()?.type, document.activeElement?.className, Math.round(performance.now())]) })
  await sh(`input swipe ${px(150, 400)} ${px(350, 400)} 250`)
  await sleep(900)
  const line = `冷启动后 ${wait}ms 右滑：侧栏${(await state()).drawer ? '拉出' : '没有拉出'}`
  results.push(line)
  console.log(line, JSON.stringify(await page.evaluate(() => window.touches.filter((t) => /^>/.test(t[0])))))
  if (!(await state()).drawer) { await swipe(150, 400, 350, 400); const again = `  再滑一次：${(await state()).drawer ? '拉出' : '没有拉出'}`; results.push(again); console.log(again) }
}
await sh(`am force-stop ${PKG}`)
await sleep(1000)
await launch()
await attach()
await calm()
await step('启动后第一次操作就右滑，再按返回', async () => {
  await swipe(150, 400, 350, 400)
  eq((await state()).drawer, true, '侧栏')
  await shot('右滑')
  await back()
  eq(await foreground(), true, '仍在应用里')
  eq((await state()).drawer, false, '侧栏')
})
await calibrate()
console.log('缩放', scale, '顶部', top, JSON.stringify(await state()))

const process_ = () => sh(`pidof ${PKG}`).catch(() => '没有进程')
await step('没有层打开时，返回退到后台，马上打开还是原来的页面', async () => {
  const pid = await process_()
  await page.evaluate(() => { window.mark = true })
  await back()
  eq(await foreground(), false, '在应用里')
  await launch()
  eq([await foreground(), await process_(), await page.evaluate(() => Boolean(window.mark))], [true, pid, true], '在应用里、进程和页面')
})
await step('设置：内容页 → 列表 → 关闭 → 离开应用', async () => {
  await tap('button[aria-label="打开话题列表"]')
  await tap('button[aria-label="设置"]')
  eq((await state()).settings, '设置', '标题')
  await shot('设置列表')
  await tap(page.getByRole('tab', { name: '外观' }))
  eq((await state()).settings, '外观', '标题')
  await back()
  eq((await state()).settings, '设置', '标题')
  await back()
  eq((await state()).settings, null, '标题')
  eq(await foreground(), true, '仍在应用里')
  await back()
  eq(await foreground(), false, '在应用里')
  await launch()
})
await step('连按两次返回', async () => {
  await tap('button[aria-label="打开话题列表"]')
  await tap('button[aria-label="设置"]')
  await tap(page.getByRole('tab', { name: '外观' }))
  await back(2)
  eq([(await state()).settings, await foreground()], [null, true], '标题和是否在应用里')
})
await step('模型列表', async () => {
  await tap('.ch-model')
  eq((await state()).layer.length, 1, '层数')
  await shot('模型列表')
  await back()
  eq([(await state()).layer.length, await foreground()], [0, true], '层数和是否在应用里')
})
await step('侧栏里长按话题的菜单', async () => {
  await tap('button[aria-label="打开话题列表"]')
  const row = await page.locator('.ch-topic-main').nth(2).boundingBox()
  const at = px(row.x + 80, row.y + row.height / 2)
  await sh(`input swipe ${at} ${at} 900`)
  await sleep(400)
  eq((await state()).layer, ['话题操作菜单'], '菜单')
  await shot('长按菜单')
  await back()
  eq([(await state()).layer.length, (await state()).drawer], [0, true], '菜单和侧栏')
  await back()
  eq([(await state()).drawer, await foreground()], [false, true], '侧栏和是否在应用里')
})
await step('删除确认框', async () => {
  const count = await page.locator('article.ch-msg').count()
  await tap(page.locator('button[aria-label="更多操作"]').last())
  await tap(page.getByRole('menuitem', { name: '删除消息' }))
  eq(await page.locator('dialog.sp-confirm[open]').count(), 1, '确认框')
  await shot('确认框')
  await back()
  eq([await page.locator('dialog.sp-confirm[open]').count(), await page.locator('article.ch-msg').count(), await foreground()], [0, count, true], '确认框、消息数和是否在应用里')
})
await step('分支面板', async () => {
  await tap('.ch-branch-btn')
  eq((await state()).tree, true, '分支面板')
  await back()
  eq([(await state()).tree, await foreground()], [false, true], '分支面板和是否在应用里')
})
/** 网页在屏幕上的位置（像素）。 */
const place = async () => {
  const m = (await sh('dumpsys activity top | grep -m1 RustWebView')).match(/ (\d+),(\d+)-(\d+),(\d+)/)
  return m ? { 左: Number(m[1]), 上: Number(m[2]), 右: Number(m[3]), 下: Number(m[4]) } : null
}
/** 系统栏在屏幕上的位置（像素）。 */
const bar = async (type) => {
  const m = (await sh(`dumpsys window | grep "type=${type}" | grep "visible=true" | head -1`)).match(/frame=\[(\d+),(\d+)\]\[(\d+),(\d+)\]/)
  return m ? { 左: Number(m[1]), 上: Number(m[2]), 右: Number(m[3]), 下: Number(m[4]) } : null
}
/** `target` 在屏幕上的位置（像素）。 */
const onScreen = async (target) => {
  const web = await place()
  const r = await target.first().evaluate((el) => { const r = el.getBoundingClientRect(); const vv = window.visualViewport; return [r.left - vv.offsetLeft, r.top - vv.offsetTop, r.right - vv.offsetLeft, r.bottom - vv.offsetTop] })
  const [l, t, r2, b] = r.map((v) => Math.round(v * scale))
  return { 左: l + web.左, 上: t + web.上, 右: r2 + web.左, 下: b + web.上 }
}
const apart = (box, other, what) => { if (other && box.左 < other.右 && box.右 > other.左 && box.上 < other.下 - 1 && box.下 > other.上 + 1) throw new Error(`${what}：${JSON.stringify(box)} 和 ${JSON.stringify(other)} 重叠`) }

/** 键盘在屏幕上的上边缘（像素），没有弹出时为 null。 */
const keyboardTop = async () => {
  const line = (await sh('dumpsys window | grep "type=ime" | grep "visible=true" | head -1')).match(/frame=\[\d+,(\d+)\]\[\d+,(\d+)\]/)
  return line && line[1] !== line[2] ? Number(line[1]) : null
}
const layout = (selector) => page.evaluate((selector) => {
  const { top, bottom } = document.querySelector(selector).getBoundingClientRect()
  const vv = window.visualViewport
  return { 上: Math.round(top - vv.offsetTop), 下: Math.round(bottom - vv.offsetTop), innerHeight, 可视高: Math.round(vv.height), 可视偏移: Math.round(vv.offsetTop), keyboard: document.documentElement.style.getPropertyValue('--keyboard'), 标记: document.querySelector('.chat').hasAttribute('data-keyboard') }
}, selector)
/** `selector` 完整露在键盘上方。 */
const above = async (selector, what) => {
  const keyboard = await keyboardTop()
  const now = await layout(selector)
  const note = { ...now, 键盘上沿: keyboard === null ? null : Math.round((keyboard - top) / scale) }
  if (keyboard === null) throw new Error(`${what}：没有看到键盘 ${JSON.stringify(note)}`)
  if (now.上 < 0 || now.下 > note.键盘上沿 + 1) throw new Error(`${what}被键盘盖住：${JSON.stringify(note)}`)
  return note
}
await step('软键盘弹出时输入框在键盘上方，收起选项行，返回先收起键盘', async () => {
  const before = await state()
  await tap('form.ch-compose textarea')
  await sleep(2000)
  await shot('键盘')
  const note = await above('form.ch-compose', '输入框')
  eq(note.标记, true, '判断为键盘弹出')
  eq(await page.locator('.ch-under').isVisible(), false, '选项行可见')
  await back()
  await sleep(1000)
  const after = await state()
  eq([await foreground(), after.keyboard, after.height], [true, false, before.height], '在应用里、键盘标记和高度')
  return note
})
await step('在模型列表里搜索时，面板在键盘上方，返回先收键盘再关面板', async () => {
  await tap('.ch-model')
  await tap('.sp-pop-search input')
  await sleep(2000)
  await shot('搜索模型')
  const note = await above('.sp-pop.is-sheet', '面板')
  await back()
  await sleep(1000)
  eq([(await state()).layer.length, await keyboardTop()], [1, null], '层数和键盘')
  await back()
  eq([(await state()).layer.length, await foreground()], [0, true], '层数和是否在应用里')
  return note
})
await step('编辑回复时弹出键盘，文本框留在屏幕里', async () => {
  await tap(page.locator('article.is-assistant button[aria-label="编辑"]').last())
  await tap('.ch-edit textarea')
  await sleep(2000)
  await shot('编辑')
  const note = await above('.ch-edit textarea', '文本框')
  await back()
  await page.getByRole('button', { name: '取消', exact: true }).click()
  return note
})
await step('更多菜单是底部面板，往下划关闭', async () => {
  await tap(page.locator('button[aria-label="更多操作"]').last())
  await shot('更多菜单')
  const box = await page.locator('.sp-pop.is-sheet').boundingBox()
  await swipe(200, box.y + 12, 200, box.y + 150, 150)
  eq([(await state()).layer.length, await foreground()], [0, true], '层数和是否在应用里')
})
await step('设置里的输入框在键盘上方', async () => {
  await page.getByRole('button', { name: '打开话题列表' }).click()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('tab', { name: '模型服务' }).click()
  await sleep(300)
  const inputs = page.locator('.sp-dialog input[type=text], .sp-dialog input[type=url], .sp-dialog input[type=password], .sp-dialog input:not([type]), .sp-dialog textarea')
  const last = inputs.last()
  await last.scrollIntoViewIfNeeded()
  await tap(last)
  await sleep(2000)
  await shot('设置键盘')
  const keyboard = await keyboardTop()
  const box = await onScreen(last)
  const note = { 框: box, 键盘上沿: keyboard, 网页: await place() }
  note.露出来 = await last.evaluate((el) => { const r = el.getBoundingClientRect(); return document.elementFromPoint(r.left + 20, r.bottom - 4) === el && document.elementFromPoint(r.left + 20, r.top + 4) === el })
  if (keyboard === null || box.下 > keyboard + 2 || !note.露出来) throw new Error(`被键盘或保存栏盖住：${JSON.stringify(note)}`)
  await back()
  return note
})
await step('横屏：顶栏和选项行不和系统栏重叠', async () => {
  await sh('settings put system accelerometer_rotation 0; settings put system user_rotation 1')
  await sleep(3000)
  await shot('横屏')
  const status = await bar('statusBars')
  const nav = await bar('navigationBars')
  const note = { 状态栏: status, 导航栏: nav, 网页: await place(), 分支按钮: await onScreen(page.locator('.ch-branch-btn')), 新话题: await onScreen(page.locator('.ch-side button').first()), 选项行: await onScreen(page.locator('.ch-under')) }
  const box = await onScreen(page.locator('form.ch-compose textarea'))
  await sh(`input tap ${Math.round((box.左 + box.右) / 2)} ${Math.round((box.上 + box.下) / 2)}`)
  await sleep(2000)
  await shot('横屏键盘')
  await sh('input keyevent 4')
  await sleep(800)
  await sh('settings put system user_rotation 0')
  await sleep(3000)
  apart(note.分支按钮, status, '分支按钮和状态栏')
  apart(note.新话题, status, '新话题和状态栏')
  return note
})
await step('三键导航：选项行和确认框的按钮不被导航栏盖住', async () => {
  await navigation('threebutton')
  await shot('三键导航')
  const nav = await bar('navigationBars')
  const note = { 导航栏: nav, 网页: await place(), 选项行: await onScreen(page.locator('.ch-under')) }
  await page.locator('button[aria-label="更多操作"]').last().click()
  await page.getByRole('menuitem', { name: '删除消息' }).click()
  await sleep(500)
  await shot('三键导航确认框')
  note.按钮 = await onScreen(page.locator('.sp-confirm-actions'))
  await page.keyboard.press('Escape')
  apart(note.选项行, nav, '选项行和导航栏')
  apart(note.按钮, nav, '确认框按钮和导航栏')
  return note
})
await step('秘密存储：重启后还能读到，文件里没有明文，删除后读不到', async () => {
  const name = 'check:secret'
  const value = `sk-check-${Date.now()}`
  const call = (cmd, args) => page.evaluate(([cmd, args]) => window.__TAURI_INTERNALS__.invoke(cmd, args), [cmd, args])
  await call('secret_set', { name, value })
  await sh(`am force-stop ${PKG}`)
  await sleep(1000)
  await launch()
  await attach()
  await calm()
  eq(await call('secret_get', { name }), value, '重启后读到的值')
  const files = await sh(`run-as ${PKG} ls no_backup/sprig-secrets`)
  eq(files.split(/\s+/).length >= 1 && files !== '', true, `密文文件 ${files}`)
  eq(await sh(`run-as ${PKG} sh -c "cat no_backup/sprig-secrets/* files/../*.db 2>/dev/null | grep -c sk-check"`), '0', '含明文的行数')
  await call('secret_set', { name, value: null })
  eq(await call('secret_get', { name }), null, '删除后读到的值')
  return files
})
await step('正文惯性滚动中右滑', async () => {
  await sh(`input swipe ${px(200, 300)} ${px(200, 600)} 80; input swipe ${px(120, 400)} ${px(340, 410)} 220`)
  await sleep(700)
  return `侧栏${(await state()).drawer ? '拉出' : '没有拉出'}`
})

await step('系统重建 Activity 后，返回仍先关侧栏，再退到后台', async () => {
  const pid = await process_()
  await page.evaluate(() => { window.mark = true })
  await sh('settings put system font_scale 1.3')
  await sleep(4000)
  await attach()
  await calm()
  eq([await page.evaluate(() => Boolean(window.mark)), await process_()], [false, pid], '还是原来的页面、进程')
  await shot('大字号')
  await tap('button[aria-label="打开话题列表"]')
  eq((await state()).drawer, true, '侧栏')
  await back()
  eq([(await state()).drawer, await foreground()], [false, true], '侧栏和是否在应用里')
  await back()
  eq(await foreground(), false, '在应用里')
  await launch()
  eq([await foreground(), await process_()], [true, pid], '在应用里和进程')
})
await sh('settings put system font_scale 1.0')
await sleep(4000)
await attach()

await navigation('gestural')
console.log('导航方式', await sh('settings get secure navigation_mode'))
await step('手势导航：侧栏打开时从左缘返回', async () => {
  await tap('button[aria-label="打开话题列表"]')
  await sh('input swipe 2 1200 500 1200 200')
  await sleep(900)
  eq([(await state()).drawer, await foreground()], [false, true], '侧栏和是否在应用里')
})
for (const x of [2, 20, 40, 60, 80, 120]) await step(`手势导航：没有层打开，从左边 ${x}dp 起手右滑`, async () => {
  await sh(`input swipe ${Math.round(x * scale)} 1200 ${Math.round(x * scale) + 600} 1200 250`)
  await sleep(1200)
  const inside = await foreground()
  await shot(`左缘${x}`)
  return inside ? `留在应用里，侧栏${(await state()).drawer ? '拉出' : '没有拉出'}` : '离开应用'
})
await step('应用设为深色，系统是浅色', async () => {
  await page.evaluate(() => { const old = localStorage.getItem('sprig:prefs'); window.name = old ?? ''; localStorage.setItem('sprig:prefs', JSON.stringify({ ...JSON.parse(old ?? '{}'), theme: 'dark' })); location.reload() })
  await sleep(2500)
  await shot('深色')
  return sh('cmd uimode night')
})
await shot('结束')
fs.writeFileSync(path.join(out, 'results.txt'), results.join('\n') + '\n')
await device.close()
process.exit(results.some((r) => r.startsWith('失败')) ? 1 : 0)
