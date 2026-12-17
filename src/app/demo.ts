import type { Engine, Platform } from '../contracts'
import { example } from '../example'
import { pickLibrary } from './library'

// Development-only showcase (`?demo=1`). Everything lives in memory: the real platform,
// library and secrets are never opened, and the network is unavailable.
export function memoryPlatform(): Platform {
  const values = new Map<string, string>()
  const secrets = new Map<string, string>()
  return {
    fetch: (async () => { throw new Error('演示模式不连接网络') }) as typeof fetch,
    get: async name => values.get(name) ?? null,
    set: async (name, value) => { values.set(name, value) },
    getSecret: async name => secrets.get(name) ?? null,
    setSecret: async (name, value) => { if (value === null) secrets.delete(name); else secrets.set(name, value) },
  }
}

export async function demoEngine(createEngine: (platform: Platform) => Promise<Engine>) {
  const platform = memoryPlatform()
  const engine = await createEngine(platform)
  const sample = example()
  await engine.applyLibrary(pickLibrary(sample))
  engine.chooseAssistant(sample.assistantId)
  engine.chooseTopic(sample.topicId)
  return { platform, engine }
}
