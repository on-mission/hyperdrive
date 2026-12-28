import { z } from 'zod'
import type { JsonValue } from '../../events/json.js'
import type { GrokJsonObject } from './frames.js'

/**
 * The file a Grok read tool is reading. The caller decides, once, from the
 * tool name and kind it already parsed. This module does not read `_meta`.
 * The path is `rawInput.target_file`, or `locations[0].path` when that
 * input has none. The path is recorded once; a later update does not
 * replace it.
 */
export type GrokOpenFileRead = { readonly path: string | undefined }

const targetFileSchema = z
  .object({
    target_file: z.string().min(1)
  })
  .passthrough()

const locationSchema = z
  .object({
    path: z.string().min(1)
  })
  .passthrough()

const targetFile = (rawInput: JsonValue | undefined): string | undefined => {
  const parsed = targetFileSchema.safeParse(rawInput)
  return parsed.success ? parsed.data.target_file : undefined
}

const locationPath = (update: GrokJsonObject): string | undefined => {
  const locations = update['locations']
  if (!Array.isArray(locations)) return undefined
  const parsed = locationSchema.safeParse(locations[0])
  return parsed.success ? parsed.data.path : undefined
}

const isFileRead = (name: string, vendorKind: string): boolean =>
  name === 'read_file' || vendorKind.toLowerCase() === 'read'

const readPathOf = (update: GrokJsonObject): string | undefined =>
  targetFile(update['rawInput']) ?? locationPath(update)

export const GrokFileRead = {
  /**
   * The read record for a tool opened with this name and kind, or null
   * when the tool is not a file read. `path` may still be unknown.
   */
  open: (
    name: string,
    kind: string,
    update: GrokJsonObject
  ): GrokOpenFileRead | null => {
    if (!isFileRead(name, kind)) return null
    return { path: readPathOf(update) }
  },

  /**
   * The same read, with a path filled in when this update carries one and
   * the read does not have one yet.
   */
  fill: (read: GrokOpenFileRead, update: GrokJsonObject): GrokOpenFileRead => {
    if (read.path !== undefined) return read
    const path = readPathOf(update)
    return path === undefined ? read : { path }
  }
}
