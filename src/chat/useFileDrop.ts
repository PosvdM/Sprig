import { useEffect, useRef, useState, type RefObject } from 'react'
import { confirmOpen } from '../shared/ConfirmDialog'

/**
 * 文件拖到 `area` 上时返回 true，松开后把文件交给 `onFiles`。能接收时 `area` 带 `data-drop`，嵌套时由最里面的
 * 一个接收。
 *
 * 拖到其他地方（如设置窗口）也要取消默认行为，否则 WebView 会离开应用，去打开这个文件。
 */
export function useFileDrop(area: RefObject<HTMLElement | null>, onFiles: (files: File[]) => void) {
  const [over, setOver] = useState(false)
  const latest = useRef(onFiles)
  useEffect(() => { latest.current = onFiles })
  useEffect(() => {
    const onDrag = (e: DragEvent) => {
      const { type, target, dataTransfer } = e
      if (type === 'dragleave') {
        // 离开窗口时没有 `relatedTarget`。
        if (!e.relatedTarget) setOver(false)
        return
      }
      if (!dataTransfer?.types.includes('Files')) return
      e.preventDefault()
      const nearest = !confirmOpen() && target instanceof Element ? target.closest('[data-drop]') : null
      if (!nearest) dataTransfer.dropEffect = 'none'
      const mine = nearest === area.current
      setOver(mine && type === 'dragover')
      if (mine && type === 'drop') latest.current(Array.from(dataTransfer.files))
    }
    const stop = new AbortController()
    for (const type of ['dragover', 'dragleave', 'drop'] as const) window.addEventListener(type, onDrag, { signal: stop.signal })
    return () => stop.abort()
  }, [area])
  return over
}
