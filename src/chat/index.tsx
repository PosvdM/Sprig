import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { CopyPlus, GitBranch, Menu, PanelLeft, Trash2, X } from 'lucide-react'
import type { Message, ModelChoice, ViewProps } from '../contracts'
import { carriedTurns, openQuestion, subtreeIds } from '../engine/messageTree'
import { ActionMenuPopover, type ActionMenuItem } from '../shared/ActionMenuPopover'
import { ConfirmDialog, confirmOpen } from '../shared/ConfirmDialog'
import { deleteMessageRequest, MessageGroup } from '../shared/MessageActions'
import { providerNameFor, resolveEffectiveModel } from '../shared/modelChoice'
import { ModelPickerPopover } from '../shared/ModelPickerPopover'
import { summarizePreview, VersionListPopover } from '../shared/VersionListPopover'
import { isZoomed } from '../shared/gesture'
import { useBack } from '../shared/useBack'
import { ignoreSecondTap } from '../shared/useFloatingPosition'
import { useMedia } from '../shared/useMedia'
import { BranchPanel, treeScroll } from './BranchPanel'
import { Composer } from './Composer'
import { emptyDraft, isReady, type Draft, type DraftUpdate } from './draft'
import { ImageViewer, type Gallery } from './Images'
import { MessageItem, type MessageActions } from './MessageItem'
import { Icon, Sprig } from './parts'
import { Sidebar } from './Sidebar'
import { TopicPrompt } from './TopicPrompt'
import { conversation, leafCount, redactText, retryTarget, topicsOf } from './tree'
import { useDrawerSwipe } from './useDrawerSwipe'
import { VersionSwitch } from './VersionSwitch'
import './chat.css'

/**
 * 软键盘弹出时，把整个界面压到键盘上方，输入框贴着键盘，顶栏不被推出屏幕。各平台对键盘的处理不同：
 *
 * - iOS：布局和可视区域都不变，由原生部分用 `sprig:keyboard` 事件告诉网页键盘盖住多高。
 * - Android Chrome 和 139 起的 Android WebView：只缩小可视区域。双指缩放时不处理。
 * - 更早的 Android WebView：由 MainActivity 让出键盘的位置，布局随之缩小，不需要处理。
 *
 * 在聊天界面里打字时，高度比没有键盘时少很多就算键盘已弹出，标记为 `data-keyboard`。
 *
 * 浮层和设置窗口不在 `ref` 里，用 `--view-top`（可视区域上方被推出屏幕的高度）和 `--keyboard`（键盘盖住的高度）
 * 留在可视区域内。`data-fit` 表示设置窗口也要让位，`data-tight` 表示剩下的地方只有一小条。
 */
function useKeyboardFit(ref: { current: HTMLElement | null }) {
  useEffect(() => {
    const vv = window.visualViewport
    const el = ref.current
    if (!vv || !el) return
    const page = document.documentElement
    /** 原生部分报告的高度。报告过就不再看可视区域，转屏时它更新得晚，会被当成还有键盘。 */
    let covered: number | undefined
    let width = 0
    let height = 0
    let tallest = 0
    const fit = () => {
      const { clientWidth, clientHeight: full } = page
      const reported = covered !== undefined
      const still = reported || !isZoomed()
      const visible = covered === undefined ? vv.height : Math.max(0, full - covered)
      const top = reported ? 0 : vv.offsetTop
      const shrunk = still && full - visible > (reported ? 0 : 80)
      el.style.height = shrunk ? visible + 'px' : ''
      el.style.transform = shrunk ? `translateY(${top}px)` : ''
      page.style.setProperty('--view-top', shrunk ? `${top}px` : '0px')
      page.style.setProperty('--keyboard', shrunk ? `${Math.max(0, full - visible - top)}px` : '0px')
      // 可视区域缩小时，横屏的手机放不下设置窗口，由浏览器把正在输入的框移到看得见的地方。
      const fitted = shrunk && (reported || full >= 480)
      page.toggleAttribute('data-fit', fitted)
      page.toggleAttribute('data-tight', (fitted ? visible : full) <= 320)
      const active = document.activeElement
      const field = active?.matches('textarea, input')
      const typing = field && el.contains(active)
      // 键盘弹出时转屏，还不知道新方向上没有键盘时有多高，用原来的宽度估计。
      const before = clientWidth === width ? tallest : el.hasAttribute('data-keyboard') ? width : 0
      tallest = typing && !reported ? Math.max(full, before) : full
      el.toggleAttribute('data-keyboard', still && tallest - visible > 120)
      // 浏览器不知道键盘盖住了一部分，不会自己滚到正在输入的框。
      if (field && reported && shrunk && (visible < height || clientWidth !== width)) active!.scrollIntoView({ block: 'nearest' })
      width = clientWidth
      height = visible
    }
    const onReport = (e: CustomEvent<number>) => { covered = e.detail; fit() }
    vv.addEventListener('resize', fit)
    vv.addEventListener('scroll', fit)
    window.addEventListener('sprig:keyboard', onReport)
    fit()
    return () => {
      vv.removeEventListener('resize', fit)
      vv.removeEventListener('scroll', fit)
      window.removeEventListener('sprig:keyboard', onReport)
      el.style.height = ''
      el.style.transform = ''
      page.style.removeProperty('--view-top')
      page.style.removeProperty('--keyboard')
      for (const name of ['data-fit', 'data-tight']) page.removeAttribute(name)
      el.removeAttribute('data-keyboard')
    }
  }, [ref])
}

const flash = (el: HTMLElement) => {
  el.classList.add('is-flash')
  window.setTimeout(() => el.classList.remove('is-flash'), 1200)
}
const errorText = (e: unknown) => redactText(e instanceof Error ? e.message : String(e), 400)

/** 距底部不超过这个距离时，新内容到达后自动跟随。 */
const FOLLOW_GAP = 96

type Anchored<T> = (T & { anchorEl: HTMLElement }) | null

export default function ChatView({ state, engine, settings, sync, syncState, answers, onAnswers, sideWidth, onSideWidth }: ViewProps) {
  const assistants = useMemo(() => state.assistants.filter(a => !a.deleted), [state.assistants])
  const providers = useMemo(() => state.providers.filter(p => !p.deleted), [state.providers])
  const assistant = assistants.find(a => a.id === state.assistantId)
  const topics = useMemo(() => topicsOf(state.topics, state.assistantId), [state.topics, state.assistantId])
  const conv = useMemo(() => conversation(state), [state])
  const { topic, path } = conv
  const leaves = useMemo(() => leafCount(conv), [conv])
  const carried = useMemo(() => new Set(carriedTurns(path).flat()), [path])
  /** 当前路径上能重答的提问，值是传给引擎的消息。 */
  const retryTargets = useMemo(() => new Map(path.flatMap(m => {
    const target = m.role === 'user' && retryTarget(conv, m)
    return target ? [[m.id, target] as const] : []
  })), [conv, path])
  /** 当前路径上第 `i` 条所在的轮次不会发给模型时，应显示的说明。提问和回答都不发时只标在回答上。 */
  const leftOut = (i: number) => {
    const [m, next] = [path[i], path[i + 1]]
    if (carried.has(m) || m.status === 'pending' || next?.role === 'assistant') return undefined
    const open = openQuestion(path)
    // 提问已删除、只剩回答时，没有可以另建版本的提问，说明和中间的轮次一样。
    if (next || !open) return 'middle'
    return open !== m || !conv.children(m.id).length ? 'end' : undefined
  }
  const model = useMemo(() => resolveEffectiveModel(assistant, topic, providers), [assistant, topic, providers])

  const mobile = useMedia('(max-width: 760px)')
  const compact = useMedia('(max-width: 1180px)')
  const coarse = useMedia('(hover: none) and (pointer: coarse)')

  const [sideOpen, setSideOpen] = useState(true)
  const [drawer, setDrawer] = useState(false)
  const [treeOpen, setTreeOpen] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)
  const [dismissed, setDismissed] = useState<number | undefined>()
  const [menu, setMenu] = useState<Anchored<{ message: Message }>>(null)
  const [retryPicker, setRetryPicker] = useState<Anchored<{ message: Message }>>(null)
  const [versions, setVersions] = useState<Anchored<{ message: Message; siblings: Message[] }>>(null)
  const [deleting, setDeleting] = useState<{ message: Message; ids: Set<string> } | null>(null)
  const [viewing, setViewing] = useState<Anchored<{ images: string[]; index: number }>>(null)
  const gallery: Gallery = { engine, revision: state.imageRevision, open: (images, index, anchorEl) => setViewing({ images, index, anchorEl }) }

  const root = useRef<HTMLDivElement>(null)
  const sideRef = useRef<HTMLElement>(null)
  const scrimRef = useRef<HTMLDivElement>(null)
  const branchRef = useRef<HTMLButtonElement>(null)
  useKeyboardFit(root)
  useDrawerSwipe({ enabled: mobile && !treeOpen, open: drawer, onChange: setDrawer, area: root, drawer: sideRef, scrim: scrimRef })

  // 草稿按话题保存在内存中，切换话题后各自保留。
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const draftKey = state.topicId || 'none:' + state.assistantId
  const draft = drafts[draftKey] ?? emptyDraft
  const setDraft: DraftUpdate = change => setDrafts(all => ({ ...all, [draftKey]: change(all[draftKey] ?? emptyDraft) }))

  useEffect(() => { setEditing(null) }, [state.topicId])
  useEffect(() => { if (state.busy) { setPickerOpen(false); setRetryPicker(null) } }, [state.busy])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || confirmOpen()) return
      if (mobile && drawer) setDrawer(false)
      else if (treeOpen && compact) setTreeOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mobile, drawer, treeOpen, compact])
  useBack(drawer, () => setDrawer(false), mobile)
  useBack(treeOpen, () => setTreeOpen(false), compact)
  // 侧栏打开后，「新话题」出现在侧栏开关的位置。连点时不能点中它，收起时也不能点中露出来的消息按钮。
  const sideShown = mobile ? drawer : sideOpen
  useEffect(() => { ignoreSecondTap(!sideShown) }, [sideShown])
  // 分支面板浮在聊天区上时同样如此：打开后，「收起分支树」出现在开关的位置。
  const treeOver = treeOpen && compact
  useEffect(() => { ignoreSecondTap(!treeOver) }, [treeOver])

  /* ---------- 滚动跟随 ---------- */

  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const [away, setAway] = useState(false)
  const last = path[path.length - 1]
  const streaming = state.generation && state.messages.find(m => m.id === state.generation?.messageId)
  const activeMode = state.busy && streaming && streaming.topicId === topic?.id ? streaming.mode : undefined

  /** 聊天区的宽度刚变过，接下来的滚动事件可能来自重新排版。 */
  const reflowed = useRef(false)
  const measure = useCallback(() => {
    const el = scroller.current
    if (!el) return
    // 拖动分隔条时正文变短，离底部近了，不算用户滚到了底部，否则接着拖就会跳下去。真的到底了才算。
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < (reflowed.current && !stick.current ? 2 : FOLLOW_GAP)
    setAway(!stick.current)
  }, [])
  const follow = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = scroller.current
    if (!el) return
    stick.current = true
    setAway(false)
    el.scrollTo({ top: el.scrollHeight, behavior })
  }, [])
  // 平滑滚动只滚到开始时的底部。生成回复时直接跳到底，否则途中来的新内容会把底部推远，最后停在半路。
  const toBottom = () => follow(state.busy ? 'auto' : 'smooth')
  // 切换版本或显示方式会换掉版本切换器。新的留在原来的屏幕位置，焦点留在原来的按钮上，可以在原处接着操作。
  const held = useRef<{ parentId: string; top: number; button: number } | null>(null)
  const switcherOf = (parentId: string) => scroller.current?.querySelector(`[data-switch="${CSS.escape(parentId)}"]`)
  const holdSwitch = (m: Message) => {
    const parentId = m.parentId ?? ''
    const el = switcherOf(parentId)
    if (!el) return
    const from = versions?.anchorEl ?? document.activeElement
    held.current = { parentId, top: el.getBoundingClientRect().top, button: Array.from(el.querySelectorAll('button')).findIndex(b => b === from) }
    // 选中的版本没变时不会重新布局，这次记录作废。
    requestAnimationFrame(() => { held.current = null })
  }
  useLayoutEffect(() => { follow() }, [state.topicId, follow])
  useLayoutEffect(() => {
    const before = held.current
    held.current = null
    const el = before && switcherOf(before.parentId)
    if (before && el && scroller.current) {
      scroller.current.scrollTop += el.getBoundingClientRect().top - before.top
      measure()
      const button = el.querySelectorAll('button')[before.button]
      // 到了第一个或最后一个版本，箭头不可用，焦点放到中间的版本数字上。
      if (button) (button.disabled ? el.querySelector<HTMLElement>('.ch-ver-num') : button)?.focus({ preventScroll: true })
    } else if (stick.current) follow()
  }, [path.length, last?.id, last?.text, streaming?.text, state.generation?.stage, answers, follow, measure])
  // 顶部删除消息或切到短分支时内容变短，但不触发滚动事件，需要重新计算距离。
  useLayoutEffect(() => { if (!stick.current) measure() }, [conv, measure])
  // 键盘弹出、输入框变高或窗口变化时，停在底部的继续停在底部。正在编辑消息时改为让编辑框完整露出来，
  // 放不下时只保证其中的文本框。
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    let height = el.clientHeight
    let width = 0
    let frame = 0
    const observer = new ResizeObserver(([{ contentRect }]) => {
      const shrunk = el.clientHeight < height
      height = el.clientHeight
      // 屏幕缩放不是整数倍时，宽度可能只变零点几像素，clientWidth 看不出来。
      if (contentRect.width !== width) {
        width = contentRect.width
        reflowed.current = true
        // 重新排版引起的滚动事件在下一帧的回调之前发出。
        cancelAnimationFrame(frame)
        frame = requestAnimationFrame(() => { reflowed.current = false })
      }
      const box = el.querySelector('.ch-edit:focus-within')
      if (!box) return stick.current ? follow() : measure()
      if (shrunk) (box.clientHeight < height ? box : box.querySelector('textarea'))?.scrollIntoView({ block: 'nearest' })
      measure()
    })
    observer.observe(el)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      reflowed.current = false
    }
  }, [follow, measure])

  /* ---------- 操作 ---------- */

  const run = useCallback((start: () => Promise<unknown>) => {
    setLocalError(null)
    start().catch(e => setLocalError(errorText(e)))
  }, [])

  const send = () => {
    if (!isReady(draft) || state.busy || !assistant) return
    if (!model.ready) {
      if (model.hasAnyModels) {
        setLocalError('请先为当前话题选择模型，草稿已保留')
        setPickerOpen(true)
      } else setLocalError('还没有可用模型，草稿已保留，请先前往「设置 → 模型服务」添加模型')
      return
    }
    setDraft(() => emptyDraft)
    setLocalError(null)
    stick.current = true
    engine.send(draft.text.trim(), draft.images).catch(e => {
      setLocalError(errorText(e))
      // 期间没有写新的草稿时，把没发出去的内容放回来。
      setDraft(now => (now.text || now.images.length || now.adding ? now : draft))
    })
  }

  const retry = (message: Message, choice?: ModelChoice) => {
    const m = message.role === 'user' ? retryTargets.get(message.id) : message
    if (state.busy || !m) return
    if (m.role === 'user') stick.current = true
    // 单独显示时直接切到新回答，它就是对话的末尾。并排显示时保留原来的上下文，由用户比较后再选。
    run(() => engine.retry(m.id, choice, { select: answers === 'single' }))
  }

  const locate = (id: string) => {
    const el = document.getElementById('ch-m-' + id)
    if (!el) return
    el.scrollIntoView({ block: 'center', behavior: 'smooth' })
    flash(el)
  }

  const pick = (id: string, onPath: boolean) => {
    if (!onPath) {
      if (state.busy) return
      engine.chooseBranch(id)
    }
    if (compact) setTreeOpen(false)
    window.setTimeout(() => locate(id), compact ? 220 : 60)
  }

  const showInTree = (id: string) => {
    setTreeOpen(true)
    window.setTimeout(() => {
      const el = treeScroll(id, true)
      if (el) flash(el)
    }, 260)
  }

  /** 换成同级的另一个版本。 */
  const choose = (m: Message, id: string) => {
    if (state.busy) return
    holdSwitch(m)
    setLocalError(null)
    engine.chooseBranch(id)
  }

  const actions: MessageActions = {
    copy: m => {
      if (!navigator.clipboard?.writeText) { setLocalError('无法写入剪贴板'); return }
      navigator.clipboard.writeText(m.text).then(() => {
        setCopied(m.id)
        window.setTimeout(() => setCopied(c => (c === m.id ? null : c)), 1400)
      }, () => setLocalError('无法写入剪贴板'))
    },
    retry: m => retry(m),
    switchModel: (message, anchorEl) => setRetryPicker(now => (now?.message.id === message.id ? null : { message, anchorEl })),
    edit: setEditing,
    save: (m, text, images) => {
      setEditing(null)
      if (m.role === 'user') stick.current = true
      run(() => engine.edit(m.id, text, images))
    },
    more: (message, anchorEl) => setMenu(now => (now?.message.id === message.id ? null : { message, anchorEl })),
    choose: m => choose(m, m.id),
    cancel: () => engine.cancel(),
    fail: setLocalError,
  }

  const switcher = (message: Message, siblings: Message[]) => (
    <VersionSwitch message={message} versions={siblings} busy={state.busy} view={answers} onStep={id => choose(message, id)}
      onList={anchorEl => setVersions(now => (now?.message.id === message.id ? null : { message, siblings, anchorEl }))}
      onView={message.role === 'assistant' ? view => { holdSwitch(message); onAnswers(view) } : undefined} />
  )

  const menuItems: ActionMenuItem[] = menu ? [
    {
      id: 'fork', label: '复制至新话题', icon: <CopyPlus size={14} />, disabled: state.busy,
      onSelect: () => {
        setLocalError(null)
        const fork = engine.forkTopic(menu.message.id)
        if (fork?.draft !== undefined) setDrafts(all => ({ ...all, [fork.topicId]: { ...emptyDraft, text: fork.draft!, images: fork.images ?? [] } }))
      },
    },
    { id: 'tree', label: '在分支树中查看', icon: <GitBranch size={14} />, onSelect: () => showInTree(menu.message.id) },
    { kind: 'separator', id: 'sep' },
    {
      id: 'delete', label: '删除消息', icon: <Trash2 size={14} />, danger: true, disabled: state.busy,
      onSelect: () => setDeleting({ message: menu.message, ids: subtreeIds(engine.getSnapshot().messages, menu.message) }),
    },
  ] : []

  const source = retryPicker?.message
  const retryChoice = source?.providerId && source.model?.trim() ? { providerId: source.providerId, model: source.model.trim() } : null

  const rawError = localError ?? (state.errorSeq !== dismissed ? state.error : undefined)
  const sideLabel = mobile ? '打开话题列表' : sideOpen ? '收起侧栏' : '展开侧栏'

  return (
    <div ref={root} className={'chat' + (sideOpen ? '' : ' is-side-closed')} data-drop={assistant && ''} inert={Boolean(viewing)}>
      <Sidebar asideRef={sideRef} state={state} engine={engine} assistants={assistants} assistant={assistant} topics={topics} settings={(tab, id) => { setDrawer(false); settings(tab, id) }} sync={sync} syncState={syncState}
        open={sideShown} overlay={mobile} covered={compact && treeOpen} width={sideWidth} onWidth={onSideWidth} onClose={() => setDrawer(false)} />
      {mobile && <div ref={scrimRef} className={'ch-scrim is-side' + (drawer ? ' is-open' : '')} onClick={() => setDrawer(false)} aria-hidden="true" />}

      <main className="ch-main" inert={(mobile && drawer) || (compact && treeOpen)}>
        <header className="ch-bar">
          <Icon label={sideLabel} onClick={() => (mobile ? setDrawer(true) : setSideOpen(o => !o))}>{mobile ? <Menu size={19} /> : <PanelLeft size={17} />}</Icon>
          <h1 className="ch-title" title={topic?.title || undefined}>{topic ? topic.title || '未命名话题' : assistant ? '新话题' : 'Sprig'}</h1>
          {topic && assistant && <TopicPrompt key={topic.id} topic={topic} assistant={assistant} engine={engine} />}
          <button ref={branchRef} type="button" className={'ch-branch-btn' + (treeOpen ? ' is-on' : '')} onClick={() => setTreeOpen(o => !o)} aria-expanded={treeOpen}
            aria-label={(treeOpen ? '收起分支树' : '展开分支树') + (leaves > 1 ? `，共 ${leaves} 条分支` : '')}>
            <GitBranch size={16} aria-hidden="true" /><span className="ch-branch-label">分支</span>{leaves > 1 && <span className="ch-branch-count">{leaves}</span>}
          </button>
        </header>

        <div className="ch-scroll" ref={scroller} onScroll={measure}>
          <div className="ch-thread">
            {!path.length && <Blank assistant={assistant?.name || (assistant && '未命名助手')} ready={model.ready} hasModels={model.hasAnyModels}
              onPick={() => setPickerOpen(true)} settings={settings} />}
            {path.map((active, i) => (
              <MessageGroup key={active.role === 'assistant' ? 'reply:' + (active.parentId ?? active.id) : active.id}
                active={active} siblings={conv.siblings(active)} view={answers} switcher={switcher}>
                {(m, siblings, selected, meta) => (
                  <MessageItem key={m.id} message={m} selected={selected} meta={meta} switcher={!meta.compare && siblings.length > 1 && switcher(m, siblings)}
                    model={m.model || model.choice?.model || assistant?.name || '助手'} provider={providerNameFor(providers, m.providerId)}
                    busy={state.busy} editing={editing === m.id} copied={copied === m.id} menuOpen={menu?.message.id === m.id}
                    generation={state.generation?.messageId === m.id ? state.generation : undefined}
                    left={selected ? leftOut(i) : undefined} retryable={m.role === 'assistant' || retryTargets.has(m.id)}
                    gallery={gallery} on={actions} />
                )}
              </MessageGroup>
            ))}
          </div>
        </div>

        {rawError && (
          <div className="ch-error" role="alert">
            <span>{redactText(rawError, 400)}</span>
            <Icon label="关闭提示" onClick={() => { setLocalError(null); setDismissed(state.errorSeq) }}><X size={15} /></Icon>
          </div>
        )}
        <Composer engine={engine} assistant={assistant} topic={topic} providers={providers} model={model} busy={state.busy} activeMode={activeMode} draft={draft} onDraft={setDraft} gallery={gallery} area={root} onError={setLocalError} onSend={send}
          pickerOpen={pickerOpen} onPicker={setPickerOpen} onChanged={() => setLocalError(null)} away={away && path.length > 0} onBottom={toBottom} touch={mobile || coarse} settings={settings} />
      </main>

      {treeOpen && compact && <div className="ch-scrim is-tree" onClick={() => setTreeOpen(false)} aria-hidden="true" />}
      <BranchPanel conv={conv} leaves={leaves} open={treeOpen} overlay={compact} anchorEl={branchRef.current} busy={state.busy} onPick={pick} onLocate={locate} onClose={() => setTreeOpen(false)} />

      <ModelPickerPopover open={Boolean(retryPicker)} mode="retry" anchorEl={retryPicker?.anchorEl ?? null} providers={providers}
        currentChoice={model.choice} defaultChoice={model.defaultChoice} messageChoice={retryChoice} disabled={state.busy}
        align={source?.role === 'user' ? 'end' : 'start'} preferredPlacement="top"
        onSelect={choice => { if (source) retry(source, choice) }} onOpenSettings={settings} onClose={() => setRetryPicker(null)} />
      <VersionListPopover open={Boolean(versions)} anchorEl={versions?.anchorEl ?? null} siblings={versions?.siblings ?? []} activeId={versions?.message.id ?? ''}
        providers={providers} busy={state.busy} align={versions?.message.role === 'user' ? 'end' : 'start'}
        onSelectVersion={id => { if (versions) choose(versions.message, id) }} onOpenBranchTree={() => { if (versions) showInTree(versions.message.id) }} onClose={() => setVersions(null)} />
      <ActionMenuPopover open={Boolean(menu)} label="消息更多操作" header={mobile && menu ? summarizePreview(menu.message) : undefined} anchorEl={menu?.anchorEl} align={menu?.message.role === 'user' ? 'end' : 'start'}
        preferredPlacement="top" items={menuItems} onClose={() => setMenu(null)} />
      {deleting && (
        <ConfirmDialog {...deleteMessageRequest(deleting.message, deleting.ids)} disabled={state.busy}
          onConfirm={() => { setLocalError(null); engine.deleteMessage(deleting.message.id, deleting.ids) }} onClose={() => setDeleting(null)} />
      )}
      {viewing && <ImageViewer gallery={gallery} {...viewing} onClose={() => setViewing(null)} />}
    </div>
  )
}

function Blank({ assistant, ready, hasModels, onPick, settings }: Pick<ViewProps, 'settings'> & { assistant?: string; ready: boolean; hasModels: boolean; onPick: () => void }) {
  const text = !assistant ? '先添加模型服务和助手。'
    : ready ? '写下第一句话开始。'
      : hasModels ? '当前话题还没有选择模型。' : '先添加模型服务和模型，也可以先在下方输入草稿。'
  return (
    <div className="ch-blank">
      <Sprig size={56} />
      <h2>{assistant ?? 'Sprig'}</h2>
      <p>{text}</p>
      {!ready && (assistant && hasModels
        ? <button type="button" className="sp-btn is-primary" onClick={onPick}>选择模型</button>
        : <button type="button" className="sp-btn is-primary" onClick={() => settings('models')}>添加模型服务</button>)}
    </div>
  )
}
