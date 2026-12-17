import type { Assistant, Message, Snapshot } from './contracts'

// Synthetic, offline comparison fixture. Never persisted to an actual library.
export function example(): Snapshot {
  const now = Date.now()
  const assistant: Assistant = { id: 'a', updated: now, name: '写作搭档', system: '', providerId: 'p', model: 'Gemini 4', mode: 'gemini', presetId: 'g' }
  const messages: Message[] = []
  function turn(id: string, parentId: string | null, role: Message['role'], text: string) {
    messages.push({ id, parentId, topicId: 't', role, text, model: assistant.model, updated: now - 600000 + messages.length * 60000, mode: assistant.mode, status: 'done' })
  }
  turn('1', null, 'user', '写一个发生在海边旧车站的故事开头，克制一点。')
  turn('2', '1', 'assistant', '九月的最后一天，林澈在候车室里捡到一张明天的报纸。\n\n那是座没有售票员的小站。每天傍晚五点，海风从铁轨那头吹来，把长椅底下的落叶送到另一边。')
  turn('3', '2', 'user', '保留报纸的悬念。让一个熟悉车站的人出现，靠动作带出她的身份。')
  turn('4', '3', 'assistant', '一个穿蓝布衫的女人从门外走进来。她手里攥着一把铜钥匙，径直走向紧锁的票房。')
  turn('5', '3', 'assistant', '门口响了两下。\n\n一个头发花白的女人收起伞，把伞尖在门槛右边那块凹下去的石头上磕了磕。她没有看表，走到墙边，伸手把那架快了七分钟的挂钟拨了回去。\n\n“今天的车还没来。”她说。\n\n林澈把报纸对折，压住右上角的日期。')
  turn('6', '3', 'assistant', '站台上有人在给信号灯换灯泡。她背对着他，嘴里哼着一首老歌。')
  return { providers: [{id:'p', name:'Gemini', baseUrl:'https://example.invalid/v1', models:['Gemini 4','Gemini 4 Pro'], updated:now}], presets: [],
    assistants: [assistant, {...assistant,id:'b',name:'通用助手',mode:'chat'}, {...assistant,id:'c',name:'随手翻译',mode:'chat'}],
    topics: ['海边的旧车站','雨夜来信','如何写出有张力的对白','冬天的山间小屋','月球背面的一天','短篇小说选题'].map((title,i)=>({id:i?'t'+i:'t',assistantId:'a',title,leafId:i?null:'5',updated:now-i*86400000})),
    messages, busy:false, assistantId:'a',topicId:'t' }
}
