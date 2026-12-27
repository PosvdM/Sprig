import type { Engine, Platform } from '../contracts'
import { example } from '../example'
import { memoryImages } from '../platform/images'
import { pickLibrary } from './library'

// Development-only showcase (`?demo=1`). Everything lives in memory: the real platform,
// library and secrets are never opened, and the network is unavailable.
export function memoryPlatform(seed: Record<string, string> = {}): Platform {
  const values = new Map<string, string>(Object.entries(seed))
  const secrets = new Map<string, string>()
  return {
    fetch: (async () => { throw new Error('演示模式不连接网络') }) as typeof fetch,
    images: memoryImages(),
    get: async name => values.get(name) ?? null,
    set: async (name, value) => { values.set(name, value) },
    getSecret: async name => secrets.get(name) ?? null,
    setSecret: async (name, value) => { if (value === null) secrets.delete(name); else secrets.set(name, value) },
  }
}

export async function demoEngine(createEngine: (platform: Platform) => Promise<Engine>) {
  // The sample is stored before the engine starts, so the engine loads it as the library and
  // does not add its own default provider and assistant next to the sample ones.
  const sample = example()
  const platform = memoryPlatform({
    library: JSON.stringify(pickLibrary(sample)),
    ui: JSON.stringify({ assistantId: sample.assistantId, topicId: sample.topicId }),
  })
  const engine = await createEngine(platform)
  return { platform, engine }
}
