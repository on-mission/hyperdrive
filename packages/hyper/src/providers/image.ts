import { extname } from 'node:path'
import type { ImageRef } from '../events/schema.js'

/** Use the supplied type, or the usual filename endings, without inspecting bytes. */
export const imageMediaType = (image: ImageRef): string => {
  if (image.mediaType !== undefined) return image.mediaType
  const ending = extname(image.path ?? '').toLowerCase()
  switch (ending) {
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.gif':
      return 'image/gif'
    case '.webp':
      return 'image/webp'
    default:
      return 'application/octet-stream'
  }
}

/** A byte-backed image after the pump has resolved a local path. */
export const imageData = (image: ImageRef): string => {
  if (image.data === undefined)
    throw new Error('Image bytes were not prepared.')
  return image.data
}
