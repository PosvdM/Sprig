import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Search } from 'lucide-react'
import type { ModelListing } from '../contracts'
import { Modal } from '../shared/ConfirmDialog'
import { useMedia } from '../shared/useMedia'

export type ModelChange = { add: string[]; remove: string[] }

/** 从服务商列出的模型中选择要使用的。已添加的预先勾选，取消勾选就从列表中移除。 */
export function PickModels({ listing, added, onPick, onClose }: {
  listing: ModelListing
  /** 服务商已有的模型，包括手动填写、服务商没有列出的。 */
  added: string[]
  onPick: (change: ModelChange) => void
  onClose: () => void
}) {
  // 已添加的排在前面。顺序和增减都以打开时为准，勾选时或同步改动列表后，各行不会移位。
  const [start] = useState(added)
  const [listed] = useState(() => new Set(listing.models))
  const [all] = useState(() => [...new Set([...added, ...listing.models])])
  const [picked, setPicked] = useState(() => new Set(added))
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const shown = needle ? all.filter(id => id.toLowerCase().includes(needle)) : all
  const every = shown.length > 0 && shown.every(id => picked.has(id))
  const mark = (ids: string[], on: boolean) => setPicked(now => {
    const next = new Set(now)
    for (const id of ids) on ? next.add(id) : next.delete(id)
    return next
  })

  const touch = useMedia('(hover: none) and (pointer: coarse)')
  /** 横屏的手机很矮，按钮和搜索框排在同一行。 */
  const low = useMedia('(max-height: 480px) and (min-width: 480px)')
  const list = useRef<HTMLDivElement>(null)
  // 触屏上让窗口打开时聚焦列表。聚焦搜索框的话，一打开就弹出键盘。
  useLayoutEffect(() => { list.current!.toggleAttribute('autofocus', touch) }, []) // eslint-disable-line react-hooks/exhaustive-deps
  // 搜索后结果变少，列表仍占原来的高度，窗口不会一边打字一边变矮。
  useEffect(() => { list.current!.style.flexBasis = list.current!.scrollHeight + 'px' }, [])

  const actions = (close: () => void) => <>
    <span className="sp-pick-count" role="status">已选 {picked.size} 个</span>
    <button type="button" className="sp-btn" onClick={close}>取消</button>
    <button type="button" className="sp-btn is-solid" onClick={() => {
      onPick({ add: all.filter(id => picked.has(id) && !start.includes(id)), remove: start.filter(id => !picked.has(id)) })
      close()
    }}>确定</button>
  </>

  return (
    <Modal className="is-models" title="选择模型" body={`服务商列出了 ${listing.models.length} 个模型，勾选要使用的。取消勾选会从列表中移除。`} onClose={onClose}>
      {close => <>
        <div className="sp-pick-bar">
          <label className="sp-pick-search">
            <Search size={16} aria-hidden="true" />
            <input value={query} spellCheck={false} placeholder="搜索模型" aria-label="搜索模型" onChange={e => setQuery(e.target.value)} />
          </label>
          <button type="button" className="sp-btn" disabled={!shown.length} onClick={() => mark(shown, !every)}>{every ? '全不选' : '全选'}</button>
          {low && actions(close)}
        </div>
        <div ref={list} className="sp-pick-list" role="group" aria-label="模型" tabIndex={-1}>
          {shown.map(id => (
            <label key={id}>
              <input type="checkbox" checked={picked.has(id)} onChange={e => mark([id], e.target.checked)} />
              <span>{id}</span>
              {!listed.has(id) && <small>服务商未列出</small>}
            </label>
          ))}
          {!shown.length && <p>没有匹配的模型</p>}
        </div>
        {!low && <div className="sp-confirm-actions">{actions(close)}</div>}
      </>}
    </Modal>
  )
}
