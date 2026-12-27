// 浏览器开发用平台：普通数据存 localStorage，图片存 Cache Storage，秘密只保存在内存，刷新页面后需要重新填写。
// 浏览器直接请求第三方 API 时受 CORS 限制，只适合调试界面或访问允许跨域的服务。
import type { Platform } from '../contracts'
import { cacheFiles, webImages } from './images'
import { guardedFetch } from './net'

const PREFIX = 'sprig:'

export function createBrowserPlatform(storage: Storage | null = globalThis.localStorage ?? null): Platform {
  const memory = new Map<string, string>()
  const secrets = new Map<string, string>()
  const fetch = guardedFetch((input, init) => globalThis.fetch(input, init))
  return {
    fetch,
    images: webImages(cacheFiles(), fetch),
    async get(name) {
      if (!storage) return memory.get(name) ?? null
      return storage.getItem(PREFIX + name)
    },
    async set(name, value) {
      if (!storage) {
        memory.set(name, value)
        return
      }
      storage.setItem(PREFIX + name, value)
    },
    async getSecret(name) {
      return secrets.get(name) ?? null
    },
    async setSecret(name, value) {
      if (value === null) secrets.delete(name)
      else secrets.set(name, value)
    },
  }
}
