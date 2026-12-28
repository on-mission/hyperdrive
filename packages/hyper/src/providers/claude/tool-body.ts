import { unique } from 'radash'
import type { JsonValue } from '../../events/json.js'
import type {
  FileChange,
  ImageRef,
  PlanStep,
  Resource,
  ToolBody,
  ToolPage
} from '../../events/schema.js'
import { bashChanges, fileChangeOf } from './changes.js'
import { listed, recordOf } from './fields.js'
import { clientSearchHits } from './hits.js'
import {
  imageDropsInContent,
  imagesInContent,
  readImage,
  readImageRejected
} from './images.js'
import { artifactsServer } from './mcp-tools.js'
import { proseRejected, proseSnapshot, todosSnapshot } from './plans.js'
import { resourcesInContent, resourcesOf } from './resources.js'

export type PlanBody =
  | { kind: 'todos'; steps: PlanStep[] }
  | { kind: 'prose'; text: string }

const planOf = (name: string, body: JsonValue): PlanBody | undefined => {
  switch (name) {
    case 'TodoWrite': {
      const steps = todosSnapshot(body)
      return steps === undefined ? undefined : { kind: 'todos', steps }
    }
    case 'ExitPlanMode': {
      const text = proseSnapshot(body)
      return text === undefined ? undefined : { kind: 'prose', text }
    }
    default:
      return undefined
  }
}

const merged = <T>(
  first: readonly T[] | undefined,
  second: readonly T[]
): T[] | undefined => listed([...(first ?? []), ...second])

/**
 * A Read of an image reports it twice: as `file.base64` on the tool result
 * (with the path from the input) and as an image block in the tool-result
 * content. Keep the Read copy and drop a content image with the same bytes,
 * so one image is one entry.
 */
const mergedImages = (
  read: readonly ImageRef[] | undefined,
  content: readonly ImageRef[]
): ImageRef[] | undefined => {
  const seen = new Set(
    (read ?? []).flatMap(image =>
      image.data === undefined ? [] : [image.data]
    )
  )
  return merged(
    read,
    content.filter(image => image.data === undefined || !seen.has(image.data))
  )
}

/**
 * A resource the result body and the tool-result content both name is one
 * entry: the first copy of each `uri` is kept.
 */
const mergedResources = (
  body: readonly Resource[] | undefined,
  content: readonly Resource[]
): Resource[] | undefined =>
  listed(unique([...(body ?? []), ...content], resource => resource.uri))

type ToolResultBody = {
  body: ToolBody
  plan?: PlanBody
  // `diagnostic.unmapped` methods: a body its parser rejected, or an image
  // that was dropped or lost its bytes. Absent when there are none.
  unmapped?: string[]
}

// A structured body this tool's parser should read but rejected. A string
// body is a failed call's error text, and a null ExitPlanMode plan is
// intended: neither is a rejection.
const rejected = (
  name: string,
  body: JsonValue,
  parsed: {
    change: FileChange | undefined
    image: ImageRef | undefined
    plan: PlanBody | undefined
  }
): boolean => {
  if (recordOf(body) === undefined) return false
  switch (name) {
    case 'Edit':
    case 'Write':
      return parsed.change === undefined
    case 'TodoWrite':
      return parsed.plan === undefined
    case 'ExitPlanMode':
      return proseRejected(body)
    case 'Read':
      return parsed.image === undefined && readImageRejected(body)
    default:
      return false
  }
}

/**
 * A page Claude Code's own `claude-artifacts` server published: only from
 * the typed `url` and `title` of its tool's result, never from the text.
 */
const publishedPage = (name: string, body: JsonValue): ToolPage | undefined => {
  if (!name.startsWith(`mcp__${artifactsServer}__`)) return undefined
  const result = recordOf(body)
  const url = result?.['url']
  const title = result?.['title']
  if (typeof url !== 'string' || url.length === 0) return undefined
  return {
    kind: 'link',
    url,
    ...(typeof title === 'string' && title.length > 0 ? { title } : {})
  }
}

// The fields the structured result body carries, before the content merge.
const resultBody = (
  name: string,
  body: JsonValue,
  readPath: string | undefined
): ToolResultBody => {
  const change =
    name === 'Edit' || name === 'Write' ? fileChangeOf(name, body) : undefined
  const changes =
    name === 'Bash'
      ? bashChanges(body)
      : change === undefined
        ? undefined
        : [change]
  const hits = name === 'WebSearch' ? clientSearchHits(body) : undefined
  const image = name === 'Read' ? readImage(body, readPath) : undefined
  const resources = resourcesOf(body)
  const plan = planOf(name, body)
  // An MCP tool's result is `{ content, structuredContent }` when its
  // server sent structured content.
  const structured = name.startsWith('mcp__')
    ? recordOf(body)?.['structuredContent']
    : undefined
  const resultMeta = name.startsWith('mcp__')
    ? recordOf(body)?.['_meta']
    : undefined
  const page = publishedPage(name, body)
  const unmapped = listed([
    ...(rejected(name, body, { change, image, plan })
      ? [`tool_result/${name}`]
      : [])
  ])
  return {
    body: {
      ...(changes === undefined ? {} : { changes }),
      ...(hits === undefined ? {} : { hits }),
      ...(image === undefined ? {} : { images: [image] }),
      ...(resources === undefined ? {} : { resources }),
      ...(structured === undefined || structured === null
        ? {}
        : { structured }),
      ...(resultMeta === undefined || resultMeta === null
        ? {}
        : { resultMeta }),
      ...(page === undefined ? {} : { page })
    },
    ...(plan === undefined ? {} : { plan }),
    ...(unmapped === undefined ? {} : { unmapped })
  }
}

/**
 * The tool bodies and plan for one client tool result: the structured
 * result body, then the images and resources in the tool-result content.
 * WebFetch is not a hit list. TaskCreate and TaskUpdate stay ordinary tools.
 */
export const clientToolBody = (
  name: string,
  body: JsonValue | null,
  readPath: string | undefined,
  content: JsonValue | null
): ToolResultBody => {
  const result: ToolResultBody =
    body === null ? { body: {} } : resultBody(name, body, readPath)
  const images = mergedImages(result.body.images, imagesInContent(content))
  const resources = mergedResources(
    result.body.resources,
    resourcesInContent(content)
  )
  const unmapped = listed(
    unique([...(result.unmapped ?? []), ...imageDropsInContent(content)])
  )
  return {
    ...result,
    body: {
      ...result.body,
      ...(images === undefined ? {} : { images }),
      ...(resources === undefined ? {} : { resources })
    },
    ...(unmapped === undefined ? {} : { unmapped })
  }
}
