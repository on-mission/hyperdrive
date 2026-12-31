import { createId } from '../events/id.js'
import type { NamedModel } from '../events/model-name.js'
import type { SummaryUsage } from '../events/schema.js'
import type { SessionId } from '../events/values.js'
import { HyperFailure, unsupportedByProvider } from '../failure.js'
import type { createKeeperHost } from '../host/host.js'
import type { Diagnostic } from '../manager/public.js'
import { type ActiveHost, activeHandoff } from './active.js'
import { forkFailure } from './fork.js'
import { openScratch, type ScratchHost } from './scratch.js'
import { wholeHandoff } from './whole-handoff.js'

export type AskInput = {
  sessionId: string
  prompt: string
  signal?: AbortSignal
}

export type AskResult = {
  text: string
  /** What the question cost. Absent when the harness reported no usage. */
  usage?: SummaryUsage | undefined
}

type AskHost = ScratchHost &
  ActiveHost &
  Parameters<typeof wholeHandoff>[0] &
  Pick<
    ReturnType<typeof createKeeperHost>,
    'forksAsItIs' | 'historySnapshot' | 'sessionSnapshot'
  >

type SideQuestion = Awaited<ReturnType<typeof openScratch>>

type AskOptions = {
  canFork(providerId: string): boolean
  canDeliverHandoff(providerId: string): boolean
  nameModel(provider: string, model: string): NamedModel
  report?: ((diagnostic: Diagnostic) => void) | undefined
  signal: AbortSignal
}

/** The active conversation as it stood at `view`, where the index has it. */
const activeText = async (
  host: AskHost,
  view: ReturnType<AskHost['historySnapshot']>,
  { nameModel: name, signal }: AskOptions
): Promise<string | undefined> => {
  const guard = host.guardHistoryEpoch(view.sessionId, view.epoch)
  // The whole read starts again by itself when saved rows were rewritten.
  const rewritten = new Error('The conversation changed while it was read.')
  try {
    return await activeHandoff(
      host,
      {
        view,
        check: () => {
          if (!guard.check()) throw rewritten
        }
      },
      { name, signal }
    )
  } catch (error) {
    if (error === rewritten) return undefined
    throw error
  } finally {
    guard.close()
  }
}

/**
 * Open the temporary session a side question is asked in: a fork, or a new
 * conversation given the handoff text where the conversation can't be
 * forked as it is: a stopped agent is not started for it. The caller holds
 * the session's lock. A fork needs it, so its session is open on return. A
 * handoff needs only the log as it stands now, so what is returned opens that
 * one, after the lock is let go.
 */
export const openSideQuestion = async (
  host: AskHost,
  sessionId: SessionId,
  options: AskOptions
): Promise<SideQuestion | (() => Promise<SideQuestion>)> => {
  // First, because it connects again to an agent still running from before.
  const forks = await host.forksAsItIs(sessionId)
  if (!host.sessionSnapshot({ sessionId }).idle)
    throw new HyperFailure(
      'invalid-request',
      'A side question needs an idle session.',
      { sessionId, refusal: 'turn-running' }
    )
  const saved = host.sessionSnapshot({ sessionId, view: true })
  const { providerId, declaredTools } = saved.definition
  const scratch = {
    sourceSessionId: sessionId,
    operationId: createId(),
    target: {
      providerId,
      declaredTools,
      settings: saved.summary.settings ?? saved.definition.settings
    },
    report: options.report,
    signal: options.signal
  }
  if (
    options.canFork(providerId) &&
    saved.resume !== undefined &&
    saved.pendingHandoff == null &&
    forks
  )
    return openScratch(host, {
      ...scratch,
      start: {
        kind: 'fork',
        point: { kind: 'latest' },
        sourceSessionId: sessionId,
        expected: host.sessionSnapshot({ sessionId }).expected
      }
    }).catch((error: unknown) => {
      throw forkFailure(error, providerId, sessionId)
    })
  const view = host.historySnapshot(sessionId)
  return () =>
    host.cleanupWork(async () => {
      const handoff =
        (await activeText(host, view, options)) ??
        (await wholeHandoff(host, view, options.nameModel, options.signal))
      if (handoff !== undefined && !options.canDeliverHandoff(providerId))
        throw unsupportedByProvider(
          providerId,
          'handoff',
          'The provider can neither fork the conversation nor take a handoff.',
          sessionId
        )
      return openScratch(host, { ...scratch, handoff })
    }, options.signal)
}

/** Ask in the temporary session, then delete it. */
export const ask = async (
  prepared: ReturnType<typeof openSideQuestion>,
  prompt: string,
  signal: AbortSignal
): Promise<AskResult> => {
  const opening = prepared.then(side =>
    typeof side === 'function' ? side() : side
  )
  const aborted = Promise.withResolvers<never>()
  const abort = () => aborted.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  let side: SideQuestion
  try {
    side = await Promise.race([opening, aborted.promise])
  } catch (error) {
    // The fork may still open after the caller gave up. Nothing else knows it.
    void opening.then(
      late => late.close(false),
      () => undefined
    )
    throw error
  } finally {
    signal.removeEventListener('abort', abort)
  }
  let text: string | undefined
  let usage: SummaryUsage | undefined
  try {
    text = await side.answer(prompt)
  } finally {
    usage = await side.close(text !== undefined)
  }
  return { text, ...(usage === undefined ? {} : { usage }) }
}
