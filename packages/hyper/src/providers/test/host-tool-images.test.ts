import { expect, test } from 'vitest'
import { hostToolContent, hostToolImages } from '../mcp-result.js'

test("a host tool's images follow its text as MCP image blocks", () => {
  expect(
    hostToolContent({
      text: 'two pictures',
      images: [
        { data: 'AAAA', mediaType: 'image/png' },
        { data: 'BBBB', mediaType: 'image/jpeg' }
      ]
    })
  ).toEqual([
    { type: 'text', text: 'two pictures' },
    { type: 'image', data: 'AAAA', mimeType: 'image/png' },
    { type: 'image', data: 'BBBB', mimeType: 'image/jpeg' }
  ])
})

test('a result saved without images has none', () => {
  expect(hostToolContent({ text: 'word' })).toEqual([
    { type: 'text', text: 'word' }
  ])
  expect(hostToolImages(undefined)).toEqual([])
})
