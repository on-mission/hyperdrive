import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { createId, identifierSchema } from '../events/id.js'
import { type LogEntry, logEntrySchema } from '../events/schema.js'
import { rowEndSequence } from '../events/sequence.js'
import { TurnId } from '../events/turn-id.js'
import type { SessionId } from '../events/values.js'
import { HyperFailure, unsupportedByProvider } from '../failure.js'
import type { createKeeperHost } from '../host/host.js'
import {
  conversationChange,
  historyChange,
  projectHistory,
  reportedForkEphemeral
} from './history.js'
import { TurnIndex } from './turn-index.js'
import { indexedForkTurn } from './turn-index-cache.js'

export const forkSessionInputSchema = z.object({
  sessionId: identifierSchema,
  throughTurn: TurnId.schema.optional(),
  ephemeral: z.boolean().optional(),
  copyHistory: z.boolean().optional()
})

export type ForkSessionInput = z.infer<typeof forkSessionInputSchema>

export const forkSessionResultSchema = z.object({
  sessionId: identifierSchema,
  ephemeral: z.boolean()
})

export type ForkSessionResult = z.infer<typeof forkSessionResultSchema>

export type ForkPoint =
  | { kind: 'latest' }
  | { kind: 'through-turn'; turnId: string }

/** Resolve the provider's correlation ID and the exact child history cut. */
export const planFork = (
  input: ForkSessionInput,
  source: {
    log: readonly LogEntry[]
    initialBindingId: string | null
    bindingId: string
    vendorSessionId: string | null
    running: boolean
    supportsLatest: boolean
    supportsThroughTurn: boolean
  }
): { point: ForkPoint; throughEventId: string | null } => {
  if (
    !(input.throughTurn === undefined
      ? source.supportsLatest
      : source.supportsThroughTurn)
  )
    throw new HyperFailure(
      'invalid-request',
      'This provider cannot fork the requested mode.'
    )
  if (source.running)
    throw new HyperFailure(
      'invalid-request',
      'A running turn cannot be forked.'
    )

  const turn =
    input.throughTurn === undefined
      ? undefined
      : TurnIndex.build(source.log, source.initialBindingId).turns.find(
          item => item.id === input.throughTurn
        )
  if (input.throughTurn !== undefined && turn === undefined)
    throw new HyperFailure('invalid-request', 'That turn does not exist.')
  if (turn?.completed === null)
    throw new HyperFailure(
      'invalid-request',
      'A running turn cannot be forked.'
    )
  if (turn?.vendorTurnId === null)
    throw new HyperFailure(
      'invalid-request',
      'That turn has no vendor turn id.'
    )
  if (turn !== undefined && turn.bindingId !== source.bindingId)
    throw new HyperFailure(
      'invalid-request',
      'That turn belongs to another provider binding.'
    )
  if (source.vendorSessionId === null)
    throw new HyperFailure(
      'invalid-request',
      'This binding has no vendor session to fork.'
    )
  if (turn === undefined)
    return { point: { kind: 'latest' }, throughEventId: null }
  const { vendorTurnId, completed } = turn
  return {
    point: { kind: 'through-turn', turnId: vendorTurnId },
    throughEventId: completed
  }
}

/** A fork's failure, in the terms callers get. */
export const forkFailure = (
  error: unknown,
  providerId: string,
  sessionId: string
): unknown => {
  if (!(error instanceof Error && 'code' in error)) return error
  if (error.code === 'fork-invalid-handle')
    return new HyperFailure('other', 'The provider returned an invalid fork.', {
      sessionId
    })
  if (error.code === 'fork-unsupported')
    return unsupportedByProvider(providerId, 'fork', error.message, sessionId)
  return error
}

type ForkHost = Pick<
  ReturnType<typeof createKeeperHost>,
  'readHistory' | 'sessionSnapshot' | 'createSession'
>

export const forkSession = async (
  host: ForkHost,
  input: ForkSessionInput
): Promise<ForkSessionResult> => {
  const sessionId = input.sessionId as SessionId
  const snapshot = host.sessionSnapshot({ sessionId })
  const history = host.readHistory({ sessionId, raw: false })
  const view = projectHistory(sessionId, history)
  const { point, throughEventId } = planFork(input, {
    log: view.entries,
    initialBindingId: view.initialBindingId,
    bindingId: view.bindingId,
    vendorSessionId: view.resume?.vendorSessionId ?? null,
    running: !snapshot.idle,
    supportsLatest: true,
    supportsThroughTurn: true
  })
  const through =
    throughEventId === null
      ? (history.entries.at(-1)?.cursor ?? { entry: 0, eventIndex: null })
      : view.cursors.get(throughEventId)
  if (through === undefined)
    throw new HyperFailure('other', 'The fork history boundary is missing.', {
      sessionId
    })

  const ephemeral = input.ephemeral === true
  const operationId = createId()
  const child = randomUUID() as SessionId
  const marker: Extract<LogEntry, { type: 'session.forked' }> = {
    formatVersion: 1,
    id: createId(),
    sessionId: child,
    at: Date.now(),
    type: 'session.forked',
    from: {
      sessionId,
      bindingId: view.bindingId,
      throughTurn: input.throughTurn ?? null,
      ephemeral
    }
  }
  const { providerId, settings, declaredTools } = view.definition
  const childSessionId = await host
    .createSession({
      providerId,
      settings,
      declaredTools,
      sessionId: child,
      operationId,
      start: {
        kind: 'fork',
        point,
        expected: view.expected,
        ...(ephemeral ? { ephemeral } : {})
      },
      seedHistory: {
        sourceSessionId: sessionId,
        through: point.kind === 'latest' ? 'latest' : through,
        marker: conversationChange(operationId, operationId, marker)
      }
    })
    .catch((error: unknown) => {
      throw forkFailure(error, providerId, sessionId)
    })
  const record = host
    .readHistory({ sessionId: childSessionId, raw: false })
    .entries.find(
      entry =>
        entry.type === 'change' &&
        historyChange(entry.change)?.event.id === marker.id
    )
  return {
    sessionId: childSessionId,
    ephemeral: reportedForkEphemeral(record?.resume) ?? ephemeral
  }
}

type UnseededForkHost = Pick<
  ReturnType<typeof createKeeperHost>,
  | 'historySnapshot'
  | 'sessionSnapshot'
  | 'boundedForkHistory'
  | 'readTurnIndexRow'
  | 'createSession'
  | 'unseededForkResume'
> & { requestForkIndex?(id: SessionId): void }

const sourceBinding = (
  view: ReturnType<UnseededForkHost['historySnapshot']>,
  forked: boolean
): string => {
  for (let i = view.segments.length - 1; i >= 0; i--) {
    const row = view.segments[i]?.change
    if (row?.type !== 'change') continue
    const marker =
      historyChange(row.change)?.event ??
      logEntrySchema.safeParse(row.change).data
    if (marker?.type === 'session.switched') return marker.to.bindingId
    if (
      marker?.type === 'session.restored' ||
      marker?.type === 'session.compacted' ||
      marker?.type === 'session.rebound'
    )
      return marker.toBindingId
  }
  return forked
    ? view.sessionId
    : (view.segments[0]?.bindings[0]?.definition.incarnation ??
        view.definition.incarnation)
}

export const forkWithoutHistory = async (
  host: UnseededForkHost,
  input: ForkSessionInput
): Promise<ForkSessionResult> => {
  const sessionId = input.sessionId as SessionId
  const source = host.sessionSnapshot({ sessionId })
  if (!source.idle)
    throw new HyperFailure(
      'invalid-request',
      'A running turn cannot be forked.',
      { sessionId }
    )
  const view = host.historySnapshot(sessionId)
  const { epoch, historyRevision } = view
  const { incarnation } = view.definition
  const bindingId = sourceBinding(view, source.forkedFrom !== undefined)
  const vendorSessionId = view.resume?.vendorSessionId ?? null
  if (vendorSessionId === null)
    throw new HyperFailure(
      'invalid-request',
      'This binding has no vendor session to fork.',
      { sessionId }
    )

  let point: ForkPoint = { kind: 'latest' }
  if (input.throughTurn !== undefined) {
    const target = indexedForkTurn(host, view, input.throughTurn)
    if (
      target === undefined ||
      (target !== null && target.completed !== null && target.cursor === null)
    ) {
      const entries = host.boundedForkHistory(view, 0)
      if (entries === undefined) {
        host.requestForkIndex?.(sessionId)
        throw new HyperFailure(
          'other',
          'The turn index is warming. Retry the fork when it is ready.',
          {
            refusal: 'fork-index-not-ready',
            sessionId
          }
        )
      }
      const projected = projectHistory(sessionId, { ...view, entries })
      const plan = planFork(input, {
        log: projected.entries,
        bindingId: projected.bindingId,
        initialBindingId: projected.initialBindingId,
        vendorSessionId,
        running: false,
        supportsLatest: true,
        supportsThroughTurn: true
      })
      if (
        plan.throughEventId === null ||
        !projected.cursors.has(plan.throughEventId)
      )
        throw new HyperFailure(
          'other',
          'The fork history boundary is missing.',
          { sessionId }
        )
      point = plan.point
    } else {
      if (target === null)
        throw new HyperFailure('invalid-request', 'That turn does not exist.', {
          sessionId
        })
      if (target.completed === null)
        throw new HyperFailure(
          'invalid-request',
          'A running turn cannot be forked.',
          { sessionId }
        )
      if (target.vendorTurnId === null)
        throw new HyperFailure(
          'invalid-request',
          'That turn has no vendor turn id.',
          { sessionId }
        )
      if (target.bindingId !== bindingId)
        throw new HyperFailure(
          'invalid-request',
          'That turn belongs to another provider binding.',
          { sessionId }
        )
      point = { kind: 'through-turn', turnId: target.vendorTurnId }
    }
  }

  const through =
    point.kind === 'latest' ? rowEndSequence(historyRevision) : undefined
  if (point.kind === 'latest' && through === undefined)
    throw new HyperFailure(
      'sequence-capacity',
      'The source has exceeded its sequence capacity.',
      { sessionId }
    )
  const operationId = createId()
  const child = randomUUID() as SessionId
  const ephemeral = input.ephemeral === true
  const marker: Extract<LogEntry, { type: 'session.forked' }> = {
    formatVersion: 1,
    id: createId(),
    sessionId: child,
    at: Date.now(),
    type: 'session.forked',
    from: {
      sessionId,
      bindingId,
      throughTurn: input.throughTurn ?? null,
      ephemeral,
      ...(through === undefined ? {} : { epoch, through })
    }
  }
  const { providerId, settings, declaredTools } = source.definition
  const childSessionId = await host
    .createSession({
      providerId,
      settings,
      declaredTools,
      sessionId: child,
      operationId,
      start: {
        kind: 'fork',
        sourceSessionId: sessionId,
        point,
        expected: { epoch, historyRevision, incarnation, bounded: true },
        ...(ephemeral ? { ephemeral } : {})
      },
      forkMarker: conversationChange(operationId, operationId, marker)
    })
    .catch((error: unknown) => {
      throw forkFailure(error, providerId, sessionId)
    })
  return {
    sessionId: childSessionId,
    ephemeral:
      reportedForkEphemeral(host.unseededForkResume(childSessionId)) ??
      ephemeral
  }
}
