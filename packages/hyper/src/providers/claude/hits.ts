import { z } from 'zod'
import { type JsonValue, jsonValueSchema } from '../../events/json.js'
import type { SearchHit } from '../../events/schema.js'
import { listed, recordOf, stringField } from './fields.js'

const searchSchema = z.object({
  results: z.array(jsonValueSchema)
})

const hitOf = (value: JsonValue): SearchHit | undefined => {
  const title = stringField(value, 'title')
  const url = stringField(value, 'url')
  const snippet = stringField(value, 'snippet')
  if (title === undefined && url === undefined && snippet === undefined) {
    return undefined
  }
  return {
    ...(title === undefined ? {} : { title }),
    ...(url === undefined ? {} : { url }),
    ...(snippet === undefined ? {} : { snippet })
  }
}

const hitsInResult = (element: JsonValue): SearchHit[] => {
  if (typeof element === 'string') return []
  const record = recordOf(element)
  const content = record === undefined ? undefined : record['content']
  if (!Array.isArray(content)) return []
  return content.flatMap(item => {
    const hit = hitOf(item)
    return hit === undefined ? [] : [hit]
  })
}

/** Client WebSearch. A string `results` element produces no hit. */
export const clientSearchHits = (body: JsonValue): SearchHit[] | undefined => {
  const parsed = searchSchema.safeParse(body)
  if (!parsed.success) return undefined
  return listed(parsed.data.results.flatMap(hitsInResult))
}

/** API web_search results: title and url only. No snippet. */
export const apiSearchHits = (
  results: readonly { title: string; url: string }[]
): SearchHit[] | undefined =>
  listed(results.map(result => ({ title: result.title, url: result.url })))
