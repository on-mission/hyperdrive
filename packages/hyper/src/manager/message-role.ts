import type { MessageRole } from '../events/schema.js'
import { unsupportedByProvider } from '../failure.js'
import type { AnyProvider } from '../providers/contract.js'

/**
 * Refuse a role the provider does not take, before anything is recorded or
 * queued.
 */
export const requireMessageRole = (input: {
  provider: AnyProvider
  role: MessageRole
  sessionId?: string
}): void => {
  if (input.provider.support.messageRoles.includes(input.role)) return
  throw unsupportedByProvider(
    input.provider.id,
    'messageRoles',
    `${input.provider.id} does not take a ${input.role} message.`,
    input.sessionId
  )
}
