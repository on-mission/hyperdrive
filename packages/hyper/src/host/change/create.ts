import { createHash, randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { JsonValue, SessionId } from '../../events/values.js'
import { HyperFailure, operationFailure } from '../../failure.js'
import type { Incarnation } from '../../keeper/record.js'
import { endedOrWait } from '../agent/ended-or-wait.js'
import {
  definitionFor,
  launchProvider,
  workingFolder
} from '../agent/start-input.js'
import { savedSnapshot } from '../files/session-snapshot.js'
import { removeSessionView } from '../files/session-view-updates.js'
import {
  type CreateSessionInput,
  DurableSessionStore
} from '../session-store.js'
import type { Attach } from './attach.js'
import type { ChangeContext } from './context.js'
import type { ForkSource } from './fork-source.js'
import type { LaunchAgent } from './launch-agent.js'
import type { TakeAway } from './take-away.js'

/** What a creation saves, and a repeat of it has to match. */
const withoutEpoch = (input: CreateSessionInput): CreateSessionInput => {
  if (input.start === undefined) return input
  const { epoch: _checked, ...expected } = input.start.expected
  return { ...input, start: { ...input.start, expected } }
}

/** Create or reattach one session and its agent. */
export const createSessionFactory = ({
  context,
  attach,
  forkSource: sourceTools,
  takeAway,
  launchAgent
}: {
  context: Pick<
    ChangeContext,
    | 'files'
    | 'gates'
    | 'hooks'
    | 'lifecycle'
    | 'nodeBinary'
    | 'providerFor'
    | 'roster'
    | 'runner'
    | 'socketRoot'
  >
  attach: Attach
  forkSource: ForkSource
  takeAway: TakeAway
  launchAgent: LaunchAgent
}) => {
  const { lifecycle, files, roster, gates, providerFor, runner, hooks } =
    context
  const { run } = runner
  const { open } = attach
  const { forkSource } = sourceTools
  async function createSession(
    request: CreateSessionInput,
    reportFork?: (ephemeral: boolean | undefined) => void
  ): Promise<SessionId> {
    const input = withoutEpoch(request)
    if (lifecycle.phase() !== 'live' || lifecycle.signal().aborted)
      throw new Error('Keeper host is not admitting sessions.')
    const operationSignal = lifecycle.signal()
    const hostSignal = lifecycle.hostSignal()
    const sessionId =
      input.sessionId ??
      ((input.operationId === undefined
        ? randomUUID()
        : createHash('sha256')
            .update(input.operationId)
            .digest('hex')
            .slice(0, 32)) as SessionId)
    const directory = files.root(sessionId)
    if (gates.isChanging(sessionId))
      throw new Error('Keeper session is being created.')
    gates.startChange(sessionId)
    let gatedSource: SessionId | undefined
    const gateSource = (id: SessionId) => {
      gates.startChange(id)
      gatedSource = id
    }
    const start = (async () => {
      const provider = providerFor(input.providerId)
      if (provider === undefined)
        throw new Error('Keeper provider is unavailable.')
      if (
        (
          await stat(join(directory, 'session.sqlite')).catch(() => null)
        )?.isFile()
      ) {
        const stored = DurableSessionStore.open<JsonValue>(directory)
        if (
          input.operationId === undefined ||
          !isDeepStrictEqual(stored.creationInput(), input)
        ) {
          stored.close()
          throw new Error('Keeper session ID already has different input.')
        }
        reportFork?.(stored.state().creationForkEphemeral)
        if (roster.has(sessionId) || stored.state().stopped) {
          stored.close()
          return sessionId
        }
        const result = await open(directory, stored)
        if (result !== null)
          throw Object.assign(
            operationFailure(result.failure, {
              sessionId,
              provider: provider.id
            }),
            { code: result.failure.code }
          )
        return sessionId
      }
      const prepared =
        request.start === undefined
          ? undefined
          : await forkSource({
              input,
              start: request.start,
              sessionId,
              provider,
              gateSource,
              sourceChanging: gates.isChanging
            })
      // A temporary session is saved before its fork is asked for, so a copy
      // the vendor made is never without an owner.
      let initialResume =
        input.scratch === undefined ? await prepared?.runFork?.() : undefined
      const initialFork = prepared?.initialFork
      const incarnation = randomUUID() as Incarnation
      const definition = definitionFor(
        provider,
        sessionId,
        incarnation,
        input.settings,
        input.declaredTools
      )
      const scratch = input.scratch
      if (
        scratch !== undefined &&
        (scratch.sourceSessionId === sessionId ||
          (gatedSource !== undefined &&
            gatedSource !== scratch.sourceSessionId))
      )
        throw new Error(
          'A scratch conversation needs a distinct source session.'
        )
      const scratchOwnership =
        scratch === undefined
          ? undefined
          : {
              operationId: scratch.operationId,
              incarnation,
              sourceVendorSessionId:
                savedSnapshot(files, scratch.sourceSessionId).resume
                  ?.vendorSessionId ?? null
            }
      const store = DurableSessionStore.create<JsonValue>(
        directory,
        definition,
        hooks.report !== undefined
      )
      let pumping = false
      try {
        store.stageCreation(
          input,
          input.forkMarker === undefined
            ? []
            : [
                {
                  type: 'change',
                  cursor: { entry: 1, eventIndex: null },
                  definition,
                  incarnation,
                  resume: initialResume,
                  change: input.forkMarker
                }
              ],
          scratchOwnership,
          input.handoff
        )
        if (scratch !== undefined) initialResume = await prepared?.runFork?.()
        if (initialResume !== undefined) store.setInitialResume(initialResume)
        if (initialFork !== undefined)
          store.setInitialFork(
            initialFork.source,
            initialFork.point,
            initialFork.ephemeral
          )
        const launch = launchProvider(provider, {
          socketRoot: context.socketRoot,
          nodeBinary: context.nodeBinary,
          sessionId,
          incarnation,
          settings: input.settings,
          tools: input.declaredTools,
          folder: workingFolder(input.settings),
          ...(initialResume !== undefined
            ? { mode: 'resume' as const, resume: initialResume, body: null }
            : initialFork !== undefined
              ? { mode: 'fork' as const, ...initialFork }
              : { mode: 'new' as const })
        })
        const keeper = await launchAgent({
          directory,
          store,
          spec: launch,
          provider
        })
        pumping = true
        const result = await run(
          store,
          keeper,
          provider,
          initialFork === undefined
        )
        if (result !== null)
          throw Object.assign(
            operationFailure(result.failure, {
              sessionId,
              provider: provider.id
            }),
            { code: result.failure.code }
          )
        if (initialFork !== undefined) {
          const live = roster.get(sessionId, 'candidate')
          if (live === undefined)
            throw new Error('The fork agent is no longer a candidate.')
          const checkCandidate = () => {
            operationSignal.throwIfAborted()
            hostSignal.throwIfAborted()
            if (roster.get(sessionId, 'candidate') !== live)
              throw new Error('The fork agent is no longer a candidate.')
          }
          const signal = AbortSignal.any([operationSignal, hostSignal])
          for (;;) {
            const observed = live.progress
            checkCandidate()
            if (store.state().resume !== undefined) break
            const ended = await endedOrWait(live, observed, signal)
            if (ended !== 'waiting')
              throw ended === null
                ? new HyperFailure(
                    'provider-unavailable',
                    'The fork agent exited.',
                    {
                      provider: provider.id,
                      sessionId
                    }
                  )
                : Object.assign(
                    operationFailure(ended.failure, {
                      sessionId,
                      provider: provider.id
                    }),
                    { code: ended.failure.code }
                  )
          }
          const handle = store.state().resume?.vendorSessionId
          if (!handle || handle === initialFork.source.vendorSessionId)
            throw Object.assign(
              new Error('The provider returned an invalid fork.'),
              { code: 'fork-invalid-handle' }
            )
          checkCandidate()
          roster.promote(sessionId, live)
          hooks.onLive?.(sessionId, store.state().savedSeq)
        }
        reportFork?.(store.state().creationForkEphemeral)
        return sessionId
      } catch (error) {
        if (!pumping) store.close()
        // Whoever opened a temporary session deletes it: the vendor may
        // already hold a copy of the conversation.
        if (scratch === undefined && !lifecycle.attachSignal()?.aborted) {
          await takeAway(
            directory,
            sessionId,
            initialFork === undefined ? 'active' : 'candidate'
          )
          await files.removeSessionFiles(sessionId)
          removeSessionView(directory)
        }
        throw error
      }
    })()
    return lifecycle.track(
      (async () => {
        try {
          return await start
        } finally {
          if (gatedSource !== undefined) {
            gates.endChange(gatedSource)
            roster.get(gatedSource)?.commands.notify()
          }
          gates.endChange(sessionId)
          roster.get(sessionId)?.commands.notify()
        }
      })()
    )
  }

  return createSession
}
