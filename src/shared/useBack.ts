import { useEffect, useRef } from 'react'
import { onBackButtonPress } from '@tauri-apps/api/app'
import { isTauri } from '@tauri-apps/api/core'

/** `active` 为假的层按返回时跳过，但保留先后顺序。 */
type Layer = { close: () => void; active: boolean }

/** 打开中的各层，后打开的在末尾。 */
const layers: Layer[] = []
const top = () => layers.filter(layer => layer.active).at(-1)

/** 关闭最后打开的一层。 */
export const goBack = () => { top()?.close() }

let stop: (() => void) | undefined
/** 应用监听返回键时，系统不再自己处理，所以只在有层打开时监听。 */
function listen() {
  if (!top()) {
    stop?.()
    stop = undefined
  } else if (!stop && isTauri() && /Android/.test(navigator.userAgent)) {
    const listener = onBackButtonPress(goBack)
    // 监听失败时，返回键仍由系统处理。
    listener.catch(() => undefined)
    stop = () => { listener.then(l => l.unregister()).catch(() => undefined) }
  }
}

/** 登记打开的一层，返回撤销登记的函数。 */
export function addLayer(layer: Layer) {
  layers.push(layer)
  listen()
  return () => {
    layers.splice(layers.indexOf(layer), 1)
    listen()
  }
}

/**
 * 安卓的系统返回键和返回手势先关闭最后打开的一层，都关了才离开应用。`open` 为真时算打开，返回时调用 `onBack`。
 *
 * 只在某些宽度下才由返回键关闭的层，宽度条件写在 `active` 里。写进 `open` 的话，旋转屏幕后会重新登记，排到打开着的
 * 确认框后面，按返回就会先关闭被盖住的这一层。
 */
export function useBack(open: boolean, onBack: () => void, active = true) {
  const layer = useRef<Layer>({ close: onBack, active })
  useEffect(() => { layer.current.close = onBack })
  useEffect(() => {
    layer.current.active = active
    listen()
  }, [active])
  useEffect(() => (open ? addLayer(layer.current) : undefined), [open])
}
