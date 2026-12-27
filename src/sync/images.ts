// 图片的同步，在对话同步完之后进行，图片传得慢或传不了都不影响对话。
// 同步目录的 images/ 里每张图一个文件，文件名是图片 id（见 src/images.ts）。同名文件的内容总是相同，不需要合并。
import type { Dav, Message, Platform } from '../contracts'
import { DavError, davDelete, davGetImage, davListImages, davMkcol, davPutImage, resolveDavConfig } from './dav'
import type { IsCurrent } from './secrets'

export type ImageSyncOptions = {
  /** 返回 false 后不再传下一张。同步目标已换，或有新的同步在等待时使用。 */
  current: IsCurrent
  /** 每下载好一张图调用一次。 */
  onArrived: () => void
  /** 手动同步：因太大被拒绝的图片再传一次，内容不对的再下载一次。 */
  manual?: boolean
}

export type ImageSyncResult = {
  /** 本机和云端都没有的图片，可能正由另一台设备上传。 */
  missing: string[]
  /** 有图片因太大没有传成。自动同步不再传它，也不影响其他图片。 */
  tooLarge?: DavError
  /** 因其他原因没有传成的第一个错误，过一会儿可以再试。 */
  failure?: DavError
}

/**
 * 本次运行中重传过的云端文件，和下载后发现内容不对的云端文件，以及当时的大小。大小没变就不再传，
 * 否则服务器报告的大小不准，或文件已损坏时，每次同步都要传一遍。
 */
const uploaded = new Map<string, number | undefined>()
const damaged = new Map<string, number | undefined>()
/** 本次运行中服务器拒绝接收的图片，以及它返回的错误。 */
const refused = new Map<string, DavError>()

/**
 * 删除云端不再使用的图片，再上传和下载 `messages` 用到的图片，新消息的先传。
 *
 * 有图片没有传成时，在结果里说明原因。列不出云端的图片时抛出 `DavError`。
 */
export async function syncImages(platform: Platform, config: Dav, messages: readonly Message[], { current, onArrived, manual }: ImageSyncOptions): Promise<ImageSyncResult> {
  const rows = messages.filter((m) => m.images?.length).sort((a, b) => b.updated - a.updated)
  const result: ImageSyncResult = { missing: [] }
  if (!rows.length || !current()) return result
  const imagesOf = (deleted: boolean) => new Set(rows.filter((m) => !!m.deleted === deleted).flatMap((m) => m.images ?? []))
  const used = [...imagesOf(false)]

  const { imagesUrl, authHeader } = resolveDavConfig(config)
  const local = await platform.images.list()
  const listed = await davListImages(platform, imagesUrl, authHeader)
  const remote = listed ?? new Map<string, number | undefined>()

  // 只删除有删除记录的图片。没有任何记录的图片，可能属于另一台设备刚同步的消息。没删成的下次同步再删。
  for (const id of imagesOf(true)) {
    if (!remote.has(id) || used.includes(id)) continue
    if (!current() || !(await davDelete(platform, imagesUrl + id, authHeader).then(() => true, () => false))) break
  }

  const isUnchanged = (id: string, since: typeof uploaded) => since.has(imagesUrl + id) && since.get(imagesUrl + id) === remote.get(id)
  // 上传中断时，有的服务器会留下不完整的文件。
  const isIncomplete = (id: string) => remote.get(id) !== undefined && remote.get(id) !== local.get(id)

  /** 逐张处理，记下错误。`stops` 判断后面的图片会不会也遇到这个错误，太大的只影响这一张。 */
  const each = async (ids: string[], work: (id: string) => Promise<void>, stops: (status: number) => boolean) => {
    for (const id of ids) {
      if (!current()) return
      try {
        await work(id)
      } catch (error) {
        if (!(error instanceof DavError)) throw error
        if (error.status === 413) result.tooLarge ??= error
        else {
          result.failure ??= error
          if (!error.status || stops(error.status)) return
        }
      }
    }
  }

  let hasFolder = !!listed
  const uploads = used.filter((id) => local.has(id) && (!remote.has(id) || (isIncomplete(id) && !isUnchanged(id, uploaded))))
  // 被拒绝过的排在最后，免得每次都停在同一张，其余的一直传不了。
  uploads.sort((a, b) => Number(refused.has(imagesUrl + a)) - Number(refused.has(imagesUrl + b)))
  await each(uploads, async (id) => {
    const url = imagesUrl + id
    const before = refused.get(url)
    if (before?.status === 413 && !manual) throw before
    if (!hasFolder) await davMkcol(platform, imagesUrl, authHeader)
    hasFolder = true
    try {
      await davPutImage(platform, url, authHeader, id)
    } catch (error) {
      if (error instanceof DavError && error.status) refused.set(url, error)
      throw error
    }
    refused.delete(url)
    uploaded.set(url, remote.get(id))
  }, () => true)

  const absent = used.filter((id) => !local.has(id))
  result.missing = absent.filter((id) => !remote.has(id) || (!manual && isUnchanged(id, damaged)))
  await each(absent.filter((id) => !result.missing.includes(id)), async (id) => {
    const { status, saved } = await davGetImage(platform, imagesUrl + id, authHeader, id)
    if (saved) return onArrived()
    // 列出后又被删除的（404），以后可能重新上传。不知道大小时，看不出文件有没有换过。
    if (status === 200 && remote.get(id) !== undefined) damaged.set(imagesUrl + id, remote.get(id))
    result.missing.push(id)
  }, (status) => status < 400 || [401, 429, 503].includes(status))
  return result
}
