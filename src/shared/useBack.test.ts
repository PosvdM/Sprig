import { beforeEach, describe, expect, it, vi } from 'vitest'

const native = vi.hoisted(() => ({
  tauri: true,
  /** 正在监听返回键的回调，按监听的先后排列。 */
  handlers: [] as (() => void)[],
  fail: false,
}))
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => native.tauri }))
vi.mock('@tauri-apps/api/app', () => ({
  onBackButtonPress: async (handler: () => void) => {
    await Promise.resolve()
    if (native.fail) throw new Error('not allowed')
    native.handlers.push(handler)
    return { unregister: async () => void native.handlers.splice(native.handlers.indexOf(handler), 1) }
  },
}))

const settled = () => new Promise((r) => setTimeout(r))

describe('useBack', () => {
  let addLayer: (typeof import('./useBack'))['addLayer']
  beforeEach(async () => {
    vi.resetModules()
    Object.assign(native, { tauri: true, handlers: [], fail: false })
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 16; wv)' })
    addLayer = (await import('./useBack')).addLayer
  })

  it('listens to the back button only while a layer is open, and closes the last one first', async () => {
    expect(native.handlers).toHaveLength(0)
    const closed: string[] = []
    const removeA = addLayer({ active: true, close: () => { closed.push('A'); removeA() } })
    const removeB = addLayer({ active: true, close: () => { closed.push('B'); removeB() } })
    await settled()
    expect(native.handlers).toHaveLength(1)
    native.handlers[0]()
    expect(closed).toEqual(['B'])
    await settled()
    expect(native.handlers).toHaveLength(1)
    native.handlers[0]()
    expect(closed).toEqual(['B', 'A'])
    await settled()
    expect(native.handlers).toHaveLength(0)
  })

  it('keeps one listener when a layer closes and another opens before the first is registered', async () => {
    const first = vi.fn()
    addLayer({ active: true, close: first })()
    const second = vi.fn()
    addLayer({ active: true, close: second })
    await settled()
    expect(native.handlers).toHaveLength(1)
    native.handlers[0]()
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledOnce()
  })

  it('skips an inactive layer but keeps its place, and stops listening when none is active', async () => {
    const [below, above] = [vi.fn(), vi.fn()]
    const layer = { active: false, close: below }
    addLayer(layer)
    await settled()
    expect(native.handlers).toHaveLength(0)
    const remove = addLayer({ active: true, close: above })
    layer.active = true
    await settled()
    native.handlers[0]()
    expect(above).toHaveBeenCalledOnce()
    expect(below).not.toHaveBeenCalled()
    remove()
    layer.active = false
    addLayer({ active: false, close: above })
    await settled()
    expect(native.handlers).toHaveLength(0)
  })

  it('does nothing outside the Android app, or when listening is refused', async () => {
    native.tauri = false
    addLayer({ active: true, close: () => undefined })()
    native.tauri = true
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)' })
    addLayer({ active: true, close: () => undefined })()
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 16; wv)' })
    native.fail = true
    addLayer({ active: true, close: () => undefined })()
    await settled()
    expect(native.handlers).toHaveLength(0)
  })
})
