import type { Message } from '../contracts'

/** 列表和菜单里用来认出一条消息的文字，图片写成「[图片]」。 */
export function messageText({ text, images = [] }: Pick<Message, 'text' | 'images'>): string {
  const label = images.length > 1 ? `[${images.length} 张图片]` : images.length ? '[图片]' : ''
  return `${label} ${text}`.replace(/\s+/g, ' ').trim()
}
