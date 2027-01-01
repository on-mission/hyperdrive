import type { SessionId } from '../../events/values.js'
import type { ForkPoint, ForkResult } from '../../providers/contract.js'
import { requestHoldsSession } from '../commands.js'
import { failure } from '../failed.js'
import type { ConversationExpectation, ForkOutcome } from '../session-store.js'
import type { ChangeContext } from './context.js'
import { operationMatches } from './same-operation.js'
import { unchangedSince } from './unchanged.js'

/** Fork an idle conversation at its expected boundary. */
export const createFork = (
  context: Pick<
    ChangeContext,
    'files' | 'gates' | 'history' | 'lifecycle' | 'roster'
  >
) => {
  const { roster, lifecycle, gates, files, history } = context
  const forkConversation = async (
    {
      expected: { epoch, ...expected },
      ...request
    }: {
      sessionId: SessionId
      operationId: string
      expected: ConversationExpectation
      point: ForkPoint
      ephemeral?: boolean
    },
    insideReplacement = false
  ): Promise<ForkOutcome> => {
    const input = { ...request, expected }
    const live = roster.get(input.sessionId)
    if (live === undefined || lifecycle.phase() !== 'live')
      return {
        refused: failure(
          'session-unavailable',
          'The source session is not live.'
        ).failure
      }
    const id = `fork/${input.operationId}`
    const previous = files
      .withEach(input.sessionId, store => {
        const saved = store.fork(id)
        return saved === undefined ? [] : [saved]
      })
      .at(-1)
    if (previous !== undefined)
      return operationMatches(previous.input, input)
        ? previous.result
        : {
            refused: failure(
              'operation-conflict',
              'Fork operation ID already has different input.'
            ).failure
          }
    const supported =
      input.point.kind === 'latest'
        ? live.forkSupport?.latest
        : live.forkSupport?.throughTurn
    if (!supported || live.forkSupport?.runsIn === 'candidate')
      return {
        refused: failure(
          'fork-unsupported',
          'The requested fork is unavailable.'
        ).failure
      }
    if (
      (!insideReplacement && gates.isChanging(input.sessionId)) ||
      requestHoldsSession(live.requests.values()) ||
      live.store.state().activeTurnId !== null ||
      (insideReplacement
        ? epoch !== undefined && history.epoch(input.sessionId) !== epoch
        : !unchangedSince({
            history,
            sessionId: input.sessionId,
            incarnation: live.store.definition.incarnation,
            expected: {
              ...input.expected,
              ...(epoch === undefined ? {} : { epoch })
            }
          }))
    )
      return {
        refused: failure(
          'source-changed',
          'The source conversation changed or is busy.'
        ).failure
      }
    if (!insideReplacement) gates.startChange(input.sessionId)
    const reply = Promise.withResolvers<ForkResult>()
    live.forkReplies.set(id, reply.resolve)
    live.store.saveFork(id, input, { unknown: true })
    try {
      const command = await lifecycle.duringWork(() =>
        live.commands.send(
          id,
          {
            type: 'fork',
            point: input.point,
            ephemeral: input.ephemeral === true
          },
          null
        )
      )
      if (command.refused !== undefined && command.delivery === 'not-written') {
        const result = { refused: command.refused }
        live.store.saveFork(id, input, result)
        return result
      }
      return await lifecycle.duringWork(() =>
        Promise.race([
          reply.promise,
          live.result.then(() => ({ unknown: true }) as const)
        ])
      )
    } finally {
      live.forkReplies.delete(id)
      if (!insideReplacement) gates.endChange(input.sessionId)
      live.commands.notify()
    }
  }

  return forkConversation
}
export type Fork = ReturnType<typeof createFork>
