import { createId } from '../events/id.js'
import type { NamedModel } from '../events/model-name.js'
import type { SummaryUsage } from '../events/schema.js'
import type { SessionId } from '../events/values.js'
import {
  HyperFailure,
  operationFailure,
  unsupportedByProvider
} from '../failure.js'
import type { createKeeperHost } from '../host/host.js'
import type { Diagnostic } from '../manager/public.js'
import { forkFailure } from './fork.js'
import { formatHandoff } from './format-handoff.js'
import { openScratch, type ScratchHost } from './scratch.js'
import { readTurns } from './turns.js'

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
  Parameters<typeof readTurns>[0] &
  Pick<ReturnType<typeof createKeeperHost>, 'ensureAgent' | 'sessionSnapshot'>

type AskOptions = {
  canFork(providerId: string): boolean
  canDeliverHandoff(providerId: string): boolean
  nameModel(provider: string, model: string): NamedModel
  report?: ((diagnostic: Diagnostic) => void) | undefined
}

/**
 * Open the temporary session a side question is asked in: a fork, or a new
 * conversation given the handoff text where the conversation can't be
 * forked. The caller holds the session's lock.
 */
export const openSideQuestion = async (
  host: AskHost,
  sessionId: SessionId,
  options: AskOptions
) => {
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
    report: options.report
  }
  if (
    options.canFork(providerId) &&
    saved.resume !== undefined &&
    saved.pendingHandoff == null
  ) {
    const available = await host.ensureAgent(sessionId)
    if ('refused' in available)
      throw operationFailure(available.refused, {
        sessionId,
        cause: available.refused
      })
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
  }
  const parts = []
  for await (const part of readTurns(host, { sessionId }, options.nameModel))
    parts.push(part)
  if (parts.length > 0 && !options.canDeliverHandoff(providerId))
    throw unsupportedByProvider(
      providerId,
      'handoff',
      'The provider can neither fork the conversation nor take a handoff.',
      sessionId
    )
  return openScratch(host, {
    ...scratch,
    handoff: parts.length === 0 ? undefined : formatHandoff(parts).text
  })
}

/** Ask in the temporary session, then delete it. */
export const ask = async (
  opening: ReturnType<typeof openSideQuestion>,
  prompt: string,
  signal: AbortSignal
): Promise<AskResult> => {
  const aborted = Promise.withResolvers<never>()
  const abort = () => aborted.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  let side: Awaited<typeof opening>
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
    text = await side.answer(prompt, signal)
  } finally {
    usage = await side.close(text !== undefined)
  }
  return { text, ...(usage === undefined ? {} : { usage }) }
}
