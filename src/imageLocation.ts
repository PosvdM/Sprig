// 去掉照片里的拍摄地点。只把 EXIF 和 XMP 中的 GPS 信息就地清空，文件长度不变，画面数据和其他信息不动。
import type { ImageExtension } from './images'

const text = (bytes: Uint8Array, start: number, length: number) => String.fromCharCode(...bytes.subarray(start, start + length))
const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

/** 直接修改 `bytes`。不合规范、读不出 GPS 的部分保持原样。 */
export function clearLocation(bytes: Uint8Array, extension: ImageExtension): void {
  const clear = { jpg: clearJpeg, png: clearPng, webp: clearWebp, gif: undefined }[extension]
  if (clear) untilEnd(() => clear(bytes))
}

/** 执行 `read`，数据残缺、读到末尾之外时提前结束。 */
function untilEnd(read: () => void) {
  try {
    read()
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
  }
}

/**
 * 在整个文件里找 APP1 段：一个文件可能接着放几张图，每张都有自己的 APP1，HDR 照片就是这样。压缩后的画面数据中
 * 不会出现 `FF E1`。
 */
function clearJpeg(bytes: Uint8Array) {
  for (let at = bytes.indexOf(0xff); at >= 0; at = bytes.indexOf(0xff, at + 1)) {
    if (bytes[at + 1] !== 0xe1) continue
    const segment = bytes.subarray(at + 4, at + 2 + bytes[at + 2] * 256 + bytes[at + 3])
    if (text(segment, 0, 6) === 'Exif\0\0') clearExif(segment.subarray(6))
    else if (text(segment, 0, 20) === 'http://ns.adobe.com/') clearXmp(segment)
  }
  clearVideo(bytes)
}

/**
 * 安卓的动态照片在 JPEG 后面接着一段 MP4，视频的 `©xyz` 和 `loci` 也记着拍摄地点。把它们清空，标成空闲的 `free`。
 */
function clearVideo(bytes: Uint8Array) {
  const view = viewOf(bytes)
  for (const name of ['\xa9xyz', 'loci']) {
    const [first, second] = [name.charCodeAt(0), name.charCodeAt(1)]
    for (let at = bytes.indexOf(first, 4); at >= 0; at = bytes.indexOf(first, at + 1)) {
      if (bytes[at + 1] !== second || text(bytes, at, 4) !== name) continue
      // 名称前面是整段的长度。压缩数据里碰巧出现这个名称时，前面不会是合理的长度。
      const size = view.getUint32(at - 4)
      if (size <= 8 || size > 256) continue
      bytes.fill(0, at + 4, at - 4 + size)
      bytes.set([0x66, 0x72, 0x65, 0x65], at)
    }
  }
}

function clearPng(bytes: Uint8Array) {
  const view = viewOf(bytes)
  let end: number
  for (let at = 8; at < bytes.length; at = end + 4) {
    end = at + 8 + view.getUint32(at)
    const type = text(bytes, at + 4, 4)
    const data = bytes.subarray(at + 8, end)
    const cleared = type === 'eXIf' ? clearExif(data) : type === 'iTXt' && text(data, 0, 17) === 'XML:com.adobe.xmp' && clearXmp(data)
    if (cleared) view.setUint32(end, crc32(bytes.subarray(at + 4, end)))
  }
}

function clearWebp(bytes: Uint8Array) {
  const view = viewOf(bytes)
  let size: number
  for (let at = 12; at < bytes.length; at += 8 + size + (size % 2)) {
    size = view.getUint32(at + 4, true)
    const type = text(bytes, at, 4)
    const data = bytes.subarray(at + 8, at + 8 + size)
    if (type === 'EXIF') clearExif(text(data, 0, 6) === 'Exif\0\0' ? data.subarray(6) : data)
    else if (type === 'XMP ') clearXmp(data)
  }
}

/** 各种数据类型每个值的字节数，下标是 TIFF 的类型编号。 */
const VALUE_BYTES = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8]

/** `bytes` 是一段 EXIF 数据，按 TIFF 格式存放。返回其中有没有 GPS 信息。 */
function clearExif(bytes: Uint8Array): boolean {
  const view = viewOf(bytes)
  const order = text(bytes, 0, 2)
  if (order !== 'II' && order !== 'MM') return false
  const little = order === 'II'
  let found = false
  untilEnd(() => {
    // 第一个 IFD 描述照片，第二个描述缩略图。
    for (let ifd = view.getUint32(4, little), i = 0; ifd && i < 2; i++) {
      const next = ifd + 2 + view.getUint16(ifd, little) * 12
      for (let entry = ifd + 2; entry < next; entry += 12) {
        if (view.getUint16(entry, little) !== 0x8825) continue
        found = true
        clearGps(bytes, view, view.getUint32(entry + 8, little), little)
      }
      ifd = view.getUint32(next, little)
    }
  })
  return found
}

/** 清空 GPS 的 IFD。空的 IFD 不合规范，所以留下一项 GPS 版本号。 */
function clearGps(bytes: Uint8Array, view: DataView, ifd: number, little: boolean) {
  const count = view.getUint16(ifd, little)
  if (!count) return
  const end = ifd + 2 + count * 12
  for (let entry = ifd + 2; entry < end; entry += 12) {
    // 放不进 4 个字节的值存在别处，这里只有它的位置。
    const size = (VALUE_BYTES[view.getUint16(entry + 2, little)] ?? 0) * view.getUint32(entry + 4, little)
    const value = view.getUint32(entry + 8, little)
    if (size > 4) bytes.fill(0, value, value + size)
  }
  bytes.fill(0, ifd, end)
  view.setUint16(ifd, 1, little)
  view.setUint16(ifd + 4, 1, little)
  view.setUint32(ifd + 6, 4, little)
  bytes.set([2, 3], ifd + 10)
}

/** XMP 中名称以 GPS 开头的属性和元素。无人机照片用自己的命名空间，大小写也不同。 */
const GPS_XMP = /\s(?:[\w-]+:)?gps\w*\s*=\s*(?:"[^"]*"|'[^']*')|<((?:[\w-]+:)?gps\w*)(?:\s[^>]*)?(?:\/>|>[\s\S]*?<\/\1\s*>)/gi

/** 用空格盖住 GPS 信息。返回其中有没有 GPS 信息。 */
function clearXmp(bytes: Uint8Array): boolean {
  let found = false
  // 按单字节编码解码，字符的位置就是字节的位置。
  for (const match of new TextDecoder('latin1').decode(bytes).matchAll(GPS_XMP)) {
    bytes.fill(0x20, match.index, match.index + match[0].length)
    found = true
  }
  return found
}

/** PNG 数据块的校验值。 */
function crc32(bytes: Uint8Array): number {
  let crc = -1
  for (const byte of bytes) {
    crc ^= byte
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return ~crc >>> 0
}
