import { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'

interface RenameTopicDialogProps {
  initialTitle: string
  onCancel: () => void
  onConfirm: (nextTitle: string) => void
}

export function RenameTopicDialog({
  initialTitle,
  onCancel,
  onConfirm,
}: RenameTopicDialogProps) {
  const [value, setValue] = useState(initialTitle)
  const inputRef = useRef<HTMLInputElement>(null)
  const composingRef = useRef(false)

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.focus()
    el.select()
  }, [])

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault()
        onCancel()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onCancel])

  const trimmed = value.trim()

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!trimmed) return
    onConfirm(trimmed)
  }

  return (
    <div
      className="sn-modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel()
      }}
    >
      <div
        className="sn-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sn-rename-title"
      >
        <div className="sn-modal-head">
          <h2 id="sn-rename-title" className="sn-modal-title">重命名话题</h2>
          <button type="button" className="sn-icon-btn" onClick={onCancel} aria-label="关闭">
            <X size={16} strokeWidth={1.7} />
          </button>
        </div>
        <form onSubmit={handleSubmit}>
          <div className="sn-modal-body">
            <label className="sn-modal-label" htmlFor="sn-rename-input">
              输入新的话题名称，确认后生效
            </label>
            <input
              id="sn-rename-input"
              ref={inputRef}
              type="text"
              className="sn-modal-input"
              value={value}
              maxLength={120}
              onChange={(e) => setValue(e.target.value)}
              onCompositionStart={() => {
                composingRef.current = true
              }}
              onCompositionEnd={() => {
                composingRef.current = false
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229)) {
                  e.preventDefault()
                }
              }}
              placeholder="话题标题"
            />
          </div>
          <div className="sn-modal-foot">
            <button type="button" className="sn-btn sn-btn-ghost" onClick={onCancel}>
              取消
            </button>
            <button type="submit" className="sn-btn sn-btn-primary" disabled={!trimmed}>
              确认重命名
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

interface DeleteTopicDialogProps {
  topicTitle: string
  onCancel: () => void
  onConfirm: () => void
}

export function DeleteTopicDialog({
  topicTitle,
  onCancel,
  onConfirm,
}: DeleteTopicDialogProps) {
  const cancelBtnRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    cancelBtnRef.current?.focus()
  }, [])

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault()
        onCancel()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onCancel])

  return (
    <div
      className="sn-modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel()
      }}
    >
      <div
        className="sn-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sn-delete-title"
      >
        <div className="sn-modal-head">
          <h2 id="sn-delete-title" className="sn-modal-title">删除话题</h2>
          <button type="button" className="sn-icon-btn" onClick={onCancel} aria-label="关闭">
            <X size={16} strokeWidth={1.7} />
          </button>
        </div>
        <div className="sn-modal-body">
          <p className="sn-modal-desc">
            确认删除话题「{topicTitle || '未命名话题'}」？删除后该话题及其分支记录将从列表中移除。
          </p>
        </div>
        <div className="sn-modal-foot">
          <button
            ref={cancelBtnRef}
            type="button"
            className="sn-btn sn-btn-ghost"
            onClick={onCancel}
          >
            取消
          </button>
          <button type="button" className="sn-btn sn-btn-danger" onClick={onConfirm}>
            确认删除
          </button>
        </div>
      </div>
    </div>
  )
}
