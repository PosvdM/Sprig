import { useEffect, useRef } from 'react'
import { onBackButtonPress } from '@tauri-apps/api/app'
import { isTauri } from '@tauri-apps/api/core'

/** 打开中的各层的关闭函数，后打开的在末尾。 */
const layers: (() => void)[] = []

/** 关闭最后打开的一层。 */
export const goBack = () => layers.at(-1)?.()

let stop: (() => void) | undefined
/** 应用监听返回键时，系统不再自己处理，所以只在有层打开时监听。 */
function listen() {
  if (!layers.length) {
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
export function addLayer(close: () => void) {
  layers.push(close)
  listen()
  return () => {
    layers.splice(layers.indexOf(close), 1)
    listen()
  }
}

/** 安卓的系统返回键和返回手势先关闭最后打开的一层，都关了才离开应用。`open` 为真时算打开，返回时调用 `onBack`。 */
export function useBack(open: boolean, onBack: () => void) {
  const latest = useRef(onBack)
  useEffect(() => { latest.current = onBack })
  useEffect(() => (open ? addLayer(() => latest.current()) : undefined), [open])
}
