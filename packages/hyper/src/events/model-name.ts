import { capitalize } from 'radash'
import { z } from 'zod'

/**
 * A model as Hyper reads it from a vendor id with the provider's own
 * mapping (`model-id.ts`): who makes it, its family word and its version.
 * `family` and `version` are null when the mapping could not read the id.
 * `id` is the vendor's id, unchanged. Hyper composes no name to show: how
 * to present these facts is the consumer's choice.
 */
export const namedModelSchema = z.object({
  id: z.string().min(1),
  maker: z.string().min(1),
  family: z.string().min(1).nullable(),
  version: z.string().min(1).nullable()
})

export type NamedModel = z.infer<typeof namedModelSchema>

export type ParsedModelId = Pick<NamedModel, 'maker' | 'family' | 'version'>

export const unreadModelName = (vendorId: string): NamedModel => {
  const id = vendorId.length === 0 ? 'unknown' : vendorId
  return {
    id,
    maker: capitalize(id.split('-')[0] || id),
    family: null,
    version: null
  }
}

export const resolveModelName = (
  vendorId: string,
  parse?: (vendorId: string) => ParsedModelId
): NamedModel => {
  if (vendorId.length === 0) return unreadModelName('unknown')
  if (parse === undefined) return unreadModelName(vendorId)
  const name = parse(vendorId)
  return {
    id: vendorId,
    maker: name.maker,
    family: name.family,
    version: name.version
  }
}
