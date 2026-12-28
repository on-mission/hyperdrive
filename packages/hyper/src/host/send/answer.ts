import { HyperFailure } from '../../failure.js'
import type { RequestId } from '../../keeper/record.js'
import type { Lifecycle } from '../lifecycle.js'
import type { Prompts } from './prompt.js'
import type { Attempt } from './types.js'

/** Sends an answer and waits until the harness confirms or refuses it. */
export const sendAnswer = async ({
  attempt,
  requestId,
  submit,
  lifecycle
}: {
  attempt: Attempt
  requestId: RequestId
  submit: Prompts['submit']
  lifecycle: Lifecycle
}) => {
  const { input, live, signal } = attempt
  const targetTurn = live.store.state().activeTurnId
  const delivery = await submit(attempt)
  if (
    delivery.refused !== undefined ||
    ['not-written', 'unknown', 'partial'].includes(delivery.delivery)
  )
    return delivery
  for (;;) {
    const changed = Promise.withResolvers<void>()
    const wake = () => changed.resolve()
    live.stopWaiters.add(wake)
    signal.addEventListener('abort', wake, { once: true })
    try {
      signal.throwIfAborted()
      if (!lifecycle.acceptsCommands())
        throw new HyperFailure(
          'hyper-unavailable',
          'The session manager has released this folder.',
          { sessionId: input.sessionId }
        )
      const current = (await live.store.ledger.getCommand(input.id))?.result
      if (!lifecycle.acceptsCommands())
        throw new HyperFailure(
          'hyper-unavailable',
          'The session manager has released this folder.',
          { sessionId: input.sessionId }
        )
      if (
        current?.disposition !== undefined ||
        current?.refused !== undefined
      ) {
        if (
          current.disposition !== 'accepted' ||
          !live.requests.has(requestId) ||
          !live.ready
        )
          return current
      } else if (
        !live.ready ||
        (targetTurn !== null && live.store.hasCompletedTurn(targetTurn))
      ) {
        const unknown = { ...delivery, delivery: 'unknown' as const }
        await live.store.ledger.recordCommandResult(input.id, unknown)
        return unknown
      }
      await Promise.race([changed.promise, live.result])
    } finally {
      live.stopWaiters.delete(wake)
      signal.removeEventListener('abort', wake)
    }
  }
}
