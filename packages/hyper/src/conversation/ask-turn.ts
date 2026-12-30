import { setTimeout as delay } from 'node:timers/promises'
import { createId } from '../events/id.js'
import type { SessionId } from '../events/values.js'
import { HyperFailure, operationFailure } from '../failure.js'
import type { createKeeperHost } from '../host/host.js'
import { projectHistory } from './history.js'
import { TurnIndex } from './turn-index.js'

type AskHost = Pick<
  ReturnType<typeof createKeeperHost>,
  'send' | 'readHistory' | 'sessionSnapshot' | 'interactiveRequest'
>

/** Send a message as an ordinary turn and wait for its final answer. */
export const askTurn = async (
  host: AskHost,
  input: { sessionId: string; text: string },
  signal?: AbortSignal,
  failOnRequest = false
): Promise<string> => {
  const sessionId = input.sessionId as SessionId
  const id = createId()
  const before = host.sessionSnapshot({ sessionId })
  const after = { entry: before.expected.historyRevision, eventIndex: null }
  const checkRequest = () => {
    const request = host.interactiveRequest(sessionId)
    if (request !== undefined)
      throw new HyperFailure(
        'other',
        request === 'question'
          ? 'The temporary agent asked a question.'
          : 'The temporary agent asked for permission.',
        { sessionId }
      )
  }
  const sent = await host.send({
    sessionId,
    id,
    command: { type: 'prompt', text: input.text },
    idleOnly: true,
    failOnRequest
  })
  if (failOnRequest) checkRequest()
  if (sent.refused !== undefined)
    throw operationFailure(sent.refused, { sessionId, cause: sent.refused })
  if (sent.turnId === undefined)
    throw new HyperFailure(
      'invalid-request',
      'The message did not start a turn.',
      {
        sessionId
      }
    )

  for (;;) {
    const history = host.readHistory({ sessionId, raw: false, after })
    const { entries } = history
    const start = entries.find(
      entry =>
        entry.type === 'batch' &&
        entry.batch.starts?.some(
          turn => turn.commandId === id && turn.turnId === sent.turnId
        )
    )
    if (start !== undefined) {
      const projected = projectHistory(sessionId, {
        ...history,
        entries: entries.filter(
          entry => entry.incarnation === start.incarnation
        )
      })
      if (failOnRequest) checkRequest()
      const turn = TurnIndex.build(projected.entries).turns.find(
        turn => turn.vendorTurnId === sent.turnId
      )
      const end = projected.entries.find(entry => entry.id === turn?.completed)
      if (end?.type === 'turn.completed') {
        const reply = projected.entries.find(entry => entry.id === turn?.agent)
        if (end.outcome === 'completed' && reply?.type === 'text.completed')
          return reply.text
        throw new HyperFailure(
          end.outcome === 'failed'
            ? (end.failure?.kind ?? 'other')
            : end.outcome === 'stopped'
              ? 'cancelled'
              : 'other',
          end.outcome === 'failed'
            ? (end.failure?.message ?? end.error)
            : `The turn ${end.outcome}.`,
          {
            ...(end.outcome === 'failed' ? end.failure : undefined),
            provider: history.definition.providerId,
            sessionId,
            turnId: end.turnId
          }
        )
      }
    }
    const snapshot = host.sessionSnapshot({ sessionId })
    if (
      (start !== undefined &&
        snapshot.definition.incarnation !== start.incarnation) ||
      snapshot.agentGone ||
      snapshot.idle
    ) {
      // The session can become idle immediately after the history read.
      if (
        host.sessionSnapshot({ sessionId }).expected.historyRevision !==
        history.historyRevision
      )
        continue
      throw new HyperFailure(
        'provider-unavailable',
        'The conversation stream closed before the reply.',
        {
          sessionId,
          provider: snapshot.definition.providerId
        }
      )
    }
    await delay(40, undefined, { signal })
  }
}
