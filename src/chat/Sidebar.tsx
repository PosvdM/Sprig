import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronsUpDown, Cloud, CloudAlert, CloudOff, MoreHorizontal, Pencil, Plus, RefreshCw, Search, Settings, Trash2, X } from 'lucide-react'
import type { Assistant, Engine, Snapshot, Topic, ViewProps } from '../contracts'
import { ActionMenuPopover, type ActionMenuItem } from '../shared/ActionMenuPopover'
import { ConfirmDialog } from '../shared/ConfirmDialog'
import { moveFocus, useDismissLayer, useFloatingFocus, useFloatingPosition, useViewportSheet } from '../shared/useFloatingPosition'
import { useMinute } from '../shared/useClock'
import { useLongPress } from '../shared/useLongPress'
import { Icon, isImeEnter, Sprig } from './parts'
import { SideDivider } from './SideDivider'
import { agoText } from './tree'

type Point = { x: number; y: number }
type Menu<T> = { item: T; point?: Point; anchorEl?: HTMLElement } | null

const nameOf = (a: Assistant) => a.name || '未命名助手'
const titleOf = (t: Topic) => t.title || '未命名话题'

const syncLabels: Record<ViewProps['syncState'], string> = { off: '同步未开启', syncing: '正在同步', ok: '已同步，点按再次同步', error: '同步失败，点按重试' }
const syncIcons = { off: CloudOff, syncing: RefreshCw, ok: Cloud, error: CloudAlert }

export function Sidebar({ asideRef, state, engine, assistants, assistant, topics, settings, sync, syncState, open, overlay, covered, width, onWidth, onClose }: Pick<ViewProps, 'settings' | 'sync' | 'syncState'> & {
  asideRef: RefObject<HTMLElement | null>
  state: Snapshot
  engine: Engine
  assistants: Assistant[]
  assistant: Assistant | undefined
  topics: Topic[]
  open: boolean
  /** 窄屏时侧栏是盖在聊天区上的抽屉。 */
  overlay: boolean
  /** 被浮动的分支面板盖住，不能获得焦点。 */
  covered: boolean
  /** 宽屏时用户选择的侧栏宽度，省略时使用默认宽度。 */
  width?: number
  onWidth: (width?: number) => void
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const [renaming, setRenaming] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<Topic | null>(null)
  const [topicMenu, setTopicMenu] = useState<Menu<Topic>>(null)

  const busyTopic = useMemo(
    () => state.generation && state.messages.find(m => m.id === state.generation?.messageId)?.topicId,
    [state.messages, state.generation],
  )

  const now = useMinute()
  const needle = query.trim().toLowerCase()
  const shown = useMemo(() => (needle ? topics.filter(t => t.title.toLowerCase().includes(needle)) : topics), [topics, needle])

  const longPress = useLongPress<Topic>((item, point) => setTopicMenu({ item, point }))

  const topicItems: ActionMenuItem[] = topicMenu ? [
    { id: 'rename', label: '重命名', icon: <Pencil size={14} />, onSelect: () => setRenaming(topicMenu.item.id) },
    {
      id: 'delete', label: topicMenu.item.id === busyTopic ? '正在生成回复，请先停止' : '删除话题', icon: <Trash2 size={14} />, danger: true,
      disabled: topicMenu.item.id === busyTopic, onSelect: () => setDeleting(topicMenu.item),
    },
  ] : []

  const finishRename = (topic: Topic, value: string) => {
    const title = value.trim()
    if (title && title !== topic.title) engine.renameTopic(topic.id, title)
    setRenaming(null)
  }

  /** 重命名时在输入框外按下。从输入框里选字拖到别的行再松开，不算点击别处。 */
  const outside = useRef(false)
  // 用键盘结束重命名后，焦点回到该话题。点别处而失焦时不抢回。
  const refocus = useRef<string | null>(null)
  useEffect(() => {
    if (renaming || !refocus.current) return
    asideRef.current?.querySelector<HTMLElement>(`[data-topic="${CSS.escape(refocus.current)}"]`)?.focus()
    refocus.current = null
  }, [renaming, asideRef])
  // 焦点放在侧栏本身，按 Tab 才到关闭按钮。滑动打开后由脚本聚焦按钮，浏览器会当成键盘操作，把它显示出来。
  useFloatingFocus({ open: overlay && open, popoverRef: asideRef, initial: '.ch-side' })

  const SyncIcon = syncIcons[syncState]

  return (
    <aside ref={asideRef} className={'ch-side' + (open ? ' is-open' : '')} aria-label="助手与话题" tabIndex={overlay ? -1 : undefined} inert={!open || covered}>
      {/* 触屏点遮罩或左滑收起。这个按钮留给键盘和读屏软件，平时不显示。 */}
      {overlay && <Icon label="关闭" className="ch-side-close" onClick={onClose}><X size={17} /></Icon>}
      <div className="ch-side-top">
        <button type="button" className="ch-new" disabled={!assistant}
          onClick={() => { engine.newTopic(); setQuery(''); if (overlay) onClose() }}>
          <Plus size={16} aria-hidden="true" />新话题
        </button>
        <label className="ch-search">
          <Search size={16} aria-hidden="true" />
          <input value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索话题" aria-label="搜索话题" />
          {query && <button type="button" aria-label="清除搜索" onClick={() => setQuery('')}><X size={14} /></button>}
        </label>
      </div>

      <nav className="ch-topics" aria-label="话题列表">
        {/* 重命名时点列表里的别处，先完成这次点击再改名。按下时就改名的话，这个话题马上移到最前，松开时已不在原来那一行上。 */}
        <ul onMouseDown={e => { outside.current = !!renaming && !(e.target instanceof HTMLInputElement); if (outside.current) e.preventDefault() }}
          onClick={() => { if (outside.current) asideRef.current?.querySelector<HTMLElement>('.ch-rename')?.blur() }}>
          {shown.map(t => (
            <li key={t.id} className={'ch-topic' + (t.id === state.topicId ? ' is-on' : '')}
              onContextMenu={e => { if (renaming === t.id) return; e.preventDefault(); setTopicMenu({ item: t, point: { x: e.clientX, y: e.clientY } }) }}>
              {renaming === t.id ? (
                <input className="ch-rename" defaultValue={t.title} autoFocus aria-label="话题名称" maxLength={120}
                  onFocus={e => e.target.select()}
                  onKeyDown={e => {
                    if (e.key === 'Escape') { e.stopPropagation(); refocus.current = t.id; setRenaming(null) }
                    // 焦点随后移到话题按钮，不拦下的话，同一次回车会点中它，切换到这个话题。
                    if (e.key === 'Enter' && !isImeEnter(e)) { e.preventDefault(); refocus.current = t.id; finishRename(t, e.currentTarget.value) }
                  }}
                  onBlur={e => finishRename(t, e.target.value)} />
              ) : (
                <>
                  <button type="button" className="ch-topic-main" data-topic={t.id} title={titleOf(t)} aria-current={t.id === state.topicId}
                    onClick={() => {
                      if (longPress.consumeSuppressedClick(t.id)) return
                      engine.chooseTopic(t.id)
                      if (overlay) onClose()
                    }}
                    {...longPress.bind(t.id, t)}>
                    <span className="ch-topic-title">{titleOf(t)}</span>
                    <span className="ch-topic-end">{t.id === busyTopic ? <span className="ch-topic-busy" title="正在生成回复" /> : agoText(t.updated, now)}</span>
                  </button>
                  <Icon label={`话题操作 ${titleOf(t)}`} active={topicMenu?.item.id === t.id}
                    onClick={e => { const anchorEl = e.currentTarget; setTopicMenu(now => (now?.anchorEl === anchorEl ? null : { item: t, anchorEl })) }}>
                    <MoreHorizontal size={16} />
                  </Icon>
                </>
              )}
            </li>
          ))}
        </ul>
        {!shown.length && <p className="ch-side-empty">{needle ? '没有匹配的话题' : '还没有话题'}</p>}
      </nav>

      <div className="ch-side-foot">
        <AssistantSwitcher assistants={assistants} assistant={assistant} settings={settings} onChoose={id => { setQuery(''); engine.chooseAssistant(id) }} />
        <Icon label={syncLabels[syncState]} className={'ch-sync is-' + syncState} disabled={syncState === 'syncing'} onClick={sync}>
          <SyncIcon size={17} className={syncState === 'syncing' ? 'ch-spin' : ''} />
        </Icon>
        <Icon label="设置" onClick={() => settings()}><Settings size={17} /></Icon>
      </div>

      {!overlay && <SideDivider width={width} onChange={onWidth} />}

      <ActionMenuPopover open={Boolean(topicMenu)} label="话题操作菜单" header={topicMenu ? titleOf(topicMenu.item) : undefined}
        anchorEl={topicMenu?.anchorEl} anchorPoint={topicMenu?.point} align={topicMenu?.anchorEl ? 'end' : 'start'}
        items={topicItems} onClose={() => setTopicMenu(null)} />
      {deleting && (
        <ConfirmDialog title="删除这个话题？" body={`「${titleOf(deleting)}」及其中的全部消息将被删除。`} action="删除"
          disabled={deleting.id === busyTopic} onConfirm={() => engine.deleteTopic(deleting.id)} onClose={() => setDeleting(null)} />
      )}
    </aside>
  )
}

function AssistantSwitcher({ assistants, assistant, settings, onChoose }: Pick<ViewProps, 'settings'> & {
  assistants: Assistant[]
  assistant: Assistant | undefined
  onChoose: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [menu, setMenu] = useState<Menu<Assistant>>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const asSheet = useViewportSheet()
  const style = useFloatingPosition({ open, anchorEl: triggerRef.current, popoverRef, asSheet, preferredPlacement: 'top' })
  useDismissLayer({ open, onClose: () => setOpen(false), popoverRef, triggerRef })
  useFloatingFocus({ open, popoverRef, anchorEl: triggerRef.current, initial: '.ch-asst.is-on .ch-asst-main' })

  // 菜单叠在列表上，列表保持打开。长按时手指还在屏幕上，收起列表会让后续的点击和 contextmenu 落到下面的话题上。
  const openMenu = (item: Assistant, point: Point) => setMenu({ item, point })
  const longPress = useLongPress<Assistant>(openMenu)
  const edit = (id?: string) => { setOpen(false); settings('assistants', id) }

  if (!assistants.length) {
    return <button type="button" className="ch-asst-current" onClick={() => edit()}><Sprig size={24} /><span className="ch-asst-name">添加助手</span><Plus size={15} /></button>
  }
  return (
    <>
      <button ref={triggerRef} type="button" className={'ch-asst-current' + (open ? ' is-open' : '')} aria-haspopup="dialog" aria-expanded={open}
        aria-label={`切换助手，当前 ${assistant ? nameOf(assistant) : '未选择'}`}
        onClick={() => { if (assistant && longPress.consumeSuppressedClick(assistant.id)) return; setOpen(o => !o) }}
        onContextMenu={e => { e.preventDefault(); if (assistant) openMenu(assistant, { x: e.clientX, y: e.clientY }) }}
        {...(assistant && longPress.bind(assistant.id, assistant))}>
        <Sprig size={24} />
        <span className="ch-asst-name">{assistant ? nameOf(assistant) : '选择助手'}</span>
        <ChevronsUpDown size={14} aria-hidden="true" />
      </button>
      {open && createPortal(
        <div className="sp-layer">
          {asSheet && <div className="sp-sheet-scrim" onClick={() => setOpen(false)} aria-hidden="true" />}
          <div ref={popoverRef} className={'sp-pop is-assistants' + (asSheet ? ' is-sheet' : '')} style={style} role="dialog" aria-label="切换助手" aria-modal={asSheet || undefined}>
            {asSheet && <div className="sp-sheet-handle" aria-hidden="true" />}
            <div className="sp-pop-body" onKeyDown={e => moveFocus(e, '.ch-asst-main')}>
              {assistants.map(a => {
                const on = a.id === assistant?.id
                return (
                  <div key={a.id} className={'ch-asst' + (on ? ' is-on' : '')}
                    onContextMenu={e => { e.preventDefault(); openMenu(a, { x: e.clientX, y: e.clientY }) }}>
                    <button type="button" className="ch-asst-main" aria-current={on}
                      onClick={() => { if (longPress.consumeSuppressedClick(a.id)) return; setOpen(false); if (!on) onChoose(a.id) }}
                      {...longPress.bind(a.id, a)}>
                      <span className="ch-asst-mark" aria-hidden="true">{on ? <Check size={14} strokeWidth={2.4} /> : nameOf(a).slice(0, 1)}</span>
                      <span className="ch-asst-text">
                        <span className="ch-asst-name">{nameOf(a)}</span>
                        <small>{a.model.split('/').at(-1) || '未设默认模型'}</small>
                      </span>
                    </button>
                    <Icon label={`编辑助手 ${nameOf(a)}`} onClick={() => edit(a.id)}><Pencil size={14} /></Icon>
                  </div>
                )
              })}
            </div>
            <div className="sp-pop-foot">
              <button type="button" className="sp-pop-foot-btn" onClick={() => edit()}><Settings size={14} aria-hidden="true" />管理助手</button>
            </div>
          </div>
        </div>, document.body)}
      <ActionMenuPopover open={Boolean(menu)} label="助手操作菜单" header={menu ? nameOf(menu.item) : undefined} anchorPoint={menu?.point} align="start"
        items={menu ? [{ id: 'edit', label: '编辑助手', icon: <Pencil size={14} />, onSelect: () => edit(menu.item.id) }] : []}
        onClose={() => setMenu(null)} />
    </>
  )
}
