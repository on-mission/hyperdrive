import type { HarnessOptions } from '../events/session-types.js'
import { HyperFailure } from '../failure.js'
import type { Provider } from '../providers/contract.js'

/** Refuse native options that cannot be passed without replacing Hyper's fields. */
export const checkHarnessOptions = (input: {
  provider: Provider
  options: HarnessOptions | undefined
  sessionId?: string
}): void => {
  const entry = input.options?.[input.provider.id]
  if (entry === undefined) return
  const support = input.provider.support.harnessOptions
  if (support === undefined)
    throw new HyperFailure(
      'unsupported-by-provider',
      `${input.provider.id} cannot pass harness options: ${Object.keys(entry).join(', ')}.`,
      {
        provider: input.provider.id,
        capability: 'harnessOptions',
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId })
      }
    )
  const paths = (
    value: unknown,
    prefix = ''
  ): { path: string; container: boolean }[] => {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
      return []
    return Object.entries(value).flatMap(([key, child]) => {
      const path = prefix.length === 0 ? key : `${prefix}.${key}`
      const container =
        child !== null && typeof child === 'object' && !Array.isArray(child)
      return [{ path, container }, ...paths(child, path)]
    })
  }
  const requested = paths(entry)
  const conflicts = support.protectedKeys.filter(key =>
    requested.some(
      ({ path, container }) =>
        path === key ||
        path.startsWith(`${key}.`) ||
        (!container &&
          key.startsWith(`${path}.`) &&
          !support.wholeValueKeys?.includes(path))
    )
  )
  if (conflicts.length > 0)
    throw new HyperFailure(
      'invalid-request',
      `${input.provider.id} controls harness options: ${conflicts.join(', ')}.`,
      {
        provider: input.provider.id,
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId })
      }
    )
}
