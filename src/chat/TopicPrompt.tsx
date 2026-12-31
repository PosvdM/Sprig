import { useState } from 'react'
import { FilePenLine, LockKeyhole, ScrollText } from 'lucide-react'
import type { Assistant, Engine, Topic, TopicSystem } from '../contracts'
import { ConfirmDialog, Modal } from '../shared/ConfirmDialog'

const labels = { follow: '跟随助手', locked: '锁定版本', custom: '自定义' }
type Mode = keyof typeof labels
const hints = {
  follow: '助手的系统提示词变更后，本话题也会使用新版本。',
  locked: '本话题固定使用下方版本，不跟随助手的修改。',
  custom: '只修改本话题。留空则不使用助手的系统提示词。',
}
const same = (a?: TopicSystem, b?: TopicSystem) => a?.mode === b?.mode && a?.text === b?.text

type Props = { topic: Topic; assistant: Assistant; engine: Engine }

export function TopicPrompt(props: Props) {
  const [open, setOpen] = useState(false)
  const mode = props.topic.systemOverride?.mode ?? 'follow'
  const Icon = mode === 'locked' ? LockKeyhole : mode === 'custom' ? FilePenLine : ScrollText
  const label = `话题系统提示词：${labels[mode]}`
  return <>
    <button type="button" className={'ch-prompt-btn' + (mode === 'follow' ? '' : ' is-on')}
      aria-label={label} title={label} aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Icon size={16} aria-hidden="true" /><span>{mode === 'follow' ? '提示词' : mode === 'locked' ? '已锁定' : '自定义'}</span>
    </button>
    {open && <Editor {...props} onClose={() => setOpen(false)} />}
  </>
}

function Editor({ topic, assistant, engine, onClose }: Props & { onClose: () => void }) {
  const [original] = useState(topic.systemOverride)
  const [mode, setMode] = useState<Mode>(original?.mode ?? 'follow')
  const [refresh, setRefresh] = useState(false)
  const [draft, setDraft] = useState<string>()
  const [discarding, setDiscarding] = useState(false)
  const locked = original?.mode === 'locked' && !refresh ? original.text : assistant.system
  const initial = original?.mode === 'custom' ? original.text : locked
  const edited = draft !== undefined && draft !== initial
  const text = mode === 'custom' ? draft ?? initial : mode === 'locked' ? locked : assistant.system
  const changed = !same(original, mode === 'follow' ? undefined : { mode, text })
  const conflict = !same(original, topic.systemOverride)
  const warning = original?.mode === 'custom' && original.text && mode !== 'custom'
    ? '保存后会清除本话题已保存的自定义提示词。'
    : mode !== 'custom' && edited ? '保存后会放弃刚才编辑的自定义内容。'
    : original?.mode === 'locked' && original.text && original.text !== text ? '保存后会替换本话题锁定的旧版本。' : ''

  // 关闭时保留编辑状态，用户可以从确认框回到草稿。同步删除或切换话题时由外层卸载整个编辑器。
  if (discarding) return <ConfirmDialog title="放弃修改？" body="本话题的系统提示词还没有保存。"
    action="放弃修改" cancel="继续编辑" onConfirm={onClose} onClose={() => setDiscarding(false)} />

  return <Modal className="ch-prompt" title="话题系统提示词" body="从下一次生成起生效，适用于本话题的所有分支。"
    onClose={() => changed || edited ? setDiscarding(true) : onClose()}>
    {close => <>
      <div className="ch-prompt-modes" role="radiogroup" aria-label="提示词来源">
        {(['follow', 'locked', 'custom'] as const).map(value => (
          <label key={value}>
            <input type="radio" name="topic-prompt" checked={mode === value} onChange={() => setMode(value)} />
            <span>{labels[value]}</span>
          </label>
        ))}
      </div>
      <div className="ch-prompt-hint">
        {mode === 'locked' && original?.mode !== 'locked' ? '保存助手当前的提示词。以后修改助手，不会影响本话题。' : hints[mode]}
        {mode === 'locked' && locked !== assistant.system && (
          <button type="button" onClick={() => setRefresh(true)}>改用助手当前版本</button>
        )}
      </div>
      <textarea aria-label="系统提示词" readOnly={mode !== 'custom'} spellCheck={false}
        placeholder={mode === 'custom' ? '输入本话题的系统提示词' : '提示词为空'}
        value={text} onChange={e => setDraft(e.target.value)} />
      {changed && warning && !conflict && <div role="status">{warning}</div>}
      {conflict && <div role="alert">同步更新了本话题的提示词，请复制需要保留的内容，关闭后重新打开。</div>}
      <div className="sp-confirm-actions">
        <button type="button" className="sp-btn" onClick={close}>取消</button>
        <button type="button" className="sp-btn is-solid" disabled={!changed || conflict} onClick={() => {
          engine.setTopicSystem(mode === 'follow' ? null : mode === 'locked' ? { mode } : { mode, text })
          close()
          onClose()
        }}>保存</button>
      </div>
    </>}
  </Modal>
}
