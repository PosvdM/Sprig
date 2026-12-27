import type { Engine } from '../contracts'
import { MAX_IMAGES } from '../images'

/** 输入框或编辑框里还没发出去的内容。`adding` 是正在存到本机的图片张数。 */
export type Draft = { text: string; images: string[]; adding: number }
export type DraftUpdate = (change: (draft: Draft) => Draft) => void

export const emptyDraft: Draft = { text: '', images: [], adding: 0 }

/** 有内容，而且图片都已存好。 */
export const isReady = ({ text, images, adding }: Draft) => !adding && Boolean(text.trim() || images.length)

/** 把文件依次存到本机，放进草稿。没能全部添加时，把原因交给 `fail`。 */
export async function addImages(engine: Pick<Engine, 'addImage'>, draft: Draft, files: File[], update: DraftUpdate, fail: (reason: string) => void) {
  const room = Math.max(0, MAX_IMAGES - draft.images.length - draft.adding)
  const taken = files.slice(0, room)
  const reasons: string[] = []
  update(d => ({ ...d, adding: d.adding + taken.length }))
  for (const file of taken) {
    const added: string[] = []
    try {
      added.push(await engine.addImage(file))
    } catch (e) {
      reasons.push(e instanceof Error ? e.message : String(e))
    }
    update(d => ({ ...d, adding: d.adding - 1, images: [...new Set([...d.images, ...added])] }))
  }
  if (files.length > room) reasons.push(`一条消息最多带 ${MAX_IMAGES} 张图片，多出的没有添加`)
  if (reasons.length) fail(reasons.join('；'))
}

/**
 * 粘贴进来的文件。从 Word、Excel 复制文字时，剪贴板里还有一张截图，这时只粘贴文字。在 macOS 上复制网页里的图片，
 * 文字是图片的地址，仍然当作图片。
 */
export function pastedFiles(data: DataTransfer): File[] {
  const text = data.getData('text/plain').trim()
  return text && !/^(?:https?|data|blob|file):\S+$/i.test(text) ? [] : Array.from(data.files)
}
