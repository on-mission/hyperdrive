import type { SessionId } from '../../events/values.js'
import { operationFailure } from '../../failure.js'
import type {
  ForkPoint,
  AnyProvider as Provider,
  ResumeHandle
} from '../../providers/contract.js'
import { requestHoldsSession } from '../commands.js'
import { savedSnapshot } from '../files/session-snapshot.js'
import type { CreateSessionInput } from '../session-store.js'
import type { ChangeContext } from './context.js'
import type { Ensure } from './ensure.js'
import type { Fork } from './fork.js'
import { unchangedSince } from './unchanged.js'

/** The operation a new session's fork is saved under in its source. */
export const sourceForkOperation = (created: string) => `create/${created}`

/** Prepare a provider fork at the caller's boundary. */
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
    let initialFork:
      | {
          source: ResumeHandle
          point: ForkPoint
          ephemeral?: boolean
        }
      | undefined

    const sourceId = start.sourceSessionId
    const point = start.point
    let expected = start.expected
    const inCandidate = provider.agent.forkRunsIn === 'candidate'
    const stopped = () =>
      sourceId !== undefined && roster.get(sourceId)?.ready !== true
    if (sourceId !== undefined && stopped()) {
      const { incarnation } = savedSnapshot(files, sourceId).definition
      if (
        !unchangedSince({ history, sessionId: sourceId, incarnation, expected })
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
    const { incarnation } = (live?.store ?? savedSnapshot(files, sourceId))
      .definition
    if (
      !unchangedSince({ history, sessionId: sourceId, incarnation, expected })
    )
      throw Object.assign(new Error('The source conversation changed.'), {
        code: 'source-changed'
      })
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
    return { runFork, initialFork }
  }
  return { forkSource }
}
export type ForkSource = ReturnType<typeof createForkSource>
