// Tauri 原生平台：普通数据存 SQLite（应用数据目录的 sprig.db），秘密存系统凭据管理，
// 网络请求走 tauri-plugin-http，不受 WebView 的 CORS 限制，可用 AbortSignal 取消，响应体按块流式读取。
import { invoke } from '@tauri-apps/api/core'
import { fetch as nativeFetch } from '@tauri-apps/plugin-http'
import type { Platform } from '../contracts'
import { guardedFetch } from './net'

export function createTauriPlatform(): Platform {
  return {
    // maxRedirections: 0 让原生端不跟随重定向，3xx 响应由 guardedFetch 拒绝。
    fetch: guardedFetch((input, init) => {
      const { redirect: _redirect, ...rest } = init
      return nativeFetch(input, { ...rest, maxRedirections: 0 })
    }),
    get: (name) => invoke<string | null>('kv_get', { name }),
    set: (name, value) => invoke<void>('kv_set', { name, value }),
    getSecret: (name) => invoke<string | null>('secret_get', { name }),
    setSecret: (name, value) => invoke<void>('secret_set', { name, value }),
  }
}
