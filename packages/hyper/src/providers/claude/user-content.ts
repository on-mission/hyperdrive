import type { PromptMessage } from '../contract.js'
import { imageData, imageMediaType } from '../image.js'

type Content = Pick<PromptMessage, 'text' | 'images'>

/** Encode one message's text and attachments as ordered Claude content blocks. */
export const userBlocks = ({ text, images }: Content) => [
  ...(text || !images?.length ? [{ type: 'text', text }] : []),
  ...(images ?? []).map(image => ({
    type: 'image',
    source: {
      type: 'base64',
      media_type: imageMediaType(image),
      data: imageData(image)
    }
  }))
]

export const userContent = (message: Content) =>
  message.images?.length ? userBlocks(message) : message.text
