import { expect, test } from 'vitest'
import { CursorFailure } from '../failure.js'

test('Cursor SDK model refusal keeps the full sentence and raw error', () => {
  const message =
    'Cannot use this model: new-beta. Available models: default, grok-4.7. Use Cursor.models.list() to discover valid selections.'
  const raw = {
    name: 'Error',
    message,
    stack: 'Error: SDK stack',
    extra: 'vendor'
  }
  expect(
    CursorFailure.toFailure({ name: 'Error', message, raw })
  ).toMatchObject({
    kind: 'model-unavailable',
    provider: 'cursor',
    message,
    raw
  })
})

// A failed run's `RunError` as the SDK reports it: a plain object, with one of
// the codes the SDK gives its own `RateLimitError`.
test.each([
  'PRO_USER_USAGE_LIMIT',
  'GENERIC_RATE_LIMIT_EXCEEDED',
  'RATE_LIMITED'
])('a run that failed with %s reached a limit', code => {
  const error = { message: 'Usage limit reached.', code }
  expect(CursorFailure.toFailure(error)).toMatchObject({
    kind: 'limit-reached',
    message: error.message,
    vendorCode: code
  })
})

test('a thrown SDK RateLimitError reached a limit, with its reset', async () => {
  const { cursorWorkerError } = await import('../worker-errors.js')
  // The SDK's shape: a 429 from Connect, `code` from the status, the quota
  // window from the X-RateLimit headers.
  class RateLimitError extends Error {
    readonly code = 'resource_exhausted'
    readonly status = 429
    readonly isRetryable = true
    readonly rateLimit = { limit: 50, remaining: 0, reset: 4102444800 }
    constructor(message: string) {
      super(message)
      this.name = 'RateLimitError'
    }
  }
  const sdk = { RateLimitError, AuthenticationError: class extends Error {} }
  const sent = JSON.parse(
    JSON.stringify(
      cursorWorkerError(sdk as never, new RateLimitError('Too many requests'))
    )
  )
  expect(CursorFailure.toFailure(sent)).toMatchObject({
    kind: 'limit-reached',
    message: 'Too many requests',
    vendorCode: 'resource_exhausted',
    resetsAt: 4102444800 * 1000
  })
})

test('a code outside the SDK rate-limit list is not a limit', () => {
  expect(
    CursorFailure.toFailure({ message: 'x', code: 'USAGE_LIMIT_EXCEEDED' }).kind
  ).toBe('other')
})
