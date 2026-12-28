import type { SDKAssistantMessage } from '@anthropic-ai/claude-agent-sdk'
import type { Citation } from '../../events/schema.js'
import { unreachable } from '../../failure.js'
import { listed } from './fields.js'

type TextBlock = Extract<
  SDKAssistantMessage['message']['content'][number],
  { type: 'text' }
>

type ClaudeCitation = NonNullable<TextBlock['citations']>[number]

const titled = (title: string | null): { title?: string } =>
  title === null ? {} : { title }

const citationOf = (citation: ClaudeCitation): Citation | undefined => {
  switch (citation.type) {
    case 'web_search_result_location': {
      if (citation.url.length === 0) return undefined
      const cited =
        citation.cited_text.length === 0 ? {} : { cited: citation.cited_text }
      return { url: citation.url, ...titled(citation.title), ...cited }
    }
    case 'char_location':
    case 'page_location':
    case 'content_block_location':
      return { cited: citation.cited_text, ...titled(citation.document_title) }
    case 'search_result_location':
      return {
        cited: citation.cited_text,
        title: citation.title ?? citation.source
      }
    default:
      return unreachable(citation)
  }
}

/**
 * Citations on the completed text block. An empty list is omitted. The SDK
 * types the field as an array or null, but Claude Code omits the key on a
 * plain text block, so a missing field is treated like null.
 */
export const citationsOf = (
  citations: TextBlock['citations'] | undefined
): Citation[] | undefined => {
  if (citations === null || citations === undefined) return undefined
  return listed(
    citations.flatMap(citation => {
      const mapped = citationOf(citation)
      return mapped === undefined ? [] : [mapped]
    })
  )
}
