import { isDeepStrictEqual } from 'node:util'
import type { ConversationExpectation } from '../session-store.js'

/** Check whether an operation id describes the same request. */
export const operationMatches = (
  saved: unknown,
  current: { expected: ConversationExpectation }
): boolean => {
  if (typeof saved !== 'object' || saved === null) return false
  const { expected: _saved, ...stored } = saved as typeof current
  const { expected: _current, ...request } = current
  return isDeepStrictEqual(stored, request)
}
