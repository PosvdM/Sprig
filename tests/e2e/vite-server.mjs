import { spawn } from 'node:child_process'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..')
const VITE_BIN = path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js')

async function waitForReady(url, child, getLogs, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Vite 进程提前退出（exit=${child.exitCode}）：\n${getLogs()}`)
    }
    try {
      const res = await fetch(url, { redirect: 'error' })
      if (res.ok) {
        const html = await res.text()
        if (html.includes('id="root"')) return
      }
    } catch {
      // 尚未监听就绪，继续轮询
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`等待 Vite 就绪超时（${url}）：\n${getLogs()}`)
}

async function freePort(host) {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, host, resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

/**
 * 在回环地址启动项目的 Vite 开发服务器，供端到端测试访问真实应用首页。
 * 默认使用空闲端口，几个测试文件可以同时运行。
 */
export async function startViteServer(options = {}) {
  const host = '127.0.0.1'
  const port = options.port ?? await freePort(host)
  const url = `http://${host}:${port}/`
  const logs = []

  const child = spawn(
    process.execPath,
    [VITE_BIN, '--host', host, '--port', String(port), '--strictPort'],
    {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, BROWSER: 'none' },
    },
  )

  child.stdout?.on('data', (chunk) => logs.push(String(chunk)))
  child.stderr?.on('data', (chunk) => logs.push(String(chunk)))

  const stop = async () => {
    if (child.exitCode !== null) return
    const closed = new Promise((resolve) => child.once('exit', resolve))
    child.kill('SIGTERM')
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL')
    }, 3000)
    await closed
    clearTimeout(timer)
  }

  try {
    await waitForReady(url, child, () => logs.join(''))
  } catch (err) {
    await stop()
    throw err
  }

  return { url, host, port, stop }
}
