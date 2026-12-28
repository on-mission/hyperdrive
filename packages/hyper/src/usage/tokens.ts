import { sift } from 'radash'
import type { UsageTokens } from '../events/schema.js'

/** A broken vendor identity. The caller reports each one. Numbers stay. */
export type TokenIdentityClause =
  | 'total != input + output'
  | 'reasoning > output'
  | 'cachedRead + cacheCreation > input'
  | 'cacheCreationExtended > cacheCreation'

export type TokenIdentity = {
  clauses: readonly TokenIdentityClause[]
  tokens: UsageTokens
}

const totalClause = (tokens: UsageTokens): TokenIdentityClause | null => {
  const { total, input, output } = tokens
  if (total === null || input === null || output === null) return null
  if (total === input + output) return null
  return 'total != input + output'
}

const reasoningClause = (tokens: UsageTokens): TokenIdentityClause | null => {
  const { reasoning, output } = tokens
  if (reasoning === null || output === null) return null
  if (reasoning <= output) return null
  return 'reasoning > output'
}

/**
 * `cacheCreationExtended` is a part of `cacheCreation`, not a fourth
 * input. It stands in for the write total only when that total is null.
 */
const writesAgainstInput = (tokens: UsageTokens): number | null => {
  if (tokens.cacheCreation !== null) return tokens.cacheCreation
  const extended = tokens.cacheCreationExtended
  if (extended === undefined || extended === null) return null
  return extended
}

const cacheClause = (tokens: UsageTokens): TokenIdentityClause | null => {
  const writes = writesAgainstInput(tokens)
  const { cachedRead, input } = tokens
  if (cachedRead === null || input === null || writes === null) return null
  if (cachedRead + writes <= input) return null
  return 'cachedRead + cacheCreation > input'
}

const extendedClause = (tokens: UsageTokens): TokenIdentityClause | null => {
  const { cacheCreation, cacheCreationExtended } = tokens
  if (
    cacheCreation === null ||
    cacheCreationExtended === undefined ||
    cacheCreationExtended === null
  ) {
    return null
  }
  if (cacheCreationExtended <= cacheCreation) return null
  return 'cacheCreationExtended > cacheCreation'
}

/**
 * One identity policy. A clause whose counts are null is skipped, not
 * broken. `tokens` are the vendor numbers, except `reasoning` is null
 * when, and only when, it is greater than `output`. No other count changes.
 */
export const checkTokenIdentity = (tokens: UsageTokens): TokenIdentity => {
  const reasoning = reasoningClause(tokens)
  return {
    clauses: sift([
      totalClause(tokens),
      reasoning,
      cacheClause(tokens),
      extendedClause(tokens)
    ]),
    tokens: reasoning === null ? tokens : { ...tokens, reasoning: null }
  }
}

/** A bag with every count unknown. */
export const emptyTokens = (): UsageTokens => ({
  input: null,
  cachedRead: null,
  cacheCreation: null,
  output: null,
  reasoning: null,
  total: null
})

const addCount = (
  current: number | null,
  next: number | null
): number | null => {
  if (next === null) return current
  if (current === null) return next
  return current + next
}

// Keep the field absent only when neither input mentions it. This preserves
// the distinction providers use for an unavailable cache tier while still
// adding a tier count when either request supplied one.
const addOptionalCount = (
  current: number | null | undefined,
  next: number | null | undefined
): number | null | undefined => {
  if (current === undefined && next === undefined) return undefined
  return addCount(current ?? null, next ?? null)
}

/**
 * Two bags added count by count. A null side adds nothing; both null
 * stays null. The optional extended cache-write count is preserved and
 * added too.
 */
export const addTokens = (
  current: UsageTokens,
  next: UsageTokens
): UsageTokens => {
  const cacheCreationExtended = addOptionalCount(
    current.cacheCreationExtended,
    next.cacheCreationExtended
  )
  return {
    input: addCount(current.input, next.input),
    cachedRead: addCount(current.cachedRead, next.cachedRead),
    cacheCreation: addCount(current.cacheCreation, next.cacheCreation),
    ...(cacheCreationExtended === undefined ? {} : { cacheCreationExtended }),
    output: addCount(current.output, next.output),
    reasoning: addCount(current.reasoning, next.reasoning),
    total: addCount(current.total, next.total)
  }
}

const sameCount = (
  left: number | null | undefined,
  right: number | null | undefined
): boolean => (left ?? null) === (right ?? null)

/** Every count equal. An omitted count equals null. */
export const sameTokens = (left: UsageTokens, right: UsageTokens): boolean =>
  sameCount(left.input, right.input) &&
  sameCount(left.cachedRead, right.cachedRead) &&
  sameCount(left.cacheCreation, right.cacheCreation) &&
  sameCount(left.cacheCreationExtended, right.cacheCreationExtended) &&
  sameCount(left.output, right.output) &&
  sameCount(left.reasoning, right.reasoning) &&
  sameCount(left.total, right.total)
