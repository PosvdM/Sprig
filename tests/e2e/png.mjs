// 生成测试用的 PNG。
import { randomBytes } from 'node:crypto'
import zlib from 'node:zlib'

/** `rgb` 是逐行排列的像素，每个像素三个字节。 */
function encode(width, height, rgb) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(zlib.crc32(body), body.length + 4)
    return out
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head.set([8, 2], 8)
  // 每行前面有一个字节的滤波方式，0 是不滤波。
  const rows = Array.from({ length: height }, (_, y) => [Buffer.alloc(1), rgb.subarray(y * width * 3, (y + 1) * width * 3)]).flat()
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))])
}

/** 从上到下由一种颜色渐变到另一种颜色。 */
export function png(width, height, from, to = from) {
  const rgb = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < 3; c++) rgb[(y * width + x) * 3 + c] = from[c] + ((to[c] - from[c]) * y) / height
    }
  }
  return encode(width, height, rgb)
}

/** 随机噪点，几乎不能压缩，文件大小约为像素数的三倍。 */
export const noise = (width, height) => encode(width, height, randomBytes(width * height * 3))
