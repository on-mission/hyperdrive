import { setTimeout as delay } from 'node:timers/promises'
import type { CompactResult } from '../events/schema.js'
import type { Failure, ProviderId, SessionId } from '../events/values.js'
import { HyperFailure, operationFailure } from '../failure.js'
import type { createKeeperHost } from '../host/host.js'
import { projectHistory } from './history.js'

type CompactHost = Pick<
  ReturnType<typeof createKeeperHost>,
  'send' | 'readHistory' | 'sessionSnapshot' | 'readCommand'
>

/** The harness itself refused the request because a turn was running. */
const refusedBy = (
  finished: { refusal?: 'turn-running'; message: string | null },
  sessionId: SessionId
): void => {
  if (finished.refusal === 'turn-running')
    throw new HyperFailure(
      'invalid-request',
      finished.message ?? 'A turn is running.',
      { sessionId, refusal: 'turn-running' }
    )
}

/**
 * Asks the harness to compact its own context and waits for the attempt to
 * end. A command id the host has already written is never sent again: the
 * repeat reads the first request's outcome from the whole history, or waits
 * for it.
 */
export const compact = async (
  host: CompactHost,
  input: { sessionId: string; id: string; instructions?: string },
  released: () => boolean
): Promise<CompactResult> => {
  const sessionId = input.sessionId as SessionId
  const { id } = input
  const outcomeIn = (
    after?: Parameters<CompactHost['readHistory']>[0]['after']
  ): { result?: CompactResult; revision: number } => {
    const history = host.readHistory({
      sessionId,
      raw: false,
      ...(after === undefined ? {} : { after })
    })
    const { entries } = projectHistory(sessionId, history)
    const finished = entries.find(
      entry => entry.type === 'compaction.finished' && entry.commandId === id
    )
    // A compaction that ran as the command's own turn has ended when that
    // turn has. One that joined a running turn (`whileTurnRuns: 'joins'`)
    // has ended with its `compaction.finished`; that turn goes on.
    const ownTurn = (turn: string | null) =>
      turn === id ||
      entries.some(
        entry =>
          entry.type === 'turn.confirmed' &&
          entry.commandId === id &&
          entry.turnId === turn
      )
    const turnEnded = (turn: string | null) =>
      turn === null ||
      !ownTurn(turn) ||
      entries.some(
        entry => entry.type === 'turn.completed' && entry.turnId === turn
      )
    if (finished?.type === 'compaction.finished' && !turnEnded(finished.turnId))
      return { revision: history.historyRevision }
    if (finished?.type === 'compaction.finished') refusedBy(finished, sessionId)
    if (finished?.type === 'compaction.finished')
      return {
        revision: history.historyRevision,
        result: {
          outcome: finished.outcome,
          attemptId: finished.attemptId,
          turnId: finished.turnId,
          message: finished.message
        }
      }
    // The command's turn ended and the harness never compacted.
    const turnId =
      entries.find(
        entry => entry.type === 'turn.confirmed' && entry.commandId === id
      )?.turnId ?? id
    const ended = entries.find(
      entry => entry.type === 'turn.completed' && entry.turnId === turnId
    )
    return {
      revision: history.historyRevision,
      ...(ended?.type === 'turn.completed'
        ? {
            result: {
              outcome: ended.outcome === 'stopped' ? 'cancelled' : 'failed',
              attemptId: null,
              turnId,
              message:
                ended.outcome === 'failed'
                  ? (ended.failure?.message ?? ended.error ?? null)
                  : null
            }
          }
        : {})
    }
  }

  const turnRunning = (message: string, provider?: ProviderId) =>
    new HyperFailure('invalid-request', message, {
      sessionId,
      ...(provider === undefined ? {} : { provider }),
      refusal: 'turn-running'
    })
  const refusal = (refused: Failure, provider: ProviderId) =>
    refused.code === 'turn-running'
      ? turnRunning(refused.message, provider)
      : operationFailure(refused, { sessionId, cause: refused })

  const before = host.sessionSnapshot({ sessionId })
  const provider = before.definition.providerId
  const { entry: earlier } = await host.readCommand(sessionId, id)
  if (
    earlier !== null &&
    (earlier.command.type !== 'compact' ||
      earlier.command.instructions !== input.instructions)
  )
    throw new HyperFailure(
      'invalid-request',
      'That command id was already used for a different request.',
      { sessionId, refusal: 'command-id-conflict' }
    )
  if (earlier?.result?.refused !== undefined)
    throw refusal(earlier.result.refused, provider)
  // A saved command that was never written goes through the host again,
  // which writes it once.
  // Two calls with one command id can both get here before either is
  // saved. The pump then takes them one at a time: the second finds the
  // saved command, reuses its writes and its result. A write asked for
  // twice has the same opId, and Keeper writes an opId once.
  const written = earlier !== null && earlier.unsubmitted !== true
  if (!written) {
    const sent = await host.send({
      sessionId,
      id,
      command: {
        type: 'compact',
        ...(input.instructions === undefined
          ? {}
          : { instructions: input.instructions })
      }
    })
    if (sent.refused !== undefined) throw refusal(sent.refused, provider)
  }
  const after = written
    ? undefined
    : { entry: before.expected.historyRevision, eventIndex: null }
  for (;;) {
    if (released())
      throw new HyperFailure(
        'hyper-unavailable',
        'The session manager released the data folder.',
        { sessionId }
      )
    const { result, revision } = outcomeIn(after)
    if (result !== undefined) return result
    const snapshot = host.sessionSnapshot({ sessionId })
    if (snapshot.agentGone && snapshot.expected.historyRevision === revision)
      return {
        outcome: 'interrupted',
        attemptId: null,
        turnId: null,
        message: null
      }
    await delay(100)
  }
}
