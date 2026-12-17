// 平台入口：在 Tauri 中使用原生实现，否则使用浏览器开发实现。
import { isTauri } from '@tauri-apps/api/core'
import type { Platform } from '../contracts'

export async function createPlatform(): Promise<Platform> {
  if (isTauri()) {
    const { createTauriPlatform } = await import('./tauri')
    return createTauriPlatform()
  }
  const { createBrowserPlatform } = await import('./browser')
  return createBrowserPlatform()
}
