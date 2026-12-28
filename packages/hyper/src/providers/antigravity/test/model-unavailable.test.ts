import { expect, test } from 'vitest'
import { AntigravityFailure } from '../failure.js'

/**
 * agy refuses a model id it does not know, with its own words (recorded live
 * on agy 1.6.0): the failure is model-unavailable, and agy's error is kept whole.
 */
test('an unknown model id from agy is model-unavailable, with agy’s error kept', () => {
  const error = {
    code: -32602,
    message: 'Unknown model ID: gemini-no-such-model'
  }
  const failure = AntigravityFailure.toFailure(error)
  expect(failure).toMatchObject({
    kind: 'model-unavailable',
    message: 'Unknown model ID: gemini-no-such-model',
    vendorCode: -32602
  })
  expect(failure.raw).toBeDefined()
})
