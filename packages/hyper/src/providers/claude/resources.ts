import { z } from 'zod'
import type { JsonValue } from '../../events/json.js'
import type { Resource } from '../../events/schema.js'
import { listed, recordOf } from './fields.js'

const linkSchema = z.object({
  uri: z.string().min(1),
  name: z.string().optional().catch(undefined),
  title: z.string().optional().catch(undefined),
  mimeType: z.string().optional().catch(undefined)
})

const resourceOf = (value: JsonValue): Resource | undefined => {
  const parsed = linkSchema.safeParse(value)
  if (!parsed.success) return undefined
  const { uri, name, title, mimeType } = parsed.data
  return {
    uri,
    ...(name === undefined ? {} : { name }),
    ...(title === undefined ? {} : { title }),
    ...(mimeType === undefined ? {} : { mediaType: mimeType })
  }
}

const linksIn = (value: JsonValue | undefined): Resource[] => {
  if (!Array.isArray(value)) return []
  return value.flatMap(item => {
    const link = resourceOf(item)
    return link === undefined ? [] : [link]
  })
}

const contentLinks = (value: JsonValue | undefined): Resource[] => {
  if (!Array.isArray(value)) return []
  return value.flatMap(item => {
    const record = recordOf(item)
    if (record === undefined || record['type'] !== 'resource_link') return []
    const link = resourceOf(item)
    return link === undefined ? [] : [link]
  })
}

/**
 * Camel-case `resourceLinks` on the tool result, plus `resource_link`
 * blocks in its content. The notification's `resource_links` is not read.
 */
export const resourcesOf = (body: JsonValue): Resource[] | undefined => {
  const record = recordOf(body)
  if (record === undefined) return undefined
  return listed([
    ...linksIn(record['resourceLinks']),
    ...contentLinks(record['content'])
  ])
}

export const resourcesInContent = (content: JsonValue | null): Resource[] =>
  content === null ? [] : contentLinks(content)
