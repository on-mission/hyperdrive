import { z } from 'zod'

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue }

export const parseJsonText = (text: string): unknown => {
  const value: unknown = JSON.parse(text)
  return value
}

export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema)
  ])
)

/** A JSON object: opaque consumer data. */
export type JsonObject = { [key: string]: JsonValue }
export const jsonObjectSchema = z.record(z.string(), jsonValueSchema)

export const harnessOptionsSchema = z
  .record(z.string(), z.record(z.string(), jsonValueSchema).readonly())
  .readonly()
/**
 * Native options for each harness, keyed by provider id. Each harness gets
 * its own entry as given.
 *
 * @useDeclaredType
 */
export type HarnessOptions = z.infer<typeof harnessOptionsSchema>
