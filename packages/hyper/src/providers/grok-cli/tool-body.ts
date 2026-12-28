import { unique } from 'radash'
import { z } from 'zod'
import { ImageBody, Patch } from '../../events/bodies.js'
import type { JsonValue } from '../../events/json.js'
import type {
  FileChange,
  ImageRef,
  Resource,
  SearchHit,
  ToolBody
} from '../../events/schema.js'
import { declaredPage } from '../tool-page.js'
import type { GrokJsonObject } from './frames.js'

/**
 * Why a tool update lost a body it carried: an image over the cap, a
 * `data:` URL with no readable base64, or a diff `Patch.store` refused.
 * A snippet or omitted patch is skipped on purpose and is not a drop.
 */
export type GrokToolBodyDrop =
  | 'image-data-invalid'
  | 'image-data-url-unreadable'
  | 'diff-unstorable'

/** The bodies one tool update carries, and what it dropped. */
export type GrokToolBodyRead = {
  body: ToolBody
  drops: GrokToolBodyDrop[]
}

/** A stored diff, or none with why it was dropped. */
type DiffRead = { diff: string | undefined; drops: GrokToolBodyDrop[] }

const noDiff: DiffRead = { diff: undefined, drops: [] }

const isRecord = (value: JsonValue | undefined): value is GrokJsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A diff to store. NUL handling goes through `Patch.store`. */
const diffBody = (text: string): DiffRead => {
  const stored = Patch.store(text)
  return stored === null
    ? { diff: undefined, drops: ['diff-unstorable'] }
    : { diff: stored, drops: [] }
}

const patchSchema = z.union([
  z.string(),
  z
    .object({
      format: z.string().optional(),
      text: z.string().optional()
    })
    .passthrough()
])

const diffItemSchema = z
  .object({
    type: z.literal('diff'),
    path: z.string().min(1),
    oldText: z.string().nullish(),
    newText: z.string().nullish(),
    patch: patchSchema.nullish()
  })
  .passthrough()

const patchOf = (
  patch: z.infer<typeof patchSchema> | null | undefined
): { text: string; format: string | null } | null => {
  if (patch === undefined || patch === null) return null
  if (typeof patch === 'string') return { text: patch, format: null }
  if (patch.text === undefined) return null
  return { text: patch.text, format: patch.format ?? null }
}

const patchQualifies = (text: string, format: string | null): boolean => {
  if (format === 'snippet' || format === 'omitted') return false
  if (format === 'git_patch') return true
  const trimmed = text.trimStart()
  return (
    trimmed.startsWith('diff --git ') ||
    trimmed.startsWith('--- ') ||
    trimmed.startsWith('@@ ')
  )
}

const diffText = (
  patch: z.infer<typeof patchSchema> | null | undefined
): DiffRead => {
  const parsed = patchOf(patch)
  if (parsed === null) return noDiff
  if (!patchQualifies(parsed.text, parsed.format)) return noDiff
  return diffBody(parsed.text)
}

const stringField = (value: JsonValue | undefined): string | undefined =>
  typeof value === 'string' ? value : undefined

const replaceStrings = (
  update: GrokJsonObject
): {
  path?: string
  oldString?: string
  newString?: string
  patch?: string
} => {
  const rawInput = isRecord(update['rawInput']) ? update['rawInput'] : null
  const rawOutput = isRecord(update['rawOutput']) ? update['rawOutput'] : null
  const applied =
    rawOutput !== null && isRecord(rawOutput['EditsApplied'])
      ? rawOutput['EditsApplied']
      : null
  const path =
    stringField(applied?.['absolute_path']) ??
    stringField(rawInput?.['file_path']) ??
    stringField(rawInput?.['path'])
  const oldString =
    stringField(applied?.['old_string']) ??
    stringField(rawInput?.['old_string'])
  const newString =
    stringField(applied?.['new_string']) ??
    stringField(rawInput?.['new_string'])
  const patch = stringField(applied?.['patch'])
  return {
    ...(path === undefined ? {} : { path }),
    ...(oldString === undefined ? {} : { oldString }),
    ...(newString === undefined ? {} : { newString }),
    ...(patch === undefined ? {} : { patch })
  }
}

const fileChange = (
  path: string,
  oldText: string | null | undefined,
  newText: string | null | undefined,
  diff: string | undefined
): FileChange | null => {
  if (path.length === 0) return null
  const before =
    oldText === undefined || oldText === null || oldText.length === 0
      ? undefined
      : oldText
  const after = newText === undefined || newText === null ? undefined : newText
  const body = {
    ...(before === undefined ? {} : { before }),
    ...(after === undefined ? {} : { after }),
    ...(diff === undefined ? {} : { diff })
  }
  if (before === undefined) return { path, kind: 'add', ...body }
  return { path, kind: 'update', ...body }
}

const contentItems = (update: GrokJsonObject): JsonValue[] =>
  Array.isArray(update['content']) ? update['content'] : []

type ChangesRead = { changes: FileChange[]; drops: GrokToolBodyDrop[] }

const noChanges: ChangesRead = { changes: [], drops: [] }

/** The inherited `EditsApplied.patch`, read only when it is a real diff. */
const inheritedDiff = (patch: string | undefined): DiffRead =>
  patch !== undefined && patchQualifies(patch, null) ? diffBody(patch) : noDiff

const fileChanges = (update: GrokJsonObject): ChangesRead => {
  const strings = replaceStrings(update)
  const diffs = contentItems(update).flatMap(item => {
    const parsed = diffItemSchema.safeParse(item)
    return parsed.success ? [parsed.data] : []
  })
  const fromDiffs = diffs.map(item => {
    const missing =
      (item.oldText === undefined || item.oldText === null) &&
      (item.newText === undefined || item.newText === null)
    const fill = missing && diffs.length === 1
    const oldText = fill ? strings.oldString : item.oldText
    const newText = fill ? strings.newString : item.newText
    const own = diffText(item.patch)
    // The inherited patch is read only when the item's own gave nothing,
    // as `??` read it.
    const inherited =
      own.diff === undefined && fill ? inheritedDiff(strings.patch) : noDiff
    const patch = own.diff ?? inherited.diff
    const change = fileChange(item.path, oldText, newText, patch)
    return {
      changes: change === null ? [] : [change],
      drops: [...own.drops, ...inherited.drops]
    }
  })
  const fromDiffChanges = fromDiffs.flatMap(read => read.changes)
  const fromDiffDrops = fromDiffs.flatMap(read => read.drops)
  if (fromDiffChanges.length > 0) {
    return { changes: fromDiffChanges, drops: fromDiffDrops }
  }
  if (strings.oldString === undefined && strings.newString === undefined) {
    return { ...noChanges, drops: fromDiffDrops }
  }
  if (strings.path === undefined) return { ...noChanges, drops: fromDiffDrops }
  const patch = inheritedDiff(strings.patch)
  const change = fileChange(
    strings.path,
    strings.oldString,
    strings.newString,
    patch.diff
  )
  return {
    changes: change === null ? [] : [change],
    drops: [...fromDiffDrops, ...patch.drops]
  }
}

const hitSchema = z
  .object({
    url: z.string().optional()
  })
  .passthrough()

const searchHits = (update: GrokJsonObject): SearchHit[] => {
  const raw = isRecord(update['rawOutput']) ? update['rawOutput'] : null
  const action = raw !== null && isRecord(raw['action']) ? raw['action'] : null
  const sources = action === null ? undefined : action['sources']
  if (!Array.isArray(sources)) return []
  return sources.flatMap(source => {
    const parsed = hitSchema.safeParse(source)
    if (!parsed.success || parsed.data.url === undefined) return []
    if (parsed.data.url.length === 0) return []
    return [{ url: parsed.data.url }]
  })
}

/** A `data:` URL. Its bytes are image data, never a locator. */
const isDataUrl = (value: string): boolean => /^\s*data:/iu.test(value)

/** Raw base64. A data URL is unwrapped; `ImageBody.isCanonical` does not accept one. */
const rawImageBase64 = (data: string): string | undefined => {
  if (!isDataUrl(data)) return data
  const marker = /;base64,/iu.exec(data)
  if (marker === null) return undefined
  const raw = data.slice(marker.index + marker[0].length)
  return raw.length === 0 ? undefined : raw
}

type DataRead = { data: string | undefined; drops: GrokToolBodyDrop[] }

const noData: DataRead = { data: undefined, drops: [] }

/** Canonical base64, or the reason it could not be read. */
const fittingData = (value: string | null | undefined): DataRead => {
  if (value === undefined || value === null || value.length === 0) {
    return noData
  }
  const raw = rawImageBase64(value)
  if (raw === undefined) {
    return { data: undefined, drops: ['image-data-url-unreadable'] }
  }
  if (!ImageBody.isCanonical(raw)) {
    return { data: undefined, drops: ['image-data-invalid'] }
  }
  return { data: raw, drops: [] }
}

const imageBlockSchema = z
  .object({
    type: z.literal('image'),
    data: z.string().optional(),
    mimeType: z.string().optional(),
    uri: z.string().nullish()
  })
  .passthrough()

/**
 * A `data:` uri is image data, not a URL: it is unwrapped and validated like
 * `data`, and dropped when it is malformed. Any other uri is the `url`.
 * `readPath` is the file a read tool already recorded. It stays on the
 * image when `data` is over the cap, so the emit path still has a locator.
 */
type ImageRead = { image: ImageRef | null; drops: GrokToolBodyDrop[] }

const declaredMediaType = (mimeType: string | undefined): string | undefined =>
  mimeType !== undefined && mimeType.length > 0 ? mimeType : undefined

/** The type in `data:image/png;base64,…` when the block has no mimeType. */
const dataUrlMediaType = (value: string | undefined): string | undefined => {
  if (value === undefined || !isDataUrl(value)) return undefined
  const match = /^\s*data:([^;,]+)/iu.exec(value)
  if (match === null) return undefined
  const type = (match[1] ?? '').trim()
  return type.length === 0 ? undefined : type
}

const imageMediaType = (
  mimeType: string | undefined,
  data: string | undefined,
  uri: string | undefined
): string | undefined =>
  declaredMediaType(mimeType) ?? dataUrlMediaType(data) ?? dataUrlMediaType(uri)

const imageOf = (
  block: z.infer<typeof imageBlockSchema>,
  readPath: string | undefined
): ImageRead => {
  const uri =
    block.uri !== undefined && block.uri !== null && block.uri.length > 0
      ? block.uri
      : undefined
  const embedded = uri !== undefined && isDataUrl(uri)
  const url = embedded ? undefined : uri
  const own = fittingData(block.data)
  // The embedded uri is read only when `data` gave nothing, as `??` read it.
  const fromUri = own.data === undefined && embedded ? fittingData(uri) : noData
  const data = own.data ?? fromUri.data
  // Image data kept from either source means nothing was lost.
  const drops = data === undefined ? [...own.drops, ...fromUri.drops] : []
  const mediaType = imageMediaType(block.mimeType, block.data, uri)
  const typed = mediaType === undefined ? {} : { mediaType }
  const located = readPath === undefined ? {} : { path: readPath }
  const carried =
    (block.data !== undefined && block.data.length > 0) || uri !== undefined
  if (url !== undefined) {
    return {
      image: {
        url,
        ...located,
        ...(data === undefined ? {} : { data }),
        ...typed
      },
      drops
    }
  }
  if (data !== undefined) {
    return { image: { data, ...located, ...typed }, drops }
  }
  if (readPath !== undefined && carried) {
    return { image: { path: readPath, ...typed }, drops }
  }
  return { image: null, drops }
}

/** A whole line that is one base64 image `data:` URL, and nothing else. */
const dataImageLine = /^data:(image\/[^;,\s]+);base64,([A-Za-z0-9+/]+={0,2})$/u

/**
 * Images Grok reports outside its content blocks (1.0.116). An MCP tool's
 * image arrives as a `data:` URL line in the result's text: each line that
 * is exactly one is read as an image, and the text is left as Grok gave
 * it. `image_gen` and `image_edit` name the file they saved.
 */
const rawOutputImages = (update: GrokJsonObject): ImageRef[] => {
  const raw = isRecord(update['rawOutput']) ? update['rawOutput'] : null
  if (raw === null) return []
  switch (raw['type']) {
    case 'MCP': {
      const output = isRecord(raw['output']) ? raw['output'] : null
      const text = stringField(output?.['OkayOutput'])
      if (text === undefined) return []
      return text.split(/\r?\n/u).flatMap((line): ImageRef[] => {
        const match = dataImageLine.exec(line)
        const mediaType = match?.[1]
        const data = match?.[2]
        return mediaType === undefined || data === undefined
          ? []
          : [{ data, mediaType }]
      })
    }
    case 'ImageGen':
    case 'ImageEdit': {
      const path = stringField(raw['path'])
      return path === undefined || path.length === 0 ? [] : [{ path }]
    }
    default:
      return []
  }
}

const imagesOf = (
  update: GrokJsonObject,
  readPath: string | undefined
): { images: ImageRef[]; drops: GrokToolBodyDrop[] } => {
  const reads = contentItems(update).flatMap(item => {
    if (!isRecord(item) || item['type'] !== 'content') return []
    const parsed = imageBlockSchema.safeParse(item['content'])
    if (!parsed.success) return []
    return [imageOf(parsed.data, readPath)]
  })
  return {
    images: [
      ...reads.flatMap(read => (read.image === null ? [] : [read.image])),
      ...rawOutputImages(update)
    ],
    drops: reads.flatMap(read => read.drops)
  }
}

const resourceBlockSchema = z
  .object({
    type: z.literal('resource_link'),
    uri: z.string().min(1),
    name: z.string().optional(),
    title: z.string().nullish(),
    mimeType: z.string().nullish()
  })
  .passthrough()

const resourceOf = (block: z.infer<typeof resourceBlockSchema>): Resource => {
  const name =
    block.name !== undefined && block.name.length > 0 ? block.name : undefined
  const title =
    block.title !== undefined && block.title !== null && block.title.length > 0
      ? block.title
      : undefined
  const mediaType =
    block.mimeType !== undefined &&
    block.mimeType !== null &&
    block.mimeType.length > 0
      ? block.mimeType
      : undefined
  return {
    uri: block.uri,
    ...(name === undefined ? {} : { name }),
    ...(title === undefined ? {} : { title }),
    ...(mediaType === undefined ? {} : { mediaType })
  }
}

const resourcesOf = (update: GrokJsonObject): Resource[] =>
  contentItems(update).flatMap(item => {
    if (!isRecord(item)) return []
    if (item['type'] === 'terminal') return []
    const direct = resourceBlockSchema.safeParse(item)
    if (direct.success) return [resourceOf(direct.data)]
    if (item['type'] !== 'content') return []
    const nested = resourceBlockSchema.safeParse(item['content'])
    return nested.success ? [resourceOf(nested.data)] : []
  })

/**
 * An MCP tool's page and its result's `_meta`, from the completed update:
 * Grok passes the tool's own `_meta` on it, and the result's in
 * `rawOutput._meta`.
 */
const mcpPageOf = (
  update: GrokJsonObject
): Pick<ToolBody, 'page' | 'resultMeta'> => {
  const raw = isRecord(update['rawOutput']) ? update['rawOutput'] : null
  if (raw === null || raw['type'] !== 'MCP') return {}
  const server = stringField(raw['server_name'])
  const tool = stringField(raw['tool_name'])
  const resultMeta = raw['_meta']
  const page =
    server === undefined || tool === undefined
      ? undefined
      : declaredPage({ server, tool, meta: update['_meta'] })
  return {
    ...(resultMeta === undefined || resultMeta === null ? {} : { resultMeta }),
    ...(page === undefined ? {} : { page })
  }
}

const present = <T>(items: readonly T[]): T[] | undefined =>
  items.length === 0 ? undefined : [...items]

export const GrokToolBody = {
  /**
   * The bodies one tool update carries, and each reason it dropped one
   * (each reason once). An empty list is omitted, so a later update
   * without one keeps what an earlier update stored.
   */
  of: (
    update: GrokJsonObject,
    readPath: string | undefined
  ): GrokToolBodyRead => {
    const changeRead = fileChanges(update)
    const imageRead = imagesOf(update, readPath)
    const changes = present(changeRead.changes)
    const hits = present(searchHits(update))
    const images = present(imageRead.images)
    const resources = present(resourcesOf(update))
    return {
      body: {
        ...(changes === undefined ? {} : { changes }),
        ...(hits === undefined ? {} : { hits }),
        ...(images === undefined ? {} : { images }),
        ...(resources === undefined ? {} : { resources }),
        ...mcpPageOf(update)
      },
      drops: unique([...changeRead.drops, ...imageRead.drops])
    }
  }
}
