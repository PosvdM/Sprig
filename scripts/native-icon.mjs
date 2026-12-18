// 由设计稿导出的原图生成 iOS 和 Android 图标，并把它们装进 `tauri android init`、`tauri ios init`
// 生成的工程。说明见 src-tauri/README.md 的“图标”一节。
//
//   node scripts/native-icon.mjs                    重新生成 src-tauri/icons/ios/ 和 src-tauri/icons/android/
//   node scripts/native-icon.mjs --check            检查这两个目录与生成结果一致（XML 不计行尾）
//   node scripts/native-icon.mjs --install android  复制到 src-tauri/gen/android/app/src/main/res/
//   node scripts/native-icon.mjs --install ios      复制到 src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset/
//
// 原图（source.png、32x32.png、64x64.png、128x128.png、128x128@2x.png、icon.png、icon.ico、icon.icns
// 和 sizes/）只读不写。只用 Node.js 内置模块。
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync, inflateSync } from 'node:zlib'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const ICONS = join(ROOT, 'src-tauri', 'icons')
const GEN_ANDROID = join(ROOT, 'src-tauri', 'gen', 'android', 'app', 'src', 'main')
const GEN_IOS = join(ROOT, 'src-tauri', 'gen', 'apple', 'Assets.xcassets', 'AppIcon.appiconset')

// 原图圆角矩形的底色，也是 iOS 满底图标和 Android 自适应图标的底色。
const BG = [0xff, 0xf6, 0xe6]
const BG_HEX = '#FFF6E6'

// 原图按像素尺寸索引。有同尺寸的原图时直接使用，其他尺寸从 source.png 缩小。
const MASTERS = {
  1024: 'source.png',
  512: 'icon.png',
  256: '128x128@2x.png',
  128: '128x128.png',
  96: 'sizes/96x96.png',
  64: '64x64.png',
  48: 'sizes/48x48.png',
  40: 'sizes/40x40.png',
  32: '32x32.png',
  20: 'sizes/20x20.png',
}

// 文件名与 tauri-cli 模板 AppIcon.appiconset/Contents.json 一致。
const IOS = [
  ['AppIcon-20x20@1x.png', 20], ['AppIcon-20x20@2x.png', 40], ['AppIcon-20x20@2x-1.png', 40], ['AppIcon-20x20@3x.png', 60],
  ['AppIcon-29x29@1x.png', 29], ['AppIcon-29x29@2x.png', 58], ['AppIcon-29x29@2x-1.png', 58], ['AppIcon-29x29@3x.png', 87],
  ['AppIcon-40x40@1x.png', 40], ['AppIcon-40x40@2x.png', 80], ['AppIcon-40x40@2x-1.png', 80], ['AppIcon-40x40@3x.png', 120],
  ['AppIcon-60x60@2x.png', 120], ['AppIcon-60x60@3x.png', 180],
  ['AppIcon-76x76@1x.png', 76], ['AppIcon-76x76@2x.png', 152],
  ['AppIcon-83.5x83.5@2x.png', 167],
  ['AppIcon-512@2x.png', 1024],
]

const DENSITIES = [['mdpi', 1], ['hdpi', 1.5], ['xhdpi', 2], ['xxhdpi', 3], ['xxxhdpi', 4]]

// Android 自适应图标的图层是 108dp，系统蒙版至少保留中间直径 66dp 的圆。原图（连同底色）缩到 66dp，
// 图案离中心最远 494/1024，缩放后半径约 31.8dp，在任何蒙版下都不被裁切。
const FG_SPAN = 66 / 108
const SAFE_RADIUS = 33 / 108
// 旧版圆形图标：48dp 中直径 44dp 的圆，内容与圆形蒙版下的自适应图标相同（可见区 72dp 缩到 44dp）。
const ROUND_DIAMETER = 44 / 48
const ROUND_SPAN = (66 / 72) * ROUND_DIAMETER

const ADAPTIVE_XML = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
  <background android:drawable="@color/ic_launcher_background"/>
  <foreground android:drawable="@mipmap/ic_launcher_foreground"/>
</adaptive-icon>
`
const BACKGROUND_XML = `<?xml version="1.0" encoding="utf-8"?>
<resources>
  <color name="ic_launcher_background">${BG_HEX}</color>
</resources>
`

// ---------- PNG ----------

function decodePng(buf, name) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error(`${name} 不是 PNG`)
  let off = 8, w = 0, h = 0
  const idat = []
  while (off < buf.length) {
    const len = buf.readUInt32BE(off), type = buf.toString('latin1', off + 4, off + 8)
    const data = buf.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4)
      if (data[8] !== 8 || data[9] !== 6 || data[12] !== 0) throw new Error(`${name} 须为 8 位 RGBA、非隔行的 PNG`)
    } else if (type === 'IDAT') idat.push(data)
    off += 12 + len
  }
  const raw = inflateSync(Buffer.concat(idat)), stride = w * 4, px = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)], row = y * stride
    for (let x = 0; x < stride; x++) {
      const r = raw[y * (stride + 1) + 1 + x]
      const a = x >= 4 ? px[row + x - 4] : 0, b = y ? px[row - stride + x] : 0, c = x >= 4 && y ? px[row - stride + x - 4] : 0
      let v
      if (filter === 0) v = r
      else if (filter === 1) v = r + a
      else if (filter === 2) v = r + b
      else if (filter === 3) v = r + ((a + b) >> 1)
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
        v = r + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)
      } else throw new Error(`${name} 含未知的行过滤类型 ${filter}`)
      px[row + x] = v & 255
    }
  }
  return { w, h, px }
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc32(buf) {
  let c = 0xffffffff
  for (const v of buf) c = CRC_TABLE[(c ^ v) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4), crc = Buffer.alloc(4), body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  len.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

// 不透明的图存为 RGB（iOS 图标不能带 Alpha 通道），否则存为 RGBA。不写任何元数据块，输出可复现。
function encodePng({ w, h, px }) {
  let opaque = true
  for (let i = 3; i < px.length; i += 4) if (px[i] !== 255) { opaque = false; break }
  const ch = opaque ? 3 : 4, stride = w * ch, raw = Buffer.alloc(h * (stride + 1))
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let k = 0; k < ch; k++) {
    raw[y * (stride + 1) + 1 + x * ch + k] = px[(y * w + x) * 4 + k]
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = opaque ? 2 : 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ])
}

// ---------- 像素运算（预乘 Alpha，0–255 浮点） ----------

function premultiply({ w, h, px }) {
  const p = new Float64Array(w * h * 4)
  for (let i = 0; i < px.length; i += 4) {
    const a = px[i + 3] / 255
    p[i] = px[i] * a; p[i + 1] = px[i + 1] * a; p[i + 2] = px[i + 2] * a; p[i + 3] = px[i + 3]
  }
  return { w, h, p }
}

function unpremultiply({ w, h, p }) {
  const px = new Uint8Array(w * h * 4)
  for (let i = 0; i < p.length; i += 4) {
    const a = Math.min(255, Math.max(0, Math.round(p[i + 3])))
    px[i + 3] = a
    if (a === 0) continue
    for (let k = 0; k < 3; k++) px[i + k] = Math.min(255, Math.max(0, Math.round((p[i + k] * 255) / p[i + 3])))
  }
  return { w, h, px }
}

// 盒式滤波缩小：源图整体映射到目标的 [offset, offset + span)，源图以外按 outside（预乘）填充。
function axisWeights(srcN, dstN, offset, span) {
  const scale = srcN / span
  if (scale < 1) throw new Error('只支持缩小')
  return Array.from({ length: dstN }, (_, d) => {
    const s0 = (d - offset) * scale, s1 = (d + 1 - offset) * scale, taps = []
    let outside = 0
    for (let i = Math.floor(s0); i < Math.ceil(s1); i++) {
      const wgt = (Math.min(s1, i + 1) - Math.max(s0, i)) / scale
      if (wgt <= 0) continue
      if (i < 0 || i >= srcN) outside += wgt
      else taps.push([i, wgt])
    }
    return { taps, outside }
  })
}

function resample(src, size, offset, span, outside) {
  const xs = axisWeights(src.w, size, offset, span), ys = axisWeights(src.h, size, offset, span)
  const tmp = new Float64Array(src.h * size * 4)
  for (let y = 0; y < src.h; y++) xs.forEach(({ taps, outside: o }, x) => {
    for (let k = 0; k < 4; k++) {
      let v = outside[k] * o
      for (const [i, wgt] of taps) v += src.p[(y * src.w + i) * 4 + k] * wgt
      tmp[(y * size + x) * 4 + k] = v
    }
  })
  const p = new Float64Array(size * size * 4)
  ys.forEach(({ taps, outside: o }, y) => {
    for (let x = 0; x < size; x++) for (let k = 0; k < 4; k++) {
      let v = outside[k] * o
      for (const [j, wgt] of taps) v += tmp[(j * size + x) * 4 + k] * wgt
      p[(y * size + x) * 4 + k] = v
    }
  })
  return { w: size, h: size, p }
}

function overBackground(img) {
  const p = Float64Array.from(img.p)
  for (let i = 0; i < p.length; i += 4) {
    const t = 1 - p[i + 3] / 255
    p[i] += BG[0] * t; p[i + 1] += BG[1] * t; p[i + 2] += BG[2] * t; p[i + 3] = 255
  }
  return { ...img, p }
}

function circleMask(img, diameter) {
  const p = Float64Array.from(img.p), c = img.w / 2, r = diameter / 2
  for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) {
    const cover = Math.min(1, Math.max(0, r - Math.hypot(x + 0.5 - c, y + 0.5 - c) + 0.5))
    for (let k = 0; k < 4; k++) p[(y * img.w + x) * 4 + k] *= cover
  }
  return { ...img, p }
}

// ---------- 生成 ----------

const TRANSPARENT = [0, 0, 0, 0]
const OPAQUE_BG = [...BG, 255]

function loadMasters() {
  const masters = new Map()
  for (const [size, file] of Object.entries(MASTERS)) {
    const path = join(ICONS, file)
    if (!existsSync(path)) throw new Error(`缺少原图 src-tauri/icons/${file}`)
    const img = decodePng(readFileSync(path), file)
    if (img.w !== Number(size) || img.h !== Number(size)) throw new Error(`src-tauri/icons/${file} 应为 ${size}×${size}`)
    masters.set(Number(size), premultiply(img))
  }
  return masters
}

// 原图同尺寸时直接用，否则从 1024 原图缩小。结果保留原图的透明圆角。
function scaled(masters, size) {
  return masters.get(size) ?? resample(masters.get(1024), size, 0, size, TRANSPARENT)
}

// 1024 原图（连同底色）缩到 span 放在 size 见方的正中，四周补底色，结果不透明。
function placed(masters, size, span) {
  return overBackground(resample(masters.get(1024), size, (size - span) / 2, span, OPAQUE_BG))
}

function maxArtRadius({ w, px }) {
  let max = 0
  for (let i = 0; i < px.length; i += 4) {
    if (Math.max(...BG.map((v, k) => Math.abs(px[i + k] - v))) <= 2) continue
    const x = (i / 4) % w, y = Math.floor(i / 4 / w)
    max = Math.max(max, Math.hypot(Math.abs(x + 0.5 - w / 2) + 0.5, Math.abs(y + 0.5 - w / 2) + 0.5))
  }
  return max
}

function generate() {
  const masters = loadMasters(), files = new Map(), png = (img) => encodePng(unpremultiply(img))
  for (const [name, size] of IOS) files.set(`ios/${name}`, png(overBackground(scaled(masters, size))))
  for (const [density, scale] of DENSITIES) {
    const dir = `android/mipmap-${density}`, legacy = 48 * scale, layer = 108 * scale
    files.set(`${dir}/ic_launcher.png`, png(scaled(masters, legacy)))
    files.set(`${dir}/ic_launcher_round.png`, png(circleMask(placed(masters, legacy, legacy * ROUND_SPAN), legacy * ROUND_DIAMETER)))
    const fg = unpremultiply(placed(masters, layer, layer * FG_SPAN))
    if (maxArtRadius(fg) > layer * SAFE_RADIUS) throw new Error(`${dir}/ic_launcher_foreground.png 的图案超出 66dp 安全区`)
    files.set(`${dir}/ic_launcher_foreground.png`, encodePng(fg))
  }
  files.set('android/mipmap-anydpi-v26/ic_launcher.xml', Buffer.from(ADAPTIVE_XML))
  files.set('android/mipmap-anydpi-v26/ic_launcher_round.xml', Buffer.from(ADAPTIVE_XML))
  files.set('android/values/ic_launcher_background.xml', Buffer.from(BACKGROUND_XML))
  return files
}

function listFiles(dir, prefix = '') {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listFiles(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`])
}

function write(files) {
  for (const [rel, data] of files) {
    mkdirSync(dirname(join(ICONS, rel)), { recursive: true })
    writeFileSync(join(ICONS, rel), data)
  }
  const extra = [...listFiles(join(ICONS, 'ios'), 'ios/'), ...listFiles(join(ICONS, 'android'), 'android/')].filter((f) => !files.has(f))
  if (extra.length) console.warn(`以下文件不由本脚本生成，请确认是否删除：\n  ${extra.join('\n  ')}`)
  console.log(`已生成 ${files.size} 个文件到 src-tauri/icons/ios/ 和 src-tauri/icons/android/`)
}

// core.autocrlf=true 检出的 XML 是 CRLF 行尾，比较 XML 时忽略行尾差异。
function sameContent(rel, actual, expected) {
  if (!rel.endsWith('.xml')) return actual.equals(expected)
  return actual.toString('utf8').replace(/\r\n/g, '\n') === expected.toString('utf8')
}

function check(files) {
  const problems = []
  for (const [rel, data] of files) {
    const path = join(ICONS, rel)
    if (!existsSync(path)) problems.push(`缺少 ${rel}`)
    else if (!sameContent(rel, readFileSync(path), data)) problems.push(`与生成结果不同：${rel}`)
  }
  for (const f of [...listFiles(join(ICONS, 'ios'), 'ios/'), ...listFiles(join(ICONS, 'android'), 'android/')]) {
    if (!files.has(f)) problems.push(`多余的文件：${f}`)
  }
  if (problems.length) {
    console.error(`${problems.join('\n')}\n运行 node scripts/native-icon.mjs 重新生成。`)
    process.exit(1)
  }
  console.log(`src-tauri/icons/ios/ 和 src-tauri/icons/android/ 的 ${files.size} 个文件与生成结果一致`)
}

// ---------- 安装到 tauri init 生成的工程 ----------

function fail(message) {
  console.error(message)
  process.exit(1)
}

function readCommitted(rel) {
  const path = join(ICONS, rel)
  if (!existsSync(path)) fail(`缺少 src-tauri/icons/${rel}，先运行 node scripts/native-icon.mjs`)
  return readFileSync(path)
}

function copyVerified(pairs) {
  for (const [dest, data] of pairs) {
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, data)
  }
  for (const [dest, data] of pairs) if (!readFileSync(dest).equals(data)) fail(`复制后内容不符：${dest}`)
}

function installAndroid() {
  const res = join(GEN_ANDROID, 'res'), manifest = join(GEN_ANDROID, 'AndroidManifest.xml')
  if (!existsSync(res) || !existsSync(manifest)) fail('没有找到 src-tauri/gen/android/app/src/main/res/ 或 AndroidManifest.xml，先运行 npx tauri android init')
  if (!readFileSync(manifest, 'utf8').includes('android:icon="@mipmap/ic_launcher"')) {
    fail('AndroidManifest.xml 没有使用 android:icon="@mipmap/ic_launcher"，图标不会生效')
  }
  // 自定义的 ic_launcher_background 颜色与工程中已有的同名颜色会让资源合并失败。
  for (const f of listFiles(res)) {
    if (!/^values[^/]*\/[^/]+\.xml$/.test(f) || f === 'values/ic_launcher_background.xml') continue
    if (/<color\s+name="ic_launcher_background"/.test(readFileSync(join(res, f), 'utf8'))) fail(`res/${f} 已定义颜色 ic_launcher_background`)
  }
  const rels = [
    ...DENSITIES.flatMap(([d]) => ['ic_launcher.png', 'ic_launcher_round.png', 'ic_launcher_foreground.png'].map((n) => `mipmap-${d}/${n}`)),
    'mipmap-anydpi-v26/ic_launcher.xml', 'mipmap-anydpi-v26/ic_launcher_round.xml', 'values/ic_launcher_background.xml',
  ]
  copyVerified(rels.map((rel) => [join(res, rel), readCommitted(`android/${rel}`)]))
  // 自适应图标 XML 引用的资源必须都已存在。
  for (const xml of ['ic_launcher.xml', 'ic_launcher_round.xml']) {
    for (const [, type, name] of readFileSync(join(res, 'mipmap-anydpi-v26', xml), 'utf8').matchAll(/@(mipmap|color)\/(\w+)/g)) {
      const found = type === 'mipmap'
        ? DENSITIES.every(([d]) => existsSync(join(res, `mipmap-${d}`, `${name}.png`)))
        : readFileSync(join(res, 'values', 'ic_launcher_background.xml'), 'utf8').includes(`name="${name}"`)
      if (!found) fail(`mipmap-anydpi-v26/${xml} 引用的 @${type}/${name} 不存在`)
    }
  }
  console.log(`已把 ${rels.length} 个图标文件复制到 src-tauri/gen/android/app/src/main/res/`)
}

function installIos() {
  const contentsPath = join(GEN_IOS, 'Contents.json')
  if (!existsSync(contentsPath)) fail('没有找到 src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset/Contents.json，先运行 npx tauri ios init')
  const images = JSON.parse(readFileSync(contentsPath, 'utf8')).images ?? []
  const expected = new Map(IOS)
  const listed = new Set(images.map((i) => i.filename))
  const missing = [...expected.keys()].filter((n) => !listed.has(n)), unknown = [...listed].filter((n) => !expected.has(n))
  if (missing.length || unknown.length) {
    fail(`Contents.json 的文件列表与 src-tauri/icons/ios/ 不一致。缺少：${missing.join(', ') || '无'}；多出：${unknown.join(', ') || '无'}`)
  }
  for (const { filename, size, scale } of images) {
    const px = parseFloat(size) * parseInt(scale, 10)
    if (px !== expected.get(filename)) fail(`Contents.json 要求 ${filename} 为 ${px} 像素，src-tauri/icons/ios/ 中为 ${expected.get(filename)} 像素`)
  }
  const pairs = IOS.map(([name, size]) => {
    const data = readCommitted(`ios/${name}`)
    if (data.readUInt32BE(16) !== size || data.readUInt32BE(20) !== size) fail(`src-tauri/icons/ios/${name} 应为 ${size}×${size}`)
    return [join(GEN_IOS, name), data]
  })
  copyVerified(pairs)
  console.log(`已把 ${pairs.length} 个图标复制到 src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset/`)
}

// ---------- 入口 ----------

const args = process.argv.slice(2)
if (args.length === 0) write(generate())
else if (args.length === 1 && args[0] === '--check') check(generate())
else if (args.length === 2 && args[0] === '--install' && args[1] === 'android') installAndroid()
else if (args.length === 2 && args[0] === '--install' && args[1] === 'ios') installIos()
else fail('用法：node scripts/native-icon.mjs [--check | --install android | --install ios]')
