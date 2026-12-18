import { useEffect, useMemo, useRef } from 'react'
import { Crosshair, X } from 'lucide-react'
import { BranchTwigIcon } from '../icons'
import { flattenTreeRows, summarizeText, type TopicTree, type TreeNodeRow } from '../tree'

interface BranchTreePanelProps {
  open: boolean
  busy: boolean
  tree: TopicTree
  onClose: () => void
  onSelectNode: (messageId: string, isOnActivePath: boolean) => void
  onLocateActiveLeaf: () => void
}

const LANE_STEP = 16
const LANE_ORIGIN = 12
const NODE_Y = 24

function laneX(lane: number): number {
  return LANE_ORIGIN + lane * LANE_STEP
}

function TreeRailSvg({ row, maxLane }: { row: TreeNodeRow; maxLane: number }) {
  const width = Math.max(28, LANE_ORIGIN * 2 + maxLane * LANE_STEP)
  const cx = laneX(row.lane)
  const hasParent = row.parentLane !== null
  const parentX = hasParent ? laneX(row.parentLane!) : cx
  const isForked = hasParent && row.parentLane !== row.lane

  return (
    <>
      {/* Fixed-height upper segment so cubic branch curves land pixel-exact on (cx, NODE_Y) */}
      <svg
        className="sn-tree-svg-top"
        width={width}
        height={NODE_Y}
        viewBox={`0 0 ${width} ${NODE_Y}`}
        aria-hidden="true"
      >
        {row.activeLanesBefore.map((g) => {
          const x = laneX(g.lane)
          // Avoid double-drawing the parent trunk when this last sibling terminates the fork at NODE_Y.
          if (isForked && g.lane === row.parentLane && row.isLastChild) {
            return null
          }
          return (
            <line
              key={`b-${g.lane}`}
              x1={x}
              y1={0}
              x2={x}
              y2={NODE_Y}
              className={g.active ? 'sn-rail-line is-active' : 'sn-rail-line'}
            />
          )
        })}

        {hasParent && !isForked && (
          <line
            x1={cx}
            y1={0}
            x2={cx}
            y2={NODE_Y}
            className={row.isActive ? 'sn-rail-line is-active' : 'sn-rail-line'}
          />
        )}

        {isForked && (
          <path
            d={`M ${parentX} 0 C ${parentX} ${NODE_Y * 0.68}, ${cx} ${NODE_Y * 0.34}, ${cx} ${NODE_Y}`}
            fill="none"
            className={row.isActive ? 'sn-rail-line is-active' : 'sn-rail-line'}
          />
        )}
      </svg>

      {/* Pure-vertical lower continuation rails from NODE_Y to row bottom */}
      {row.activeLanesAfter.length > 0 && (
        <svg
          className="sn-tree-svg-bottom"
          width={width}
          viewBox={`0 0 ${width} 10`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          {row.activeLanesAfter.map((g) => {
            const x = laneX(g.lane)
            return (
              <line
                key={`a-${g.lane}`}
                x1={x}
                y1={0}
                x2={x}
                y2={10}
                className={g.active ? 'sn-rail-line is-active' : 'sn-rail-line'}
              />
            )
          })}
        </svg>
      )}
    </>
  )
}

export function BranchTreePanel({
  open,
  busy,
  tree,
  onClose,
  onSelectNode,
  onLocateActiveLeaf,
}: BranchTreePanelProps) {
  const rows = useMemo(() => flattenTreeRows(tree), [tree])
  const maxLane = useMemo(
    () => rows.reduce((acc, r) => Math.max(acc, r.lane), 0),
    [rows]
  )
  const activeLeafRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => {
      activeLeafRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }, 60)
    return () => window.clearTimeout(timer)
  }, [open, tree.leafId])

  if (!open) return null

  return (
    <>
      <div
        className="sn-drawer-backdrop sn-tree-backdrop"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside className="sn-tree-panel" aria-label="对话分支树">
        <div className="sn-tree-head">
          <div className="sn-tree-head-left">
            <BranchTwigIcon width={16} height={16} className="sn-tree-head-icon" />
            <div className="sn-tree-head-text">
              <span className="sn-tree-title">分支树</span>
              {tree.totalMessages > 0 && (
                <span className="sn-tree-stats">
                  {tree.totalMessages} 条消息 · {tree.branchCount} 条分支
                </span>
              )}
            </div>
          </div>
          <div className="sn-tree-head-actions">
            {tree.leafId && (
              <button
                type="button"
                className="sn-icon-btn"
                onClick={() => {
                  activeLeafRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
                  onLocateActiveLeaf()
                }}
                title="定位到当前分支末端"
                aria-label="定位到当前分支末端"
              >
                <Crosshair size={15} strokeWidth={1.75} />
              </button>
            )}
            <button
              type="button"
              className="sn-icon-btn"
              onClick={onClose}
              title="收起分支树"
              aria-label="收起分支树"
            >
              <X size={16} strokeWidth={1.75} />
            </button>
          </div>
        </div>

        <div className="sn-tree-body">
          {rows.length === 0 ? (
            <div className="sn-tree-empty">当前话题还没有消息节点。</div>
          ) : (
            <div className="sn-tree-list" role="tree" aria-label="消息节点">
              {rows.map((row) => {
                const { message } = row
                const cx = laneX(row.lane)
                const railWidth = Math.max(28, LANE_ORIGIN * 2 + maxLane * LANE_STEP)
                const statusLabel =
                  message.status === 'pending'
                    ? '生成中'
                    : message.status === 'error'
                      ? '失败'
                      : message.status === 'cancelled'
                        ? '已停止'
                        : null

                const branchSwitchBlocked = busy && !row.isActive
                return (
                  <button
                    key={message.id}
                    ref={row.isActiveLeaf ? activeLeafRef : undefined}
                    type="button"
                    role="treeitem"
                    aria-selected={row.isActive}
                    disabled={branchSwitchBlocked}
                    title={branchSwitchBlocked ? '正在生成回复，暂不可切换分支' : undefined}
                    className={`sn-tree-row${row.isActive ? ' is-active' : ''}${
                      row.isActiveLeaf ? ' is-leaf' : ''
                    }`}
                    onClick={() => {
                      if (branchSwitchBlocked) return
                      onSelectNode(message.id, row.isActive)
                    }}
                  >
                    <span className="sn-tree-rail" style={{ width: railWidth }}>
                      <TreeRailSvg row={row} maxLane={maxLane} />
                      <span
                        className={`sn-tree-node-dot is-${message.role}${
                          row.isActive ? ' is-active' : ''
                        }${row.isActiveLeaf ? ' is-leaf' : ''}`}
                        style={{ left: cx, top: NODE_Y }}
                        aria-hidden="true"
                      />
                    </span>

                    <span className="sn-tree-card">
                      <span className="sn-tree-card-meta">
                        <span className={`sn-tree-role is-${message.role}`}>
                          {message.role === 'user' ? '你' : '回复'}
                        </span>
                        {row.siblingCount > 1 && (
                          <span className="sn-tree-ver">
                            {row.siblingIndex + 1}/{row.siblingCount}
                          </span>
                        )}
                        {statusLabel && (
                          <span className={`sn-tree-status is-${message.status}`}>
                            {statusLabel}
                          </span>
                        )}
                        {row.isActiveLeaf && <span className="sn-tree-current">当前</span>}
                      </span>
                      <span className="sn-tree-snippet">{summarizeText(message.text, 54)}</span>
                    </span>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      </aside>
    </>
  )
}
