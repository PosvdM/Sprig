import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright-core'

const BROWSER_ENV_KEYS = [
  'SPRIG_E2E_BROWSER',
  'PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH',
  'CHROME_PATH',
]

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

function listPlaywrightRoots() {
  const roots = []
  if (process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== '0') {
    roots.push(process.env.PLAYWRIGHT_BROWSERS_PATH)
  }
  const home = os.homedir()
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    roots.push(path.join(localAppData, 'ms-playwright'))
  } else if (process.platform === 'darwin') {
    roots.push(path.join(home, 'Library', 'Caches', 'ms-playwright'))
  } else {
    const cacheHome = process.env.XDG_CACHE_HOME || path.join(home, '.cache')
    roots.push(path.join(cacheHome, 'ms-playwright'))
  }
  return [...new Set(roots)]
}

function findInPlaywrightCache() {
  const relCandidates =
    process.platform === 'win32'
      ? ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe']
      : process.platform === 'darwin'
        ? [
            'chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium',
            'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
          ]
        : ['chrome-linux64/chrome', 'chrome-linux/chrome']

  for (const root of listPlaywrightRoots()) {
    if (!fs.existsSync(root)) continue
    let entries
    try {
      entries = fs.readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    const revs = entries
      .filter((e) => e.isDirectory() && /^chromium-\d+$/.test(e.name))
      .sort((a, b) => Number(b.name.slice('chromium-'.length)) - Number(a.name.slice('chromium-'.length)))

    for (const dir of revs) {
      for (const rel of relCandidates) {
        const candidate = path.join(root, dir.name, rel)
        if (fs.existsSync(candidate)) return candidate
      }
    }
  }
  return null
}

function findSystemBrowser() {
  const candidates = []
  if (process.platform === 'win32') {
    const bases = [
      process.env.PROGRAMFILES,
      process.env['PROGRAMFILES(X86)'],
      process.env.LOCALAPPDATA,
    ].filter(Boolean)
    for (const base of bases) {
      candidates.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'))
      candidates.push(path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
    candidates.push('/Applications/Chromium.app/Contents/MacOS/Chromium')
  } else {
    candidates.push('/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome')
  }
  return candidates.find((p) => fs.existsSync(p)) ?? null
}

/**
 * 解析用于无头测试的 Chromium 可执行文件路径。
 * 优先级：环境变量 -> playwright-core 默认路径 -> Playwright 本地缓存目录 -> 系统浏览器。
 */
export function resolveBrowserExecutable() {
  for (const key of BROWSER_ENV_KEYS) {
    const raw = process.env[key]?.trim()
    if (!raw) continue
    if (!fs.existsSync(raw)) {
      throw new Error(`环境变量 ${key} 指定的浏览器不存在：${raw}`)
    }
    return raw
  }

  try {
    const defaultPath = chromium.executablePath()
    if (defaultPath && fs.existsSync(defaultPath)) return defaultPath
  } catch {
    // 继续尝试其他候选路径
  }

  const cached = findInPlaywrightCache()
  if (cached) return cached

  const system = findSystemBrowser()
  if (system) return system

  throw new Error(
    `未找到可用的 Chromium 浏览器，请通过环境变量 ${BROWSER_ENV_KEYS[0]} 指定可执行文件路径。`,
  )
}

/**
 * 启动独立无头 Chromium，不复用用户浏览器配置文件。
 */
export async function launchIsolatedBrowser() {
  const executablePath = resolveBrowserExecutable()
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: [
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
    ],
  })
  return { browser, executablePath }
}

/**
 * 创建隔离的浏览器上下文，并拦截一切非回环地址的外部网络请求。
 */
export async function createIsolatedContext(browser, options = {}) {
  const context = await browser.newContext({
    viewport: { width: 1366, height: 900 },
    locale: 'zh-CN',
    ...options,
  })
  const blockedExternalUrls = []
  await context.route('**/*', async (route) => {
    const rawUrl = route.request().url()
    if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:') || rawUrl.startsWith('about:')) {
      await route.continue()
      return
    }
    let parsed
    try {
      parsed = new URL(rawUrl)
    } catch {
      blockedExternalUrls.push(rawUrl)
      await route.abort('blockedbyclient')
      return
    }
    if (LOOPBACK_HOSTS.has(parsed.hostname)) {
      await route.continue()
      return
    }
    blockedExternalUrls.push(rawUrl)
    await route.abort('blockedbyclient')
  })

  return {
    context,
    getBlockedExternalUrls: () => [...blockedExternalUrls],
  }
}
