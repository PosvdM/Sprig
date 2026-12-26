import type { ReactNode } from 'react'
import { AlignLeft, ChevronLeft, ChevronRight, Columns2 } from 'lucide-react'
import type { AnswerView, Message } from '../contracts'

/**
 * 同级版本的切换器，数字打开版本列表。传入 `onView` 时带「并排」「单独」按钮。
 * `data-switch` 是上级消息的 id，切换后聊天区靠它把切换器留在原来的屏幕位置。
 */
export function VersionSwitch({ message, versions, busy, view, onStep, onList, onView }: {
  /** 当前选中的版本。 */
  message: Message
  versions: Message[]
  busy: boolean
  view: AnswerView
  onStep: (id: string) => void
  onList: (anchorEl: HTMLElement) => void
  onView?: (view: AnswerView) => void
}) {
  const index = Math.max(0, versions.findIndex(v => v.id === message.id))
  const step = (by: -1 | 1, label: string, icon: ReactNode) => (
    <button type="button" aria-label={label} title={busy ? '正在生成回复，暂不可切换版本' : label} disabled={busy || !versions[index + by]}
      onClick={() => onStep(versions[index + by].id)}>{icon}</button>
  )
  const side = view === 'side'
  return (
    <span className="ch-switch" data-switch={message.parentId ?? ''}>
      <span className="ch-ver" role="group" aria-label={`版本 ${index + 1}/${versions.length}`}>
        {step(-1, '上一版本', <ChevronLeft size={14} />)}
        <button type="button" className="ch-ver-num" title="打开版本列表" aria-haspopup="dialog"
          aria-label={`第 ${index + 1} 个版本，共 ${versions.length} 个，打开版本列表`} onClick={e => onList(e.currentTarget)}>
          {index + 1} / {versions.length}
        </button>
        {step(1, '下一版本', <ChevronRight size={14} />)}
      </span>
      {onView && (
        <button type="button" className="ch-view" title={side ? '只显示选中的回答' : '并排显示全部回答'} onClick={() => onView(side ? 'single' : 'side')}>
          {side ? <AlignLeft size={14} aria-hidden="true" /> : <Columns2 size={14} aria-hidden="true" />}{side ? '单独' : '并排'}
        </button>
      )}
    </span>
  )
}
