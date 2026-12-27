import { createHash } from 'node:crypto'
import { crc32 } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { MAX_IMAGE_BYTES, imageType, isImageId, matchesImageId, readImage } from './images'

const latin = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0))
const join = (...parts: (string | Uint8Array | number[])[]) => {
  const all = parts.map((p) => (typeof p === 'string' ? latin(p) : Uint8Array.from(p)))
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of all) {
    out.set(p, at)
    at += p.length
  }
  return out
}
const u32 = (n: number, little = false) => {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, n, little)
  return out
}

/** 一段 EXIF：方向、拍摄时间和 GPS。GPS 有两项直接写在表里，两项坐标存在表外。 */
function exif(little: boolean) {
  const bytes = new Uint8Array(172)
  const view = new DataView(bytes.buffer)
  const entry = (at: number, tag: number, type: number, count: number, value: number, short = false) => {
    view.setUint16(at, tag, little)
    view.setUint16(at + 2, type, little)
    view.setUint32(at + 4, count, little)
    if (short) view.setUint16(at + 8, value, little)
    else view.setUint32(at + 8, value, little)
  }
  bytes.set(latin(little ? 'II' : 'MM'))
  view.setUint16(2, 42, little)
  view.setUint32(4, 8, little)
  view.setUint16(8, 3, little)
  entry(10, 0x0112, 3, 1, 6, true)
  entry(22, 0x0132, 2, 20, 50)
  entry(34, 0x8825, 4, 1, 70)
  bytes.set(latin('2026:12:27 08:00:00\0'), 50)
  view.setUint16(70, 4, little)
  entry(72, 1, 2, 2, 0)
  bytes.set(latin('N'), 80)
  entry(84, 2, 5, 3, 124)
  entry(96, 3, 2, 2, 0)
  bytes.set(latin('E'), 104)
  entry(108, 4, 5, 3, 148)
  ;[31, 1, 12, 1, 345, 10, 121, 1, 28, 1, 67, 10].forEach((n, i) => view.setUint32(124 + i * 4, n, little))
  return bytes
}
/** 同一段 EXIF 去掉 GPS 之后的样子。 */
function exifWithoutGps(little: boolean) {
  const bytes = exif(little).fill(0, 70, 120).fill(0, 124)
  const view = new DataView(bytes.buffer)
  view.setUint16(70, 1, little)
  view.setUint16(74, 1, little)
  view.setUint32(76, 4, little)
  bytes.set([2, 3], 80)
  return bytes
}

const xmp = `<x:xmpmeta><rdf:Description xmp:Rating="5" exif:GPSLatitude="31,12.575N" exif:GPSLongitude='121,28.112E' drone-dji:GpsLatitude="31.2">
<exif:GPSAltitude>120/1</exif:GPSAltitude><exif:GPSVersionID/><dc:title>GPS 笔记</dc:title></rdf:Description></x:xmpmeta>`
const blank = (text: string) => ' '.repeat(text.length)
const xmpWithoutGps = xmp
  .replace(` exif:GPSLatitude="31,12.575N"`, blank)
  .replace(` exif:GPSLongitude='121,28.112E'`, blank)
  .replace(` drone-dji:GpsLatitude="31.2"`, blank)
  .replace('<exif:GPSAltitude>120/1</exif:GPSAltitude>', blank)
  .replace('<exif:GPSVersionID/>', blank)
const utf8 = (text: string) => new TextEncoder().encode(text)

const app1 = (...parts: Parameters<typeof join>) => {
  const body = join(...parts)
  return join([0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 255], body)
}
/** 画面数据中的 `FF` 后面总是 `00`，里面看起来像 EXIF 的内容不能动。 */
const scan = join([0xff, 0xda, 0, 2, 1, 2, 0xff, 0], 'Exif\0\0', exif(true), [0xff, 0xd9])
const jpg = (tiff: Uint8Array, packet: string) => join([0xff, 0xd8], app1('Exif\0\0', tiff), app1('http://ns.adobe.com/xap/1.0/\0', utf8(packet)), scan)

const chunk = (type: string, data: Uint8Array) => {
  const body = join(type, data)
  return join(u32(data.length), body, u32(crc32(body)))
}
const png = (tiff: Uint8Array, packet: string) =>
  join('\x89PNG\r\n\x1a\n', chunk('IHDR', new Uint8Array(13)), chunk('eXIf', tiff), chunk('iTXt', join('XML:com.adobe.xmp\0\0\0\0\0', utf8(packet))), chunk('IDAT', exif(true)), chunk('IEND', new Uint8Array(0)))

const riff = (type: string, data: Uint8Array) => join(type, u32(data.length, true), data, new Uint8Array(data.length % 2))
const webp = (tiff: Uint8Array, packet: string) => {
  const body = join('WEBP', riff('VP8 ', new Uint8Array(3)), riff('EXIF', tiff), riff('XMP ', utf8(packet)))
  return join('RIFF', u32(body.length, true), body)
}

const read = (bytes: Uint8Array, name?: string) => readImage(name === undefined ? new Blob([bytes as Uint8Array<ArrayBuffer>]) : new File([bytes as Uint8Array<ArrayBuffer>], name))

describe('去除拍摄地点', () => {
  it.each([
    ['JPEG', jpg, 'jpg'],
    ['PNG', png, 'png'],
    ['WebP', webp, 'webp'],
  ])('%s 只清空 GPS，其他内容和长度不变', async (_name, build, extension) => {
    for (const little of [true, false]) {
      const { id, bytes } = await read(build(exif(little), xmp))
      expect(Buffer.from(bytes).equals(build(exifWithoutGps(little), xmpWithoutGps))).toBe(true)
      expect(id).toBe(`${createHash('sha256').update(bytes).digest('hex')}.${extension}`)
    }
  })
  it('一个 JPEG 文件里接着放的每张图都处理', async () => {
    const one = jpg(exif(true), xmp)
    const clean = jpg(exifWithoutGps(true), xmpWithoutGps)
    expect(Buffer.from((await read(join(one, one))).bytes).equals(join(clean, clean))).toBe(true)
  })
  it('动态照片里的视频也清空坐标，名称碰巧相同的其他数据不动', async () => {
    const box = (type: string, body: string | Uint8Array) => join(u32(body.length + 8), type, body)
    const film = (...parts: Uint8Array[]) => join(jpg(exifWithoutGps(true), '<x/>'), box('ftyp', 'mp42'), box('moov', join(...parts)), '\xa9xyz', u32(7), 'loci')
    const place = '\0\x12\x15\xc7+31.2304+121.4737/'
    const loci = join('\0\0\0\0\x15\xc7\0\0', u32(121 << 16), u32(31 << 16), u32(0), 'earth\0\0')
    const title = box('\xa9nam', '+31.2304')
    const { bytes } = await read(film(box('\xa9xyz', place), title, box('loci', loci)))
    const free = (size: number) => box('free', new Uint8Array(size))
    expect(Buffer.from(bytes).equals(film(free(place.length), title, free(loci.length)))).toBe(true)
  })
  it('没有 GPS 的图片一个字节也不变', async () => {
    const plain = [join([0xff, 0xd8], scan), jpg(exifWithoutGps(true).fill(0, 34, 46), '<x/>'), join('GIF89a', exif(true))]
    for (const bytes of plain) expect(Buffer.from((await read(bytes)).bytes).equals(bytes)).toBe(true)
  })
  it('残缺的文件原样保留读不出的部分', async () => {
    for (const build of [jpg, png, webp]) {
      const whole = build(exif(false), xmp)
      for (let size = 12; size < whole.length; size += 7) expect((await read(whole.slice(0, size))).bytes.length).toBe(size)
    }
    // EXIF 在 GPS 之后中断时，GPS 仍然清空，其后的 XMP 也照常处理。
    const cut = (tiff: Uint8Array) => tiff.slice(0, 48)
    const broken = exif(true)
    new DataView(broken.buffer).setUint32(42, 9999, true)
    for (const tiff of [cut(exif(true)), broken]) {
      const { bytes } = await read(jpg(tiff, xmp))
      expect(Buffer.from(bytes).includes('121,28')).toBe(false)
    }
  })
})

describe('读取图片', () => {
  it('按内容判断格式，同样的内容得到同样的 id', async () => {
    const bytes = jpg(exif(true), xmp)
    const a = await read(bytes, 'photo.png')
    const b = await read(bytes, 'copy.jpg')
    expect(a.id).toBe(b.id)
    expect(isImageId(a.id)).toBe(true)
    expect(imageType(a.id)).toBe('image/jpeg')
    expect(await matchesImageId(a.id, a.bytes)).toBe(true)
    expect(await matchesImageId(a.id, a.bytes.slice(1))).toBe(false)
  })
  it('不能添加的图片说明原因', async () => {
    await expect(read(join([0, 0, 0, 28], 'ftypheic\0\0\0\0'), 'IMG_1.HEIC')).rejects.toThrow('「IMG_1.HEIC」的格式不支持，请使用 JPEG、PNG、WebP 或 GIF')
    await expect(read(new Uint8Array(0))).rejects.toThrow('这张图片的格式不支持')
    await expect(read(new Uint8Array(MAX_IMAGE_BYTES + 1), 'big.png')).rejects.toThrow('「big.png」超过 20 MB，没有添加')
    const gone = Object.assign(new Blob(['x']), { arrayBuffer: () => Promise.reject(new Error('/private/path')) })
    await expect(readImage(gone)).rejects.toThrow('这张图片读取失败，请重新选择')
  })
  it('id 只接受 SHA-256 加支持的扩展名', () => {
    const hash = 'a'.repeat(64)
    expect(isImageId(`${hash}.jpg`)).toBe(true)
    for (const id of [hash, `${hash}.heic`, `${hash}.jpg\n`, `../${hash}.jpg`, `${hash.toUpperCase()}.jpg`, 1, null]) expect(isImageId(id)).toBe(false)
  })
})
