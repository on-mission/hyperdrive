import { unique } from 'radash'
import { z } from 'zod'
import type { JsonValue } from '../../events/json.js'
import type { ImageRef } from '../../events/schema.js'
import { unreachable } from '../../failure.js'

const readImageSchema = z.object({
  type: z.literal('image'),
  file: z.object({
    base64: z.string(),
    type: z.string()
  })
})

const imageBlockSchema = z.object({
  type: z.literal('image'),
  source: z.discriminatedUnion('type', [
    z.object({
      type: z.literal('base64'),
      data: z.string(),
      media_type: z.string().optional()
    }),
    z.object({
      type: z.literal('url'),
      url: z.string()
    }),
    z.object({
      type: z.literal('file'),
      file_id: z.string()
    })
  ])
})

const imageTypeSchema = z.object({ type: z.literal('image') })

const present = (value: string | undefined): string | undefined =>
  value === undefined || value.length === 0 ? undefined : value

const imageRef = (parts: {
  path?: string
  url?: string
  data?: string
  mediaType?: string
}): ImageRef | undefined => {
  const path = present(parts.path)
  const url = present(parts.url)
  const data = present(parts.data)
  const mediaType = present(parts.mediaType)
  const media = mediaType === undefined ? {} : { mediaType }
  if (path !== undefined) {
    return {
      path,
      ...media,
      ...(url === undefined ? {} : { url }),
      ...(data === undefined ? {} : { data })
    }
  }
  if (url !== undefined) {
    return { url, ...media, ...(data === undefined ? {} : { data }) }
  }
  if (data !== undefined) return { data, ...media }
  return undefined
}

/** A Read of an image. The path is the tool input, not this variant. */
export const readImage = (
  body: JsonValue,
  path: string | undefined
): ImageRef | undefined => {
  const parsed = readImageSchema.safeParse(body)
  if (!parsed.success) return undefined
  return imageRef({
    ...(path === undefined ? {} : { path }),
    data: parsed.data.file.base64,
    mediaType: parsed.data.file.type
  })
}

/** A Read result that says it is an image but does not parse as one. */
export const readImageRejected = (body: JsonValue): boolean =>
  imageTypeSchema.safeParse(body).success &&
  !readImageSchema.safeParse(body).success

/** Why an image was dropped, as a `diagnostic.unmapped` method. */
export type ImageDrop = 'image/file-source'

const blockDrop = (value: JsonValue): ImageDrop | undefined => {
  const parsed = imageBlockSchema.safeParse(value)
  if (!parsed.success) return undefined
  const source = parsed.data.source
  switch (source.type) {
    case 'file':
      return 'image/file-source'
    case 'url':
    case 'base64':
      return undefined
    default:
      return unreachable(source)
  }
}

/**
 * A file reference can identify an image without its bytes.
 */
export const imageDropsInContent = (content: JsonValue | null): ImageDrop[] => {
  if (content === null || !Array.isArray(content)) return []
  return unique(
    content.flatMap(block => {
      const drop = blockDrop(block)
      return drop === undefined ? [] : [drop]
    })
  )
}

const imageBlockOf = (value: JsonValue): ImageRef | undefined => {
  const parsed = imageBlockSchema.safeParse(value)
  if (!parsed.success) return undefined
  const source = parsed.data.source
  switch (source.type) {
    case 'file':
      return undefined
    case 'url':
      return imageRef({ url: source.url })
    case 'base64':
      return imageRef({
        data: source.data,
        ...(source.media_type === undefined
          ? {}
          : { mediaType: source.media_type })
      })
    default:
      return unreachable(source)
  }
}

/** Image blocks in user or tool-result content. A string yields none. */
export const imagesInContent = (content: JsonValue | null): ImageRef[] => {
  if (content === null || !Array.isArray(content)) return []
  return content.flatMap(block => {
    const image = imageBlockOf(block)
    return image === undefined ? [] : [image]
  })
}
