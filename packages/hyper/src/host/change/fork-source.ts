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
  DurableSessionStore,
  HistoryEntry,
  SessionDefinition
} from '../session-store.js'
import type { ChangeContext } from './context.js'
import type { Ensure } from './ensure.js'
import type { Fork } from './fork.js'

/** The operation a new session's fork is saved under in its source. */
export const sourceForkOperation = (created: string) => `create/${created}`

/** Prepare a fork source and its saved seed at the caller's boundaries. */
export const createForkSource = ({
  context,
  ensureAgent,
  forkConversation
}: {
  context: Pick<
    ChangeContext,
    'files' | 'history' | 'lifecycle' | 'processes' | 'roster'
  >
  ensureAgent: Ensure
  forkConversation: Fork
}) => {
  const { history, lifecycle, processes, roster, files } = context
  const forkSource = async ({
    input,
    start,
    sessionId,
    provider,
    gateSource,
    sourceChanging
  }: {
    input: CreateSessionInput
    start: NonNullable<CreateSessionInput['start']>
    sessionId: SessionId
    provider: Provider
    gateSource: (id: SessionId) => void
    sourceChanging: (id: SessionId) => boolean
  }) => {
    let sourceHistory: ReturnType<typeof history.read> | undefined
    let forkHandoff: string | undefined
    let initialFork:
      | {
          source: ResumeHandle
          point: ForkPoint
          ephemeral?: boolean
        }
      | undefined

    const sourceId = start.sourceSessionId ?? input.seedHistory?.sourceSessionId
    const point = start.point
    let expected = start.expected
    const inCandidate = provider.agent.forkRunsIn === 'candidate'
    const stopped = () =>
      sourceId !== undefined && roster.get(sourceId)?.ready !== true
    if (sourceId !== undefined && stopped()) {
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
      // A candidate forks from the saved handle. Otherwise the source's own
      // agent has to fork, and a temporary session never starts it.
      if (!inCandidate) {
        if (input.scratch !== undefined)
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
    }
    const live =
      sourceId === undefined || stopped() ? undefined : roster.get(sourceId)
    const saved =
      sourceId === undefined || live !== undefined || !inCandidate
        ? undefined
        : savedSnapshot(files, sourceId)
    const source = live?.store.state() ?? saved
    const handle = source?.resume
    const sourceProvider = (live?.store ?? saved)?.definition.providerId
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
      sourceProvider !== input.providerId
    )
      throw new Error('The requested source fork is unavailable.')
    if (
      sourceChanging(sourceId) ||
      live?.commands.hasInteractiveWork ||
      requestHoldsSession(live?.requests.values()) ||
      source.activeTurnId !== null
    )
      throw Object.assign(new Error('The source conversation is busy.'), {
        code: 'source-changed'
      })
    const seedSource = input.seedHistory?.sourceSessionId
    if (seedSource !== undefined && seedSource !== sourceId)
      throw new Error('The fork and its seed must use the same source.')
    gateSource(sourceId)
    if (live === undefined) {
      const keeper = await processes.connect(
        files.active(sourceId),
        lifecycle.hostSignal()
      )
      keeper?.close()
      if (keeper !== null)
        throw new Error(
          'The source agent is running, but Hyper cannot reach it.'
        )
    }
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
      const readHandoff = (store: DurableSessionStore<JsonValue>) => {
        loadLegacyHandoff(files, store)
        return store.state().pendingHandoff?.text
      }
      forkHandoff =
        live === undefined
          ? files.withActive(sourceId, readHandoff)
          : readHandoff(live.store)
    }
    const { ephemeral } = start
    let runFork: (() => Promise<ResumeHandle>) | undefined
    if (inCandidate) {
      initialFork = {
        source: handle,
        point,
        ...(ephemeral === undefined ? {} : { ephemeral })
      }
    } else {
      runFork = async () => {
        const result = await forkConversation(
          {
            sessionId: sourceId,
            operationId: sourceForkOperation(input.operationId ?? sessionId),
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
        return result.resume
      }
    }
    return { sourceHistory, forkHandoff, runFork, initialFork }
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
