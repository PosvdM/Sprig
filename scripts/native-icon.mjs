// 生成应用图标源图 src-tauri/icons/source.png（1024×1024），再由 `tauri icon` 生成各尺寸图标。
// 用法：node scripts/native-icon.mjs && npx tauri icon src-tauri/icons/source.png
import { writeFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'

const N = 1024
const px = Buffer.alloc(N * N * 4)
const bg = [46, 125, 82]
const leaf = [236, 248, 236]

// 圆角正方形底，内含两片叶子和一根茎。
function inRoundRect(x, y) {
  const r = 220, m = 32
  const cx = Math.min(Math.max(x, m + r), N - m - r)
  const cy = Math.min(Math.max(y, m + r), N - m - r)
  return x >= m && x < N - m && y >= m && y < N - m && (x - cx) ** 2 + (y - cy) ** 2 <= r * r
}
function inLeaf(x, y, ax, ay, bx, by, w) {
  const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy)
  const t = ((x - ax) * dx + (y - ay) * dy) / (len * len)
  if (t < 0 || t > 1) return false
  const d = Math.abs((x - ax) * dy - (y - ay) * dx) / len
  return d <= w * Math.sin(Math.PI * t)
}
function inStem(x, y) {
  return Math.abs(x - 512) <= 22 && y >= 430 && y <= 840
}
for (let y = 0; y < N; y++) {
  for (let x = 0; x < N; x++) {
    const i = (y * N + x) * 4
    if (!inRoundRect(x, y)) continue
    const on = inStem(x, y) || inLeaf(x, y, 512, 560, 270, 290, 120) || inLeaf(x, y, 512, 480, 760, 210, 130)
    const c = on ? leaf : bg
    px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2]; px[i + 3] = 255
  }
}

const raw = Buffer.alloc(N * (N * 4 + 1))
for (let y = 0; y < N; y++) px.copy(raw, y * (N * 4 + 1) + 1, y * N * 4, (y + 1) * N * 4)
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc = (b) => { let c = 0xffffffff; for (const v of b) c = crcTable[(c ^ v) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type), data])
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td))
  return Buffer.concat([len, td, c])
}
const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(N, 0); ihdr.writeUInt32BE(N, 4); ihdr[8] = 8; ihdr[9] = 6
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
])
writeFileSync(new URL('../src-tauri/icons/source.png', import.meta.url), png)
