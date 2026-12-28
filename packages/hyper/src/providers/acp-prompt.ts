import type { ImageRef } from '../events/schema.js'
import { imageData, imageMediaType } from './image.js'

/** ACP text and image blocks, in message order. */
export const acpPrompt = (text: string, images?: readonly ImageRef[]) => [
  ...(text.length > 0 || !images?.length ? [{ type: 'text', text }] : []),
  ...(images ?? []).map(image => ({
    type: 'image',
    data: imageData(image),
    mimeType: imageMediaType(image)
  }))
]
