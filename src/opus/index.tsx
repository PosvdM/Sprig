import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import type { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  ArrowUp, Check, ChevronDown, ChevronLeft, ChevronRight, CloudOff, Copy, GitBranch, LocateFixed, Menu,
  Pencil, Plus, RefreshCw, RotateCcw, Search, Settings, Square, Trash2, X,
} from 'lucide-react'
import type { Assistant, Message, Mode, ViewProps } from '../contracts'
import { conversation, preview, redact, traceLabel } from './tree'
import type { TreeNode } from './tree'
import './opus.css'

/** 原创小枝标识：一根细茎、两片叶。 */
function Sprig({ size = 18 }: { size?: number }) {
  return (
    <svg className="op-sprig" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M7 21c1.2-5.4 3.6-10 9.5-15" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path d="M10.1 13.2c-3-.2-5-2-5.6-5 3 .1 5.1 1.8 5.6 5z" fill="currentColor" opacity=".85" />
      <path d="M13.2 9.3c.4-3 2.4-5 5.6-5.4-.2 3.1-2.2 5.1-5.6 5.4z" fill="currentColor" opacity=".55" />
    </svg>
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

function Icon({ label, onClick, children, active, disabled, className }: { label: string; onClick?: () => void; children: ReactNode; active?: boolean; disabled?: boolean; className?: string }) {
  return (
    <button type="button" className={'op-icon' + (active ? ' is-on' : '') + (className ? ' ' + className : '')} aria-label={label} title={label} onClick={onClick} disabled={disabled}>
      {children}
    </button>
  )
}

type Confirm = { title: string; body: string; action: string; run: () => void }

export default function OpusView({ state, engine, theme, settings, sync, syncState }: ViewProps) {
  const assistants = useMemo(() => state.assistants.filter(a => !a.deleted), [state.assistants])
  const assistant = assistants.find(a => a.id === state.assistantId)
  const provider = assistant ? state.providers.find(p => p.id === assistant.providerId && !p.deleted) : undefined
  const topics = useMemo(
    () => state.topics.filter(t => !t.deleted && t.assistantId === state.assistantId).sort((a, b) => b.updated - a.updated),
    [state.topics, state.assistantId],
  )
  const conv = useMemo(() => conversation(state), [state])
  const { topic, path } = conv

  const mobile = useNarrow('(max-width: 760px)')
  const compact = useNarrow('(max-width: 1180px)')
  const [drawer, setDrawer] = useState(false)
  const [treeOpen, setTreeOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [renaming, setRenaming] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<Confirm | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)
  const drafts = useRef(new Map<string, string>())
  const draftKey = state.topicId || 'none:' + state.assistantId
  const [draft, setDraftState] = useState(() => drafts.current.get(draftKey) ?? '')
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)

  useEffect(() => { setDraftState(drafts.current.get(draftKey) ?? '') }, [draftKey])
  useEffect(() => { setEditing(null); if (mobile) setDrawer(false) }, [state.topicId, state.assistantId, mobile])

  const setDraft = (v: string) => { drafts.current.set(draftKey, v); setDraftState(v) }

  const act = useCallback((p: Promise<unknown> | void) => {
    setLocalError(null)
    if (p && typeof (p as Promise<unknown>).catch === 'function') (p as Promise<unknown>).catch(e => setLocalError(e instanceof Error ? e.message : String(e)))
  }, [])

  // 新内容到达时，仅当读者停留在底部才跟随滚动。
  const last = path[path.length - 1]
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [path.length, last?.text, last?.id])
  useEffect(() => { stick.current = true; const el = scroller.current; if (el) el.scrollTop = el.scrollHeight }, [state.topicId])

  const onScroll = () => {
    const el = scroller.current
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
  }

  const send = () => {
    const text = draft.trim()
    if (!text || state.busy || !assistant) return
    setDraft('')
    stick.current = true
    act(engine.send(text))
  }

  const copy = (m: Message) => {
    const done = () => { setCopied(m.id); window.setTimeout(() => setCopied(c => (c === m.id ? null : c)), 1400) }
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(m.text).then(done, () => setLocalError('无法写入剪贴板'))
    else setLocalError('无法写入剪贴板')
  }

  const saveAssistant = (patch: Partial<Assistant>) => {
    if (!assistant) return
    engine.saveAssistant({ ...assistant, ...patch, updated: Date.now() })
  }

  const locate = (id: string) => {
    const el = document.getElementById('op-m-' + id)
    if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.classList.add('is-flash'); window.setTimeout(() => el.classList.remove('is-flash'), 1200) }
  }

  const pick = (id: string) => {
    engine.chooseBranch(id)
    if (compact) setTreeOpen(false)
    window.setTimeout(() => locate(id), 60)
  }

  const askDelete = (id: string, title: string) =>
    setConfirm({ title: '删除话题', body: `「${title || '未命名话题'}」及其中的全部消息将被删除。`, action: '删除', run: () => engine.deleteTopic(id) })

  const shown = query.trim() ? topics.filter(t => t.title.toLowerCase().includes(query.trim().toLowerCase())) : topics
  const error = localError ?? state.error
  const branching = conv.count > path.length
  const models = provider?.models.length ? provider.models : assistant ? [assistant.model] : []
  const syncLabel = { off: '同步未开启', syncing: '正在同步', ok: '已同步', error: '同步失败，点按重试' }[syncState]

  const sidebar = (
    <aside className={'op-side' + (drawer ? ' is-open' : '')} aria-label="助手与话题">
      <div className="op-brand">
        <span className="op-brand-mark"><Sprig size={20} /></span>
        <span className="op-brand-name">Sprig</span>
        <span className="op-grow" />
        <button type="button" className={'op-icon op-sync is-' + syncState} aria-label={syncLabel} title={syncLabel} onClick={() => (syncState === 'off' ? settings('sync') : sync())} disabled={syncState === 'syncing'}>
          {syncState === 'off' ? <CloudOff size={16} /> : <RefreshCw size={16} className={syncState === 'syncing' ? 'op-spin' : ''} />}
        </button>
        <Icon label="设置" onClick={() => settings()}><Settings size={16} /></Icon>
        {mobile && <Icon label="关闭" onClick={() => setDrawer(false)}><X size={16} /></Icon>}
      </div>

      <div className="op-sec-head"><span>助手</span><button type="button" className="op-link" onClick={() => settings('assistants')}>管理</button></div>
      <nav className="op-assistants">
        {assistants.length === 0 && <button type="button" className="op-empty-btn" onClick={() => settings('assistants')}>还没有助手，去设置中添加</button>}
        {assistants.map(a => (
          <button key={a.id} type="button" className={'op-asst' + (a.id === state.assistantId ? ' is-on' : '')} onClick={() => engine.chooseAssistant(a.id)} aria-current={a.id === state.assistantId}>
            <span className="op-asst-dot" aria-hidden="true">{a.name.slice(0, 1) || '·'}</span>
            <span className="op-asst-name">{a.name || '未命名助手'}</span>
            {a.mode === 'gemini' && <span className="op-asst-mode" title="Gemini 模式">G</span>}
          </button>
        ))}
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
                  <Icon label="删除" onClick={() => askDelete(t.id, t.title)}><Trash2 size={13} /></Icon>
                </span>
              </>
            )}
          </li>
        ))}
        {shown.length === 0 && <li className="op-muted op-pad">{query ? '没有匹配的话题' : '还没有话题'}</li>}
      </ul>
    </aside>
  )

  const renderNode = (n: TreeNode, depth: number): ReactNode => {
    const m = n.message
    const on = conv.onPath.has(m.id)
    const leaf = topic?.leafId === m.id
    // 单链不缩进，只在分叉处缩进，避免长对话把树推到右边。
    const fork = n.children.length > 1
    return (
      <li key={m.id} className={'op-node' + (on ? ' is-path' : '') + (leaf ? ' is-leaf' : '')}>
        <button type="button" className="op-node-btn" onClick={() => pick(m.id)} title={preview(m.text, 80)}>
          <span className={'op-node-role is-' + m.role} aria-label={m.role === 'user' ? '我' : '助手'} />
          <span className="op-node-text">{preview(m.text)}</span>
          {m.status === 'error' && <span className="op-node-flag">出错</span>}
        </button>
        {n.children.length > 0 && (
          <ul className={fork ? 'op-fork' : 'op-chain'}>{n.children.map(c => renderNode(c, fork ? depth + 1 : depth))}</ul>
        )}
      </li>
    )
  }

  const treePanel = (
    <aside className={'op-tree' + (treeOpen ? ' is-open' : '')} aria-label="分支树" aria-hidden={!treeOpen}>
      <div className="op-tree-head">
        <GitBranch size={15} aria-hidden="true" />
        <span>分支</span>
        <span className="op-muted op-small">{conv.count} 条消息</span>
        <span className="op-grow" />
        <Icon label="定位当前消息" onClick={() => { const leaf = topic?.leafId; if (leaf) { document.getElementById('op-t-' + leaf)?.scrollIntoView({ block: 'center' }); locate(leaf) } }} disabled={!topic?.leafId}><LocateFixed size={15} /></Icon>
        <Icon label="收起分支树" onClick={() => setTreeOpen(false)}><X size={15} /></Icon>
      </div>
      <div className="op-tree-body">
        {conv.roots.length ? <ul className="op-chain op-root">{conv.roots.map(n => renderNode(n, 0))}</ul> : <p className="op-muted op-pad">此话题还没有消息</p>}
      </div>
    </aside>
  )

  return (
    <div className={'opus' + (theme === 'dark' ? ' is-dark' : '')} data-theme={theme}>
      {sidebar}
      {mobile && drawer && <div className="op-scrim" onClick={() => setDrawer(false)} aria-hidden="true" />}

      <main className="op-main">
        <header className="op-bar">
          {mobile && <Icon label="打开话题列表" onClick={() => setDrawer(true)}><Menu size={18} /></Icon>}
          <div className="op-title">
            <span className="op-title-text">{topic ? topic.title || '未命名话题' : assistant ? '新话题' : 'Sprig'}</span>
            {assistant && <span className="op-title-sub">{assistant.name}</span>}
          </div>
          <span className="op-grow" />
          {assistant && (
            <>
              <label className="op-model" title="模型">
                <select value={assistant.model} onChange={e => saveAssistant({ model: e.target.value })} aria-label="模型">
                  {!models.includes(assistant.model) && <option value={assistant.model}>{assistant.model || '未选择模型'}</option>}
                  {models.map(m => <option key={m} value={m}>{m}</option>)}
                </select>
                <ChevronDown size={13} aria-hidden="true" />
              </label>
              <div className="op-mode" role="radiogroup" aria-label="对话模式">
                {(['chat', 'gemini'] as Mode[]).map(mode => (
                  <button key={mode} type="button" role="radio" aria-checked={assistant.mode === mode} className={assistant.mode === mode ? 'is-on' : ''} onClick={() => assistant.mode !== mode && saveAssistant({ mode })}>
                    {mode === 'chat' ? '普通' : 'Gemini 模式'}
                  </button>
                ))}
              </div>
            </>
          )}
          <Icon label={treeOpen ? '收起分支树' : '展开分支树'} onClick={() => setTreeOpen(o => !o)} active={treeOpen} className={branching ? 'has-branch' : ''}><GitBranch size={17} /></Icon>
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
              <div className="op-blank"><Sprig size={28} /><p>先在设置里添加模型服务和助手。</p><button type="button" className="op-btn" onClick={() => settings('models')}>打开设置</button></div>
            )}
            {assistant && path.length === 0 && (
              <div className="op-blank"><Sprig size={28} /><p>{assistant.mode === 'gemini' ? 'Gemini 模式已开启，' : ''}写下第一句话开始。</p></div>
            )}
            {path.map(m => {
              const sibs = conv.siblings(m)
              const idx = sibs.findIndex(s => s.id === m.id)
              const pending = m.status === 'pending'
              return (
                <article key={m.id} id={'op-m-' + m.id} className={'op-msg is-' + m.role + (pending ? ' is-pending' : '')}>
                  {m.role === 'assistant' && (
                    <div className="op-meta">
                      <Sprig size={13} />
                      <span>{m.model || assistant?.model}</span>
                      {m.mode === 'gemini' && <span className="op-meta-mode">Gemini 模式</span>}
                    </div>
                  )}
                  {editing === m.id ? (
                    <EditBox initial={m.text} onCancel={() => setEditing(null)} onSave={text => { setEditing(null); stick.current = true; act(engine.edit(m.id, text)) }} disabled={state.busy} />
                  ) : m.role === 'user' ? (
                    <div className="op-user-text">{m.text}</div>
                  ) : (
                    <div className="op-md">
                      {m.text ? <Markdown text={m.text} /> : pending ? null : <p className="op-muted">（没有内容）</p>}
                      {pending && <span className="op-caret" aria-label="正在生成" />}
                    </div>
                  )}
                  {m.trace && m.trace.length > 0 && (
                    <details className="op-trace">
                      <summary>工具明细 · {m.trace.length} 项</summary>
                      {m.trace.map((t, i) => (
                        <details key={i} className="op-trace-item">
                          <summary>{traceLabel(t)}</summary>
                          <pre>{JSON.stringify(redact(t), null, 2)}</pre>
                        </details>
                      ))}
                    </details>
                  )}
                  {m.status === 'error' && <p className="op-msg-err">{m.error || '生成失败'}</p>}
                  {m.status === 'cancelled' && <p className="op-muted op-small">已停止</p>}
                  {editing !== m.id && (
                    <div className="op-tools">
                      {sibs.length > 1 && (
                        <span className="op-ver" aria-label={`版本 ${idx + 1}/${sibs.length}`}>
                          <button type="button" aria-label="上一版本" disabled={idx <= 0 || state.busy} onClick={() => engine.chooseBranch(sibs[idx - 1].id)}><ChevronLeft size={14} /></button>
                          <span>{idx + 1} / {sibs.length}</span>
                          <button type="button" aria-label="下一版本" disabled={idx >= sibs.length - 1 || state.busy} onClick={() => engine.chooseBranch(sibs[idx + 1].id)}><ChevronRight size={14} /></button>
                        </span>
                      )}
                      <Icon label={copied === m.id ? '已复制' : '复制'} onClick={() => copy(m)}>{copied === m.id ? <Check size={14} /> : <Copy size={14} />}</Icon>
                      {m.role === 'user' && <Icon label="编辑" onClick={() => setEditing(m.id)} disabled={state.busy}><Pencil size={14} /></Icon>}
                      {m.role === 'assistant' && <Icon label="重试" onClick={() => { stick.current = true; act(engine.retry(m.id)) }} disabled={state.busy}><RotateCcw size={14} /></Icon>}
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        </div>

        <form className="op-compose" onSubmit={e => { e.preventDefault(); send() }}>
          <div className="op-compose-box">
            <AutoText
              value={draft}
              onChange={setDraft}
              disabled={!assistant}
              placeholder={!assistant ? '先添加助手' : mobile ? (assistant.mode === 'gemini' ? 'Gemini 模式' : '输入消息') : (assistant.mode === 'gemini' ? 'Gemini 模式 · Enter 发送，Shift+Enter 换行' : '输入消息，Enter 发送，Shift+Enter 换行')}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey && !isImeEnter(e) && !mobile) { e.preventDefault(); send() }
              }}
            />
            {state.busy ? (
              <button type="button" className="op-send is-stop" aria-label="停止生成" title="停止生成" onClick={() => engine.cancel()}><Square size={13} fill="currentColor" /></button>
            ) : (
              <button type="submit" className="op-send" aria-label="发送" title="发送" disabled={!draft.trim() || !assistant}><ArrowUp size={16} /></button>
            )}
          </div>
        </form>
      </main>

      {treeOpen && compact && <div className="op-scrim is-tree" onClick={() => setTreeOpen(false)} aria-hidden="true" />}
      {treePanel}

      {confirm && (
        <div className="op-modal-wrap" role="presentation" onClick={() => setConfirm(null)}>
          <div className="op-modal" role="alertdialog" aria-modal="true" aria-labelledby="op-modal-t" onClick={e => e.stopPropagation()} onKeyDown={e => e.key === 'Escape' && setConfirm(null)}>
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

function EditBox({ initial, onSave, onCancel, disabled }: { initial: string; onSave: (t: string) => void; onCancel: () => void; disabled?: boolean }) {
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
        <span className="op-muted op-small">保存后生成新的分支</span>
        <span className="op-grow" />
        <button type="button" className="op-btn is-quiet" onClick={onCancel}>取消</button>
        <button type="button" className="op-btn" disabled={!ok} onClick={() => onSave(text.trim())}>保存并发送</button>
      </div>
    </div>
  )
}
