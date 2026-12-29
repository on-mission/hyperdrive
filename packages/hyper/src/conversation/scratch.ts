import { createId } from '../events/id.js'
import { sharedEntries } from '../events/projection.js'
import type { LogEntry, SummaryUsage } from '../events/schema.js'
import type { SessionId } from '../events/values.js'
import { failureText } from '../failure.js'
import type { createKeeperHost } from '../host/host.js'
import type {
  ConversationTarget,
  CreateSessionInput
} from '../host/session-store.js'
import type { Diagnostic } from '../manager/public.js'
import { askTurn } from './ask-turn.js'

type Report = ((diagnostic: Diagnostic) => void) | undefined

type CleanupHost = Pick<
  ReturnType<typeof createKeeperHost>,
  'readHistory' | 'deleteScratch' | 'deleteSession'
>

export type ScratchHost = CleanupHost &
  Parameters<typeof askTurn>[0] &
  Pick<ReturnType<typeof createKeeperHost>, 'createSession' | 'cleanupWork'>

export const reportScratch = (report: Report, diagnostic: Diagnostic): void => {
  try {
    report?.(diagnostic)
  } catch {
    // An observer cannot change whether the work succeeds.
  }
}

/** Delete a temporary session: the harness's copy, then Hyper's own. Never throws. */
export const cleanupScratch = async (
  host: CleanupHost,
  scratchId: SessionId,
  operationId: string,
  report: Report,
  readUsage?: () => SummaryUsage | undefined
): Promise<SummaryUsage | undefined> => {
  const step = async <T>(
    failed: string,
    action: () => T | Promise<T>
  ): Promise<T | undefined> => {
    try {
      return await action()
    } catch (error) {
      reportScratch(report, {
        message: `${failed} (temporary session ${scratchId}): ${failureText(error)}`,
        sessionId: scratchId,
        error
      })
      return undefined
    }
  }
  await step("The harness's copy could not be deleted", async () => {
    const deletion = await host.deleteScratch({ scratchId, operationId })
    if ('refused' in deletion) throw new Error(deletion.refused.message)
    if (deletion.status === 'unknown')
      throw new Error('The vendor deletion outcome is unknown.')
  })
  const usage = await step('Its usage could not be read', () => readUsage?.())
  await step('It could not be deleted', async () => {
    const result = await host.deleteSession({ sessionId: scratchId })
    if ('refused' in result) throw new Error(result.refused.message)
  })
  return usage
}

const usageOf = (
  host: CleanupHost,
  sessionId: SessionId,
  provider: string
): SummaryUsage | undefined => {
  const events = sharedEntries(
    sessionId,
    host.readHistory({ sessionId, raw: false }),
    false
  )
  const byTurn = new Map<string, Extract<LogEntry, { type: 'usage' }>>()
  for (const event of events)
    if (event.type === 'usage') byTurn.set(event.turnId, event)
  const records = [...byTurn.values()].map(event => ({
    model: event.model,
    ...(event.modelName === undefined ? {} : { modelName: event.modelName }),
    tokens: event.tokens,
    cost: event.cost?.source === 'vendor' ? event.cost : null,
    ...(event.byModel === undefined
      ? {}
      : {
          byModel: event.byModel.map(share => ({
            ...share,
            cost: share.cost?.source === 'vendor' ? share.cost : null
          }))
        })
  }))
  return records.length > 0 ? { provider, records } : undefined
}

/**
 * Open a temporary session owned by another one. It is never listed, its
 * tool calls carry the owner's session id, and one left by a crash is
 * deleted at the next open.
 */
export const openScratch = async (
  host: ScratchHost,
  input: {
    sourceSessionId: SessionId
    operationId: string
    target: ConversationTarget
    start?: CreateSessionInput['start']
    handoff?: string | undefined
    requireRunningSource?: boolean
    report: Report
  }
) => {
  const { sourceSessionId, operationId, target, start, handoff } = input
  const sessionId = createId() as SessionId
  await host.createSession(
    {
      ...target,
      sessionId,
      scratch: { sourceSessionId, operationId },
      ...(start === undefined ? {} : { start }),
      ...(handoff === undefined ? {} : { handoff })
    },
    input.requireRunningSource
  )
  const provider = target.providerId
  return {
    answer: (text: string, signal?: AbortSignal) =>
      askTurn(host, { sessionId, text }, signal, true),
    /** Delete it. Its usage is returned when asked for and reported. */
    close: (withUsage: boolean) =>
      host.cleanupWork(() =>
        cleanupScratch(
          host,
          sessionId,
          operationId,
          diagnostic =>
            reportScratch(input.report, { ...diagnostic, provider }),
          withUsage ? () => usageOf(host, sessionId, provider) : undefined
        )
      )
  }
}
