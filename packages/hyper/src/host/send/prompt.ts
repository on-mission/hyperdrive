import type { SessionId } from '../../events/values.js'
import { endedOrWait } from '../agent/ended-or-wait.js'
import type { LiveAgent } from '../agent/live.js'
import { missingResume } from '../agent/missing-resume.js'
import type { RestartInput } from '../change/restart.js'
import { isPrompt } from '../commands.js'
import { type AgentResult, failure } from '../failed.js'
import type { Gates } from '../gates.js'
import type { CommandResult } from '../ledger.js'
import type { Lifecycle } from '../lifecycle.js'
import type { Roster } from '../roster.js'
import type { Receipts } from './receipt.js'
import type { Attempt, SendInput, SendResult } from './types.js'

/** Sends a prompt, and waits for its turn to start where the caller needs that. */
export const createPrompts = ({
  receipts,
  lifecycle,
  roster,
  gates,
  interactiveRequest,
  restart,
  resend
}: {
  receipts: Receipts
  lifecycle: Lifecycle
  roster: Roster<LiveAgent>
  gates: Gates
  interactiveRequest: (id: SessionId) => string | undefined
  restart: (input: RestartInput) => Promise<AgentResult>
  resend: (input: SendInput) => Promise<SendResult>
}) => {
  const requested = (input: SendInput) =>
    input.failOnRequest && interactiveRequest(input.sessionId) !== undefined
  const terminalWrite = (result: CommandResult): boolean =>
    result.delivery === 'not-written' ||
    result.delivery === 'partial' ||
    result.delivery === 'unknown' ||
    result.refused !== undefined

  const submit = async (attempt: Attempt): Promise<CommandResult> => {
    const { input, live, signal, from } = attempt
    const finish = (receipt: CommandResult) =>
      receipts.finishPrompt({
        sessionId: input.sessionId,
        id: input.id,
        receipt,
        live,
        from,
        batch: input.command.type === 'prompt-batch'
      })
    const before = live.store.state()
    const alreadyMissing = missingResume(live)
    if (isPrompt(input.command) && alreadyMissing !== undefined)
      return {
        delivery: 'not-written',
        refused: alreadyMissing,
        ...(alreadyMissing.kind === 'conversation-missing'
          ? { resumeMissing: true }
          : {})
      }
    const send = () =>
      live.commands.send(
        input.id,
        input.command,
        input.owningTurnId,
        input.queued,
        input.messageId,
        input.stopRequested
      )
    const result = input.failOnRequest
      ? await lifecycle.duringWork(send)
      : await send()
    if (!isPrompt(input.command)) return result
    if (terminalWrite(result)) return finish(result)
    if (before.resumeStatus !== 'pending-first-turn') return result
    for (;;) {
      const observed = live.progress
      signal.throwIfAborted()
      if (requested(input)) return result
      const status = live.store.state().resumeStatus
      const refused = missingResume(live)
      if (refused !== undefined) {
        if (
          refused.kind === 'conversation-missing' &&
          live.store.state().pendingHandoff != null &&
          live.store.promptRejected(input.id, before.savedSeq ?? -1) &&
          !input.stopRequested?.() &&
          !signal.aborted
        ) {
          gates.endChange(input.sessionId)
          const recovered = await restart({
            sessionId: input.sessionId,
            force: true,
            missingHandoffTarget: refused,
            retryUnstartedPrompt: input.id
          })
          return 'refused' in recovered
            ? { delivery: 'not-written', refused: recovered.refused }
            : resend(input)
        }
        return finish({
          ...result,
          refused,
          ...(refused.kind === 'conversation-missing'
            ? { resumeMissing: true as const }
            : {})
        })
      }
      const current =
        result.delivery === 'queued'
          ? (await live.store.ledger.getCommand(input.id))?.result
          : undefined
      if (current !== undefined && terminalWrite(current))
        return finish(current)
      if (status !== 'pending-first-turn') return current ?? result
      const ended = await endedOrWait(live, observed, signal)
      if (
        ended !== 'waiting' &&
        ended?.failure.code !== 'resume-target-missing'
      )
        return finish({
          ...result,
          ...(ended?.failure === undefined ? {} : { refused: ended.failure })
        })
    }
  }

  const untilStarted = async (attempt: Attempt): Promise<SendResult> => {
    const { input, live, signal, from } = attempt
    const finish = (receipt: CommandResult) =>
      receipts.finishPrompt({
        sessionId: input.sessionId,
        id: input.id,
        receipt,
        live,
        from,
        batch: input.command.type === 'prompt-batch'
      })
    gates.startChange(input.sessionId)
    try {
      const result = await submit(attempt)
      if (roster.get(input.sessionId) !== live || terminalWrite(result))
        return finish(result)
      for (;;) {
        const observed = live.progress
        signal.throwIfAborted()
        if (requested(input)) return finish(result)
        const current =
          result.delivery === 'queued'
            ? (await live.store.ledger.getCommand(input.id))?.result
            : undefined
        if (current !== undefined && terminalWrite(current))
          return finish(current)
        if (
          live.store.promptStart(input.id, from) !== undefined ||
          live.store.promptRejected(input.id, from)
        )
          return finish(current ?? result)
        const stopped = await endedOrWait(live, observed, signal)
        if (stopped !== 'waiting' || roster.get(input.sessionId) !== live)
          return finish({
            ...result,
            ...(stopped === 'waiting'
              ? {}
              : {
                  refused:
                    stopped?.failure ??
                    failure(
                      'keeper-exited',
                      'The agent exited before starting the turn.',
                      {
                        kind: 'provider-unavailable',
                        provider: live.store.definition.providerId,
                        sessionId: input.sessionId
                      }
                    ).failure
                })
          })
      }
    } finally {
      gates.endChange(input.sessionId)
      live.commands.notify()
    }
  }
  return { submit, untilStarted }
}
export type Prompts = ReturnType<typeof createPrompts>
