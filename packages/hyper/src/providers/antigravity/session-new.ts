import { z } from 'zod'
import type { JsonValue } from '../../events/json.js'

// Every field is read on its own: one missing or malformed vendor field
// leaves only that value unreported, never the whole result.
const listedModelSchema = z
  .object({
    modelId: z.string().nullish().catch(null),
    name: z.string().nullish().catch(null),
    description: z.string().nullish().catch(null)
  })
  .catch({ modelId: null, name: null, description: null })

/** A model id the catalogue lists: printable ASCII without spaces. */
const catalogueModelIdSchema = z.string().regex(/^[\x21-\x7e]+$/)

/**
 * Vendor text the user reads, free of C0, DEL and C1 control
 * characters (Unicode category Cc is exactly those).
 */
const displayTextSchema = z
  .string()
  .min(1)
  .refine(text => !/\p{Cc}/u.test(text))

// A bad id reads as absent, which skips the row. A bad name or description
// reads as absent too, and the row stays.
const catalogueRowSchema = z.object({
  modelId: catalogueModelIdSchema.nullish().catch(null),
  name: displayTextSchema.nullish().catch(null),
  description: displayTextSchema.nullish().catch(null)
})

const modeSchema = z.object({ id: z.string().min(1) })

const sessionNewSchema = z
  .object({
    sessionId: z.string().nullish().catch(null),
    models: z
      .object({
        availableModels: z.array(listedModelSchema),
        currentModelId: z.string().nullish().catch(null)
      })
      .nullish()
      .catch(null),
    modes: z
      .object({
        availableModes: z.array(modeSchema),
        // The mode the session is in as it opens.
        currentModeId: z.string().nullish().catch(null)
      })
      .nullish()
      .catch(null),
    _meta: z
      .object({
        antigravity: z
          .object({
            tier: z
              .object({ name: displayTextSchema.nullish().catch(null) })
              .nullish()
              .catch(null)
          })
          .nullish()
          .catch(null)
      })
      .nullish()
      .catch(null)
  })
  .catch({
    sessionId: null,
    models: null,
    modes: null,
    _meta: null
  })

/** A `session/new` result: the session id, the account's models, its tier. */
export type SessionNew = z.infer<typeof sessionNewSchema>

/** One row of `models.availableModels`, as the vendor wrote it. */
export type ListedModel = z.infer<typeof listedModelSchema>

/** A listed row with its id and display text checked for the catalogue. */
export type CatalogueRow = z.infer<typeof catalogueRowSchema>

export const readSessionNew = (result: JsonValue): SessionNew =>
  sessionNewSchema.parse(result)

/**
 * The catalogue's read of one listed row. The id is null when it is
 * missing or not printable; the name and description are null
 * when missing, empty or control-bearing.
 */
export const readCatalogueRow = (row: ListedModel): CatalogueRow =>
  catalogueRowSchema.parse(row)
