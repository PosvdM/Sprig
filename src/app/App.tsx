import { Component, useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { AnswerView, Engine, Platform, Tab } from '../contracts'
import ChatView from '../chat'
import { createEngine } from '../engine'
import { prefsStore, resolveTheme, subscribeDark, systemDark } from './prefs'
import { Settings } from './Settings'
import { SyncController } from './sync'

type Boot = { engine: Engine; platform: Platform; sync: SyncController; demo: boolean }

function demoRequested() {
  return import.meta.env.DEV && new URLSearchParams(location.search).get('demo') === '1'
}

async function start(): Promise<Boot> {
  if (import.meta.env.DEV && demoRequested()) {
    const { demoEngine } = await import('./demo')
    const { platform, engine } = await demoEngine(createEngine)
    const sync = new SyncController(platform, engine, async () => { throw new Error('演示模式不支持同步') }, { disabled: true })
    return { engine, platform, sync, demo: true }
  }
  const { createPlatform } = await import('../platform')
  const platform = await createPlatform()
  const engine = await createEngine(platform)
  const sync = new SyncController(platform, engine, async (p, config, library, options) => (await import('../sync')).syncDav(p, config, library, options))
  void sync.start()
  return { engine, platform, sync, demo: false }
}

// One boot per page load, shared across StrictMode's double effects.
let booting: Promise<Boot> | undefined

export function App() {
  const [boot, setBoot] = useState<Boot | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    booting ??= start()
    booting.then(b => { if (alive) setBoot(b) }, e => { if (alive) setError(e instanceof Error ? e.message : String(e)) })
    return () => { alive = false }
  }, [])
  if (error) return <Notice title="Sprig 启动失败" detail={error} />
  if (!boot) return <Notice title="正在启动…" />
  return <Shell boot={boot} />
}

function Shell({ boot }: { boot: Boot }) {
  const { engine, sync } = boot
  const state = useSyncExternalStore(engine.subscribe, engine.getSnapshot)
  const prefs = useSyncExternalStore(prefsStore.subscribe, prefsStore.get)
  const status = useSyncExternalStore(sync.subscribe, sync.getStatus)
  const dark = useSyncExternalStore(subscribeDark, systemDark)
  const theme = resolveTheme(prefs.theme, dark)
  const [panel, setPanel] = useState<{ tab?: Tab; editAssistantId?: string } | null>(null)

  useEffect(() => {
    const root = document.documentElement
    root.dataset.theme = theme
    root.style.colorScheme = theme
    root.style.setProperty('--sp-chat-width', `${prefs.chatWidth}%`)
  }, [theme, prefs.chatWidth])

  // 设置窗口打开时，按 Tab 仍能走到后面的按钮。这时不换页，否则没保存的内容会丢。
  const settings = useCallback((tab?: Tab, editAssistantId?: string) => setPanel(now => now ?? { tab, editAssistantId }), [])
  const setTab = useCallback((tab?: Tab) => setPanel({ tab }), [])
  const setAnswers = useCallback((answers: AnswerView) => prefsStore.set({ answers }), [])
  const setSideWidth = useCallback((sideWidth?: number) => prefsStore.set({ sideWidth }), [])
  const runSync = useCallback(() => {
    if (!sync.configured()) settings('sync')
    else void sync.sync(true)
  }, [sync, settings])

  // import.meta.env.DEV keeps the demo bar out of production builds.
  const demo = import.meta.env.DEV && boot.demo
  const view = (
    <ViewBoundary>
      <ChatView state={state} engine={engine} settings={settings} sync={runSync} syncState={status.state} answers={prefs.answers} onAnswers={setAnswers}
        sideWidth={prefs.sideWidth} onSideWidth={setSideWidth} />
    </ViewBoundary>
  )
  return (
    <>
      {demo ? (
        <>
          {/* The view sits below the bar, so the bar never covers a control. */}
          <div className="sp-demo-badge" role="note">演示数据 · 只保存在内存中，刷新后还原</div>
          <div className="sp-demo-frame">{view}</div>
        </>
      ) : view}
      {panel && <Settings {...panel} onTab={setTab} onClose={() => setPanel(null)} state={state} engine={engine} sync={sync} status={status} prefs={prefs} demo={demo} />}
    </>
  )
}

class ViewBoundary extends Component<{ children: ReactNode }, { error: string }> {
  state = { error: '' }
  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
  render() {
    if (!this.state.error) return this.props.children
    return (
      <Notice title="界面出错了" detail={this.state.error}>
        <button className="sp-btn" onClick={() => location.reload()}>重新载入</button>
      </Notice>
    )
  }
}

function Notice({ title, detail, children }: { title: string; detail?: string; children?: ReactNode }) {
  return (
    <div className="sp-notice" role="status">
      <strong>{title}</strong>
      {detail && <p>{detail}</p>}
      {children}
    </div>
  )
}
