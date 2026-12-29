import { z } from 'zod'
import type { JsonObject } from './json.js'
import type { MessageKind } from './schema.js'

export const imageInputSchema = z.union([
  z.strictObject({
    path: z.string(),
    mediaType: z.string().exactOptional()
  }),
  z.strictObject({ data: z.string(), mediaType: z.string() })
])
/**
 * An image to send: a file path, or base64 data with its media type.
 *
 * @useDeclaredType
 */
export type ImageInput = z.infer<typeof imageInputSchema>

/** What a message says, as the log and the queue keep it. */
export type OutgoingText = {
  text: string
  images?: readonly ImageInput[]
  /** Opaque consumer data, kept as given. */
  metadata?: JsonObject
  /** Only a role other than 'user' is kept; absent means 'user'. */
  kind?: Exclude<MessageKind, 'user'>
}

/** A message's text, images, metadata and role, without the defaults. */
export const outgoingTextOf = (input: {
  text: string
  images?: readonly ImageInput[] | undefined
  metadata?: JsonObject | undefined
  kind?: MessageKind | undefined
}): OutgoingText => ({
  text: input.text,
  ...(input.images === undefined ? {} : { images: input.images }),
  ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
  ...(input.kind === undefined || input.kind === 'user'
    ? {}
    : { kind: input.kind })
})
