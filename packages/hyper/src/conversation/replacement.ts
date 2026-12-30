import { createHash } from 'node:crypto'
import type { LogEntry } from '../events/schema.js'
import type { Failure, SessionId } from '../events/values.js'
import { HyperFailure, operationFailure } from '../failure.js'
import type { ChangeDiagnostic } from '../host/change/diagnostic.js'
import type { createKeeperHost } from '../host/host.js'
import type { ReplacementOutcome } from '../host/session-store.js'
import { Handoff } from './handoff.js'
import { conversationChange, historyChange } from './history.js'

type WorkHost = Pick<
  ReturnType<typeof createKeeperHost>,
  | 'sessionSnapshot'
  | 'hasPendingPrompt'
  | 'hasPendingSteer'
  | 'hasPendingDeferredCommands'
>

/**
 * What keeps a session's conversation from being replaced, read from its
 * saved summary. Queued messages that are only waiting (including one the
 * vendor did not take) are not turns and stay queued across a replacement;
 * only work already handed to the agent counts.
 */
export const unfinishedWork = (
  host: WorkHost,
  sessionId: SessionId,
  action: string
): HyperFailure | undefined => {
  const { summary } = host.sessionSnapshot({ sessionId })
  if (
    (summary.openTools?.size ?? 0) > 0 ||
    (summary.openHelpers?.size ?? 0) > 0
  )
    return new HyperFailure(
      'invalid-request',
      `Unfinished tools or helpers prevent ${action}.`,
      { sessionId }
    )
  if (
    summary.observedQueue?.queue.queued.some(
      message => message.handover.state === 'handed-over'
    ) === true ||
    host.hasPendingPrompt(sessionId) ||
    host.hasPendingSteer(sessionId) ||
    host.hasPendingDeferredCommands(sessionId)
  )
    return new HyperFailure(
      'invalid-request',
      `A message already handed to the agent prevents ${action}.`,
      { sessionId }
    )
  return undefined
}

export const operationFingerprint = (input: unknown): string =>
  createHash('sha256')
    .update(
      JSON.stringify(input, (_key, value: unknown) => {
        if (value === null || typeof value !== 'object' || Array.isArray(value))
          return value
        return Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
        )
      })
    )
    .digest('hex')

export const replacementFailure = (failure: Failure, sessionId: string) =>
  operationFailure(
    failure.code === 'source-changed'
      ? { ...failure, message: Handoff.staleMessage }
      : failure,
    failure.code === 'source-changed'
      ? { sessionId, refusal: 'stale-handoff' }
      : { sessionId }
  )

type ReplacementHost = Pick<
  ReturnType<typeof createKeeperHost>,
  'getConversationReplacement' | 'continueConversationReplacement'
>

export const finishReplacement = (
  host: ReplacementHost,
  result: ReplacementOutcome | { refused: Failure },
  sessionId: SessionId,
  operationId: string
): void => {
  if ('refused' in result) throw replacementFailure(result.refused, sessionId)
  if (
    host.getConversationReplacement({ sessionId, operationId })?.step !==
    'committed'
  )
    throw new HyperFailure(
      'other',
      'The conversation replacement is still pending.',
      { sessionId }
    )
}

export const savedReplacementEvent = async <Type extends LogEntry['type']>(
  host: ReplacementHost,
  sessionId: SessionId,
  operationId: string,
  fingerprint: string,
  type: Type,
  diagnostic?: ChangeDiagnostic
): Promise<Extract<LogEntry, { type: Type }> | undefined> => {
  const operation = host.getConversationReplacement({ sessionId, operationId })
  if (operation === undefined) return undefined
  const change = historyChange(operation.input.historyChange)
  if (change?.fingerprint !== fingerprint || change.event.type !== type)
    throw new HyperFailure(
      'invalid-request',
      'That command id was already used for a different request.',
      { sessionId, refusal: 'command-id-conflict' }
    )
  if (operation.refusal !== undefined)
    throw replacementFailure(operation.refusal, sessionId)
  if (operation.step === 'abandoned')
    throw new HyperFailure(
      'invalid-request',
      'The conversation replacement was abandoned.',
      { sessionId }
    )
  if (operation.step !== 'committed') {
    const result = await host.continueConversationReplacement(
      {
        sessionId,
        operationId
      },
      diagnostic
    )
    finishReplacement(host, result, sessionId, operationId)
  }
  return change.event as Extract<LogEntry, { type: Type }>
}

type PrefixHost = ReplacementHost &
  Pick<ReturnType<typeof createKeeperHost>, 'replaceConversation'>

type PrefixPoint = Extract<
  import('../host/session-store.js').ReplaceConversationInput['mode'],
  { point: unknown }
>['point']

const prefixRefused = (code: string): boolean =>
  code === 'fork-unsupported' ||
  code === 'fork-invalid-handle' ||
  code === 'fork-failed' ||
  code === 'resume-target-missing'

export const prefixReplacement = <
  Type extends 'session.restored' | 'session.compacted'
>(
  host: PrefixHost,
  sessionId: SessionId,
  operationId: string,
  fingerprint: string,
  type: Type,
  diagnostic?: ChangeDiagnostic
) => {
  type Marker = Extract<LogEntry, { type: Type }>
  const prefixId = `prefix/${operationId}`
  const replay = async (): Promise<Marker | undefined> => {
    const fresh = await savedReplacementEvent(
      host,
      sessionId,
      operationId,
      fingerprint,
      type,
      diagnostic
    )
    if (fresh !== undefined) return fresh
    const saved = host.getConversationReplacement({
      sessionId,
      operationId: prefixId
    })
    if (saved === undefined) return undefined
    const change = historyChange(saved.input.historyChange)
    if (change?.fingerprint !== fingerprint || change.event.type !== type)
      throw new HyperFailure(
        'invalid-request',
        'That command id was already used for a different request.',
        { sessionId, refusal: 'command-id-conflict' }
      )
    if (saved.refusal !== undefined) {
      if (prefixRefused(saved.refusal.code)) return undefined
      throw replacementFailure(saved.refusal, sessionId)
    }
    if (saved.step === 'committed') return change.event as Marker
    if (saved.step === 'abandoned')
      throw new HyperFailure(
        'invalid-request',
        'The conversation replacement was abandoned.',
        { sessionId }
      )
    const result = await host.continueConversationReplacement(
      {
        sessionId,
        operationId: prefixId
      },
      diagnostic
    )
    if ('refused' in result && prefixRefused(result.refused.code))
      return undefined
    finishReplacement(host, result, sessionId, prefixId)
    return change.event as Marker
  }

  const apply = async (
    point: PrefixPoint | undefined,
    build: (
      id: string,
      mode: import('../host/session-store.js').ReplaceConversationInput['mode']
    ) =>
      | {
          input: Parameters<PrefixHost['replaceConversation']>[0]
          marker: Marker
        }
      | Promise<{
          input: Parameters<PrefixHost['replaceConversation']>[0]
          marker: Marker
        }>
  ): Promise<Marker> => {
    const prior = host.getConversationReplacement({
      sessionId,
      operationId: prefixId
    })
    let refusal = prior?.refusal
    if (point !== undefined && prior?.step !== 'abandoned') {
      const prefix = await build(prefixId, { kind: 'fork', point })
      const result = await host.replaceConversation(prefix.input, diagnostic)
      if (!('refused' in result) || !prefixRefused(result.refused.code)) {
        finishReplacement(host, result, sessionId, prefixId)
        return prefix.marker
      }
      refusal = result.refused
    }
    const fresh = await build(operationId, { kind: 'fresh' })
    const result = await host.replaceConversation(
      {
        ...fresh.input,
        ...(refusal === undefined
          ? {}
          : {
              historyChange: conversationChange(
                operationId,
                fingerprint,
                fresh.marker,
                `The provider could not fork the conversation. Continuing with a text handoff. ${refusal.message}`
              )
            })
      },
      diagnostic
    )
    finishReplacement(host, result, sessionId, operationId)
    return fresh.marker
  }
  return { replay, apply }
}
