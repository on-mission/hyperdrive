import {
  conversationChangedSince,
  historyBatchThrough
} from '../../conversation/history.js'
import type { JsonValue, SessionId } from '../../events/values.js'
import { operationFailure } from '../../failure.js'
import type { Incarnation } from '../../keeper/record.js'
import type {
  ForkPoint,
  AnyProvider as Provider,
  ResumeHandle
} from '../../providers/contract.js'
import { requestHoldsSession } from '../commands.js'
import { loadLegacyHandoff } from '../files/pending-handoff.js'
import type { SessionHistory } from '../files/session-history.js'
import { savedSnapshot } from '../files/session-snapshot.js'
import type {
  CreateSessionInput,
  HistoryEntry,
  SessionDefinition
} from '../session-store.js'
import type { ChangeContext } from './context.js'
import type { Ensure } from './ensure.js'
import type { Fork } from './fork.js'

/** Prepare a fork source and its saved seed at the caller's boundaries. */
export const createForkSource = ({
  context,
  ensureAgent,
  forkConversation
}: {
  context: Pick<ChangeContext, 'files' | 'history' | 'lifecycle' | 'roster'>
  ensureAgent: Ensure
  forkConversation: Fork
}) => {
  const { history, lifecycle, roster, files } = context
  const forkSource = async ({
    input,
    start,
    sessionId,
    provider,
    requireRunningSource,
    gateSource,
    sourceChanging
  }: {
    input: CreateSessionInput
    start: NonNullable<CreateSessionInput['start']>
    sessionId: SessionId
    provider: Provider
    requireRunningSource: boolean
    gateSource: (id: SessionId) => void
    sourceChanging: (id: SessionId) => boolean
  }) => {
    let sourceHistory: ReturnType<typeof history.read> | undefined
    let forkHandoff: string | undefined
    let initialResume: ResumeHandle | undefined
    let initialFork:
      | {
          source: ResumeHandle
          point: ForkPoint
          ephemeral?: boolean
        }
      | undefined

    const sourceId = start.sourceSessionId ?? input.seedHistory?.sourceSessionId
    if (sourceId !== undefined) {
      const migration = files.prepareStoreUse(sourceId, lifecycle.hostSignal())
      if (migration !== undefined) await migration
    }
    const point = start.point
    let expected = start.expected
    if (sourceId !== undefined && roster.get(sourceId)?.ready !== true) {
      const before = history.read({
        sessionId: sourceId,
        raw: false,
        after: { entry: expected.historyRevision, eventIndex: null }
      })
      if (
        before.definition.incarnation !== expected.incarnation ||
        conversationChangedSince(before, expected.historyRevision)
      )
        throw Object.assign(new Error('The source conversation changed.'), {
          code: 'source-changed'
        })
      if (requireRunningSource)
        throw new Error('The source agent is no longer running.')
      const available = await lifecycle.runWith(lifecycle.hostSignal(), () =>
        ensureAgent(sourceId)
      )
      if ('refused' in available)
        throw Object.assign(
          new Error(available.refused.message),
          available.refused
        )
      expected = {
        ...expected,
        incarnation: savedSnapshot(files, sourceId).definition.incarnation
      }
    }
    const source = sourceId === undefined ? undefined : roster.get(sourceId)
    const handle = source?.store.state().resume
    if (
      point.kind === 'latest'
        ? !provider.support.fork.latest
        : !provider.support.fork.throughTurn
    )
      throw Object.assign(
        new Error('This provider cannot fork the requested mode.'),
        { code: 'fork-unsupported' }
      )
    if (
      source === undefined ||
      sourceId === undefined ||
      handle === undefined ||
      source.store.definition.providerId !== input.providerId
    )
      throw new Error('The requested source fork is unavailable.')
    if (
      !source.ready ||
      sourceChanging(sourceId) ||
      source.commands.hasInteractiveWork ||
      requestHoldsSession(source.requests.values()) ||
      source.store.state().activeTurnId !== null
    )
      throw Object.assign(new Error('The source conversation is busy.'), {
        code: 'source-changed'
      })
    const seedSource = input.seedHistory?.sourceSessionId
    if (seedSource !== undefined && seedSource !== sourceId)
      throw new Error('The fork and its seed must use the same source.')
    gateSource(sourceId)
    const sourceCheck = history.read({
      sessionId: sourceId,
      raw: false,
      after: { entry: expected.historyRevision, eventIndex: null }
    })
    if (
      expected.incarnation !== sourceCheck.definition.incarnation ||
      conversationChangedSince(sourceCheck, expected.historyRevision)
    )
      throw Object.assign(new Error('The source conversation changed.'), {
        code: 'source-changed'
      })
    if (input.seedHistory !== undefined) {
      sourceHistory = history.read({ sessionId: sourceId, raw: true })
      loadLegacyHandoff(files, source.store)
      forkHandoff = source.store.state().pendingHandoff?.text
    }
    const { ephemeral } = start
    if (provider.agent.forkRunsIn === 'candidate') {
      initialFork = {
        source: handle,
        point,
        ...(ephemeral === undefined ? {} : { ephemeral })
      }
    } else {
      const result = await forkConversation(
        {
          sessionId: sourceId,
          operationId: `create/${input.operationId ?? sessionId}`,
          point,
          expected,
          ...(ephemeral === undefined ? {} : { ephemeral })
        },
        true
      )
      if (!('resume' in result))
        throw 'refused' in result
          ? Object.assign(
              operationFailure(result.refused, {
                sessionId: sourceId,
                provider: provider.id
              }),
              { code: result.refused.code }
            )
          : new Error('The fork outcome is unknown.')
      initialResume = result.resume
    }
    return { sourceHistory, forkHandoff, initialResume, initialFork }
  }
  const seedEntries = ({
    seedHistory,
    sourceHistory,
    definition,
    incarnation,
    resume
  }: {
    seedHistory: CreateSessionInput['seedHistory']
    sourceHistory: ReturnType<SessionHistory['read']> | undefined
    definition: SessionDefinition
    incarnation: Incarnation
    resume: ResumeHandle | undefined
  }): HistoryEntry<JsonValue>[] => {
    let seed: HistoryEntry<JsonValue>[] = []
    if (seedHistory !== undefined) {
      const { sourceSessionId, through, marker } = seedHistory
      const source =
        sourceHistory ?? history.read({ sessionId: sourceSessionId, raw: true })
      seed = source.entries.flatMap(entry => {
        if (through === 'latest' || entry.cursor.entry < through.entry)
          return [entry]
        if (entry.cursor.entry !== through.entry) return []
        if (entry.type === 'batch' && through.eventIndex !== null)
          return [
            {
              ...entry,
              batch: historyBatchThrough(entry.batch, through.eventIndex)
            }
          ]
        return [entry]
      })
      seed.push({
        type: 'change',
        cursor: { entry: seed.length + 1, eventIndex: null },
        definition,
        incarnation,
        resume,
        change: marker
      })
    }

    return seed
  }
  return { forkSource, seedEntries }
}
export type ForkSource = ReturnType<typeof createForkSource>
