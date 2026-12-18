import { describe, expect, it } from 'vitest'
import { createBrowserPlatform } from './browser'
import { allowedUrl, guardedFetch } from './net'

class MemoryStorage {
  map = new Map<string, string>()
  getItem(k: string) { return this.map.get(k) ?? null }
  setItem(k: string, v: string) { this.map.set(k, v) }
}

describe('allowedUrl', () => {
  it('只放行 HTTPS 和回环 HTTP', () => {
    expect(allowedUrl('https://api.example.com/v1')).toBe(true)
    expect(allowedUrl('http://127.0.0.1:8080/v1')).toBe(true)
    expect(allowedUrl('http://localhost:11434')).toBe(true)
    expect(allowedUrl('http://[::1]:1234/')).toBe(false)
    expect(allowedUrl('http://api.example.com')).toBe(false)
    expect(allowedUrl('http://127.0.0.1.evil.com')).toBe(false)
    expect(allowedUrl('https://user:pw@example.com')).toBe(false)
    expect(allowedUrl('file:///c:/x')).toBe(false)
    expect(allowedUrl('not a url')).toBe(false)
  })
})

describe('guardedFetch', () => {
  it('强制 redirect: error 并拒绝 3xx', async () => {
    let seen: RequestInit | undefined
    const f = guardedFetch(async (_i, init) => { seen = init; return new Response(null, { status: 302 }) })
    await expect(f('https://a.example/x', { redirect: 'follow' })).rejects.toThrow('重定向')
    expect(seen?.redirect).toBe('error')
  })
  it('拒绝不允许的地址且不发请求', async () => {
    let called = false
    const f = guardedFetch(async () => { called = true; return new Response('') })
    await expect(f('http://example.com/?key=secret')).rejects.toThrow(TypeError)
    expect(called).toBe(false)
  })
  it('底层错误不透传', async () => {
    const f = guardedFetch(async () => { throw new Error('connect failed https://a.example/?key=sk-123') })
    const err = await f('https://a.example/').catch((e: Error) => e)
    expect(String(err)).not.toContain('sk-123')
  })
  it('取消时抛出 AbortError', async () => {
    const ac = new AbortController()
    const f = guardedFetch((_i, init) => new Promise((_r, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('Request cancelled')))
    }))
    const p = f('https://a.example/', { signal: ac.signal })
    ac.abort()
    await expect(p).rejects.toMatchObject({ name: 'AbortError' })
  })
  it('读取响应体时取消，抛出 AbortError', async () => {
    const ac = new AbortController()
    const f = guardedFetch(async (_i, init) => new Response(new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('a'))
        init.signal?.addEventListener('abort', () => c.error('Request cancelled'))
      },
    })))
    const reader = (await f('https://a.example/', { signal: ac.signal })).body!.getReader()
    await reader.read()
    ac.abort()
    await expect(reader.read()).rejects.toMatchObject({ name: 'AbortError' })
  })
  it('读取响应体出错时不透传细节', async () => {
    const f = guardedFetch(async () => new Response(new ReadableStream({ pull(c) { c.error(new Error('sk-123')) } })))
    const err = await (await f('https://a.example/')).text().catch((e: Error) => e)
    expect(String(err)).not.toContain('sk-123')
  })
  it('流式响应原样返回', async () => {
    const f = guardedFetch(async () => new Response('data: 1\n\n', { status: 201, headers: { ETag: '"e1"' } }))
    const res = await f('https://a.example/')
    expect(res.status).toBe(201)
    expect(res.headers.get('etag')).toBe('"e1"')
    expect(await res.text()).toBe('data: 1\n\n')
  })
  // Chromium 的 fetch 对 204、205 也给出一个空的 body 流；Node 的 Response 构造不出这种对象，这里补上 body 模拟。
  function emptyBodyResponse(status: number, onCancel: () => void) {
    const res = new Response(null, { status, statusText: 'No Content', headers: { ETag: '"e2"', 'X-Extra': 'kept' } })
    Object.defineProperty(res, 'body', { value: new ReadableStream({ cancel: onCancel }) })
    return res
  }
  it.each([204, 205])('%i 响应保留状态和响应头，没有内容', async (status) => {
    let cancelled = false
    const f = guardedFetch(async () => emptyBodyResponse(status, () => { cancelled = true }))
    const res = await f('https://a.example/x', { method: 'PUT', body: '{}' })
    expect(res.status).toBe(status)
    expect(res.ok).toBe(true)
    expect(res.statusText).toBe('No Content')
    expect(res.headers.get('etag')).toBe('"e2"')
    expect(res.headers.get('x-extra')).toBe('kept')
    expect(res.body).toBeNull()
    expect(await res.text()).toBe('')
    expect(cancelled).toBe(true)
  })
  it('带空 body 的 3xx 仍然拒绝', async () => {
    for (const status of [301, 304, 307]) {
      const f = guardedFetch(async () => emptyBodyResponse(status, () => {}))
      await expect(f('https://a.example/')).rejects.toThrow('重定向')
    }
  })
})

describe('browser platform', () => {
  it('普通数据进 storage，秘密只在内存', async () => {
    const storage = new MemoryStorage()
    const p = createBrowserPlatform(storage as unknown as Storage)
    await p.set('library', '{}')
    expect(await p.get('library')).toBe('{}')
    expect(await p.get('missing')).toBeNull()
    await p.setSecret('api:p1', 'sk-x')
    expect(await p.getSecret('api:p1')).toBe('sk-x')
    expect([...storage.map.values()].join()).not.toContain('sk-x')
    await p.setSecret('api:p1', null)
    expect(await p.getSecret('api:p1')).toBeNull()
  })
})
