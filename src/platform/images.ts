// 在网页里存取和发送图片：浏览器开发版存进 Cache Storage，演示和单元测试存在内存。原生版见 tauri.ts。
import type { ImageStore, Platform } from '../contracts'
import { encodeBase64Bytes } from '../base64'
import { imageType } from '../images'

/** 按 id 存取图片文件。 */
interface ImageFiles {
  keys(): Promise<string[]>
  get(id: string): Promise<Blob | undefined>
  set(id: string, file: Blob): Promise<unknown>
  delete(id: string): Promise<unknown>
}

export function memoryFiles(): ImageFiles {
  const files = new Map<string, Blob>()
  return {
    keys: async () => [...files.keys()],
    get: async (id) => files.get(id),
    set: async (id, file) => files.set(id, file),
    delete: async (id) => files.delete(id),
  }
}

export function cacheFiles(): ImageFiles {
  const open = () => caches.open('sprig-images')
  return {
    keys: async () => (await (await open()).keys()).map(({ url }) => url.slice(url.lastIndexOf('/') + 1)),
    get: async (id) => (await (await open()).match(`/${id}`))?.blob(),
    set: async (id, file) => (await open()).put(`/${id}`, new Response(file)),
    delete: async (id) => (await open()).delete(`/${id}`),
  }
}

export function webImages(files: ImageFiles, fetch: Platform['fetch']): ImageStore {
  const urls = new Map<string, string>()
  const read = async (id: string) => {
    const file = await files.get(id)
    if (!file) throw new Error('图片不在本机')
    return file
  }
  return {
    list: files.keys,
    async put(id, bytes) {
      await files.set(id, new Blob([bytes], { type: imageType(id) }))
    },
    async remove(id) {
      await files.delete(id)
      URL.revokeObjectURL(urls.get(id) ?? '')
      urls.delete(id)
    },
    async url(id) {
      const file = urls.has(id) ? undefined : await files.get(id)
      // 读取期间，另一次调用可能已经建好地址。
      if (file && !urls.has(id)) urls.set(id, URL.createObjectURL(file))
      return urls.get(id) ?? null
    },
    async send(url, { body, ...init }) {
      const parts = await Promise.all(
        body.map(async (part) => {
          if (typeof part === 'string') return part
          const file = await read(part.image)
          return part.base64 ? encodeBase64Bytes(new Uint8Array(await file.arrayBuffer())) : file
        }),
      )
      return fetch(url, { ...init, body: parts.every((part) => typeof part === 'string') ? parts.join('') : new Blob(parts) })
    },
  }
}

/** 不能发送图片的内存实现，供不涉及图片的测试和演示使用。 */
export const memoryImages = (): ImageStore => webImages(memoryFiles(), () => Promise.reject(new TypeError('没有网络')))
