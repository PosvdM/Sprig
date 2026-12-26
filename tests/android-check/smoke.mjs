// 检查发布包：启动、返回键、系统重建后的返回键、软键盘和 API Key 保存。发布包不能连 DevTools，靠无障碍节点找按钮。
// 用法：node tests/android-check/smoke.mjs <输出目录>
import fs from 'node:fs'
import path from 'node:path'
import { adb, foreground, launch, pid, PKG, screenshot, sh, sleep } from './device.mjs'

const out = process.argv[2] ?? 'out'
fs.mkdirSync(out, { recursive: true })
const lines = [`系统 ${await sh('getprop ro.build.version.release')}，${await sh('dumpsys webviewupdate | grep "Current WebView package"')}`]
console.log(lines[0])
let bad = 0
let n = 0
const shot = (name) => screenshot(path.join(out, `${String(++n).padStart(2, '0')}-${name}.png`)).catch(() => undefined)
const nodes = async () => {
  await sh('rm -f /sdcard/ui.xml; uiautomator dump /sdcard/ui.xml')
  return [...(await sh('cat /sdcard/ui.xml')).matchAll(/<node [^>]*>/g)].map(([node]) => {
    const get = (name) => node.match(new RegExp(` ${name}="([^"]*)"`))?.[1] ?? ''
    const box = get('bounds').match(/\d+/g)?.map(Number) ?? [0, 0, 0, 0]
    return { password: get('password') === 'true', label: `${get('text')}|${get('content-desc')}|${get('hint')}`, kind: get('class'), at: [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2], size: (box[2] - box[0]) * (box[3] - box[1]) }
  })
}
/** `label` 是文字，或判断节点的函数。 */
const find = async (label, tries = 6) => {
  const test = typeof label === 'string' ? (x) => x.label.includes(label) : label
  for (let i = 0; i < tries; i++) {
    const hit = (await nodes()).find((x) => x.size > 0 && test(x))
    if (hit) return hit
    if (i < tries - 1) await sleep(1500)
  }
  return null
}
const tap = async (label) => {
  const hit = await find(label)
  if (!hit) throw new Error(`没有找到 ${label}，现有 ${(await nodes()).map((x) => x.label).filter((x) => x !== '||').join('、').slice(0, 600)}`)
  await sh(`input tap ${hit.at.map(Math.round).join(' ')}`)
  await sleep(1000)
}
const back = async () => { await sh('input keyevent 4'); await sleep(1200) }
const eq = (actual, expected, what) => { if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what}：应为 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`) }
/** 无障碍节点比画面更新得晚，反复读到符合为止。 */
const settle = async (read, expected, what) => {
  let now
  for (let i = 0; i < 8; i++) {
    now = await read()
    if (JSON.stringify(now) === JSON.stringify(expected)) return
    await sleep(1000)
  }
  eq(now, expected, what)
}
const step = async (name, run) => {
  let line
  try { if (!(await foreground())) await launch(); const note = await run(); line = `通过  ${name}${note ? `：${note}` : ''}` } catch (e) { bad++; line = `失败  ${name}：${e.message}`; await shot('失败') }
  lines.push(line)
  console.log(line)
  fs.writeFileSync(path.join(out, 'results.txt'), lines.join('\n') + '\n')
}
// 「设置」按钮只在侧栏里有
const drawer = async () => Boolean(await find((x) => x.label.split('|').includes('设置'), 1))
const text = (x) => /EditText/.test(x.kind)
const starts = (word) => (x) => x.label.split('|').some((part) => part.startsWith(word))
const exact = (word) => (x) => x.label.split('|').includes(word)

await sh('settings put secure show_ime_with_hard_keyboard 1')
// 第一次开机后，Google Play 服务会自己重启一次，系统会连带结束正在用它的应用。等它重启完再开始
for (let i = 0; i < 40; i++) {
  if (/gms\.persistent \(pid \d+\) has died/.test((await adb(['logcat', '-d', '-s', 'ActivityManager'], 60_000)).toString())) break
  await sleep(4000)
}
await sleep(15_000)
await adb(['logcat', '-c'])
await launch()
await step('启动', async () => { eq(Boolean(await find('打开话题列表', 12)), true, '侧栏按钮'); await shot('启动') })
await step('返回先关侧栏，再退到后台，打开还是同一个进程', async () => {
  const before = await pid()
  await tap('打开话题列表')
  await settle(drawer, true, '侧栏')
  await back()
  await settle(async () => [await drawer(), await foreground()], [false, true], '侧栏和是否在应用里')
  await back()
  eq(await foreground(), false, '在应用里')
  await launch()
  eq([await foreground(), await pid()], [true, before], '在应用里和进程')
})
await step('系统重建 Activity 后，返回仍先关侧栏', async () => {
  const before = await pid()
  await sh('settings put system font_scale 1.3')
  await sleep(6000)
  await tap('打开话题列表')
  await settle(drawer, true, '侧栏')
  await shot('大字号')
  await back()
  await settle(async () => [await drawer(), await foreground(), await pid()], [false, true, before], '侧栏、是否在应用里和进程')
})
await sh('settings put system font_scale 1.0')
await sleep(6000)
await step('软键盘', async () => {
  await tap(text)
  await sleep(2000)
  eq(/mInputShown=true|mImeWindowVis=[1-9]/.test(await sh('dumpsys input_method')), true, '键盘弹出')
  await shot('键盘')
  await back()
})
await step('填写 API Key，重启后仍显示已保存', async () => {
  const saved = async (when) => { if (!(await find('已保存在本机。'))) throw new Error(`${when}没有显示已保存，现有 ${(await nodes()).map((x) => x.label).filter((x) => x !== '||').join('、').slice(0, 600)}`) }
  const open = async () => { await tap('打开话题列表'); await tap(exact('设置')); await tap(starts('模型服务')) }
  await open()
  await tap((x) => x.password)
  await sleep(1500)
  await sh('input text sk-check-release')
  await sleep(500)
  // 第一次返回只收起键盘
  await back()
  await shot('填写')
  await tap(exact('保存 Key'))
  await saved('保存后')
  await shot('保存后')
  await sh(`am force-stop ${PKG}`)
  await sleep(1000)
  await launch()
  await sleep(3000)
  await open()
  await saved('重启后')
  await shot('重启后')
})
await step('没有崩溃', async () => {
  const log = (await adb(['logcat', '-d'], 60_000)).toString()
  fs.writeFileSync(path.join(out, 'logcat.txt'), log)
  const hits = log.split('\n').filter((l) => /FATAL EXCEPTION|Fatal signal/.test(l))
  const ours = log.split('\n').filter((l) => /Process: com\.posvdm\.sprig|>>> com\.posvdm\.sprig|\(om\.posvdm\.sprig\)/.test(l))
  eq(ours.length, 0, `应用的崩溃记录（全部 ${hits.length} 条）`)
})
process.exit(bad ? 1 : 0)
