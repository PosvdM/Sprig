import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type MouseEvent, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeft, ChevronRight, ImageOff, ImagePlus, X } from 'lucide-react'
import type { Engine } from '../contracts'
import { IMAGE_ACCEPT } from '../images'
import { ignoreSecondTap, useDismissLayer, useFloatingFocus } from '../shared/useFloatingPosition'
import { addImages, pastedFiles, type Draft, type DraftUpdate } from './draft'
import { Icon } from './parts'
import { useFileDrop } from './useFileDrop'

/** 显示图片要用的：从哪里读、`Snapshot.imageRevision`、点开时怎么办。 */
export type Gallery = {
  engine: Engine
  revision?: number
  open: (images: string[], index: number, anchorEl: HTMLElement) => void
}

/** 输入框和编辑框共用：选择、粘贴或拖入文件，放进草稿。 */
export function useImageInput({ gallery, area, draft, onDraft, onError }: {
  gallery: Gallery
  /** 接收拖入文件的范围，见 `useFileDrop`。 */
  area: RefObject<HTMLElement | null>
  draft: Draft
  onDraft: DraftUpdate
  onError: (reason: string) => void
}) {
  const add = (files: File[]) => void addImages(gallery.engine, draft, files, onDraft, onError)
  return {
    add,
    dropping: useFileDrop(area, add),
    onPaste: (e: ClipboardEvent) => {
      const files = pastedFiles(e.clipboardData)
      if (!files.length) return
      e.preventDefault()
      add(files)
    },
    remove: (id: string) => onDraft(d => ({ ...d, images: d.images.filter(image => image !== id) })),
  }
}

export function AddImages({ disabled, onFiles }: { disabled?: boolean; onFiles: (files: File[]) => void }) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <input ref={input} type="file" accept={IMAGE_ACCEPT} multiple hidden
        onChange={e => {
          const files = Array.from(e.target.files ?? [])
          // 清空后，再选同一个文件也会触发。
          e.target.value = ''
          onFiles(files)
        }} />
      <Icon label="添加图片" className="ch-attach" disabled={disabled} onClick={() => input.current?.click()}><ImagePlus size={18} /></Icon>
    </>
  )
}

/** 图片的地址，本机没有这张图时是 null。缺的图同步到以后重新读取。 */
function useImageUrl({ engine, revision }: Gallery, id: string) {
  const [url, setUrl] = useState<string | null>()
  useEffect(() => {
    let live = true
    engine.imageUrl(id).catch(() => null).then(found => { if (live) setUrl(found) })
    return () => { live = false }
  }, [engine, id, revision])
  return [url, () => setUrl(null)] as const
}

const MISSING = '图片不在这台设备上'

function Thumb({ gallery, id, label, onOpen }: { gallery: Gallery; id: string; label: string; onOpen: (anchorEl: HTMLElement) => void }) {
  const [url, lost] = useImageUrl(gallery, id)
  return (
    <button type="button" className="ch-thumb" aria-label={label} title={url === null ? MISSING : undefined} onClick={e => onOpen(e.currentTarget)}>
      {url === null ? <ImageOff size={20} aria-hidden="true" /> : url && <img src={url} alt="" loading="lazy" decoding="async" draggable={false} onError={lost} />}
    </button>
  )
}

/** 一组缩略图，点开看大图。`adding` 是还在存的张数。有 `onRemove` 时可以逐张移除。 */
export function Thumbs({ gallery, images, adding = 0, onRemove }: { gallery: Gallery; images: string[]; adding?: number; onRemove?: (id: string) => void }) {
  if (!images.length && !adding) return null
  return (
    <ul className="ch-thumbs">
      {images.map((id, i) => (
        <li key={id}>
          <Thumb gallery={gallery} id={id} label={`查看第 ${i + 1} 张图片`} onOpen={anchorEl => gallery.open(images, i, anchorEl)} />
          {onRemove && <button type="button" className="ch-thumb-remove" aria-label={`移除第 ${i + 1} 张图片`} title="移除" onClick={() => onRemove(id)}><X size={13} strokeWidth={2.4} /></button>}
        </li>
      ))}
      {Array.from({ length: adding }, (_, i) => <li key={i} className="is-adding" aria-label="正在添加图片" />)}
    </ul>
  )
}

/** 占满窗口看图。左右滑动、点箭头或按方向键换一张，点图片放大，再点还原，点空白处关闭。 */
export function ImageViewer({ gallery, images, index, anchorEl, onClose }: { gallery: Gallery; images: string[]; index: number; anchorEl: HTMLElement; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const track = useRef<HTMLDivElement>(null)
  const [at, setAt] = useState(index)
  useDismissLayer({ open: true, onClose, popoverRef: ref })
  useFloatingFocus({ open: true, popoverRef: ref, anchorEl, initial: '.ch-viewer' })
  useEffect(() => {
    ignoreSecondTap()
    return () => ignoreSecondTap(true)
  }, [])
  const go = (to: number, behavior: ScrollBehavior = 'smooth') => {
    const el = track.current
    if (el && images[to]) el.scrollTo({ left: to * el.clientWidth, behavior })
  }
  useLayoutEffect(() => { go(index, 'instant') }, [index])

  return createPortal(
    <div className="sp-layer">
      <div ref={ref} className="ch-viewer" role="dialog" aria-modal="true" aria-label="查看图片" tabIndex={-1}
        onKeyDown={e => {
          const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key]
          if (!step) return
          e.preventDefault()
          go(at + step)
        }}>
        <div className="ch-viewer-bar">
          {images.length > 1 && <>
            <Icon label="上一张" disabled={at === 0} onClick={() => go(at - 1)}><ChevronLeft size={18} /></Icon>
            <span>{at + 1} / {images.length}</span>
            <Icon label="下一张" disabled={at === images.length - 1} onClick={() => go(at + 1)}><ChevronRight size={18} /></Icon>
          </>}
          <span className="ch-grow" />
          <Icon label="关闭图片" onClick={onClose}><X size={18} /></Icon>
        </div>
        <div ref={track} className="ch-viewer-track" onScroll={e => setAt(Math.round(e.currentTarget.scrollLeft / e.currentTarget.clientWidth))}>
          {images.map((id, i) => <Slide key={id} gallery={gallery} id={id} label={`第 ${i + 1} 张图片`} shown={at === i} onClose={onClose} />)}
        </div>
      </div>
    </div>, document.body)
}

/** 放大后的宽度，以及点中的位置：在图片中的比例，和离左上角多远。 */
type Zoom = { width: number; x: number; y: number; left: number; top: number }

function Slide({ gallery, id, label, shown, onClose }: { gallery: Gallery; id: string; label: string; shown: boolean; onClose: () => void }) {
  const [url, lost] = useImageUrl(gallery, id)
  const [zoom, setZoom] = useState<Zoom | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const image = useRef<HTMLImageElement>(null)
  useEffect(() => { if (!shown) setZoom(null) }, [shown])
  // 放大后，点中的地方留在原处。
  useLayoutEffect(() => {
    const img = image.current
    if (zoom && img) box.current?.scrollTo(img.offsetLeft + zoom.x * img.offsetWidth - zoom.left, img.offsetTop + zoom.y * img.offsetHeight - zoom.top)
  }, [zoom])
  /** 放大到图片的一个像素对应屏幕的一个像素，至少放大一倍。 */
  const toggle = (e: MouseEvent<HTMLImageElement>) => {
    const img = e.currentTarget
    const rect = img.getBoundingClientRect()
    const outer = box.current!.getBoundingClientRect()
    setZoom(zoom ? null : {
      width: Math.max(img.naturalWidth / devicePixelRatio, rect.width * 2),
      x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height,
      left: e.clientX - outer.left, top: e.clientY - outer.top,
    })
  }
  return (
    <div ref={box} className="ch-slide" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      {url === null ? <p className="ch-muted">{MISSING}</p>
        : url && <img ref={image} src={url} alt={label} draggable={false} className={zoom ? 'is-zoomed' : ''} style={zoom ? { width: zoom.width } : undefined} onClick={toggle} onError={lost} />}
    </div>
  )
}
