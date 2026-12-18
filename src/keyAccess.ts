import type { Platform } from './contracts'

// 本机 API Key 和 origin 绑定的读写按 Platform 实例串行执行。
// 同一 Platform 的操作按调用顺序排队；前一个操作失败或抛出异常不影响后续操作。
// 锁只覆盖本机存储的读写，调用方不要在锁内等待网络请求。

const tails = new WeakMap<Platform, Promise<void>>()
const entering = new WeakSet<Platform>()

/**
 * 在 `platform` 的密钥锁内执行 `operation`，调用时立即排队。
 *
 * 锁不可重入：`operation` 内再次对同一 `platform` 调用 `withKeyAccess` 会等待自身完成而死锁。
 * 在 `operation` 的同步部分内重入会直接拒绝；`await` 之后的重入无法检测，调用方必须避免。
 */
export function withKeyAccess<T>(platform: Platform, operation: () => Promise<T>): Promise<T> {
  if (entering.has(platform)) {
    return Promise.reject(new Error('withKeyAccess 不能在持锁操作内递归调用'))
  }
  const previous = tails.get(platform) ?? Promise.resolve()
  const run = (): Promise<T> => {
    entering.add(platform)
    try {
      return Promise.resolve(operation())
    } catch (error) {
      return Promise.reject(error)
    } finally {
      entering.delete(platform)
    }
  }
  const result = previous.then(run)
  const tail = result.then(
    () => undefined,
    () => undefined,
  )
  tails.set(platform, tail)
  void tail.then(() => {
    if (tails.get(platform) === tail) tails.delete(platform)
  })
  return result
}
