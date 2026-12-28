import type { SessionId } from '../../events/values.js'
import { HyperFailure } from '../../failure.js'
import type { BeforeResume } from '../../providers/contract.js'
import {
  type GoalReplies,
  type GoalReply,
  goalReplyKey,
  type LiveAgent
} from '../agent/live.js'
import {
  type HostCommand,
  isGoalCommand,
  isNonBlockingApproval,
  isPrompt
} from '../commands.js'
import { type AgentResult, failure } from '../failed.js'
import type { SessionFiles } from '../files/session-files.js'
import { savedSnapshot } from '../files/session-snapshot.js'
import type { Gates } from '../gates.js'
import type { CommandResult } from '../ledger.js'
import type { Lifecycle } from '../lifecycle.js'
import type { Roster } from '../roster.js'
import { sendAnswer } from './answer.js'
import { createPrompts } from './prompt.js'
import type { Receipts } from './receipt.js'
import { sendForReply } from './reply.js'
import type { Steers } from './steer.js'
import type { Attempt, SendInput, SendResult } from './types.js'

/** Route one command to the live agent or save it for the next host. */
export const createSend = ({
  files,
  gates,
  lifecycle,
  roster,
  receipts,
  steers,
  interactiveRequest,
  ensureAgent,
  restart,
  resend,
  releaseHeldQueue,
  goalReplies
}: {
  files: SessionFiles
  gates: Gates
  lifecycle: Lifecycle
  roster: Roster<LiveAgent>
  receipts: Receipts
  steers: Steers
  interactiveRequest: Parameters<typeof createPrompts>[0]['interactiveRequest']
  ensureAgent: (
    id: SessionId,
    forPrompt: boolean,
    beforeResume?: BeforeResume
  ) => Promise<AgentResult>
  restart: Parameters<typeof createPrompts>[0]['restart']
  resend: (input: SendInput) => Promise<SendResult>
  releaseHeldQueue: (id: SessionId) => void
  goalReplies: GoalReplies
}) => {
  const prompts = createPrompts({
    receipts,
    lifecycle,
    roster,
    gates,
    interactiveRequest,
    restart,
    resend
  })
  const saveForNextHost = (input: SendInput): CommandResult => {
    // A compaction or a goal call is waited for by its caller, so it is not
    // left for the next host either.
    if (
      input.idleOnly ||
      input.command.type === 'compact' ||
      isGoalCommand(input.command)
    )
      return {
        delivery: 'not-written',
        refused: failure(
          'host-releasing',
          'The host cannot wait for a turn while releasing.',
          { kind: 'hyper-unavailable', sessionId: input.sessionId }
        ).failure
      }
    const epoch = lifecycle.epoch()
    return files.withActive(input.sessionId, store => {
      const owningTurnId =
        input.owningTurnId !== undefined
          ? input.owningTurnId
          : input.command.type === 'steer' || input.command.type === 'interrupt'
            ? store.state().activeTurnId
            : undefined
      return store.queueCommand(
        {
          id: input.id,
          ...(input.messageId === undefined
            ? {}
            : { messageId: input.messageId }),
          command: input.command,
          owningTurnId,
          queued: input.queued
        },
        epoch
      )
    })
  }

  /**
   * A goal call waits for the harness's answer. A pause or clear for a
   * stopped agent goes into the agent's start where its provider takes one
   * there, so it reaches the harness before the conversation resumes.
   */
  async function sendGoal(
    input: SendInput,
    command: Extract<
      HostCommand,
      { type: 'set-goal' | 'pause-goal' | 'resume-goal' | 'clear-goal' }
    >
  ): Promise<SendResult> {
    const signal = lifecycle.signal()
    const key = goalReplyKey(input.sessionId, input.id)
    if (goalReplies.has(key))
      throw new HyperFailure(
        'invalid-request',
        'That goal request is already pending.'
      )
    const reply = Promise.withResolvers<GoalReply>()
    goalReplies.set(key, reply.resolve)
    try {
      const available = await ensureAgent(
        input.sessionId,
        true,
        command.type === 'pause-goal' || command.type === 'clear-goal'
          ? { commandId: input.id, command }
          : undefined
      )
      if ('refused' in available)
        return {
          delivery: 'not-written',
          refused: available.refused,
          ...(available.resumeMissing ||
          available.refused.code === 'resume-target-missing'
            ? { resumeMissing: true as const }
            : {})
        }
      const live = roster.get(input.sessionId)
      if (live === undefined)
        throw new Error('Keeper session is not admitting commands.')
      const answered = (delivery: CommandResult): Promise<CommandResult> =>
        Promise.race([
          reply.promise.then(answer =>
            'refused' in answer
              ? { ...delivery, refused: answer.refused }
              : { ...delivery, goal: answer }
          ),
          live.result.then(ended => ({
            ...delivery,
            refused:
              ended?.failure ??
              failure(
                'agent-ended',
                'The agent exited before answering the goal request.',
                {
                  kind: 'provider-unavailable',
                  provider: live.store.definition.providerId,
                  sessionId: input.sessionId
                }
              ).failure
          }))
        ])
      if (available.startedWith === input.id)
        return await answered({ delivery: 'written' })
      if (
        !lifecycle.acceptsCommands() ||
        !live.ready ||
        gates.isChanging(input.sessionId)
      )
        throw new Error('Keeper session is not admitting commands.')
      const delivery = await prompts.submit({
        input,
        live,
        signal,
        from: live.store.state().savedSeq ?? -1
      })
      if (
        delivery.refused !== undefined ||
        delivery.delivery === 'not-written' ||
        delivery.delivery === 'partial'
      )
        return delivery
      return await answered(delivery)
    } finally {
      goalReplies.delete(key)
    }
  }

  async function send(input: SendInput): Promise<SendResult> {
    const signal = lifecycle.signal()
    signal.throwIfAborted()
    if (lifecycle.phase() === 'releasing' && lifecycle.ownsFolder())
      return saveForNextHost(input)
    if (isGoalCommand(input.command)) return sendGoal(input, input.command)
    if (
      isPrompt(input.command) ||
      input.command.type === 'steer' ||
      input.command.type === 'compact'
    ) {
      const available = await ensureAgent(input.sessionId, true)
      if ('refused' in available)
        return {
          delivery: 'not-written',
          refused: available.refused,
          ...(available.resumeMissing ||
          available.refused.code === 'resume-target-missing'
            ? { resumeMissing: true as const }
            : {})
        }
    }
    const live = roster.get(input.sessionId)
    if (input.command.type === 'set-model' && !live?.ready)
      return {
        delivery: 'not-written',
        refused: failure('agent-unavailable', 'The agent has stopped.', {
          kind: 'provider-unavailable',
          provider: savedSnapshot(files, input.sessionId).definition.providerId,
          sessionId: input.sessionId
        }).failure
      }
    if (
      !lifecycle.acceptsCommands() ||
      !live?.ready ||
      (gates.isChanging(input.sessionId) && input.command.type !== 'interrupt')
    )
      throw new Error('Keeper session is not admitting commands.')
    const deferred = live.store.deferredResult({
      id: input.id,
      ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
      command: input.command,
      owningTurnId: input.owningTurnId,
      queued: input.queued
    })
    if (deferred !== undefined) return deferred
    if (input.idleOnly) {
      if (input.command.type === 'prompt-batch' && input.stopRequested?.())
        return {
          delivery: 'not-written',
          refused: failure(
            'cancelled',
            'The message was stopped before it was sent.'
          ).failure
        }
      const recorded = live.store.promptStart(input.id)
      if (recorded !== undefined) {
        const existing = await live.commands.send(
          input.id,
          input.command,
          input.owningTurnId,
          input.queued,
          input.messageId
        )
        return { ...existing, turnId: recorded.turnId }
      }
      // A question holds every idle send. An approval holds a batch or a
      // continue only, and one marked blocking: false holds neither.
      if (
        [...live.requests.values()].some(
          request =>
            request.kind === 'question' ||
            ((input.command.type === 'prompt-batch' ||
              input.command.type === 'continue') &&
              request.kind === 'approval' &&
              !isNonBlockingApproval(request))
        )
      )
        return {
          delivery: 'not-written',
          refused: failure('question-open', 'A question is awaiting an answer.')
            .failure
        }
      if (!isPrompt(input.command) || live.store.state().activeTurnId !== null)
        return {
          delivery: 'not-written',
          refused: failure('turn-running', 'An idle session is required.')
            .failure
        }
    }
    // A Stop that came after this send was made stops it here, before it
    // releases that Stop's hold.
    if (input.command.type === 'prompt' && input.stopRequested?.())
      return {
        delivery: 'not-written',
        refused: failure(
          'cancelled',
          'The message was stopped before it was sent.'
        ).failure
      }
    if (
      input.command.type === 'prompt' ||
      input.command.type === 'steer' ||
      input.command.type === 'reply'
    )
      releaseHeldQueue(input.sessionId)
    const attempt: Attempt = {
      input,
      live,
      signal,
      from: live.store.state().savedSeq ?? -1
    }
    if (input.command.type === 'steer') return steers.send(attempt)
    if (input.command.type === 'set-model')
      return sendForReply({
        id: input.id,
        replies: live.settingsReplies,
        alreadyPending: 'The settings change is already pending.',
        submit: () => prompts.submit(attempt),
        saved: () => live.store.settingsResult(input.id),
        ended: live.result,
        stopOnPartial: false,
        addReply: (delivery, settings) => ({ ...delivery, settings }),
        failure: () =>
          failure(
            'agent-ended',
            'The agent exited before reporting its settings.',
            {
              kind: 'provider-unavailable',
              provider: live.store.definition.providerId,
              sessionId: input.sessionId
            }
          ).failure
      })
    if (input.command.type === 'set-host-tools')
      return sendForReply({
        id: input.id,
        replies: live.hostToolsReplies,
        alreadyPending: 'The tool change is already pending.',
        submit: () => prompts.submit(attempt),
        saved: () => live.store.hostToolsResult(input.id),
        ended: live.result,
        stopOnPartial: true,
        addReply: (delivery, hostTools) => ({ ...delivery, hostTools }),
        failure: () =>
          failure('agent-ended', 'The agent exited before reporting its tools.')
            .failure
      })
    if (input.command.type === 'reply') {
      const request = live.requests.get(input.command.request)
      if (request?.kind === 'question' && request.confirmsAnswers === true)
        return sendAnswer({
          attempt,
          requestId: input.command.request,
          submit: prompts.submit,
          lifecycle
        })
    }
    if (!input.idleOnly) return prompts.submit(attempt)
    return prompts.untilStarted(attempt)
  }

  return { send }
}
