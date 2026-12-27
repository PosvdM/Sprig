// 图片的格式、大小限制和 id。图片按原样保存和发送，不缩小，也不重新编码，只去掉照片里的 GPS 信息。
import { clearLocation } from './imageLocation'

/** 能添加的格式，与 OpenAI 兼容接口支持的相同。 */
const TYPES = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }
export type ImageExtension = keyof typeof TYPES

/** 文件选择框的 `accept`。列出具体格式后，iOS 和 macOS 会把 HEIC 照片转成 JPEG 再交给网页。 */
export const IMAGE_ACCEPT = Object.values(TYPES).join(',')
/** 一条消息最多带几张图片。 */
export const MAX_IMAGES = 10
/** 单张图片的上限。发送前要转成 Base64，图片太大时手机可能因内存不足结束应用。 */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024

const ID = /^[0-9a-f]{64}\.(?:jpg|png|webp|gif)$/

/** 图片 id 是内容的 SHA-256 加扩展名，也是本机和 WebDAV 上的文件名。 */
export const isImageId = (value: unknown): value is string => typeof value === 'string' && ID.test(value)

/** 图片的 MIME 类型。 */
export const imageType = (id: string): string => TYPES[id.slice(id.lastIndexOf('.') + 1) as ImageExtension]

/** 从开头几个字节判断格式。文件名和浏览器给出的类型可能与内容不符。 */
function extensionOf(bytes: Uint8Array): ImageExtension | undefined {
  const head = String.fromCharCode(...bytes.subarray(0, 12))
  if (head.startsWith('\xff\xd8\xff')) return 'jpg'
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'png'
  if (head.startsWith('RIFF') && head.endsWith('WEBP')) return 'webp'
  if (/^GIF8[79]a/.test(head)) return 'gif'
  return undefined
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** 内容是否与 id 相符，用于检查从 WebDAV 下载的图片。 */
export const matchesImageId = async (id: string, bytes: Uint8Array<ArrayBuffer>): Promise<boolean> => id.startsWith(`${await sha256(bytes)}.`)

/** 读取用户添加的图片。不能添加时抛出的错误可以直接显示。 */
export async function readImage(file: Blob): Promise<{ id: string; bytes: Uint8Array<ArrayBuffer> }> {
  const name = 'name' in file && file.name ? `「${file.name}」` : '这张图片'
  if (file.size > MAX_IMAGE_BYTES) throw new Error(`${name}超过 ${MAX_IMAGE_BYTES / 1024 / 1024} MB，没有添加`)
  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = new Uint8Array(await file.arrayBuffer())
  } catch {
    throw new Error(`${name}读取失败，请重新选择`)
  }
  const extension = extensionOf(bytes)
  if (!extension) throw new Error(`${name}的格式不支持，请使用 JPEG、PNG、WebP 或 GIF`)
  clearLocation(bytes, extension)
  return { id: `${await sha256(bytes)}.${extension}`, bytes }
}
