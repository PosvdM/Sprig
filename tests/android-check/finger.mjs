// 对照：画面卡顿时，input swipe 和真实的触摸事件各能不能拉出侧栏。用法：node tests/android-check/finger.mjs <输出目录>
import fs from 'node:fs'
import path from 'node:path'
import { adb, attach, calm, launch, openFinger, PKG, sh, sleep, start } from './device.mjs'

const out = process.argv[2] ?? 'out'
fs.mkdirSync(out, { recursive: true })
const lines = [`系统 ${await sh('getprop ro.build.version.release')}，${await sh('dumpsys webviewupdate | grep "Current WebView package"')}`]
const say = (line) => { lines.push(line); console.log(line); fs.writeFileSync(path.join(out, 'results.txt'), lines.join('\n') + '\n') }
console.log(lines[0])
await launch()
let page = await attach()
const scale = await page.evaluate(() => devicePixelRatio)
const finger = await openFinger()
const count = {}
const ways = {
  命令: async (x1, x2, y, ms) => sh(`input swipe ${x1} ${y} ${x2} ${y} ${ms}`),
  手指: async (x1, x2, y, ms) => finger.swipe(x1, y, x2, y, ms),
}
for (let round = 0; round < 6; round++) for (const wait of [300, 800, 1500]) for (const [name, go] of Object.entries(ways)) {
  await sh(`am force-stop ${PKG}`)
  await sleep(800)
  await start()
  page = await attach()
  await sleep(wait)
  await page.evaluate(() => { window.touches.length = 0 })
  await go(Math.round(150 * scale), Math.round(350 * scale), 1100, 250)
  // 页面卡住时触摸会晚一两秒才处理，等到松手之后再看
  for (let i = 0; i < 20 && !(await page.evaluate(() => window.touches.some((t) => t[0] === '>end' || t[0] === '>cancel'))); i++) await sleep(250)
  await calm(page)
  await sleep(500)
  const opened = await page.evaluate(() => Boolean(document.querySelector('.ch-side.is-open')))
  const touches = await page.evaluate(() => window.touches.filter((t) => t[0][0] === '>'))
  const moves = touches.filter((t) => t[0] === '>move')
  const last = moves.at(-1)
  const end = touches.find((t) => t[0] === '>end' || t[0] === '>cancel')
  const total = (count[name] ??= { 次数: 0, 拉出: 0, 松手位置不对: 0 })
  total.次数++
  if (opened) total.拉出++
  if (end && end[1] < 345) total.松手位置不对++
  say(`${name} ${wait}ms：${opened ? '拉出' : '没有拉出'}，移动 ${moves.length} 次，最后 ${last ? `${last[1]}@${last[5]}（处理于 ${last[7]}）` : '无'}，${end ? `${end[0].slice(1)} ${end[1]}@${end[5]}（处理于 ${end[7]}）` : '没有松手'}，起手 ${touches[0]?.[5]}`)
}
say(JSON.stringify(count))
finger.close()
page.close()
await adb(['logcat', '-d'], 60_000).then((log) => fs.writeFileSync(path.join(out, 'logcat.txt'), log)).catch(() => undefined)
process.exit(0)
