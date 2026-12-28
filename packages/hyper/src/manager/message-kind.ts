import type { MessageKind } from '../events/schema.js'
import { unsupportedByProvider } from '../failure.js'
import type { AnyProvider } from '../providers/contract.js'

/**
 * Refuse a kind the provider does not take, before anything is recorded or
 * queued.
 */
export const requireMessageKind = (input: {
  provider: AnyProvider
  kind: MessageKind
  sessionId?: string
}): void => {
  if (input.provider.support.messageKinds.includes(input.kind)) return
  throw unsupportedByProvider(
    input.provider.id,
    'messageKinds',
    `${input.provider.id} does not take a ${input.kind} message.`,
    input.sessionId
  )
}
