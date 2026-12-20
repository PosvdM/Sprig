import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import type { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  ArrowDown, ArrowUp, Check, ChevronDown, ChevronLeft, ChevronRight, CloudOff, Copy, CopyPlus,
  GitBranch, Layers, LocateFixed, Menu, MoreHorizontal, Pencil, Plus, RefreshCw, RotateCcw, Search,
  Settings, Sparkles, Square, Trash2, X,
} from 'lucide-react'
import type { Assistant, Message, Mode, ModelChoice, ViewProps } from '../contracts'
import { ActionMenuPopover, type ActionMenuItem } from '../shared/ActionMenuPopover'
import { providerNameFor, resolveEffectiveModel } from '../shared/modelChoice'
import { ReasoningPicker } from '../shared/ReasoningPicker'
import { ModelPickerPopover } from '../shared/ModelPickerPopover'
import { PendingState } from '../shared/PendingState'
import { useLongPress } from '../shared/useLongPress'
import { VersionListPopover } from '../shared/VersionListPopover'
import {
  ContextButton,
  DeleteMessage,
  MessageGroup,
  MessageTime,
  replyError,
  RetryQuestionButton,
  UnansweredQuestionHint,
} from '../shared/MessageActions'
import { conversation, layout, leafCount, preview, redactText } from './tree'
import type { Branch, BranchRow } from './tree'
import sprigAppIcon from '../assets/sprig-app.svg'
import sprigAppSmallIcon from '../assets/sprig-app-small.svg'
import './opus.css'

/** Sprig 樱花品牌标识，大尺寸使用精细版，小尺寸使用加粗优化版。 */
function Sprig({ size = 18 }: { size?: number }) {
  const src = size >= 40 ? sprigAppIcon : sprigAppSmallIcon
  return (
    <img
      className="op-sprig"
      src={src}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
    />
  )
}

const SAFE_LINK = /^(https?:|mailto:)/i

const markdown: Components = {
  a: ({ href, children }) =>
    href && SAFE_LINK.test(href)
      ? <a href={href} target="_blank" rel="noopener noreferrer nofollow" title={href}>{children}</a>
      : <span className="op-deadlink">{children}</span>,
  img: ({ alt }) => <span className="op-imgalt">［图片{alt ? `：${alt}` : ''}］</span>,
}

function Markdown({ text }: { text: string }) {
  return <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={markdown}>{text}</ReactMarkdown>
}

function useNarrow(query: string) {
  const [on, setOn] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches)
  useEffect(() => {
    const mq = window.matchMedia(query)
    const fn = () => setOn(mq.matches)
    fn()
    mq.addEventListener('change', fn)
    return () => mq.removeEventListener('change', fn)
  }, [query])
  return on
}

function isImeEnter(e: ReactKeyboardEvent) {
  return e.nativeEvent.isComposing || e.keyCode === 229
}

function Icon({ label, onClick, children, active, disabled, className }: {
  label: string
  onClick?: (e: ReactMouseEvent<HTMLButtonElement>) => void
  children: ReactNode
  active?: boolean
  disabled?: boolean
  className?: string
}) {
  return (
    <button
      type="button"
      className={'op-icon' + (active ? ' is-on' : '') + (className ? ' ' + className : '')}
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
    >
      {children}
    </button>
  )
}

type Confirm = { title: string; body: string; action: string; run: () => void }
type RetryPickerState = { message: Message; anchorEl: HTMLElement } | null
type VersionPopoverState = { activeId: string; messageId: string; siblings: Message[]; anchorEl: HTMLElement; align?: 'start' | 'end' } | null
type MessageMenuState = { activeId: string; message: Message; siblings: Message[]; anchorEl: HTMLElement; canRetryUser?: boolean } | null
type AssistantMenuState = { assistant: Assistant; point: { x: number; y: number } } | null

/** 只在纵向滚动分支树，保持左侧连线可见；scrollIntoView 会同时横向滚动。 */
function treeScroll(id: string, center: boolean, smooth = false) {
  const el = document.getElementById('op-t-' + id)
  const box = el?.closest<HTMLElement>('.op-tree-body')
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

/**
 * 软键盘只缩小可视区域时（iOS、Android Chrome 默认行为），把整个界面压到可视区域内，
 * 输入栏贴在键盘上方，顶栏不被推出屏幕。布局本身会随键盘缩小时（Android WebView
 * adjustResize）差值为 0，不做处理；双指缩放时也不处理。
 */
function useKeyboardFit(ref: { current: HTMLElement | null }) {
  useEffect(() => {
    const vv = window.visualViewport
    const el = ref.current
    if (!vv || !el) return
    const fit = () => {
      const full = document.documentElement.clientHeight
      if (Math.abs(vv.scale - 1) < 0.01 && full - vv.height > 80) {
        el.style.height = vv.height + 'px'
        el.style.transform = `translateY(${vv.offsetTop}px)`
      } else {
        el.style.height = ''
        el.style.transform = ''
      }
    }
    vv.addEventListener('resize', fit)
    vv.addEventListener('scroll', fit)
    fit()
    return () => {
      vv.removeEventListener('resize', fit)
      vv.removeEventListener('scroll', fit)
      el.style.height = ''
      el.style.transform = ''
    }
  }, [ref])
}

export default function OpusView({ state, engine, theme, settings, sync, syncState }: ViewProps) {
  const assistants = useMemo(() => state.assistants.filter(a => !a.deleted), [state.assistants])
  const liveProviders = useMemo(() => state.providers.filter(p => !p.deleted), [state.providers])
  const assistant = assistants.find(a => a.id === state.assistantId)
  const topics = useMemo(
    () => state.topics.filter(t => !t.deleted && t.assistantId === state.assistantId).sort((a, b) => b.updated - a.updated),
    [state.topics, state.assistantId],
  )
  const conv = useMemo(() => conversation(state), [state])
  const { topic, path } = conv
  const effectiveModel = useMemo(
    () => resolveEffectiveModel(assistant, topic, liveProviders),
    [assistant, topic, liveProviders],
  )

  const mobile = useNarrow('(max-width: 760px)')
  const compact = useNarrow('(max-width: 1180px)')
  // 触屏键盘上的回车用来换行，发送靠按钮；平板接外接键盘和触控板时按桌面处理。
  const touch = useNarrow('(hover: none) and (pointer: coarse)')
  const [drawer, setDrawer] = useState(false)
  const [treeOpen, setTreeOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [renaming, setRenaming] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<Confirm | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)

  const [topicModelOpen, setTopicModelOpen] = useState(false)
  const [retryPicker, setRetryPicker] = useState<RetryPickerState>(null)
  const [versionPopover, setVersionPopover] = useState<VersionPopoverState>(null)
  const [messageMenu, setMessageMenu] = useState<MessageMenuState>(null)
  const [assistantMenu, setAssistantMenu] = useState<AssistantMenuState>(null)

  const modelTriggerRef = useRef<HTMLButtonElement>(null)
  const drafts = useRef(new Map<string, string>())
  const draftKey = state.topicId || 'none:' + state.assistantId
  const [draft, setDraftState] = useState(() => drafts.current.get(draftKey) ?? '')
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const [away, setAway] = useState(false)
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const root = useRef<HTMLDivElement>(null)
  useKeyboardFit(root)
  const branches = useMemo(() => layout(conv, expanded), [conv, expanded])
  const leaves = useMemo(() => leafCount(conv), [conv])

  useEffect(() => { setDraftState(drafts.current.get(draftKey) ?? '') }, [draftKey])
  useEffect(() => { setEditing(null); if (mobile) setDrawer(false) }, [state.topicId, state.assistantId, mobile])
  useEffect(() => { setExpanded(new Set()) }, [state.topicId])
  useEffect(() => {
    if (state.busy) {
      setTopicModelOpen(false)
      setRetryPicker(null)
    }
  }, [state.busy])

  // 打开分支树或切换分支后，把当前末端滚到树的可见范围内。
  const leafId = topic?.leafId ?? null
  useEffect(() => {
    if (!treeOpen || !leafId) return
    const t = window.setTimeout(() => treeScroll(leafId, false), 220)
    return () => window.clearTimeout(t)
  }, [treeOpen, leafId])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (drawer) setDrawer(false)
      else if (treeOpen && compact) setTreeOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [drawer, treeOpen, compact])

  const setDraft = useCallback((v: string) => {
    drafts.current.set(draftKey, v)
    setDraftState(v)
  }, [draftKey])

  const act = useCallback((p: Promise<unknown> | void) => {
    setLocalError(null)
    if (p && typeof (p as Promise<unknown>).catch === 'function') {
      ;(p as Promise<unknown>).catch(e => setLocalError(redactText(e instanceof Error ? e.message : String(e), 400)))
    }
  }, [])

  // 新内容到达时，仅当读者停留在底部才跟随滚动。
  const last = path[path.length - 1]
  const streaming = state.generation && state.messages.find(m => m.id === state.generation?.messageId)
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    if (stick.current) {
      el.scrollTop = el.scrollHeight
      setAway(false)
    } else {
      setAway(el.scrollHeight - el.scrollTop - el.clientHeight > 400)
    }
  }, [path.length, last?.text, last?.id, streaming?.text])
  useEffect(() => {
    stick.current = true
    setAway(false)
    const el = scroller.current
    if (el) el.scrollTop = el.scrollHeight
  }, [state.topicId])

  const onScroll = () => {
    const el = scroller.current
    if (!el) return
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight
    stick.current = gap < 80
    setAway(gap > 400)
  }

  const toBottom = () => {
    const el = scroller.current
    if (!el) return
    stick.current = true
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }

  const send = () => {
    const text = draft.trim()
    if (!text || state.busy || !assistant) return
    if (!effectiveModel.ready) {
      if (effectiveModel.hasAnyModels) {
        setLocalError('请先在顶部为当前话题选择模型，草稿已保留')
        setTopicModelOpen(true)
      } else {
        setLocalError('还没有可用模型，草稿已保留，请先前往「设置 → 模型服务」添加模型')
      }
      return
    }
    const keySnapshot = draftKey
    drafts.current.set(keySnapshot, '')
    setDraftState('')
    stick.current = true
    setLocalError(null)
    const result = engine.send(text)
    if (result && typeof result.catch === 'function') {
      result.catch(e => {
        setLocalError(redactText(e instanceof Error ? e.message : String(e), 400))
        if (!drafts.current.get(keySnapshot)) {
          drafts.current.set(keySnapshot, text)
          setDraftState(curr => curr || text)
        }
      })
    }
  }

  const copy = (m: Message) => {
    if (!m.text.trim()) return
    const done = () => { setCopied(m.id); window.setTimeout(() => setCopied(c => (c === m.id ? null : c)), 1400) }
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(m.text).then(done, () => setLocalError('无法写入剪贴板'))
    else setLocalError('无法写入剪贴板')
  }

  const saveAssistant = (patch: Partial<Assistant>) => {
    if (!assistant || state.busy) return
    engine.saveAssistant({ ...assistant, ...patch, updated: Date.now() })
  }

  const handleSelectTopicModel = (choice: ModelChoice) => {
    if (state.busy) return
    setLocalError(null)
    engine.setTopicModel(choice)
  }

  const handleRestoreTopicModel = () => {
    if (state.busy) return
    setLocalError(null)
    engine.setTopicModel(null)
  }

  const handleRetry = (m: Message, choice?: ModelChoice) => {
    if (state.busy) return
    if (m.role === 'user') stick.current = true
    act(engine.retry(m.id, choice))
  }

  const handleForkTopic = (m: Message) => {
    if (state.busy) return
    setLocalError(null)
    const fork = engine.forkTopic(m.id)
    if (fork?.draft !== undefined) drafts.current.set(fork.topicId, fork.draft)
  }

  const openAssistantEditor = useCallback((assistantId: string) => {
    setAssistantMenu(null)
    settings('assistants', assistantId)
  }, [settings])

  const openAssistantContext = useCallback((a: Assistant, point: { x: number; y: number }) => {
    setAssistantMenu({ assistant: a, point })
  }, [])

  const assistantLongPress = useLongPress<Assistant>(openAssistantContext)

  const locate = (id: string) => {
    const el = document.getElementById('op-m-' + id)
    if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.classList.add('is-flash'); window.setTimeout(() => el.classList.remove('is-flash'), 1200) }
  }

  const pick = (id: string, onPath: boolean) => {
    if (onPath) {
      if (compact) setTreeOpen(false)
      window.setTimeout(() => locate(id), compact ? 220 : 60)
      return
    }
    if (state.busy) return
    engine.chooseBranch(id)
    if (compact) setTreeOpen(false)
    window.setTimeout(() => locate(id), compact ? 220 : 60)
  }

  /** 打开分支树并定位到这条消息在树里的位置。 */
  const showInTree = (id: string) => {
    setTreeOpen(true)
    window.setTimeout(() => {
      const el = treeScroll(id, true)
      if (!el) return
      el.classList.add('is-flash')
      window.setTimeout(() => el.classList.remove('is-flash'), 1200)
    }, 260)
  }

  const pendingTopicIds = useMemo(
    () => new Set(state.messages.filter(m => !m.deleted && m.status === 'pending').map(m => m.topicId)),
    [state.messages],
  )

  const askDelete = (id: string, title: string) => {
    if (state.busy && pendingTopicIds.has(id)) return
    setConfirm({
      title: '删除话题',
      body: `「${title || '未命名话题'}」及其中的全部消息将被删除。`,
      action: '删除',
      run: () => {
        if (state.busy && pendingTopicIds.has(id)) return
        engine.deleteTopic(id)
      },
    })
  }

  const shown = query.trim() ? topics.filter(t => t.title.toLowerCase().includes(query.trim().toLowerCase())) : topics
  const rawError = localError ?? state.error
  const error = rawError ? redactText(rawError, 400) : undefined
  const branching = conv.count > path.length
  const modelDisplay = effectiveModel.choice?.model || '选择模型'
  const modelTitle = state.busy
    ? '正在生成回复，暂不可切换模型'
    : effectiveModel.choice
      ? `${effectiveModel.isOverride ? '话题模型' : '默认模型'}：${effectiveModel.choice.model}${effectiveModel.provider ? `（${effectiveModel.provider.name}）` : ''}`
      : '点击选择当前话题模型'

  const modelMode = assistant ? (
    <span className="op-mm">
      <button
        ref={modelTriggerRef}
        type="button"
        className={
          'op-model' +
          (topicModelOpen ? ' is-open' : '') +
          (!effectiveModel.ready ? ' is-setup' : '') +
          (effectiveModel.isOverride ? ' is-override' : '')
        }
        disabled={state.busy}
        aria-haspopup="dialog"
        aria-expanded={topicModelOpen}
        aria-label={effectiveModel.choice ? `切换模型，当前 ${modelDisplay}` : '选择模型'}
        title={modelTitle}
        onClick={() => setTopicModelOpen(o => !o)}
      >
        {effectiveModel.isOverride && <span className="op-model-dot" aria-hidden="true" />}
        <span className="op-model-text"><bdi>{modelDisplay}</bdi></span>
        <ChevronDown size={13} className="op-model-chev" aria-hidden="true" />
      </button>
      <ReasoningPicker ui="opus" theme={theme} assistant={assistant} topic={topic} model={effectiveModel}
        engine={engine} settings={settings} disabled={state.busy} />
      <span className="op-mode" role="radiogroup" aria-label="对话模式">
        {(['chat', 'gemini'] as Mode[]).map(mode => (
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={assistant.mode === mode}
            className={assistant.mode === mode ? 'is-on' : ''}
            disabled={state.busy}
            onClick={() => !state.busy && assistant.mode !== mode && saveAssistant({ mode })}
          >
            {mode === 'chat' ? '普通' : '涩涩'}
          </button>
        ))}
      </span>
    </span>
  ) : null

  const syncLabel = { off: '同步未开启', syncing: '正在同步', ok: '已同步', error: '同步失败，点按重试' }[syncState]

  const sidebar = (
    <aside className={'op-side' + (drawer ? ' is-open' : '')} aria-label="助手与话题" inert={mobile && !drawer}>
      <div className="op-brand">
        <span className="op-brand-mark"><Sprig size={26} /></span>
        <span className="op-brand-name">Sprig</span>
        <span className="op-grow" />
        <button type="button" className={'op-icon op-sync is-' + syncState} aria-label={syncLabel} title={syncLabel} onClick={() => (syncState === 'off' ? settings('sync') : sync())} disabled={syncState === 'syncing'}>
          {syncState === 'off' ? <CloudOff size={16} /> : <RefreshCw size={16} className={syncState === 'syncing' ? 'op-spin' : ''} />}
        </button>
        <Icon label="设置" onClick={() => settings()}><Settings size={16} /></Icon>
        {mobile && <Icon label="关闭" onClick={() => setDrawer(false)}><X size={16} /></Icon>}
      </div>

      <div className="op-sec-head"><span>助手</span><button type="button" className="op-link" onClick={() => settings('assistants')}>管理</button></div>
      <nav className="op-assistants" aria-label="助手列表">
        {assistants.length === 0 && <button type="button" className="op-empty-btn" onClick={() => settings('assistants')}>还没有助手，去设置中添加</button>}
        {assistants.map(a => {
          const name = a.name || '未命名助手'
          const active = a.id === state.assistantId
          const lp = assistantLongPress.bind(a.id, a)
          return (
            <div
              key={a.id}
              className={'op-asst' + (active ? ' is-on' : '')}
              onContextMenu={e => {
                e.preventDefault()
                e.stopPropagation()
                openAssistantContext(a, { x: e.clientX, y: e.clientY })
              }}
            >
              <button
                type="button"
                className="op-asst-main"
                onClick={() => {
                  if (assistantLongPress.consumeSuppressedClick(a.id)) return
                  engine.chooseAssistant(a.id)
                }}
                {...lp}
                aria-current={active}
              >
                <span className="op-asst-dot" aria-hidden="true">{a.name.slice(0, 1) || '·'}</span>
                <span className="op-asst-name">{name}</span>
              </button>
              <span className="op-asst-tools">
                <Icon
                  label={`编辑助手 ${name}`}
                  onClick={e => {
                    e.stopPropagation()
                    openAssistantEditor(a.id)
                  }}
                >
                  <Pencil size={13} />
                </Icon>
              </span>
            </div>
          )
        })}
      </nav>

      <div className="op-sec-head">
        <span>话题</span>
        <button type="button" className="op-new" onClick={() => { engine.newTopic(); setQuery('') }} disabled={!assistant}><Plus size={14} />新话题</button>
      </div>
      <label className="op-search">
        <Search size={14} aria-hidden="true" />
        <input value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索话题" aria-label="搜索话题" />
        {query && <button type="button" className="op-search-x" aria-label="清除搜索" onClick={() => setQuery('')}><X size={12} /></button>}
      </label>
      <ul className="op-topics">
        {shown.map(t => (
          <li key={t.id} className={'op-topic' + (t.id === state.topicId ? ' is-on' : '')}>
            {renaming === t.id ? (
              <form className="op-rename" onSubmit={e => { e.preventDefault(); const v = new FormData(e.currentTarget).get('t'); const title = String(v ?? '').trim(); if (title) engine.renameTopic(t.id, title); setRenaming(null) }}>
                <input name="t" defaultValue={t.title} autoFocus aria-label="话题名称" maxLength={120}
                  onKeyDown={e => { if (e.key === 'Escape') setRenaming(null); if (e.key === 'Enter' && isImeEnter(e)) e.preventDefault() }}
                  onBlur={e => { const title = e.target.value.trim(); if (title && title !== t.title) engine.renameTopic(t.id, title); setRenaming(null) }} />
              </form>
            ) : (
              <>
                <button type="button" className="op-topic-main" onClick={() => engine.chooseTopic(t.id)} aria-current={t.id === state.topicId}>
                  <span className="op-topic-title">{t.title || '未命名话题'}</span>
                </button>
                <span className="op-topic-tools">
                  <Icon label="重命名" onClick={() => setRenaming(t.id)}><Pencil size={13} /></Icon>
                  <Icon label={state.busy && pendingTopicIds.has(t.id) ? '正在生成回复，请先停止' : '删除'} onClick={() => askDelete(t.id, t.title)} disabled={state.busy && pendingTopicIds.has(t.id)}><Trash2 size={13} /></Icon>
                </span>
              </>
            )}
          </li>
        ))}
        {shown.length === 0 && <li className="op-muted op-pad">{query ? '没有匹配的话题' : '还没有话题'}</li>}
      </ul>
    </aside>
  )

  const statusText = (m: Message) => (m.status === 'pending' ? '生成中' : m.status === 'error' ? '出错' : m.status === 'cancelled' ? '已停止' : '')

  // 每行左侧的竖线分上下两半：上半连到上一行，下半连到下一行或下一层分叉；在当前路径上的线段为绿色。
  const renderRow = (r: BranchRow, i: number, b: Branch): ReactNode => {
    const next = b.rows[i + 1]
    const down = !!next || b.fork.length > 0
    const downOn = next ? next.onPath : b.fork.some(c => c.onPath)
    const spine = (
      <>
        {i > 0 && <span className={'op-up' + (r.onPath ? ' is-on' : '')} aria-hidden="true" />}
        {down && <span className={'op-down' + (r.onPath && downOn ? ' is-on' : '')} aria-hidden="true" />}
      </>
    )
    if (r.kind === 'gap') {
      return (
        <div key={'g' + r.key} className={'op-row is-gap' + (r.onPath ? ' is-path' : '')}>
          {spine}
          <button type="button" className="op-row-btn" onClick={() => setExpanded(s => new Set(s).add(r.key))} aria-label={`展开中间的 ${r.ids.length} 条消息`}>
            <span className="op-dot is-gap" aria-hidden="true" />
            <span className="op-row-text">{r.ids.length} 条消息</span>
            <span className="op-row-more">展开</span>
          </button>
        </div>
      )
    }
    const m = r.message
    const head = i === 0 && b.total > 1
    const status = statusText(m)
    const label = [m.role === 'user' ? '我' : '助手', head ? `第 ${b.index + 1} 个版本，共 ${b.total} 个` : '', r.forks ? `此处分出 ${r.forks} 个版本` : '', r.leaf ? '当前位置' : '', status, preview(m.text, 60)].filter(Boolean).join('，')
    return (
      <div key={m.id} className={'op-row' + (r.onPath ? ' is-path' : '') + (r.leaf ? ' is-leaf' : '')}>
        {spine}
        <button type="button" id={'op-t-' + m.id} className="op-row-btn" onClick={() => pick(m.id, r.onPath)} title={state.busy && !r.onPath ? '正在生成回复，暂不可切换分支' : preview(m.text, 120)} aria-label={label} aria-current={r.leaf ? 'location' : undefined} disabled={state.busy && !r.onPath}>
          <span className={'op-dot is-' + m.role} aria-hidden="true" />
          {head && <span className="op-row-ver">{b.index + 1}/{b.total}</span>}
          <span className="op-row-text">{preview(m.text, 48)}</span>
          {status && <span className={'op-row-flag is-' + m.status}>{status}</span>}
          {r.forks > 0 && <span className="op-row-fork" title={`此处分出 ${r.forks} 个版本`}><GitBranch size={11} aria-hidden="true" />{r.forks}</span>}
          {r.leaf && <span className="op-row-here">当前</span>}
        </button>
      </div>
    )
  }

  // 分叉的每个子分支用一段圆角拐线接到父节点；父节点的竖线一直延伸到最后一个子分支。
  const renderBranch = (b: Branch, forked: boolean, railOn: boolean, last: boolean): ReactNode => (
    <li key={b.id} className={'op-br' + (b.onPath ? ' is-path' : '')}>
      {forked && <span className={'op-elbow' + (b.onPath ? ' is-on' : '')} aria-hidden="true" />}
      {forked && !last && <span className={'op-rail' + (railOn ? ' is-on' : '')} aria-hidden="true" />}
      {b.rows.map((r, i) => renderRow(r, i, b))}
      {b.fork.length > 0 && renderFork(b.fork)}
    </li>
  )
  const renderFork = (list: Branch[]): ReactNode => {
    const on = list.findIndex(c => c.onPath)
    return <ul className="op-fork">{list.map((c, i) => renderBranch(c, true, on > i, i === list.length - 1))}</ul>
  }

  const treePanel = (
    <aside className={'op-tree' + (treeOpen ? ' is-open' : '')} aria-label="分支树" inert={!treeOpen}>
      <div className="op-tree-head">
        <GitBranch size={15} aria-hidden="true" />
        <span>分支</span>
        <span className="op-muted op-small">{conv.count} 条消息{leaves > 1 ? ` · ${leaves} 条分支` : ''}</span>
        <span className="op-grow" />
        <Icon label="定位当前位置" onClick={() => { if (leafId) { treeScroll(leafId, true, true); locate(leafId) } }} disabled={!leafId}><LocateFixed size={15} /></Icon>
        <Icon label="收起分支树" onClick={() => setTreeOpen(false)}><X size={15} /></Icon>
      </div>
      <div className="op-tree-body">
        {branches.length === 0 ? <p className="op-muted op-pad">此话题还没有消息</p>
          : branches.length === 1 ? <ul className="op-btree">{renderBranch(branches[0], false, false, true)}</ul>
            : (
              <ul className="op-btree">
                <li className="op-br">
                  <div className="op-row is-origin is-path"><span className="op-down is-on" aria-hidden="true" /><span className="op-row-btn"><span className="op-dot is-origin" aria-hidden="true" /><span className="op-row-text">开头有 {branches.length} 个版本</span></span></div>
                  {renderFork(branches)}
                </li>
              </ul>
            )}
      </div>
    </aside>
  )

  const messageMenuItems = useMemo<ActionMenuItem[]>(() => {
    if (!messageMenu) return []
    const { activeId, message: m, siblings: sibs, anchorEl, canRetryUser } = messageMenu
    const items: ActionMenuItem[] = []
    if (m.role === 'user') {
      if (canRetryUser) {
        items.push({
          id: 'retry',
          label: '重新回答',
          icon: <RotateCcw size={14} />,
          disabled: state.busy,
          onSelect: () => handleRetry(m),
        })
        items.push({
          id: 'switch-retry',
          label: '切换模型回答',
          icon: <Sparkles size={14} />,
          disabled: state.busy,
          onSelect: () => setRetryPicker({ message: m, anchorEl }),
        })
      }
      items.push({
        id: 'edit',
        label: '编辑并分叉',
        icon: <Pencil size={14} />,
        disabled: state.busy,
        onSelect: () => setEditing(m.id),
      })
      if (m.text.trim()) {
        items.push({
          id: 'copy',
          label: '复制内容',
          icon: <Copy size={14} />,
          onSelect: () => copy(m),
        })
      }
    } else {
      if (m.text.trim()) {
        items.push({ id: 'edit', label: '编辑', icon: <Pencil size={14} />, disabled: state.busy, onSelect: () => setEditing(m.id) })
        items.push({
          id: 'copy',
          label: '复制内容',
          icon: <Copy size={14} />,
          onSelect: () => copy(m),
        })
      }
      items.push({
        id: 'retry',
        label: '用当前模型重试',
        icon: <RotateCcw size={14} />,
        disabled: state.busy,
        onSelect: () => handleRetry(m),
      })
      items.push({
        id: 'switch-retry',
        label: '切换模型回答',
        icon: <Sparkles size={14} />,
        disabled: state.busy,
        onSelect: () => setRetryPicker({ message: m, anchorEl }),
      })
    }

    items.push({ kind: 'separator', id: 'sep-branch' })
    items.push({
      id: 'fork-topic',
      label: '复制至新话题',
      icon: <CopyPlus size={14} />,
      disabled: state.busy,
      onSelect: () => handleForkTopic(m),
    })
    items.push({
      id: 'tree',
      label: '在分支树中查看',
      icon: <GitBranch size={14} />,
      onSelect: () => showInTree(m.id),
    })
    if (sibs.length > 1) {
      items.push({
        id: 'versions',
        label: `查看全部版本（${sibs.length}）`,
        icon: <Layers size={14} />,
        onSelect: () => setVersionPopover({ activeId, messageId: m.id, siblings: sibs, anchorEl }),
      })
    }
    return items
  }, [messageMenu, state.busy])

  const assistantMenuItems = useMemo<ActionMenuItem[]>(() => {
    if (!assistantMenu) return []
    return [
      {
        id: 'edit-assistant',
        label: '编辑助手',
        icon: <Pencil size={14} />,
        onSelect: () => openAssistantEditor(assistantMenu.assistant.id),
      },
    ]
  }, [assistantMenu, openAssistantEditor])

  const retryMessageChoice = useMemo<ModelChoice | null>(() => {
    if (!retryPicker) return null
    const m = retryPicker.message
    const pid = m.providerId
    const model = m.model?.trim() || ''
    if (!pid || !model) return null
    return { providerId: pid, model }
  }, [retryPicker])

  return (
    <div ref={root} className={'opus' + (theme === 'dark' ? ' is-dark' : '')} data-theme={theme}>
      {sidebar}
      {mobile && drawer && <div className="op-scrim" onClick={() => setDrawer(false)} aria-hidden="true" />}

      <main className="op-main">
        <header className="op-bar">
          {mobile && <Icon label="打开话题列表" onClick={() => setDrawer(true)}><Menu size={18} /></Icon>}
          <div className="op-title" title={topic?.title || undefined}>
            <span className="op-title-text">{topic ? topic.title || '未命名话题' : assistant ? '新话题' : 'Sprig'}</span>
            {assistant && <span className="op-title-sub">{assistant.name}</span>}
          </div>
          <span className="op-grow" />
          {assistant && !mobile && modelMode}
          {mobile && away && path.length > 0 && (
            <button
              type="button"
              className="op-bar-tobottom"
              onClick={toBottom}
              aria-label="回到最新消息"
              title="回到最新消息"
            >
              <ArrowDown size={15} />
            </button>
          )}
          <button type="button" className={'op-branch-btn' + (treeOpen ? ' is-on' : '') + (branching ? ' has-branch' : '')} onClick={() => setTreeOpen(o => !o)}
            aria-label={(treeOpen ? '收起分支树' : '展开分支树') + (leaves > 1 ? `，共 ${leaves} 条分支` : '')} aria-expanded={treeOpen} title={treeOpen ? '收起分支树' : '展开分支树'}>
            <GitBranch size={16} aria-hidden="true" />
            {leaves > 1 && <span className="op-branch-count">{leaves}</span>}
          </button>
        </header>

        {error && (
          <div className="op-error" role="alert">
            <span>{error}</span>
            {localError && <button type="button" className="op-link" onClick={() => setLocalError(null)}>知道了</button>}
          </div>
        )}

        <div className="op-scroll" ref={scroller} onScroll={onScroll}>
          <div className="op-thread">
            {!assistant && (
              <div className="op-blank"><Sprig size={48} /><p>先在设置里添加模型服务和助手。</p><button type="button" className="op-btn" onClick={() => settings('models')}>打开设置</button></div>
            )}
            {assistant && path.length === 0 && (!effectiveModel.ready ? (
              effectiveModel.hasAnyModels ? (
                <div className="op-blank">
                  <Sprig size={48} />
                  <p>当前话题尚未选择模型，可直接选用模型，也可以先在下方输入草稿。</p>
                  <div className="op-blank-act">
                    <button type="button" className="op-btn" onClick={() => setTopicModelOpen(true)}>选择模型</button>
                    <button type="button" className="op-btn is-quiet" onClick={() => settings('assistants')}>助手设置</button>
                  </div>
                </div>
              ) : (
                <div className="op-blank">
                  <Sprig size={48} />
                  <p>先在设置里添加模型服务和模型，也可以先在下方输入草稿。</p>
                  <button type="button" className="op-btn" onClick={() => settings('models')}>打开设置</button>
                </div>
              )
            ) : (
              <div className="op-blank"><Sprig size={48} /><p>写下第一句话开始。</p></div>
            ))}
            {path.map((active, pathIdx) => (
              <MessageGroup
                key={active.role === 'assistant' ? 'reply:' + (active.parentId ?? active.id) : active.id}
                active={active}
                siblings={conv.siblings(active)}
                ui="opus"
                theme={theme}
                providers={liveProviders}
                busy={state.busy}
                onSelectVersion={id => engine.chooseBranch(id)}
                onOpenBranchTree={id => showInTree(id)}
              >
                {(m, sibs, selected, meta) => {
                  const idx = sibs.findIndex(s => s.id === m.id)
                  const pending = m.status === 'pending'
                  const hasText = Boolean(m.text.trim())
                  const msgProviderName = providerNameFor(liveProviders, m.providerId)
                  const modelLabel = m.model || effectiveModel.choice?.model || assistant?.name || '助手'
                  const startedAt = pending && state.generation?.messageId === m.id ? state.generation.startedAt : undefined
                  const showInlinePager = !meta.compare && selected && sibs.length > 1
                  const showTools = editing !== m.id && (!pending || showInlinePager)
                  const canRetryUser =
                    m.role === 'user' &&
                    selected &&
                    pathIdx === path.length - 1 &&
                    leafId === m.id &&
                    conv.children(m.id).length === 0

                  return (
                    <article key={m.id} id={'op-m-' + m.id} className={'op-msg is-' + m.role + (pending ? ' is-pending' : '') + (editing === m.id ? ' is-editing' : '')}>
                      {m.role === 'user' && <MessageTime message={m} />}
                      {m.role === 'assistant' && (
                        <div className="op-meta">
                          <span className="op-meta-id">
                            <Sprig size={16} />
                            <span className="op-meta-model" title={modelLabel}>{modelLabel}</span>
                          </span>
                          {msgProviderName && <span className="op-meta-provider" title={msgProviderName}>{msgProviderName}</span>}
                          <MessageTime message={m} />
                        </div>
                      )}
                      {editing === m.id ? (
                        <EditBox isReply={m.role === 'assistant'} initial={m.text} onCancel={() => setEditing(null)} onSave={text => { setEditing(null); if (m.role === 'user') stick.current = true; act(engine.edit(m.id, text)) }} disabled={state.busy} />
                      ) : m.role === 'user' ? (
                        <div className="op-user-text">{m.text}</div>
                      ) : (
                        <div className="op-md">
                          {m.text ? (
                            <>
                              <Markdown text={m.text} />
                              {pending && <span className="op-caret" aria-hidden="true" />}
                            </>
                          ) : pending ? (
                            <PendingState ui="opus" theme={theme} startedAt={startedAt} onCancel={() => engine.cancel()} />
                          ) : m.status !== 'error' ? (
                            <p className="op-muted">（没有内容）</p>
                          ) : null}
                        </div>
                      )}
                      {m.status === 'error' && <p className="op-msg-err">{redactText(replyError(m), 400)}</p>}
                      {m.status === 'cancelled' && <p className="op-muted op-small">已停止</p>}
                      {showTools && (
                        <div className="op-tools">
                          {!pending && hasText && (
                            <Icon label={copied === m.id ? '已复制' : '复制'} onClick={() => copy(m)}>
                              {copied === m.id ? <Check size={14} /> : <Copy size={14} />}
                            </Icon>
                          )}
                          {!pending && canRetryUser && (
                            <RetryQuestionButton busy={state.busy} onRetry={() => handleRetry(m)} />
                          )}
                          {!pending && m.role === 'assistant' && (
                            <>
                              <Icon label="重试" onClick={() => handleRetry(m)} disabled={state.busy}><RotateCcw size={14} /></Icon>
                              <button
                                type="button"
                                className="op-tool-btn"
                                disabled={state.busy}
                                aria-label="切换模型回答"
                                title="切换模型重新回答（仅本次生效）"
                                onClick={e => {
                                  const el = e.currentTarget
                                  setRetryPicker(curr => (curr?.message.id === m.id ? null : { message: m, anchorEl: el }))
                                }}
                              >
                                <Sparkles size={13} aria-hidden="true" />
                                <span>切换模型回答</span>
                              </button>
                            </>
                          )}
                          {m.role === 'assistant' && m.status === 'done' && sibs.length > 1 && (
                            <ContextButton selected={selected} busy={state.busy} onSelect={() => engine.chooseBranch(m.id)} />
                          )}
                          {!pending && hasText && (
                            <Icon label="编辑" onClick={() => setEditing(m.id)} disabled={state.busy}><Pencil size={14} /></Icon>
                          )}
                          {!pending && <DeleteMessage className="op-icon" engine={engine} message={m} busy={state.busy} />}
                          {!pending && (
                            <Icon
                              label="更多操作"
                              active={messageMenu?.message.id === m.id}
                              onClick={e => {
                                const el = e.currentTarget
                                setMessageMenu(curr => (curr?.message.id === m.id ? null : { activeId: meta.activeId, message: m, siblings: sibs, anchorEl: el, canRetryUser }))
                              }}
                            >
                              <MoreHorizontal size={14} />
                            </Icon>
                          )}
                          {showInlinePager && (
                            <span className="op-ver" role="group" aria-label={`版本 ${idx + 1}/${sibs.length}`}>
                              <button type="button" aria-label="上一版本" title={state.busy ? '正在生成回复，暂不可切换版本' : '上一版本'} disabled={idx <= 0 || state.busy} onClick={() => !state.busy && idx > 0 && engine.chooseBranch(sibs[idx - 1].id)}><ChevronLeft size={14} /></button>
                              <button
                                type="button"
                                className="op-ver-num"
                                title="打开同级版本列表"
                                aria-haspopup="dialog"
                                aria-expanded={versionPopover?.messageId === m.id}
                                aria-label={`第 ${idx + 1} 个版本，共 ${sibs.length} 个，打开版本列表`}
                                onClick={e => {
                                  const el = e.currentTarget
                                  setVersionPopover(curr => (curr?.messageId === m.id ? null : { activeId: meta.activeId, messageId: m.id, siblings: sibs, anchorEl: el, align: m.role === 'user' ? 'end' : 'start' }))
                                }}
                              >
                                {idx + 1} / {sibs.length}
                              </button>
                              <button type="button" aria-label="下一版本" title={state.busy ? '正在生成回复，暂不可切换版本' : '下一版本'} disabled={idx >= sibs.length - 1 || state.busy} onClick={() => !state.busy && idx < sibs.length - 1 && engine.chooseBranch(sibs[idx + 1].id)}><ChevronRight size={14} /></button>
                            </span>
                          )}
                        </div>
                      )}
                      {editing !== m.id && canRetryUser && <UnansweredQuestionHint />}
                    </article>
                  )
                }}
              </MessageGroup>
            ))}
          </div>
        </div>

        <form className="op-compose" onSubmit={e => { e.preventDefault(); send() }}>
          {!mobile && away && path.length > 0 && (
            <button type="button" className="op-tobottom" onClick={toBottom} aria-label="回到最新消息" title="回到最新消息"><ArrowDown size={15} /></button>
          )}
          <div className={'op-compose-box' + (mobile ? ' is-stacked' : '')}>
            <AutoText
              value={draft}
              onChange={setDraft}
              disabled={!assistant}
              placeholder={!assistant ? '先添加助手' : !effectiveModel.ready ? (effectiveModel.hasAnyModels ? '可先输入草稿，发送前在上方选择模型' : '可先输入草稿，配置模型后发送') : mobile || touch ? '输入消息' : '输入消息，Enter 发送，Shift+Enter 换行'}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey && !isImeEnter(e) && !mobile && !touch) { e.preventDefault(); send() }
              }}
            />
            {mobile && assistant && <div className="op-compose-foot">{modelMode}</div>}
            {state.busy ? (
              <button key="stop" type="button" className="op-send is-stop" aria-label="停止生成" title="停止生成" onClick={e => { e.preventDefault(); engine.cancel() }}><Square size={13} fill="currentColor" /></button>
            ) : (
              <button key="send" type="submit" className="op-send" aria-label="发送" title="发送" disabled={!draft.trim() || !assistant}><ArrowUp size={16} /></button>
            )}
          </div>
        </form>
      </main>

      {treeOpen && compact && <div className="op-scrim is-tree" onClick={() => setTreeOpen(false)} aria-hidden="true" />}
      {treePanel}

      <ModelPickerPopover
        open={topicModelOpen}
        ui="opus"
        theme={theme}
        mode="topic"
        anchorEl={modelTriggerRef.current}
        triggerRef={modelTriggerRef}
        providers={liveProviders}
        currentChoice={effectiveModel.choice}
        defaultChoice={effectiveModel.defaultChoice}
        isTopicOverride={effectiveModel.isOverride}
        disabled={state.busy}
        align={mobile ? 'start' : 'end'}
        preferredPlacement={mobile ? 'top' : 'bottom'}
        onSelect={handleSelectTopicModel}
        onRestoreDefault={handleRestoreTopicModel}
        onOpenSettings={tab => settings(tab)}
        onClose={() => setTopicModelOpen(false)}
      />

      <ModelPickerPopover
        open={Boolean(retryPicker)}
        ui="opus"
        theme={theme}
        mode="retry"
        anchorEl={retryPicker?.anchorEl ?? null}
        providers={liveProviders}
        currentChoice={effectiveModel.choice}
        defaultChoice={effectiveModel.defaultChoice}
        messageChoice={retryMessageChoice}
        disabled={state.busy}
        align={retryPicker?.message.role === 'user' ? 'end' : 'start'}
        preferredPlacement="top"
        onSelect={choice => {
          if (retryPicker) handleRetry(retryPicker.message, choice)
        }}
        onOpenSettings={tab => settings(tab)}
        onClose={() => setRetryPicker(null)}
      />

      <VersionListPopover
        open={Boolean(versionPopover)}
        ui="opus"
        theme={theme}
        anchorEl={versionPopover?.anchorEl ?? null}
        siblings={versionPopover?.siblings ?? []}
        activeId={versionPopover?.activeId ?? ''}
        providers={liveProviders}
        busy={state.busy}
        align={versionPopover?.align ?? 'start'}
        onSelectVersion={id => {
          if (!state.busy) engine.chooseBranch(id)
        }}
        onOpenBranchTree={() => {
          if (versionPopover) showInTree(versionPopover.messageId)
        }}
        onClose={() => setVersionPopover(null)}
      />

      <ActionMenuPopover
        open={Boolean(messageMenu)}
        ui="opus"
        theme={theme}
        label="消息更多操作"
        anchorEl={messageMenu?.anchorEl ?? null}
        align={messageMenu?.message.role === 'user' ? 'end' : 'start'}
        preferredPlacement="top"
        items={messageMenuItems}
        onClose={() => setMessageMenu(null)}
      />

      <ActionMenuPopover
        open={Boolean(assistantMenu)}
        ui="opus"
        theme={theme}
        label="助手操作菜单"
        header={assistantMenu ? `助手 · ${assistantMenu.assistant.name || '未命名助手'}` : undefined}
        anchorPoint={assistantMenu?.point ?? null}
        align="start"
        preferredPlacement="bottom"
        items={assistantMenuItems}
        onClose={() => setAssistantMenu(null)}
      />

      {confirm && (
        <div className="op-modal-wrap" role="presentation" onClick={() => setConfirm(null)}>
          <div className="op-modal" role="alertdialog" aria-modal="true" aria-labelledby="op-modal-t" onClick={e => e.stopPropagation()} onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); setConfirm(null) } }}>
            <h2 id="op-modal-t">{confirm.title}</h2>
            <p>{confirm.body}</p>
            <div className="op-modal-act">
              <button type="button" className="op-btn is-quiet" onClick={() => setConfirm(null)} autoFocus>取消</button>
              <button type="button" className="op-btn is-danger" onClick={() => { confirm.run(); setConfirm(null) }}>{confirm.action}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function AutoText(props: { value: string; onChange: (v: string) => void; onKeyDown?: (e: ReactKeyboardEvent<HTMLTextAreaElement>) => void; placeholder?: string; disabled?: boolean; autoFocus?: boolean }) {
  const ref = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 260) + 'px'
  }, [props.value])
  return (
    <textarea ref={ref} rows={1} value={props.value} onChange={e => props.onChange(e.target.value)} onKeyDown={props.onKeyDown}
      placeholder={props.placeholder} disabled={props.disabled} autoFocus={props.autoFocus} aria-label="消息" enterKeyHint="send" />
  )
}

function EditBox({ initial, onSave, onCancel, disabled, isReply }: { isReply: boolean; initial: string; onSave: (t: string) => void; onCancel: () => void; disabled?: boolean }) {
  const [text, setText] = useState(initial)
  const ok = text.trim() && !disabled
  return (
    <div className="op-edit">
      <AutoText value={text} onChange={setText} autoFocus
        onKeyDown={e => {
          if (e.key === 'Escape') onCancel()
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !isImeEnter(e) && ok) { e.preventDefault(); onSave(text.trim()) }
        }} />
      <div className="op-edit-act">
        <span className="op-muted op-small">{isReply ? '保存为同级新版本，不重新请求' : '保存后生成新的分支并发送'}</span>
        <span className="op-grow" />
        <button type="button" className="op-btn is-quiet" onClick={onCancel}>取消</button>
        <button type="button" className="op-btn" disabled={!ok} onClick={() => onSave(text.trim())}>{isReply ? '保存为新版本' : '保存并发送'}</button>
      </div>
    </div>
  )
}
