// Tauri 原生平台：普通数据存 SQLite（应用数据目录的 sprig.db），图片存成文件，秘密存系统凭据管理，
// 网络请求走 tauri-plugin-http，不受 WebView 的 CORS 限制，可用 AbortSignal 取消，响应体按块流式读取。
// 带图片的请求由 src-tauri/src/images.rs 发出，同样可以取消和流式读取。
import { Channel, convertFileSrc, invoke } from '@tauri-apps/api/core'
import { fetch as nativeFetch } from '@tauri-apps/plugin-http'
import type { ImageStore, Platform } from '../contracts'
import { encodeBase64Bytes } from '../base64'
import { abortError, guarded, guardedFetch } from './net'

/** 依次收到响应的状态和响应头、响应正文的各段、结束。 */
type SendEvent = { status: number; headers: [string, string][] } | ArrayBuffer | number[] | { ok: boolean }
/** `Response` 不允许这些状态带正文。 */
const NO_BODY = new Set([204, 205, 304])

const send: ImageStore['send'] = (url, { signal, ...request }) =>
  guarded(url, signal, () => new Promise<Response>((resolve, reject) => {
    // 用随机数，不从 1 数起：安卓重建网页后，上一个网页的请求可能还在进行。
    const [id] = crypto.getRandomValues(new Uint32Array(1))
    let open = true
    let body!: ReadableStreamDefaultController<Uint8Array>
    const end = () => {
      open = false
      signal?.removeEventListener('abort', abort)
    }
    const fail = (error: Error) => {
      end()
      reject(error)
      body.error(error)
    }
    const cancel = () => {
      end()
      // 两个命令不保证先后，等请求登记好再取消。
      started.then(() => invoke('image_cancel', { id })).catch(() => undefined)
    }
    const abort = () => {
      cancel()
      fail(abortError())
    }
    const stream = new ReadableStream<Uint8Array>({ start: (controller) => void (body = controller), cancel })
    const events = new Channel<SendEvent>((event) => {
      if (!open) return
      if (event instanceof ArrayBuffer || Array.isArray(event)) return body.enqueue(new Uint8Array(event))
      if ('status' in event) return resolve(new Response(NO_BODY.has(event.status) ? null : stream, event))
      if (!event.ok) return fail(new TypeError('连接中断'))
      end()
      body.close()
    })
    signal?.addEventListener('abort', abort)
    const started = invoke('image_send', { id, request: { url, ...request }, events })
    started.catch(fail)
  }))

export function createTauriPlatform(): Platform {
  return {
    // maxRedirections: 0 让原生端不跟随重定向，3xx 响应由 guardedFetch 拒绝。
    fetch: guardedFetch((input, init) => {
      const { redirect: _redirect, ...rest } = init
      return nativeFetch(input, { ...rest, maxRedirections: 0 })
    }),
    images: {
      list: async () => new Map(await invoke<[string, number][]>('image_list')),
      put: (id, bytes) => invoke<void>('image_put', { id, data: encodeBase64Bytes(bytes) }),
      remove: (id) => invoke<void>('image_remove', { id }),
      url: async (id) => ((await invoke<boolean>('image_has', { id })) ? convertFileSrc(id, 'sprig-image') : null),
      send,
      receive: (id, url, headers) => invoke('image_receive', { id, url, headers }),
    },
    get: (name) => invoke<string | null>('kv_get', { name }),
    set: (name, value) => invoke<void>('kv_set', { name, value }),
    getSecret: (name) => invoke<string | null>('secret_get', { name }),
    setSecret: (name, value) => invoke<void>('secret_set', { name, value }),
  }
}
