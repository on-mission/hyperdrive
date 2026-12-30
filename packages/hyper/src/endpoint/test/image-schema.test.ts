import { expect, test } from 'vitest'
import type { ImageInput } from '../../events/outgoing-text.js'
import { serveRequestSchema } from '../wire.js'

test('served sends accept path and data images, and refuse URLs', () => {
  const base = { operation: 'send', sessionId: 's', prompt: '' }
  expect(
    serveRequestSchema.safeParse({
      ...base,
      images: [{ path: '/tmp/a.png' }, { data: 'eA==', mediaType: 'image/png' }]
    }).success
  ).toBe(true)
  expect(
    serveRequestSchema.safeParse({
      ...base,
      images: [{ url: 'https://example.test/image.png' }]
    }).success
  ).toBe(false)
  expect(
    serveRequestSchema.safeParse({
      ...base,
      images: [{ data: '', mediaType: '' }]
    }).success
  ).toBe(true)
})

// @ts-expect-error URLs are not inputs to send().
const unsupportedUrl: ImageInput = { url: 'https://example.test/a.png' }
void unsupportedUrl
