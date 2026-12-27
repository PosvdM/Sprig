// 原生版怎样发送带图片的请求：把收到的事件变成 `Response`，停止时取消。原生端用假的 `invoke` 代替。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTauriPlatform } from './tauri'

type Send = { id: number; request: Record<string, unknown>; events: { onmessage: (event: unknown) => void } }
const native = vi.hoisted(() => ({ calls: [] as [string, unknown][], registered: Promise.resolve() }))

vi.mock('@tauri-apps/api/core', () => ({
  Channel: class { constructor(readonly onmessage: (event: unknown) => void) {} },
  convertFileSrc: (id: string) => id,
  invoke: (command: string, args: unknown) => {
    native.calls.push([command, args])
    return command === 'image_send' ? native.registered : Promise.resolve()
  },
}))
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: () => Promise.reject(new Error('没有经过原生端')) }))

const start = (signal?: AbortSignal) => {
  const response = createTauriPlatform().images.send('https://a.test/v1', { method: 'POST', headers: { A: 'b' }, body: ['x', { image: 'i', base64: true }], signal })
  const [, args] = native.calls.at(-1)!
  return { response, ...(args as Send) }
}

beforeEach(() => {
  native.calls.length = 0
  native.registered = Promise.resolve()
})

describe('发送带图片的请求', () => {
  it('逐段收到响应', async () => {
    const { response, request, events } = start()
    expect(request).toEqual({ url: 'https://a.test/v1', method: 'POST', headers: { A: 'b' }, body: ['x', { image: 'i', base64: true }] })
    events.onmessage({ status: 200, headers: [['content-type', 'text/plain']] })
    const res = await response
    expect([res.status, res.headers.get('content-type')]).toEqual([200, 'text/plain'])
    // 安卓上，短的数据以数组送来。
    events.onmessage(new TextEncoder().encode('你好').buffer)
    events.onmessage([33])
    events.onmessage({ ok: true })
    expect(await res.text()).toBe('你好!')
    expect(native.calls).toHaveLength(1)
  })

  it('连接中断时，读取响应报错', async () => {
    const { response, events } = start()
    events.onmessage({ status: 200, headers: [] })
    const res = await response
    events.onmessage({ ok: false })
    await expect(res.text()).rejects.toThrow(TypeError)
  })

  it('等请求登记好再取消', async () => {
    let register!: () => void
    native.registered = new Promise((done) => { register = done })
    const stop = new AbortController()
    const { response, id } = start(stop.signal)
    stop.abort()
    await expect(response).rejects.toMatchObject({ name: 'AbortError' })
    expect(native.calls).toHaveLength(1)
    register()
    await vi.waitFor(() => expect(native.calls.at(-1)).toEqual(['image_cancel', { id }]))
  })
})
