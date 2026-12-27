// syncImages: what two devices exchange through one WebDAV folder, and what happens when the server
// loses, cuts or refuses files. Every request goes to an in-memory server.
import { describe, expect, it } from 'vitest'
import type { Dav, Message, Platform } from '../contracts'
import { readImage } from '../images'
import { memoryFiles, webImages } from '../platform/images'
import { syncImages, type ImageSyncOptions } from './index'

const FOLDER = '/dav/sprig/images/'
const AUTH = `Basic ${btoa('u:p')}`
let hosts = 0

type Answer = (method: string, name: string) => number | undefined

function server() {
  const origin = `https://dav${++hosts}.test`
  const files = new Map<string, Uint8Array>()
  const log: string[] = []
  const state = {
    hasFolder: true,
    /** Answers a request with a status of its own, or cuts the connection with 0. */
    answer: (() => undefined) as Answer,
    entry: (name: string, size: number) => `<D:response><D:href>${FOLDER}${name}</D:href><D:propstat><D:prop><D:getcontentlength>${size}</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
    pageSize: Infinity,
  }
  const handle = async (method: string, url: URL, init: RequestInit): Promise<Response> => {
    const name = url.pathname.slice(FOLDER.length)
    const forced = state.answer(method, name)
    if (forced === 0) throw new TypeError(`cut ${url.href}`)
    if (forced) return new Response(null, { status: forced })
    if (method === 'MKCOL') {
      if (state.hasFolder) return new Response(null, { status: 405 })
      state.hasFolder = true
      return new Response(null, { status: 201 })
    }
    if (method === 'PROPFIND') {
      if (!state.hasFolder) return new Response(null, { status: 404 })
      const from = Number(url.searchParams.get('mk') ?? 0)
      const all = [...files].map(([file, bytes]) => state.entry(file, bytes.length))
      const folder = `<D:response><D:href>${FOLDER}</D:href><D:propstat><D:prop><D:getcontentlength/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat></D:response>`
      const more = from + state.pageSize < all.length
      return new Response(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${folder}${all.slice(from, from + state.pageSize).join('\n')}</D:multistatus>`, {
        status: 207,
        // The path is encoded twice and names another host, as some servers and proxies do.
        headers: more ? { Link: `<http://inner.test/dav%252Fsprig/?mk=${from + state.pageSize}>; rel="next"` } : {},
      })
    }
    if (method === 'PUT') {
      if (!state.hasFolder) return new Response(null, { status: 409 })
      files.set(name, new Uint8Array(await new Response(init.body).arrayBuffer()))
      return new Response(null, { status: 201 })
    }
    if (method === 'DELETE') return new Response(null, { status: files.delete(name) ? 204 : 404 })
    const bytes = files.get(name)
    return bytes ? new Response(bytes.slice()) : new Response(null, { status: 404 })
  }
  const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const method = init.method ?? 'GET'
    log.push(`${method} ${url.pathname.slice(FOLDER.length).slice(0, 4)}${url.search}`.trim())
    expect(url.origin).toBe(origin)
    expect(new Headers(init.headers).get('authorization')).toBe(AUTH)
    return handle(method, url, init)
  }) as typeof globalThis.fetch
  /** The requests since the last call. */
  const requests = () => log.splice(0)
  return { config: { url: `${origin}/dav/sprig/`, username: 'u', password: 'p' } satisfies Dav, files, state, fetch, requests }
}

function device(dav: ReturnType<typeof server>) {
  const files = memoryFiles()
  const images = webImages(files, dav.fetch)
  let arrived = 0
  return {
    images,
    arrived: () => arrived,
    async add(name: string) {
      const { id, bytes } = await readImage(new Blob([Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), name]))
      await images.put(id, bytes)
      return id
    },
    bytes: async (id: string) => new Uint8Array(await (await files.get(id))!.arrayBuffer()),
    sync: (messages: Message[], options: Partial<ImageSyncOptions> = {}) =>
      syncImages({ images, fetch: dav.fetch } as unknown as Platform, dav.config, messages, { current: () => true, onArrived: () => arrived++, ...options }),
  }
}

let rows = 0
/** Later messages are newer. */
const message = (images?: string[], deleted?: true): Message =>
  ({ id: `m${++rows}`, updated: rows, topicId: 't', parentId: null, role: 'user', text: '', status: 'done', mode: 'chat', ...(images ? { images } : {}), ...(deleted ? { deleted } : {}) })
const short = (id: string) => id.slice(0, 4)

describe('syncImages', () => {
  it('copies images to another device byte by byte, those of new messages first', async () => {
    const dav = server()
    dav.state.hasFolder = false
    const [a, b] = [device(dav), device(dav)]
    const [old, recent] = [await a.add('old'), await a.add('recent')]
    const messages = [message([old]), message([recent])]
    expect(await a.sync(messages)).toEqual({ missing: [] })
    expect(dav.requests()).toEqual(['PROPFIND', 'MKCOL', `PUT ${short(recent)}`, `PUT ${short(old)}`])
    await a.sync(messages)
    expect(dav.requests()).toEqual(['PROPFIND'])

    expect(await b.sync(messages)).toEqual({ missing: [] })
    expect(dav.requests()).toEqual(['PROPFIND', `GET ${short(recent)}`, `GET ${short(old)}`])
    expect(b.arrived()).toBe(2)
    for (const id of [old, recent]) expect(await b.bytes(id)).toEqual(await a.bytes(id))
    await b.sync(messages)
    expect(dav.requests()).toEqual(['PROPFIND'])
  })

  it('sends no request when no message has an image', async () => {
    const dav = server()
    const a = device(dav)
    await a.add('never sent')
    expect(await a.sync([message(), message([])])).toEqual({ missing: [] })
    expect(dav.requests()).toEqual([])
  })

  it('deletes an image from the server when all messages that used it are deleted', async () => {
    const dav = server()
    const a = device(dav)
    const [gone, shared, unknown] = [await a.add('gone'), await a.add('shared'), await a.add('unknown')]
    await a.sync([message([gone, shared, unknown])])
    dav.requests()

    const messages = [message([gone, shared], true), message([shared])]
    dav.state.answer = (method) => (method === 'DELETE' ? 403 : undefined)
    await a.sync(messages)
    expect(dav.files.has(gone)).toBe(true)
    dav.state.answer = () => undefined
    await a.sync(messages)
    expect(dav.requests()).toEqual(['PROPFIND', `DELETE ${short(gone)}`, 'PROPFIND', `DELETE ${short(gone)}`])
    // No message of this device knows the last one: another device may have just added it.
    expect([...dav.files.keys()].sort()).toEqual([shared, unknown].sort())
  })

  it('replaces an incomplete file and never keeps one', async () => {
    const dav = server()
    const [a, b] = [device(dav), device(dav)]
    const id = await a.add('photo')
    const messages = [message([id])]
    dav.files.set(id, (await a.bytes(id)).slice(0, 9))

    expect(await b.sync(messages)).toEqual({ missing: [id] })
    expect(await b.sync(messages)).toEqual({ missing: [id] })
    expect(dav.requests()).toEqual(['PROPFIND', `GET ${short(id)}`, 'PROPFIND'])
    expect(b.arrived()).toBe(0)
    expect((await b.images.list()).size).toBe(0)

    await a.sync(messages)
    expect(await b.sync(messages)).toEqual({ missing: [] })
    expect(await b.bytes(id)).toEqual(await a.bytes(id))
  })

  it('replaces a damaged file once the same image is added on this device', async () => {
    const dav = server()
    const a = device(dav)
    const id = await a.add('photo')
    const bytes = await a.bytes(id)
    await a.images.remove(id)
    dav.files.set(id, bytes.slice(0, 9))
    const messages = [message([id])]
    expect(await a.sync(messages)).toEqual({ missing: [id] })
    await a.add('photo')
    expect(await a.sync(messages)).toEqual({ missing: [] })
    expect(dav.files.get(id)).toEqual(bytes)
  })

  it('does not upload the same image over and over when the server reports another size', async () => {
    const dav = server()
    const entry = dav.state.entry
    dav.state.entry = (name, size) => entry(name, size + 28)
    const a = device(dav)
    const id = await a.add('photo')
    for (let i = 0; i < 4; i++) await a.sync([message([id])])
    expect(dav.requests().filter((r) => r.startsWith('PUT'))).toHaveLength(2)
  })

  it('downloads an image that was gone for a moment once it is back', async () => {
    const dav = server()
    const [a, b] = [device(dav), device(dav)]
    const id = await a.add('photo')
    const messages = [message([id])]
    await a.sync(messages)
    dav.state.answer = (method) => (method === 'GET' ? 404 : undefined)
    expect(await b.sync(messages)).toEqual({ missing: [id] })
    dav.state.answer = () => undefined
    expect(await b.sync(messages)).toEqual({ missing: [] })
    expect(await b.bytes(id)).toEqual(await a.bytes(id))
  })

  it('tries a damaged file again when the server does not report sizes', async () => {
    const dav = server()
    dav.state.entry = (name) => `<D:response><D:href>${FOLDER}${name}</D:href></D:response>`
    const [a, b] = [device(dav), device(dav)]
    const id = await a.add('photo')
    const messages = [message([id])]
    dav.files.set(id, (await a.bytes(id)).slice(0, 9))
    expect(await b.sync(messages)).toEqual({ missing: [id] })
    dav.files.set(id, await a.bytes(id))
    expect(await b.sync(messages)).toEqual({ missing: [] })
  })

  it('downloads a damaged file again in a manual run', async () => {
    const dav = server()
    const [a, b] = [device(dav), device(dav)]
    const id = await a.add('photo')
    const messages = [message([id])]
    dav.files.set(id, (await a.bytes(id)).map((byte) => byte ^ 1))
    expect(await b.sync(messages)).toEqual({ missing: [id] })
    // Replaced by the right content of the same size.
    dav.files.set(id, await a.bytes(id))
    expect(await b.sync(messages)).toEqual({ missing: [id] })
    expect(await b.sync(messages, { manual: true })).toEqual({ missing: [] })
    expect(await b.bytes(id)).toEqual(await a.bytes(id))
  })

  it('returns images that neither side has', async () => {
    const dav = server()
    const [a, b] = [device(dav), device(dav)]
    const [here, elsewhere] = [await a.add('here'), await b.add('elsewhere')]
    expect(await a.sync([message([here, elsewhere])])).toEqual({ missing: [elsewhere] })
  })

  it('reads listings of different servers', async () => {
    const dav = server()
    const a = device(dav)
    const ids = [await a.add('1'), await a.add('2'), await a.add('3')]
    await a.sync([message(ids)])
    dav.requests()
    const entries = [
      (name: string, size: number) => `<response><href>${dav.config.url}images/${name}</href><propstat><prop><getcontentlength xmlns:b="x" b:dt="int">${size}</getcontentlength></prop></propstat></response>`,
      (name: string, size: number) => `<lp1:response>\n <lp1:href>\n  ${FOLDER}${name}\n </lp1:href>\n <lp1:propstat><lp1:prop><lp1:getcontentlength>\n${size}</lp1:getcontentlength></lp1:prop></lp1:propstat>\n</lp1:response>`,
      (name: string) => `<d:response><d:href>${FOLDER}${name}</d:href><d:propstat><d:prop><d:getcontentlength/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>`,
    ]
    for (const entry of entries) {
      dav.state.entry = entry
      expect(await a.sync([message(ids)])).toEqual({ missing: [] })
      expect(dav.requests()).toEqual(['PROPFIND'])
    }
  })

  it('reads every page of a long listing, and nothing is uploaded when one fails', async () => {
    const dav = server()
    const a = device(dav)
    const ids: string[] = []
    for (let i = 0; i < 5; i++) ids.push(await a.add(`${i}`))
    await a.sync([message(ids)])
    dav.requests()
    dav.state.pageSize = 2
    await a.sync([message(ids)])
    expect(dav.requests()).toEqual(['PROPFIND', 'PROPFIND ?mk=2', 'PROPFIND ?mk=4'])

    let listings = 0
    dav.state.answer = (method) => (method === 'PROPFIND' && ++listings === 2 ? 404 : undefined)
    await expect(a.sync([message(ids)])).rejects.toMatchObject({ status: 404 })
    expect(dav.requests()).toEqual(['PROPFIND', 'PROPFIND ?mk=2'])
  })

  it('leaves out an image the server refuses and reports it after the others', async () => {
    const dav = server()
    const [a, b] = [device(dav), device(dav)]
    const theirs = await b.add('theirs')
    await b.sync([message([theirs])])
    const [first, large, last] = [await a.add('1'), await a.add('2'), await a.add('3')]
    dav.requests()
    dav.state.answer = (method, name) => (method === 'PUT' && name === large ? 413 : undefined)
    const { failure, tooLarge } = await a.sync([message([first, large, last, theirs])])
    expect(tooLarge?.message).toContain('超过服务器允许的大小（HTTP 413）')
    expect(failure).toBeUndefined()
    expect(dav.requests()).toEqual(['PROPFIND', `PUT ${short(first)}`, `PUT ${short(large)}`, `PUT ${short(last)}`, `GET ${short(theirs)}`])
    expect(a.arrived()).toBe(1)
  })

  it('uploads an image that is too large again only in a manual run', async () => {
    const dav = server()
    const a = device(dav)
    const [large, small] = [await a.add('large'), await a.add('small')]
    const messages = [message([large, small])]
    dav.state.answer = (method, name) => (method === 'PUT' && name === large ? 413 : undefined)
    const refused = { missing: [], tooLarge: { status: 413 } }
    expect(await a.sync(messages)).toMatchObject(refused)
    expect(dav.requests()).toEqual(['PROPFIND', `PUT ${short(large)}`, `PUT ${short(small)}`])
    expect(await a.sync(messages)).toMatchObject(refused)
    expect(dav.requests()).toEqual(['PROPFIND'])
    expect(await a.sync(messages, { manual: true })).toMatchObject(refused)
    expect(dav.requests()).toEqual(['PROPFIND', `PUT ${short(large)}`])
    dav.state.answer = () => undefined
    await a.sync(messages, { manual: true })
    await a.sync(messages)
    expect(dav.requests()).toEqual(['PROPFIND', `PUT ${short(large)}`, 'PROPFIND'])
  })

  it('goes on with the other images when the server always refuses one', async () => {
    const dav = server()
    const a = device(dav)
    const [bad, ...good] = [await a.add('1'), await a.add('2'), await a.add('3')]
    const messages = [message([bad, ...good])]
    dav.state.answer = (method, name) => (method === 'PUT' && name === bad ? 500 : undefined)
    expect(await a.sync(messages)).toMatchObject({ failure: { status: 500 } })
    expect(dav.files.size).toBe(0)
    expect(await a.sync(messages)).toMatchObject({ failure: { status: 500 } })
    expect([...dav.files.keys()]).toEqual(good)
  })

  it('stops at an error the next images would meet too', async () => {
    const dav = server()
    const [a, b] = [device(dav), device(dav)]
    const theirs = [await b.add('4'), await b.add('5')]
    await b.sync([message(theirs)])
    const ours = [await a.add('1'), await a.add('2')]
    const messages = [message([...ours, ...theirs])]
    dav.requests()

    dav.state.answer = (method) => (method === 'PUT' ? 507 : undefined)
    expect((await a.sync(messages)).failure?.message).toBe('WebDAV 存储空间不足（HTTP 507）')
    expect(dav.requests()).toEqual(['PROPFIND', `PUT ${short(ours[0])}`, `GET ${short(theirs[0])}`, `GET ${short(theirs[1])}`])

    dav.state.answer = (method) => (method === 'GET' ? 0 : undefined)
    const { failure, missing } = await device(dav).sync(messages)
    expect(missing).toEqual(ours)
    expect(failure).toMatchObject({ code: 'NETWORK_ERROR' })
    expect(String(failure)).not.toContain('dav')
    expect(dav.requests()).toEqual(['PROPFIND', `GET ${short(theirs[0])}`])

    dav.state.answer = (method) => (method === 'PROPFIND' ? 405 : undefined)
    await expect(a.sync(messages)).rejects.toThrow('不支持所需的 WebDAV 方法（HTTP 405）')
  })

  it('stops between two images once the run is no longer current', async () => {
    const dav = server()
    const [a, b] = [device(dav), device(dav)]
    const ids = [await a.add('1'), await a.add('2')]
    const messages = [message(ids)]
    let current = false
    await a.sync(messages, { current: () => current })
    expect(dav.requests()).toEqual([])
    current = true
    dav.state.answer = (method) => { current = method !== 'PUT'; return undefined }
    await a.sync(messages, { current: () => current })
    expect(dav.requests()).toEqual(['PROPFIND', `PUT ${short(ids[0])}`])
    expect(await b.sync(messages)).toEqual({ missing: [ids[1]] })
  })
})
