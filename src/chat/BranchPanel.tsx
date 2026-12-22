import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { GitBranch, LocateFixed, X } from 'lucide-react'
import type { Message } from '../contracts'
import { useFloatingFocus } from '../shared/useFloatingPosition'
import { Icon } from './parts'
import { layout, preview, type Branch, type BranchRow, type Conversation } from './tree'

/** 只在纵向滚动分支树，保持左侧连线可见；scrollIntoView 会同时横向滚动。 */
export function treeScroll(id: string, center: boolean, smooth = false) {
  const el = document.getElementById('ch-t-' + id)
  const box = el?.closest<HTMLElement>('.ch-tree-body')
  if (!el || !box) return null
  const r = el.getBoundingClientRect()
  const b = box.getBoundingClientRect()
  const top = box.scrollTop + r.top - b.top
  let next = box.scrollTop
  if (center) next = top - (box.clientHeight - r.height) / 2
  else if (r.top < b.top) next = top - 8
  else if (r.bottom > b.bottom) next = top - box.clientHeight + r.height + 8
  box.scrollTo({ top: next, behavior: smooth ? 'smooth' : 'auto' })
  return el
}

const statusText = (m: Message) => ({ pending: '生成中', error: '出错', cancelled: '已停止', done: '' })[m.status]

export function BranchPanel({ conv, leaves, open, overlay, anchorEl, busy, onPick, onLocate, onClose }: {
  conv: Conversation
  leaves: number
  open: boolean
  /** 浮在聊天区上，而不是并排显示。 */
  overlay: boolean
  /** 面板关闭后焦点回到这里。 */
  anchorEl: HTMLElement | null
  busy: boolean
  onPick: (id: string, onPath: boolean) => void
  /** 在聊天区定位一条消息。 */
  onLocate: (id: string) => void
  onClose: () => void
}) {
  const topicId = conv.topic?.id
  const leafId = conv.topic?.leafId ?? null
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const branches = useMemo(() => layout(conv, expanded), [conv, expanded])
  useEffect(() => { setExpanded(new Set()) }, [topicId])
  const asideRef = useRef<HTMLElement>(null)
  useFloatingFocus({ open: overlay && open, popoverRef: asideRef, anchorEl, initial: '[aria-label="收起分支树"]' })

  // 打开面板或切换分支后，把当前末端滚到树的可见范围内。
  useEffect(() => {
    if (!open || !leafId) return
    const t = window.setTimeout(() => treeScroll(leafId, false), 220)
    return () => window.clearTimeout(t)
  }, [open, leafId])

  // 每行左侧的竖线分上下两半：上半连到上一行，下半连到下一行或下一层分叉；在当前路径上的线段为绿色。
  const renderRow = (r: BranchRow, i: number, b: Branch): ReactNode => {
    const next = b.rows[i + 1]
    const down = Boolean(next) || b.fork.length > 0
    const downOn = next ? next.onPath : b.fork.some(c => c.onPath)
    const spine = <>
      {i > 0 && <span className={'ch-up' + (r.onPath ? ' is-on' : '')} aria-hidden="true" />}
      {down && <span className={'ch-down' + (r.onPath && downOn ? ' is-on' : '')} aria-hidden="true" />}
    </>
    if (r.kind === 'gap') {
      return (
        <div key={'g' + r.key} className={'ch-row is-gap' + (r.onPath ? ' is-path' : '')}>
          {spine}
          <button type="button" className="ch-row-btn" onClick={() => setExpanded(s => new Set(s).add(r.key))} aria-label={`展开中间的 ${r.ids.length} 条消息`}>
            <span className="ch-dot is-gap" aria-hidden="true" />
            <span className="ch-row-text">{r.ids.length} 条消息</span>
            <span className="ch-row-more">展开</span>
          </button>
        </div>
      )
    }
    const m = r.message
    const head = i === 0 && b.total > 1
    const status = statusText(m)
    const label = [m.role === 'user' ? '我' : '助手', head && `第 ${b.index + 1} 个版本，共 ${b.total} 个`, r.forks && `此处分出 ${r.forks} 个版本`, r.leaf && '当前位置', status, preview(m.text, 60)].filter(Boolean).join('，')
    return (
      <div key={m.id} className={'ch-row' + (r.onPath ? ' is-path' : '') + (r.leaf ? ' is-leaf' : '')}>
        {spine}
        <button type="button" id={'ch-t-' + m.id} className="ch-row-btn" disabled={busy && !r.onPath} aria-label={label} aria-current={r.leaf ? 'location' : undefined}
          title={busy && !r.onPath ? '正在生成回复，暂不可切换分支' : preview(m.text, 120)} onClick={() => onPick(m.id, r.onPath)}>
          <span className={'ch-dot is-' + m.role} aria-hidden="true" />
          {head && <span className="ch-row-ver">{b.index + 1}/{b.total}</span>}
          <span className="ch-row-text">{preview(m.text, 48)}</span>
          {status && <span className={'ch-row-flag is-' + m.status}>{status}</span>}
          {r.leaf && <span className="ch-row-here">当前</span>}
        </button>
      </div>
    )
  }

  // 分叉的每个子分支用一段圆角拐线接到父节点；父节点的竖线一直延伸到最后一个子分支。
  const renderBranch = (b: Branch, forked: boolean, railOn: boolean, last: boolean): ReactNode => (
    <li key={b.id} className="ch-br">
      {forked && <span className={'ch-elbow' + (b.onPath ? ' is-on' : '')} aria-hidden="true" />}
      {forked && !last && <span className={'ch-rail' + (railOn ? ' is-on' : '')} aria-hidden="true" />}
      {b.rows.map((r, i) => renderRow(r, i, b))}
      {b.fork.length > 0 && renderFork(b.fork)}
    </li>
  )
  const renderFork = (list: Branch[]): ReactNode => {
    const on = list.findIndex(c => c.onPath)
    return <ul className="ch-fork">{list.map((c, i) => renderBranch(c, true, on > i, i === list.length - 1))}</ul>
  }

  return (
    <aside ref={asideRef} className={'ch-tree' + (open ? ' is-open' : '')} aria-label="分支树" inert={!open}>
      <div className="ch-tree-head">
        <h2>分支</h2>
        <span>{conv.count} 条消息{leaves > 1 ? `，${leaves} 条分支` : ''}</span>
        <Icon label="定位当前位置" disabled={!leafId} onClick={() => { if (leafId) { treeScroll(leafId, true, true); onLocate(leafId) } }}><LocateFixed size={16} /></Icon>
        <Icon label="收起分支树" onClick={onClose}><X size={16} /></Icon>
      </div>
      <div className="ch-tree-body">
        {!branches.length ? <p className="ch-side-empty"><GitBranch size={16} aria-hidden="true" />发送消息后，这里显示对话的分支</p>
          : <ul className="ch-btree">{branches.length === 1 ? renderBranch(branches[0], false, false, true) : (
            <li className="ch-br">
              <div className="ch-row is-origin is-path"><span className="ch-down is-on" aria-hidden="true" /><span className="ch-row-btn"><span className="ch-dot is-origin" aria-hidden="true" /><span className="ch-row-text">开头有 {branches.length} 个版本</span></span></div>
              {renderFork(branches)}
            </li>
          )}</ul>}
      </div>
    </aside>
  )
}
