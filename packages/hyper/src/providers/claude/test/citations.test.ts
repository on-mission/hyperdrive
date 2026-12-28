import { describe, expect, test } from 'vitest'
import { citationsOf } from '../citations.js'

const web = {
  type: 'web_search_result_location' as const,
  cited_text: 'quoted',
  encrypted_index: 'idx',
  title: 'Title' as string | null,
  url: 'https://example.test'
}

const search = {
  type: 'search_result_location' as const,
  cited_text: 'quoted',
  end_block_index: 2,
  search_result_index: 0,
  source: 'the-source',
  start_block_index: 1,
  title: 'Title' as string | null
}

describe('citationsOf', () => {
  test.each([
    {
      name: 'web search keeps url, title, and cited text',
      citations: [web],
      expected: [{ url: web.url, title: 'Title', cited: 'quoted' }]
    },
    {
      name: 'char location keeps cited text and drops the span',
      citations: [
        {
          type: 'char_location' as const,
          cited_text: 'span',
          document_index: 0,
          document_title: 'Doc',
          end_char_index: 4,
          file_id: null,
          start_char_index: 0
        }
      ],
      expected: [{ cited: 'span', title: 'Doc' }]
    },
    {
      name: 'search result uses source when title is null and never as url',
      citations: [{ ...search, title: null }],
      expected: [{ cited: 'quoted', title: 'the-source' }]
    }
  ])('$name', row => {
    expect(citationsOf(row.citations)).toEqual(row.expected)
  })
})
