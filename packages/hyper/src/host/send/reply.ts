import type { Failure } from '../../events/values.js'
import { HyperFailure } from '../../failure.js'
import type { Failed } from '../failed.js'
import type { CommandResult } from '../ledger.js'

/** Send a change and wait for the harness's own reply. */
export const sendForReply = async <Reply, Result extends CommandResult>(input: {
  id: string
  replies: Map<string, (result: Reply) => void>
  alreadyPending: string
  submit: () => Promise<CommandResult>
  saved: () => { result: Reply } | undefined
  ended: Promise<Failed | null>
  stopOnPartial: boolean
  addReply: (delivery: CommandResult, reply: Reply) => Result
  failure: () => Failure
}): Promise<CommandResult | Result> => {
  const reply = Promise.withResolvers<Reply>()
  if (input.replies.has(input.id))
    throw new HyperFailure('invalid-request', input.alreadyPending)
  input.replies.set(input.id, reply.resolve)
  try {
    const delivery = await input.submit()
    if (
      delivery.refused !== undefined ||
      delivery.delivery === 'not-written' ||
      (input.stopOnPartial && delivery.delivery === 'partial')
    )
      return delivery
    const saved = input.saved()
    if (saved !== undefined) return input.addReply(delivery, saved.result)
    return await Promise.race([
      reply.promise.then(value => input.addReply(delivery, value)),
      input.ended.then(ended => ({
        ...delivery,
        refused: ended?.failure ?? input.failure()
      }))
    ])
  } finally {
    input.replies.delete(input.id)
  }
}
