import { setImmediate } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { assertIdentifier, createId } from '../events/id.js'
import type { JsonObject } from '../events/json.js'
import { outgoingTextOf } from '../events/outgoing-text.js'
import { eventId, makeEntry } from '../events/projection.js'
import {
  answersRefusal,
  answersText,
  type QuestionReply
} from '../events/question-answers.js'
import {
  type AnswerResult,
  type AskedQuestion,
  type CommandKind,
  type ContinueTurnResult,
  type GoalAction,
  type GoalResult,
  type LogEntry,
  type QuestionAnswers,
  questionAnswersSchema,
  type SendRoute,
  type TurnOutcome
} from '../events/schema.js'
import type {
  AnswerQuestionInput,
  DeclineQuestionInput,
  StoredSend
} from '../events/send-input.js'
import type { SessionView } from '../events/session-types.js'
import type { Failure, SessionId } from '../events/values.js'
import {
  failureFields,
  failureFromFields,
  HyperFailure,
  type HyperFailureFields,
  operationFailure
} from '../failure.js'
import { ephemeralConversationLost } from '../host/agent/missing-resume.js'
import type { HostCommand } from '../host/commands.js'
import type { createKeeperHost } from '../host/host.js'
import type { CommandResult } from '../host/ledger.js'
import {
  emptyMessageQueue,
  initialObservedQueue,
  isHeld,
  nextDelivery,
  nextQueuedMessage,
  type ObservedQueue,
  observeQueueEntry,
  type QueuedBatch,
  type QueuedMessage,
  retryMayRelease
} from '../host/message-queue.js'
import type { RequestId } from '../keeper/record.js'
import type { QueuedPromptFormat } from '../providers/contract.js'
import type { SessionManager as PublicManager } from './types.js'

type Host = ReturnType<typeof createKeeperHost>
type Input = StoredSend

/** An open ask: its request, public id, and questions when they could be read. */
export type OpenAsk = {
  request: RequestId
  questionId: string
  questions: readonly AskedQuestion[] | undefined
}

const requireDelivery = (
  result: CommandResult,
  sessionId: string,
  unknownCause = 'steer-outcome-unknown'
): void => {
  if (result.delivery === 'unknown' || result.delivery === 'partial')
    throw new HyperFailure(
      'other',
      result.refused === undefined
        ? 'The provider may have received the message; delivery is unknown.'
        : `The provider may have received the message; delivery is unknown: ${result.refused.message}`,
      {
        sessionId,
        delivery: 'unknown',
        cause: unknownCause,
        ...(result.refused === undefined
          ? {}
          : {
              raw: result.refused.raw ?? result.refused.detail ?? result.refused
            })
      }
    )
  if (result.refused !== undefined)
    throw operationFailure(result.refused, {
      sessionId,
      ...(result.resumeMissing ? { cause: result.refused } : {})
    })
  if (result.delivery === 'not-written')
    throw new HyperFailure('other', 'The message was not delivered.', {
      sessionId
    })
}

const turnEndedBeforeWrite = (result: CommandResult): boolean =>
  result.delivery === 'not-written' &&
  (result.refused?.code === 'turn-ended' ||
    result.refused?.code === 'turn-idle')

/**
 * An act-now send while it runs. `ended` is set when it returns: `cancelled`
 * only when it was stopped before its message was written.
 */
export type InFlightSend = {
  ended: 'cancelled' | 'other' | undefined
  snapshotMs?: number
  directDeliveryMs?: number
}

class PromptTurnRunning extends Error {
  readonly turnId: string | null
  readonly revision: number | null
  constructor(turnId: string | null, revision: number | null = null) {
    super('A turn started before the prompt was written.')
    this.turnId = turnId
    this.revision = revision
  }
}

const privateCommandId = (id: string, use: string): string =>
  eventId(`${use}/${id}`)

export const checkCommandKind = (
  entries: readonly LogEntry[],
  id: string,
  command: CommandKind,
  sessionId: string
): void => {
  if (
    entries.some(
      entry =>
        entry.type === 'command' &&
        entry.commandId === id &&
        entry.command !== command
    )
  )
    throw new HyperFailure(
      'invalid-request',
      'That command id was already used for a different request.',
      { sessionId, refusal: 'command-id-conflict' }
    )
}

export const createRouting = (options: {
  host: Host
  commandLog(
    sessionId: string,
    commandId: string,
    countStores?: (count: number) => void
  ): LogEntry[]
  hasHistoryEvent(sessionId: string, id: string): boolean
  append(sessionId: string, entry: LogEntry): void
  appendBatch(
    sessionId: SessionId,
    operationId: string,
    entries: readonly LogEntry[]
  ): void
  view(input: {
    sessionId: string
  }): Promise<
    Pick<
      SessionView,
      'state' | 'pendingQuestionId' | 'activeTurnId' | 'openApprovalIds'
    >
  >
  question(sessionId: SessionId): RequestId | undefined
  /** The open ask with this public id, or the first open one. */
  ask(sessionId: SessionId, questionId?: string): OpenAsk | undefined
  queuedPromptFormat?(sessionId: SessionId): QueuedPromptFormat | undefined
  /** The provider's own rule: this text alone would run a harness command. */
  startsCommand?(sessionId: SessionId, text: string): boolean
  imageSteer(sessionId: SessionId): boolean
  catchingUp?(sessionId: string): boolean
  waitForCatchUp?(sessionId: string): Promise<void> | undefined
  phase(): 'open' | 'releasing' | 'detached' | 'closed'
  report?: (diagnostic: import('./public.js').Diagnostic) => void
}) => {
  const inFlight = new Map<string, Promise<unknown>>()
  const actNowSending = new Map<string, number>()
  const actNowCalls = new Map<
    string,
    { input: unknown; promise: Promise<SendRoute> }
  >()
  const waitingForFold = new Map<
    string,
    {
      messageId: string
      delay: number
      timer: NodeJS.Timeout | undefined
    }
  >()
  const forgetQueueRetry = (sessionId: string): void => {
    clearTimeout(waitingForFold.get(sessionId)?.timer)
    waitingForFold.delete(sessionId)
  }
  const clearQueueRetries = (): void => {
    for (const { timer } of waitingForFold.values()) clearTimeout(timer)
    waitingForFold.clear()
  }
  const deferQueueRetry = (sessionId: string, messageId: string): void => {
    if (options.phase() !== 'open') return
    const prior = waitingForFold.get(sessionId)
    clearTimeout(prior?.timer)
    const delay =
      prior?.messageId === messageId ? Math.min(30_000, prior.delay * 2) : 1_000
    const retry = {
      messageId,
      delay,
      timer: undefined as NodeJS.Timeout | undefined
    }
    retry.timer = setTimeout(() => {
      retry.timer = undefined
      wake(sessionId)
    }, delay).unref()
    waitingForFold.set(sessionId, retry)
  }
  const foldAdvanced = (sessionId: string): void => {
    const retry = waitingForFold.get(sessionId)
    if (retry?.timer === undefined) return
    clearTimeout(retry.timer)
    retry.timer = undefined
    wake(sessionId)
  }
  const keepQueueRetry = (sessionId: string, state: ObservedQueue): void => {
    const retry = waitingForFold.get(sessionId)
    if (
      retry !== undefined &&
      retry.messageId !== nextQueuedMessage(state.queue)?.messageId
    )
      forgetQueueRetry(sessionId)
  }
  const retryReady = (sessionId: string, message: QueuedMessage): boolean => {
    if (message.handover.state !== 'missed') return true
    const retry = waitingForFold.get(sessionId)
    if (retry?.messageId === message.messageId) return retry.timer === undefined
    // A persisted miss has no timer after startup. Back off on its first release too.
    deferQueueRetry(sessionId, message.messageId)
    return false
  }
  const sendGeneration = new Map<string, number>()
  const cancelPromptWait = new Map<string, () => void>()
  const workers = new Map<string, Promise<void>>()
  const wakeAgain = new Set<string>()
  const stoppingTurns = new Map<string, string>()
  // A continue that was handed over under a Stop hold and whose turn has not
  // begun: the hold goes when that turn's start is seen.
  const continueAwaitingStart = new Map<string, string>()
  // The last continue asked for in each session's log, and whether a
  // continued turn's start has been seen after it.
  const continueSeen = new Map<string, { id: string; started: boolean }>()
  const observed = new Map<string, ObservedQueue>()
  const observe = (
    sessionId: string,
    entries: readonly LogEntry[],
    reset = false
  ): void => {
    const state =
      (reset ? undefined : observed.get(sessionId)) ?? initialObservedQueue()
    if (reset) continueSeen.delete(sessionId)
    let continueStarted = false
    for (const entry of entries) {
      observeQueueEntry(state, entry)
      if (
        entry.type === 'command' &&
        entry.command === 'continue' &&
        entry.state === 'intent'
      )
        continueSeen.set(sessionId, { id: entry.commandId, started: false })
      else if (
        entry.type === 'turn.started' &&
        entry.startedBy?.kind === 'continue'
      ) {
        continueStarted = true
        const asked = continueSeen.get(sessionId)
        if (asked !== undefined) asked.started = true
      }
    }
    observed.set(sessionId, state)
    keepQueueRetry(sessionId, state)
    const continued = continueAwaitingStart.get(sessionId)
    if (continued !== undefined && continueStarted) {
      continueAwaitingStart.delete(sessionId)
      void releaseStopHold(
        sessionId,
        continued,
        options.host.releaseHeldQueue
      ).then(
        () => wake(sessionId),
        () => undefined
      )
    }
  }
  // Until the startup queue drains, use the committed summary even if a
  // subscriber is still projecting an older part of the replay.
  const recoveryQueues = new Set<string>()
  const queueFacts = (sessionId: string) =>
    options.catchingUp?.(sessionId) || recoveryQueues.has(sessionId)
      ? options.host.sessionSnapshot({ sessionId: sessionId as SessionId })
          .summary.observedQueue
      : observed.get(sessionId)
  const queue = (sessionId: string) => {
    const current = queueFacts(sessionId)?.queue ?? emptyMessageQueue
    return {
      ...current,
      parked: current.parked || options.host.queueHeld(sessionId as SessionId)
    }
  }
  const hasRecoveryQueue = (sessionId: string): boolean => {
    if (!recoveryQueues.has(sessionId)) return false
    if (queue(sessionId).queued.length > 0) return true
    recoveryQueues.delete(sessionId)
    return false
  }
  const record = (sessionId: string, data: object, key?: string): void =>
    options.append(
      sessionId,
      makeEntry(sessionId, data, key === undefined ? undefined : eventId(key))
    )
  const recordMissed = (
    sessionId: string,
    messageId: string,
    detail: {
      batch?: QueuedBatch | undefined
      turnId?: string | undefined
      refusalCode?: string | undefined
    } = {}
  ): void => {
    if (nextQueuedMessage(queue(sessionId))?.messageId === messageId)
      deferQueueRetry(sessionId, messageId)
    const { batch, turnId, refusalCode } = detail
    record(sessionId, {
      type: 'message.handover',
      messageId,
      state: 'missed',
      ...(batch === undefined ? {} : { batch }),
      ...(turnId === undefined ? {} : { turnId }),
      ...(refusalCode === undefined ? {} : { refusalCode })
    })
  }
  const serializeSession = async <T>(
    sessionId: string,
    action: () => Promise<T>
  ): Promise<T> => {
    const previous = inFlight.get(sessionId) ?? Promise.resolve()
    const result = previous.catch(() => undefined).then(action)
    inFlight.set(sessionId, result)
    try {
      return await result
    } finally {
      if (inFlight.get(sessionId) === result) {
        inFlight.delete(sessionId)
        wake(sessionId)
      }
    }
  }
  const checkSendGeneration = (
    sessionId: string,
    generation: number,
    message = 'The message was stopped before it was sent.',
    mayHaveArrived = false
  ): void => {
    if (generation !== generationForSend(sessionId))
      throw new HyperFailure('cancelled', message, {
        sessionId,
        ...(mayHaveArrived ? { delivery: 'unknown' as const } : {})
      })
  }
  const steerWaitStopped =
    'Stop ended the wait before the provider confirmed the steer.'
  const waitForTurnOrQuestion = async (
    sessionId: SessionId,
    turnId: string | null,
    generation: number,
    revision: number | null = null
  ): Promise<void> => {
    for (;;) {
      checkSendGeneration(sessionId, generation)
      if (options.phase() !== 'open')
        throw new HyperFailure(
          'hyper-unavailable',
          'The session manager has released this folder.',
          { sessionId }
        )
      const snapshot = options.host.sessionSnapshot({ sessionId })
      if (snapshot.agentGone)
        throw new HyperFailure(
          'provider-unavailable',
          'The agent exited before the next message.',
          {
            sessionId,
            provider: snapshot.definition.providerId
          }
        )
      if (
        (turnId === null
          ? snapshot.activeTurnId !== null ||
            (snapshot.savedSeq ?? null) !== revision
          : snapshot.activeTurnId !== turnId) ||
        options.question(sessionId) !== undefined
      )
        return
      await new Promise<void>(resolve => setTimeout(resolve, 20))
    }
  }
  const unknownSteer = (failure?: Failure) =>
    new HyperFailure(
      'other',
      failure === undefined
        ? 'The provider did not report whether it accepted the steer.'
        : `The provider may have received the steer; delivery is unknown: ${failure.message}`,
      {
        delivery: 'unknown',
        cause: 'steer-outcome-unknown',
        ...(failure === undefined
          ? {}
          : { raw: failure.raw ?? failure.detail ?? failure })
      }
    )

  const promptRoute = (
    sessionId: SessionId,
    id: string,
    active = true
  ): SendRoute => {
    const result = options.host.promptDelivery(sessionId, id)
    switch (result.state) {
      case 'confirmed':
        return 'started'
      case 'handed-over':
        if (active) return 'handed-over'
        requireDelivery({ delivery: 'unknown' }, sessionId)
        throw new Error('Unknown delivery was not reported.')
      case 'unknown':
        requireDelivery({ delivery: 'unknown' }, sessionId)
        throw new Error('Unknown delivery was not reported.')
    }
  }

  /** Only a user's message can answer an open question. */
  const requireUserAnswer = (input: Input): void => {
    if (input.kind === undefined || input.kind === 'user') return
    throw new HyperFailure(
      'invalid-request',
      'A question is open; only a user message can answer it.',
      { sessionId: input.sessionId }
    )
  }

  // One response per ask. An answerQuestion() or declineQuestion() call
  // and a message that answers are never both sent: while either is being
  // sent, and once either was delivered, the other is refused. The fold
  // closes the ask only when the harness reports it, so an open ask is not
  // enough to know. Two messages may still both go: the harness judges them
  // (Codex takes one answer to an async question and refuses the other).
  const calls = { sending: new Set<string>(), sent: new Set<string>() }
  const sends = { sending: new Map<string, number>(), sent: new Set<string>() }
  const refuseAnswered = (sessionId: string, done: boolean): never => {
    throw new HyperFailure(
      'invalid-request',
      done
        ? 'That question was already answered.'
        : 'That question is already being answered.',
      { sessionId }
    )
  }
  const claimAnswer = (
    sessionId: string,
    request: RequestId,
    by: 'call' | 'send' = 'call'
  ) => {
    const key = JSON.stringify([sessionId, request])
    if (calls.sending.has(key) || calls.sent.has(key))
      refuseAnswered(sessionId, calls.sent.has(key))
    if (by === 'call') {
      if (sends.sending.has(key) || sends.sent.has(key))
        refuseAnswered(sessionId, sends.sent.has(key))
      calls.sending.add(key)
      return (delivered: boolean) => {
        calls.sending.delete(key)
        if (delivered) calls.sent.add(key)
      }
    }
    sends.sending.set(key, (sends.sending.get(key) ?? 0) + 1)
    return (delivered: boolean) => {
      const left = (sends.sending.get(key) ?? 1) - 1
      if (left === 0) sends.sending.delete(key)
      else sends.sending.set(key, left)
      if (delivered) sends.sent.add(key)
    }
  }

  /**
   * A message answers an open ask only when it holds one question that takes
   * a typed answer: the message is that answer. Any other ask takes
   * answerQuestion().
   */
  const textReply = (sessionId: string, text: string): QuestionReply => {
    const ask = options.ask(sessionId as SessionId)
    const [only, ...rest] = ask?.questions ?? []
    if (text === '')
      throw new HyperFailure('invalid-request', 'An answer cannot be empty.', {
        sessionId
      })
    if (only === undefined || rest.length > 0 || !only.allowsText)
      throw new HyperFailure(
        'invalid-request',
        'This question takes answerQuestion().',
        { sessionId }
      )
    return { answers: { [only.id]: { text } }, text }
  }

  const routeActNow = async (
    input: Input,
    id: string,
    generation: number,
    retry: boolean,
    settledPrompt = false,
    timing?: InFlightSend,
    deferPrompt?: (saved?: boolean) => boolean
  ): Promise<SendRoute> => {
    const directStarted =
      settledPrompt && timing !== undefined ? performance.now() : undefined
    try {
      const sessionId = input.sessionId as SessionId
      const body = outgoingTextOf(input)
      const steerId = privateCommandId(id, 'steer')
      const stopRequested = () => generation !== generationForSend(sessionId)
      let steerMissed = false
      if (retry) {
        if (options.phase() !== 'open')
          throw new HyperFailure(
            'hyper-unavailable',
            'The session manager has released this folder.',
            { sessionId }
          )
        const prompt = { type: 'prompt' as const, ...body }
        const { entry, deferred, echoed, missing, active } =
          await options.host.readCommand(sessionId, id, prompt)
        if (
          (entry?.command.type === 'prompt' || deferred !== undefined) &&
          options.host.promptDelivery(sessionId, id).state === 'confirmed'
        )
          return 'started'
        if (
          deferred?.delivery === 'queued' &&
          (entry === null ||
            entry.unsubmitted === true ||
            entry.result?.delivery === 'not-written')
        ) {
          if (active) return 'queued'
          requireDelivery({ delivery: 'unknown' }, sessionId)
        }
        if (
          entry?.command.type === 'reply' ||
          entry?.command.type === 'prompt'
        ) {
          const command = entry.command
          const sent = entry.result
          if (entry.unsubmitted !== true && sent?.delivery !== 'not-written') {
            if (entry.confirmsAnswers === true && sent?.refused === undefined) {
              if (sent?.disposition === 'accepted') return 'answered'
              throw new HyperFailure(
                'other',
                'The provider may have received the message; delivery is unknown.',
                {
                  sessionId,
                  delivery: 'unknown',
                  cause: 'answer-outcome-unknown'
                }
              )
            }
            if (sent?.delivery === 'queued') {
              if (
                active &&
                options.host.promptDelivery(sessionId, id).state !== 'unknown'
              )
                return 'queued'
              requireDelivery({ delivery: 'unknown' }, sessionId)
            }
            if (sent === undefined)
              requireDelivery({ delivery: 'unknown' }, sessionId)
            else requireDelivery(sent, sessionId)
          } else {
            checkSendGeneration(sessionId, generation)
            if (command.type === 'prompt' && deferPrompt?.(true))
              return 'queued'
            requireDelivery(
              await options.host.send({
                sessionId,
                id,
                command,
                ...(entry.messageId === undefined
                  ? {}
                  : { messageId: entry.messageId }),
                ...(entry.queued === undefined ? {} : { queued: entry.queued }),
                stopRequested
              }),
              sessionId
            )
          }
          return command.type === 'reply'
            ? 'answered'
            : promptRoute(sessionId, id, active !== false)
        }
        if (missing) requireDelivery({ delivery: 'unknown' }, sessionId)
        if (deferred !== undefined) {
          requireDelivery(deferred, sessionId)
          return deferred.delivery === 'written'
            ? promptRoute(sessionId, id, active !== false)
            : 'queued'
        }
        if (echoed) requireDelivery({ delivery: 'unknown' }, sessionId)
        if (settledPrompt) requireDelivery({ delivery: 'unknown' }, sessionId)
        const priorSteer = await options.host.readCommand(sessionId, steerId)
        if (priorSteer.entry !== null) {
          const result = await options.host.steerHandover(
            sessionId,
            steerId,
            true,
            stopRequested
          )
          if (result.outcome === 'delivered') return 'steered'
          checkSendGeneration(
            sessionId,
            generation,
            steerWaitStopped,
            result.outcome !== 'missed'
          )
          if (result.outcome !== 'missed')
            throw unknownSteer('failure' in result ? result.failure : undefined)
          steerMissed = true
        }
      }
      if (options.question(sessionId) === undefined && deferPrompt?.())
        return 'queued'
      if (options.phase() === 'releasing') {
        requireDelivery(
          await options.host.send({
            sessionId,
            id,
            command: { type: 'prompt', ...body }
          }),
          sessionId
        )
        return 'queued'
      }
      if (options.question(sessionId) === undefined) {
        const cancelled = Promise.withResolvers<void>()
        cancelPromptWait.set(sessionId, cancelled.resolve)
        try {
          await options.host.waitForPendingPrompt(sessionId, cancelled.promise)
        } finally {
          cancelPromptWait.delete(sessionId)
        }
        checkSendGeneration(sessionId, generation)
        if (options.phase() !== 'open')
          throw new HyperFailure(
            'hyper-unavailable',
            'The session manager has released this folder.',
            { sessionId }
          )
      }
      let turnId: string | null = null
      if (options.question(sessionId) === undefined) {
        const started = timing === undefined ? 0 : performance.now()
        turnId = options.host.sessionSnapshot({ sessionId }).activeTurnId
        if (timing !== undefined)
          timing.snapshotMs =
            (timing.snapshotMs ?? 0) + performance.now() - started
      }
      if (turnId !== null) {
        if (input.images?.length && !options.imageSteer(sessionId))
          throw new PromptTurnRunning(turnId)
        const steer = steerMissed
          ? ({ delivery: 'not-written', steer: 'missed' } as const)
          : await options.host.send({
              sessionId,
              id: steerId,
              owningTurnId: turnId,
              command: { type: 'steer', ...body },
              messageId: id,
              stopRequested
            })
        if (steer.steer === 'accepted') return 'steered'
        checkSendGeneration(
          sessionId,
          generation,
          steerWaitStopped,
          steer.delivery !== 'not-written' && steer.steer !== 'missed'
        )
        if (steer.steer === 'missed') {
          throw new PromptTurnRunning(turnId)
        } else if (!turnEndedBeforeWrite(steer)) {
          requireDelivery(steer, sessionId)
          throw unknownSteer()
        }
      }
      checkSendGeneration(sessionId, generation)
      const question = options.question(sessionId)
      if (question !== undefined) {
        requireUserAnswer(input)
        if (input.images?.length)
          throw new HyperFailure(
            'invalid-request',
            'An image cannot answer an open question.',
            { sessionId }
          )
        const unknownCause = options.host.questionConfirmsAnswers(
          sessionId,
          question
        )
          ? 'answer-outcome-unknown'
          : undefined
        const answer = textReply(sessionId, input.text)
        const release = claimAnswer(sessionId, question, 'send')
        let delivered = false
        try {
          requireDelivery(
            await options.host.send({
              sessionId,
              id,
              stopRequested,
              command: {
                type: 'reply',
                request: question,
                reply: answer,
                ...(input.metadata === undefined
                  ? {}
                  : { metadata: input.metadata })
              }
            }),
            sessionId,
            unknownCause
          )
          delivered = true
        } finally {
          release(delivered)
        }
        return 'answered'
      }
      const waitForStart =
        queue(sessionId).queued.length > 0 ? { idleOnly: true as const } : {}
      const snapshotStarted = timing === undefined ? 0 : performance.now()
      const beforePrompt = options.host.sessionSnapshot({ sessionId })
      if (timing !== undefined)
        timing.snapshotMs =
          (timing.snapshotMs ?? 0) + performance.now() - snapshotStarted
      const prompt = await options.host.send({
        sessionId,
        id,
        command: { type: 'prompt', ...body },
        ...waitForStart,
        stopRequested
      })
      if (
        prompt.delivery === 'not-written' &&
        prompt.refused?.code === 'turn-running'
      ) {
        checkSendGeneration(sessionId, generation)
        const started = timing === undefined ? 0 : performance.now()
        const current = options.host.sessionSnapshot({ sessionId })
        if (timing !== undefined)
          timing.snapshotMs =
            (timing.snapshotMs ?? 0) + performance.now() - started
        throw new PromptTurnRunning(
          current.activeTurnId,
          beforePrompt.savedSeq ?? null
        )
      }
      requireDelivery(prompt, sessionId)
      if (prompt.delivery === 'queued') {
        const evidence = options.host.promptDelivery(sessionId, id)
        if (evidence.state === 'confirmed') return 'started'
        if ('idleOnly' in waitForStart && evidence.state === 'handed-over')
          return 'handed-over'
        return 'queued'
      }
      return promptRoute(sessionId, id)
    } finally {
      if (timing !== undefined && directStarted !== undefined)
        timing.directDeliveryMs =
          (timing.directDeliveryMs ?? 0) + performance.now() - directStarted
    }
  }

  const settleSteers = async (sessionId: string): Promise<void> => {
    const session = sessionId as SessionId
    for (const message of queue(sessionId).queued) {
      const { handover, messageId } = message
      if (handover.state !== 'handed-over' || handover.turnId === undefined)
        continue
      const turnId = handover.turnId
      const id = privateCommandId(messageId, `steer/${turnId}`)
      const echo = queueFacts(sessionId)?.echoes.has(messageId)
      const handoverResult = echo
        ? ({ outcome: 'delivered', gone: false, failure: undefined } as const)
        : await options.host.steerHandover(session, id)
      const { outcome, gone } = handoverResult
      const failure =
        'failure' in handoverResult ? handoverResult.failure : undefined
      if (options.phase() !== 'open') return
      const current = queue(sessionId).queued.find(
        item => item.messageId === messageId
      )
      if (
        current?.handover.state !== 'handed-over' ||
        current.handover.turnId !== turnId
      )
        continue
      if (outcome === 'pending') continue
      if (outcome === 'missed') {
        if (gone) options.host.holdQueue(session)
        recordMissed(sessionId, messageId, {
          turnId,
          refusalCode: failure?.code
        })
      } else {
        record(sessionId, {
          type: 'message.resolved',
          messageId,
          outcome,
          ...(outcome === 'unknown'
            ? {
                reason:
                  failure === undefined
                    ? 'Hyper could not confirm whether this arrived.'
                    : `Hyper could not confirm whether this arrived: ${failure.message}`
              }
            : {})
        })
      }
    }
  }
  const holdMissingConversation = ({
    sessionId,
    messageId,
    message,
    handedOver,
    batch,
    refusalCode
  }: {
    sessionId: SessionId
    messageId: string
    message: string
    handedOver: boolean
    batch?: QueuedBatch | undefined
    refusalCode?: string
  }): void => {
    options.host.holdQueue(sessionId)
    record(sessionId, { type: 'message.held' })
    if (handedOver) recordMissed(sessionId, messageId, { batch, refusalCode })
    const notice = `queue/resume-missing/${sessionId}/${messageId}`
    if (!options.hasHistoryEvent(sessionId, eventId(notice)))
      record(sessionId, { type: 'notice', message }, notice)
  }
  const failEphemeralQueue = (
    session: SessionId,
    failure: HyperFailureFields,
    refusedIds: readonly string[] = []
  ): void => {
    const entries = queue(session)
      .queued.filter(
        message =>
          message.handover.state !== 'handed-over' ||
          refusedIds.includes(message.messageId)
      )
      .map(({ messageId }) =>
        makeEntry(
          session,
          {
            type: 'message.resolved',
            messageId,
            outcome: 'failed',
            reason: failure.message,
            failure
          },
          eventId(`queue/ephemeral-lost/${session}/${messageId}`)
        )
      )
    // Commit together so the first failure cannot park the remaining sends.
    const first = entries[0]
    if (first !== undefined) options.appendBatch(session, first.id, entries)
  }
  type BatchOutcome =
    | { outcome: 'delivered'; turnId: string }
    | { outcome: 'failed' | 'unknown'; reason: string }

  const recordBatchOutcome = ({
    session,
    batch,
    result
  }: {
    session: SessionId
    batch: QueuedBatch
    result: BatchOutcome
  }): void => {
    const key = `queue/batch/${session}/${batch.commandId}/${result.outcome}`
    if (options.hasHistoryEvent(session, eventId(key))) return
    const { queued, unknownBatchMembers = [] } = queue(session)
    const awaiting = new Map(
      [...queued, ...unknownBatchMembers].map(message => [
        message.messageId,
        message
      ])
    )
    const entries = batch.messageIds.flatMap(messageId => {
      const message = awaiting.get(messageId)
      if (message === undefined || message.batch?.commandId !== batch.commandId)
        return []
      const userKey = eventId(`queue/batch-member/${session}/${messageId}`)
      const user =
        result.outcome === 'failed' || options.hasHistoryEvent(session, userKey)
          ? []
          : [
              makeEntry(
                session,
                {
                  type: 'message.user',
                  messageId,
                  ...outgoingTextOf(message),
                  steer: false,
                  batchId: batch.commandId,
                  ...(result.outcome === 'delivered'
                    ? { turnId: result.turnId }
                    : { unconfirmed: true })
                },
                userKey
              )
            ]
      return [
        ...user,
        makeEntry(
          session,
          {
            type: 'message.resolved',
            messageId,
            ...result
          },
          messageId === batch.messageIds[0]
            ? eventId(key)
            : eventId(`${key}/${messageId}`)
        )
      ]
    })
    if (entries.length > 0) options.appendBatch(session, eventId(key), entries)
  }

  const settleBatch = (
    session: SessionId,
    batch: QueuedBatch,
    reason?: string
  ): void => {
    const turnId = options.host.batchTurn(session, batch.commandId)
    if (turnId !== undefined)
      recordBatchOutcome({
        session,
        batch,
        result: { outcome: 'delivered', turnId }
      })
    else if (reason !== undefined)
      recordBatchOutcome({
        session,
        batch,
        result: { outcome: 'unknown', reason }
      })
  }

  const settleBatchMembers = (session: SessionId, reason?: string): void => {
    const { queued, unknownBatchMembers = [] } = queue(session)
    const batches = new Map<string, QueuedBatch>()
    for (const item of queued)
      if (item.handover.state === 'handed-over' && item.batch !== undefined)
        batches.set(item.batch.commandId, item.batch)
    for (const batch of batches.values()) settleBatch(session, batch, reason)
    if (reason !== undefined) return
    const late = new Map<string, QueuedBatch>()
    for (const item of unknownBatchMembers)
      if (item.batch !== undefined) late.set(item.batch.commandId, item.batch)
    for (const batch of late.values()) settleBatch(session, batch)
  }

  const deliverRecoveredSend = async (
    sessionId: SessionId,
    message: QueuedMessage,
    generation: number
  ): Promise<void> => {
    const id = message.messageId
    record(sessionId, {
      type: 'message.handover',
      messageId: id,
      state: 'handed-over'
    })
    try {
      const route = await routeActNow(
        { ...message, sessionId, queue: false },
        id,
        generation,
        true
      )
      if (route === 'queued') return
      record(sessionId, {
        type: 'message.resolved',
        messageId: id,
        outcome: 'delivered'
      })
    } catch (error) {
      if (options.phase() !== 'open') return
      if (
        error instanceof HyperFailure &&
        error.cause === ephemeralConversationLost &&
        error.delivery !== 'unknown'
      ) {
        failEphemeralQueue(sessionId, failureFields(error), [id])
        return
      }
      if (
        error instanceof PromptTurnRunning ||
        (error instanceof HyperFailure &&
          error.kind === 'cancelled' &&
          isHeld(queue(sessionId)))
      ) {
        recordMissed(sessionId, id)
        return
      }
      const failure =
        error instanceof HyperFailure ? failureFields(error) : undefined
      const unknown =
        failure?.delivery === 'unknown' ||
        (failure === undefined &&
          (!(await options.host.wasNotSubmitted(sessionId, id)) ||
            !(await options.host.wasNotSubmitted(
              sessionId,
              privateCommandId(id, 'steer')
            ))))
      record(sessionId, {
        type: 'message.resolved',
        messageId: id,
        outcome: unknown ? 'unknown' : 'failed',
        reason:
          error instanceof Error && error.message
            ? error.message
            : unknown
              ? 'Hyper could not confirm whether this arrived.'
              : 'The message was not delivered.',
        ...(failure === undefined ? {} : { failure })
      })
    }
  }

  const reconcileRecoveredSend = async (
    sessionId: SessionId,
    message: QueuedMessage
  ): Promise<boolean> => {
    if (!message.actNow || message.handover.state !== 'handed-over')
      return false
    const id = message.messageId
    const { entry, deferred, echoed } = await options.host.readCommand(
      sessionId,
      id,
      {
        type: 'prompt',
        ...outgoingTextOf(message)
      }
    )
    if (
      echoed ||
      options.host.promptDelivery(sessionId, id).state === 'confirmed'
    ) {
      record(sessionId, {
        type: 'message.resolved',
        messageId: id,
        outcome: 'delivered'
      })
      return true
    }
    if (deferred === undefined) return false
    const receipt = deferred.delivery === 'queued' ? entry?.result : deferred
    if (receipt === undefined || receipt.delivery === 'queued') return true
    if (receipt.delivery === 'not-written' && receipt.refused === undefined) {
      recordMissed(sessionId, id)
      return true
    }
    const failure =
      receipt.refused === undefined
        ? undefined
        : failureFields(operationFailure(receipt.refused, { sessionId }))
    if (receipt.delivery === 'written' && failure === undefined)
      record(sessionId, {
        type: 'message.resolved',
        messageId: id,
        outcome: 'delivered'
      })
    else
      record(sessionId, {
        type: 'message.resolved',
        messageId: id,
        outcome:
          receipt.delivery === 'unknown' || receipt.delivery === 'partial'
            ? 'unknown'
            : 'failed',
        reason:
          failure?.message || 'Hyper could not confirm whether this arrived.',
        ...(failure === undefined ? {} : { failure })
      })
    return true
  }

  const drain = async (sessionId: string): Promise<void> => {
    if (
      options.phase() !== 'open' ||
      inFlight.has(sessionId) ||
      options.catchingUp?.(sessionId)
    )
      return
    await settleSteers(sessionId)
    const session = sessionId as SessionId
    settleBatchMembers(session)
    const handed = nextQueuedMessage(queue(sessionId))
    if (handed !== undefined) await reconcileRecoveredSend(session, handed)
    const current = queue(sessionId)
    if (current.unknown.length > 0) {
      const echoed = observed.get(sessionId)?.echoes
      for (const messageId of current.unknown) {
        if (echoed?.has(messageId))
          record(
            sessionId,
            { type: 'message.resolved', messageId, outcome: 'delivered' },
            `queue/late-echo/${sessionId}/${messageId}`
          )
      }
    }
    if (current.queued.length === 0 || isHeld(current)) return
    const generation = generationForSend(sessionId)
    await options.host.waitForPendingPrompt(session)
    if (
      options.phase() !== 'open' ||
      inFlight.has(sessionId) ||
      generation !== generationForSend(sessionId)
    )
      return
    const view = await options.view({ sessionId })
    if (
      options.phase() !== 'open' ||
      inFlight.has(sessionId) ||
      generation !== generationForSend(sessionId)
    )
      return
    if (view.activeTurnId === null)
      settleBatchMembers(
        session,
        'The turn ended before the provider confirmed this message.'
      )
    const stoppingTurn = stoppingTurns.get(sessionId)
    const stopping =
      stoppingTurn !== undefined && stoppingTurn === view.activeTurnId
    if (!stopping) stoppingTurns.delete(sessionId)
    const recovering = options.host.sessionSnapshot({
      sessionId: session
    }).agentGone
    const next = nextDelivery(
      queue(sessionId),
      recovering
        ? {
            ...view,
            state: 'idle',
            pendingQuestionId: null,
            openApprovalIds: []
          }
        : view,
      (actNowSending.get(sessionId) ?? 0) > 0,
      stopping
    )
    if (next.kind === 'wait' || !retryReady(sessionId, next.message)) return
    const { message } = next
    await serializeSession(sessionId, async () => {
      if (options.phase() !== 'open') return
      if (options.host.sessionSnapshot({ sessionId: session }).agentGone) {
        let ready: Awaited<ReturnType<Host['ensureAgent']>>
        try {
          ready = await options.host.ensureAgent(session)
        } catch (error) {
          if (
            options.phase() !== 'open' ||
            generation !== generationForSend(sessionId)
          )
            return
          const failure = failureFields(
            error instanceof HyperFailure
              ? error
              : new HyperFailure('provider-unavailable', String(error), {
                  sessionId
                })
          )
          if (message.actNow)
            record(sessionId, {
              type: 'message.resolved',
              messageId: message.messageId,
              outcome: 'failed',
              reason: failure.message,
              failure
            })
          else {
            options.host.holdQueue(session)
            record(sessionId, { type: 'notice', message: failure.message })
          }
          return
        }
        if ('refused' in ready) {
          if (options.phase() !== 'open') return
          if (ready.refused.code === ephemeralConversationLost) {
            failEphemeralQueue(
              session,
              failureFields(operationFailure(ready.refused, { sessionId }))
            )
            return
          }
          if (generation !== generationForSend(sessionId)) return
          if (message.actNow) {
            record(sessionId, {
              type: 'message.resolved',
              messageId: message.messageId,
              outcome: 'failed',
              reason: ready.refused.message || 'The agent could not resume.',
              failure: failureFields(
                operationFailure(ready.refused, { sessionId })
              )
            })
          } else if (
            ready.resumeMissing ||
            ready.refused.code === 'resume-target-missing'
          )
            holdMissingConversation({
              sessionId: session,
              messageId: message.messageId,
              message: ready.refused.message,
              handedOver: false
            })
          else {
            options.host.holdQueue(session)
            record(sessionId, {
              type: 'notice',
              message: ready.refused.message
            })
          }
          return
        }
      }
      const admission = await options.view({ sessionId })
      const waiting = queue(sessionId)
      const eligible = nextDelivery(
        waiting,
        admission,
        (actNowSending.get(sessionId) ?? 0) > 0,
        stoppingTurns.has(sessionId)
      )
      if (
        options.phase() !== 'open' ||
        generation !== generationForSend(sessionId) ||
        eligible.kind !== 'start' ||
        eligible.message.messageId !== message.messageId ||
        !retryReady(sessionId, eligible.message)
      )
        return
      if (message.actNow) {
        await deliverRecoveredSend(session, message, generation)
        return
      }
      // A saved prompt has its own Keeper operation and receipt. Reuse it
      // as a single queue item in its turn, even on a batching provider.
      const savedPrompt = options.host.savedPrompt(session, message.messageId)
      const format =
        savedPrompt === undefined
          ? options.queuedPromptFormat?.(session)
          : undefined
      const index =
        format === undefined
          ? 0
          : waiting.queued.findIndex(
              item =>
                item.actNow ||
                item.handover.state === 'handed-over' ||
                options.host.savedPrompt(session, item.messageId) !== undefined
            )
      const prefix =
        index === -1 ? waiting.queued : waiting.queued.slice(0, index)
      // A message that runs a harness command goes as a turn of its own, so
      // a batch ends in front of one and never starts with one.
      const runsCommand = (item: QueuedMessage) =>
        options.startsCommand?.(session, item.text) === true
      const stop = prefix.findIndex(runsCommand)
      const [first, second, ...rest] =
        stop === -1 ? prefix : prefix.slice(0, stop)
      let command: HostCommand = savedPrompt?.command ?? {
        type: 'prompt',
        ...outgoingTextOf(message)
      }
      let batch: QueuedBatch | undefined
      if (format !== undefined && first !== undefined && second !== undefined) {
        const members = [first, second, ...rest]
        batch = {
          commandId: privateCommandId(createId(), 'queued-batch'),
          messageIds: members.map(item => item.messageId)
        }
        const payload = (item: QueuedMessage) => ({
          messageId: item.messageId,
          ...outgoingTextOf(item)
        })
        command = {
          type: 'prompt-batch',
          messages: [payload(first), payload(second), ...rest.map(payload)]
        }
      }
      const id = batch?.commandId ?? message.messageId
      const handover = () =>
        record(sessionId, {
          type: 'message.handover',
          messageId: message.messageId,
          state: 'handed-over',
          ...(batch === undefined ? {} : { batch })
        })
      const resolve = (
        outcome: 'delivered' | 'unknown' | 'failed',
        reason?: string
      ) => {
        record(sessionId, {
          type: 'message.resolved',
          messageId: message.messageId,
          outcome,
          ...(reason === undefined ? {} : { reason })
        })
      }
      handover()
      try {
        const receipt = await options.host.send({
          sessionId: session,
          id,
          command,
          ...(savedPrompt === undefined
            ? { queued: true as const }
            : savedPrompt.queued === undefined
              ? {}
              : { queued: savedPrompt.queued }),
          idleOnly: true,
          messageId: savedPrompt?.messageId ?? message.messageId,
          stopRequested: () =>
            generation !== generationForSend(sessionId) ||
            isHeld(queue(sessionId))
        })
        if (
          receipt.delivery === 'not-written' &&
          receipt.refused?.code === ephemeralConversationLost
        ) {
          failEphemeralQueue(
            session,
            failureFields(operationFailure(receipt.refused, { sessionId })),
            batch?.messageIds ?? [message.messageId]
          )
          return
        }
        if (
          receipt.refused !== undefined &&
          (receipt.resumeMissing ||
            receipt.refused.code === 'resume-target-missing')
        ) {
          const retryable =
            batch === undefined ||
            receipt.delivery === 'not-written' ||
            receipt.promptRejected === true
          holdMissingConversation({
            sessionId: session,
            messageId: message.messageId,
            message: receipt.refused.message,
            handedOver: retryable,
            batch,
            refusalCode: receipt.refused.code
          })
          if (!retryable && batch !== undefined)
            settleBatch(
              session,
              batch,
              receipt.refused.message || 'The conversation is missing.'
            )
          return
        }
        if (receipt.delivery === 'unknown' || receipt.delivery === 'partial') {
          const reason =
            receipt.refused?.message ||
            'Hyper could not confirm whether this arrived.'
          if (batch === undefined) resolve('unknown', reason)
          else settleBatch(session, batch, reason)
          return
        }
        if (
          receipt.refused?.code === 'turn-running' ||
          receipt.refused?.code === 'question-open' ||
          receipt.refused?.code === 'host-releasing' ||
          (receipt.delivery === 'not-written' &&
            receipt.refused?.code === 'cancelled' &&
            isHeld(queue(sessionId)))
        ) {
          if (receipt.refused?.code === 'host-releasing')
            options.host.holdQueue(session)
          recordMissed(sessionId, message.messageId, {
            batch,
            refusalCode: receipt.refused?.code
          })
          return
        }
        if (batch !== undefined) {
          if (
            receipt.promptRejected ||
            (receipt.delivery === 'not-written' &&
              receipt.refused !== undefined)
          )
            recordBatchOutcome({
              session,
              batch,
              result: {
                outcome: 'failed',
                reason:
                  receipt.refused?.message || 'The message was not delivered.'
              }
            })
          else if (receipt.delivery === 'not-written') {
            options.host.holdQueue(session)
            recordMissed(sessionId, message.messageId, { batch })
          } else settleBatch(session, batch, receipt.refused?.message)
          return
        }
        if (
          receipt.refused !== undefined ||
          receipt.delivery === 'not-written'
        ) {
          resolve(
            'failed',
            receipt.refused?.message || 'The message was not delivered.'
          )
          return
        }
        resolve('delivered')
      } catch (error) {
        if (options.phase() !== 'open') return
        if (await options.host.wasNotSubmitted(session, id)) {
          options.host.holdQueue(session)
          recordMissed(sessionId, message.messageId, { batch })
          return
        }
        const reason =
          error instanceof Error && error.message !== ''
            ? error.message
            : 'Hyper could not confirm whether this arrived.'
        if (batch === undefined) resolve('unknown', reason)
        else settleBatch(session, batch, reason)
      }
    })
  }
  const wake = (sessionId: string): void => {
    if (options.phase() !== 'open' || options.catchingUp?.(sessionId)) return
    if (workers.has(sessionId)) {
      wakeAgain.add(sessionId)
      return
    }
    if (inFlight.has(sessionId)) return
    // Each attempt starts on a new event-loop turn, even if the send refuses
    // synchronously and recording the result immediately wakes us again.
    const worker = setImmediate()
      .then(() => drain(sessionId))
      .catch(error => {
        options.report?.({
          message: error instanceof Error ? error.message : String(error),
          sessionId,
          error
        })
      })
      .finally(() => {
        workers.delete(sessionId)
        if (wakeAgain.delete(sessionId)) wake(sessionId)
      })
    workers.set(sessionId, worker)
  }
  const generationForSend = (sessionId: string): number =>
    sendGeneration.get(sessionId) ?? 0
  /** Act-now sends per session, from the call, before any wait. */
  const sendsStarted = new Map<string, InFlightSend[]>()
  const send = async (
    input: Input,
    generation = generationForSend(input.sessionId),
    waitForRecovery = false,
    startedAt?: number,
    snapshotMs = 0
  ): Promise<SendRoute> => {
    if (input.queue !== false)
      return routeSend(
        input,
        generation,
        waitForRecovery,
        startedAt,
        snapshotMs
      )
    const { sessionId } = input
    const started: InFlightSend = { ended: undefined }
    sendsStarted.set(sessionId, [
      ...(sendsStarted.get(sessionId) ?? []),
      started
    ])
    try {
      const route = await routeSend(
        input,
        generation,
        waitForRecovery,
        startedAt,
        snapshotMs,
        startedAt === undefined ? undefined : started
      )
      started.ended = 'other'
      return route
    } catch (error) {
      started.ended =
        error instanceof HyperFailure && error.kind === 'cancelled'
          ? 'cancelled'
          : 'other'
      throw error
    } finally {
      const sends = sendsStarted.get(sessionId) ?? []
      sends.splice(sends.indexOf(started), 1)
      if (sends.length === 0) sendsStarted.delete(sessionId)
    }
  }
  // Lookup and count delivery are synchronous. Reuse the sink across sends.
  let commandStoresOpened = 0
  const countCommandStores = (count: number) => {
    commandStoresOpened = count
  }
  const routeSend = async (
    input: Input,
    generation: number,
    waitForRecovery: boolean,
    startedAt: number | undefined,
    snapshotMs: number,
    timing?: InFlightSend
  ): Promise<SendRoute> => {
    if (options.phase() === 'detached' || options.phase() === 'closed')
      throw new HyperFailure(
        'hyper-unavailable',
        'The session manager has released this folder.'
      )
    const id = input.commandId ?? createId()
    assertIdentifier(id, 'The command id is not valid.')
    const { sessionId } = input
    const measured = startedAt !== undefined
    let commandLogMs = 0
    let storesOpened = 0
    let intentMs = 0
    let queueMs = 0
    let settledMs = 0
    let deliveryMs = 0
    let recoverySnapshotMs = 0
    try {
      const queueSend = input.queue ?? true
      const admittedWhileReleasing = options.phase() === 'releasing'
      const session = sessionId as SessionId
      const startupPending = options.catchingUp?.(sessionId) === true
      const readyReply =
        !queueSend && !startupPending && options.question(session) !== undefined
      const ordered =
        startupPending || (!readyReply && hasRecoveryQueue(sessionId))
      let recoveryPending = false
      if (!waitForRecovery && !queueSend && options.phase() === 'open') {
        const before = measured ? performance.now() : 0
        recoveryPending =
          startupPending ||
          options.host.sessionSnapshot({
            sessionId: session
          }).agentGone
        if (measured) recoverySnapshotMs += performance.now() - before
      }
      const text = { ...outgoingTextOf(input), queue: queueSend }
      const identity = (
        message: {
          text: string
          images?: unknown
          metadata?: unknown
          kind?: string | undefined
        },
        queues: boolean
      ) => [
        message.text,
        message.images,
        message.metadata,
        message.kind ?? 'user',
        queues
      ]
      const operation = async (): Promise<SendRoute> => {
        if (!queueSend && !admittedWhileReleasing && options.phase() !== 'open')
          throw new HyperFailure(
            'hyper-unavailable',
            'The session manager has released this folder.',
            { sessionId }
          )
        let phaseStart = measured ? performance.now() : 0
        let log: ReturnType<typeof options.commandLog>
        try {
          if (measured) commandStoresOpened = 0
          log = options.commandLog(
            sessionId,
            id,
            measured ? countCommandStores : undefined
          )
        } finally {
          if (measured) {
            commandLogMs += performance.now() - phaseStart
            storesOpened += commandStoresOpened
          }
        }
        checkCommandKind(log, id, 'send', sessionId)
        const previous = log.find(
          entry =>
            entry.type === 'command' &&
            entry.command === 'send' &&
            entry.state === 'intent' &&
            entry.commandId === id
        )
        if (
          previous?.type === 'command' &&
          previous.command === 'send' &&
          previous.state === 'intent' &&
          !isDeepStrictEqual(
            identity(previous, previous.queue ?? true),
            identity(input, queueSend)
          )
        )
          throw new HyperFailure(
            'invalid-request',
            'That command id was already used for a different request.',
            { sessionId, refusal: 'command-id-conflict' }
          )
        const queuedInLog = log.some(
          entry => entry.type === 'message.queued' && entry.messageId === id
        )
        const settled = log.findLast(
          entry =>
            entry.type === 'command' &&
            entry.command === 'send' &&
            entry.state === 'settled' &&
            entry.commandId === id
        )
        let recovering = false
        if (!queueSend && !waitForRecovery && options.phase() === 'open') {
          phaseStart = measured ? performance.now() : 0
          recovering =
            recoveryPending ||
            options.catchingUp?.(sessionId) === true ||
            options.host.sessionSnapshot({ sessionId: session }).agentGone
          if (measured && !recoveryPending)
            recoverySnapshotMs += performance.now() - phaseStart
        }
        if (
          startupPending &&
          !queueSend &&
          previous !== undefined &&
          !queuedInLog
        )
          await options.waitForCatchUp?.(sessionId)
        const answering =
          !queueSend &&
          !startupPending &&
          options.question(session) !== undefined
        // A retry must consult the earlier delivery before it can enter the queue.
        const durableQueue =
          queueSend ||
          queuedInLog ||
          (ordered && !answering && previous === undefined) ||
          (recovering &&
            !answering &&
            (previous === undefined ||
              (!startupPending &&
                settled === undefined &&
                (await options.host.wasNotSubmitted(session, id)) &&
                (await options.host.wasNotSubmitted(
                  session,
                  privateCommandId(id, 'steer')
                )))))
        const enqueue = (actNow: boolean) => {
          const entry = makeEntry(
            sessionId,
            {
              type: 'message.queued',
              messageId: id,
              ...outgoingTextOf(input),
              ...(actNow ? { actNow: true } : {})
            },
            eventId(`queued/${sessionId}/${id}`)
          )
          const writing = measured ? performance.now() : 0
          try {
            options.append(sessionId, entry)
          } finally {
            if (measured) queueMs += performance.now() - writing
          }
        }
        const deferPrompt = (saved = false): boolean => {
          if (options.phase() !== 'open' || !hasRecoveryQueue(sessionId))
            return false
          checkSendGeneration(sessionId, generation)
          // The pump may have submitted the original after the async
          // receipt lookup. Check again with no await before enqueueing.
          const current = options.host.savedPrompt(session, id)
          if (
            current === undefined
              ? saved
              : current.unsubmitted !== true &&
                current.result?.delivery !== 'not-written'
          )
            return false
          enqueue(false)
          return true
        }
        if (
          settled?.type === 'command' &&
          settled.command === 'send' &&
          settled.state === 'settled' &&
          'result' in settled &&
          settled.result !== undefined
        ) {
          if (
            !durableQueue &&
            (settled.result === 'started' ||
              settled.result === 'handed-over' ||
              settled.result === 'queued')
          ) {
            return routeActNow(
              input,
              id,
              generation,
              true,
              true,
              timing,
              deferPrompt
            )
          }
          // The consumer asking again for its still-waiting message lets go of
          // a hold no Stop has renewed since its intent; the caller wakes the
          // drain. A Stop after the intent is a newer instruction: only a new
          // send or releaseQueue lifts it.
          if (
            durableQueue &&
            settled.result === 'queued' &&
            options.phase() === 'open' &&
            isHeld(queue(sessionId)) &&
            retryMayRelease(queue(sessionId), id, true)
          )
            releaseForQueuedSend(sessionId, id)
          return settled.result
        }
        if (
          settled?.type === 'command' &&
          settled.state === 'settled' &&
          settled.outcome === 'failed' &&
          settled.failure !== undefined
        )
          throw failureFromFields(settled.failure, { sessionId })
        // An act-now send answers an open question: refuse before recording.
        if (previous === undefined && answering) {
          requireUserAnswer(input)
          textReply(sessionId, input.text)
        }
        if (!queueSend && durableQueue && !queuedInLog)
          checkSendGeneration(sessionId, generation)
        if (previous === undefined) {
          phaseStart = measured ? performance.now() : 0
          try {
            record(
              sessionId,
              {
                type: 'command',
                command: 'send',
                state: 'intent',
                commandId: id,
                ...text
              },
              `send/intent/${sessionId}/${id}`
            )
          } finally {
            if (measured) intentMs += performance.now() - phaseStart
          }
        }
        // A send lets go of the hold without starting an agent for it: the
        // send's own path starts one if it needs one. A queued send asked
        // again after a crash before it settled lets go only as a retry may.
        const release =
          options.phase() === 'open' &&
          isHeld(queue(sessionId)) &&
          (previous === undefined ||
            !durableQueue ||
            retryMayRelease(queue(sessionId), id, queuedInLog))
        let result: SendRoute
        if (durableQueue) {
          if (release) releaseForQueuedSend(sessionId, id)
          if (!queuedInLog) {
            if (ordered) recoveryQueues.add(sessionId)
            enqueue(!queueSend && !ordered)
          }

          result = 'queued'
        } else {
          if (release)
            await releaseStopHold(sessionId, id, options.host.releaseHeldQueue)
          try {
            checkSendGeneration(sessionId, generation)
            phaseStart = measured ? performance.now() : 0
            try {
              result = await routeActNow(
                input,
                id,
                generation,
                previous !== undefined,
                false,
                timing,
                deferPrompt
              )
            } finally {
              if (measured) deliveryMs += performance.now() - phaseStart
            }
          } catch (error) {
            if (
              error instanceof HyperFailure &&
              (error.kind === 'cancelled' ||
                error.cause === 'steer-outcome-unknown')
            )
              record(
                sessionId,
                {
                  type: 'command',
                  command: 'send',
                  state: 'settled',
                  commandId: id,
                  outcome: 'failed',
                  failure: failureFields(error)
                },
                `send/result/${sessionId}/${id}`
              )
            throw error
          }
          if (generation === generationForSend(sessionId))
            options.host.releaseHeldQueue(sessionId as SessionId)
        }
        phaseStart = measured ? performance.now() : 0
        try {
          record(
            sessionId,
            {
              type: 'command',
              command: 'send',
              state: 'settled',
              commandId: id,
              result
            },
            `send/result/${sessionId}/${id}`
          )
        } finally {
          if (measured) settledMs += performance.now() - phaseStart
        }
        return result
      }
      // A queued send with the same id waits for this one, then takes the retry
      // path against its settled result. An answer or act-now retry keeps its
      // own handling: an answer whose delivery is pending reports unknown at
      // once, and an act-now retry joins the call in flight.
      const once = () =>
        queueSend || recoveryPending || ordered
          ? oneAtATime(JSON.stringify(['send', sessionId, id]), operation)
          : operation()
      // Durable enqueue is independent of a slow steer or tool in this host.
      const question = options.question(sessionId as SessionId)
      if (
        queueSend ||
        recoveryPending ||
        ordered ||
        options.phase() === 'releasing' ||
        (question !== undefined &&
          options.host.questionConfirmsAnswers(
            sessionId as SessionId,
            question
          ))
      ) {
        const result = await once()
        wake(sessionId)
        return result
      }
      const callKey = JSON.stringify([sessionId, id])
      const prior = actNowCalls.get(callKey)
      if (prior !== undefined) {
        if (!isDeepStrictEqual(prior.input, text))
          throw new HyperFailure(
            'invalid-request',
            'That command id was already used for a different request.',
            {
              sessionId,
              refusal: 'command-id-conflict'
            }
          )
        return prior.promise
      }
      const joined = Promise.withResolvers<SendRoute>()
      void joined.promise.catch(() => {})
      actNowCalls.set(callKey, { input: text, promise: joined.promise })
      actNowSending.set(sessionId, (actNowSending.get(sessionId) ?? 0) + 1)
      try {
        for (;;) {
          try {
            const result = await serializeSession(sessionId, operation)
            joined.resolve(result)
            return result
          } catch (error) {
            if (!(error instanceof PromptTurnRunning)) throw error
            checkSendGeneration(sessionId, generation)
            await waitForTurnOrQuestion(
              sessionId as SessionId,
              error.turnId,
              generation,
              error.revision
            )
          }
        }
      } catch (error) {
        joined.reject(error)
        throw error
      } finally {
        actNowCalls.delete(callKey)
        const remaining = (actNowSending.get(sessionId) ?? 1) - 1
        if (remaining === 0) actNowSending.delete(sessionId)
        else actNowSending.set(sessionId, remaining)
        wake(sessionId)
      }
    } finally {
      if (startedAt !== undefined && options.report !== undefined) {
        const elapsed = performance.now() - startedAt
        if (elapsed >= 500) {
          const now = Date.now()
          deliveryMs += timing?.directDeliveryMs ?? 0
          const deliverySnapshotMs = timing?.snapshotMs ?? 0
          const measuredSnapshotMs =
            snapshotMs + recoverySnapshotMs + deliverySnapshotMs
          const syncMs =
            measuredSnapshotMs + commandLogMs + intentMs + queueMs + settledMs
          try {
            options.report({
              sessionId,
              message: `Slow store work routing-admission session=${sessionId} commandId=${id} startedAt=${new Date(now - elapsed).toISOString()} endedAt=${new Date(now).toISOString()} elapsedMs=${elapsed.toFixed(1)} sessionSnapshotMs=${measuredSnapshotMs.toFixed(1)} commandLogMs=${commandLogMs.toFixed(1)} commandStoresOpened=${storesOpened} intentAppendPublishMs=${intentMs.toFixed(1)} queueAppendPublishMs=${queueMs.toFixed(1)} settledAppendPublishMs=${settledMs.toFixed(1)} observedSyncMs=${syncMs.toFixed(1)} deliveryElapsedMs=${deliveryMs.toFixed(1)} deliverySnapshotMs=${deliverySnapshotMs.toFixed(1)} otherElapsedMs=${Math.max(0, elapsed - syncMs - deliveryMs + deliverySnapshotMs).toFixed(1)}`
            })
          } catch {
            // Diagnostic observers cannot change a send's result.
          }
        }
      }
    }
  }

  const chains = new Map<string, Promise<unknown>>()
  const oneAtATime = <T>(key: string, action: () => Promise<T>): Promise<T> => {
    const previous = chains.get(key) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(action)
    chains.set(key, next)
    const forget = () => {
      if (chains.get(key) === next) chains.delete(key)
    }
    // The caller gets `next`, rejection included; this branch only cleans up.
    next.then(forget, forget)
    return next
  }
  /**
   * Releases a Stop or parked hold, and says whether there was one: the hold
   * check, the release and its record, one release at a time per session.
   */
  const releaseStopHold = (
    sessionId: string,
    id: string,
    release: (sessionId: SessionId) => void | Promise<void>
  ): Promise<boolean> =>
    oneAtATime(JSON.stringify(['release', sessionId]), () =>
      releaseHeldOnce(sessionId, id, release)
    )
  const releaseHeldOnce = async (
    sessionId: string,
    id: string,
    release: (sessionId: SessionId) => void | Promise<void>
  ): Promise<boolean> => {
    const held = queue(sessionId)
    if (!isHeld(held)) return false
    // Named for this release: one send can release a Stop and, after a
    // reopen, a park.
    const ordinal = held.releaseCount
    await release(sessionId as SessionId)
    const current = queue(sessionId)
    if (current.stopCount !== held.stopCount) {
      options.host.holdQueue(sessionId as SessionId, 'stop')
      return false
    }
    if (current.releaseCount !== ordinal) return true
    recordRelease(sessionId, id, ordinal)
    return true
  }
  const recordRelease = (sessionId: string, id: string, ordinal: number) =>
    record(
      sessionId,
      { type: 'message.released' },
      `queue/released/${sessionId}/${id}/${ordinal}`
    )
  const releaseForQueuedSend = (sessionId: string, id: string): void => {
    const { releaseCount } = queue(sessionId)
    options.host.releaseHeldQueue(sessionId as SessionId)
    recordRelease(sessionId, id, releaseCount)
  }

  const releaseQueue: PublicManager['releaseQueue'] = input =>
    serializeSession(input.sessionId, async () => {
      const { sessionId, commandId = createId() } = input
      assertIdentifier(commandId, 'The command id is not valid.')
      const entries = options.commandLog(sessionId, commandId)
      checkCommandKind(entries, commandId, 'release-queue', sessionId)
      const prior = entries.findLast(
        entry =>
          entry.type === 'command' &&
          entry.command === 'release-queue' &&
          entry.state === 'settled' &&
          entry.commandId === commandId
      )
      if (
        prior?.type === 'command' &&
        prior.command === 'release-queue' &&
        prior.state === 'settled' &&
        'result' in prior &&
        prior.result !== undefined
      )
        return prior.result
      const result = (await releaseStopHold(
        sessionId,
        commandId,
        async session => {
          const lost = await options.host.releaseQueue(session)
          if (lost !== undefined)
            failEphemeralQueue(
              session,
              failureFields(operationFailure(lost, { sessionId }))
            )
        }
      ))
        ? 'released'
        : 'idle'
      record(
        sessionId,
        {
          type: 'command',
          command: 'release-queue',
          state: 'settled',
          commandId,
          result
        },
        `queue/release-result/${sessionId}/${commandId}`
      )
      return result
    })
  /**
   * Sends one continue for the session's last turn, `turn`. The caller has
   * checked that the provider has a continue.
   */
  const continueTurn = (
    input: { sessionId: string; commandId: string },
    turn: { turnId: string; outcome: TurnOutcome } | null
  ): Promise<ContinueTurnResult> =>
    serializeSession(input.sessionId, async () => {
      const { sessionId, commandId: id } = input
      const session = sessionId as SessionId
      assertIdentifier(id, 'The command id is not valid.')
      const entries = options.commandLog(sessionId, id)
      checkCommandKind(entries, id, 'continue', sessionId)
      const prior = entries.findLast(
        entry =>
          entry.type === 'command' &&
          entry.command === 'continue' &&
          entry.state === 'settled' &&
          entry.commandId === id
      )
      if (
        prior?.type === 'command' &&
        prior.command === 'continue' &&
        prior.state === 'settled'
      ) {
        if ('result' in prior && prior.result !== undefined) return prior.result
        if (prior.outcome === 'failed' && prior.failure !== undefined)
          throw failureFromFields(prior.failure, { sessionId })
      }
      const refuse = (message: string): never => {
        throw new HyperFailure('invalid-request', message, { sessionId })
      }
      if (options.phase() !== 'open')
        throw new HyperFailure(
          'hyper-unavailable',
          'The session manager has released this folder.',
          { sessionId }
        )
      const settle = (
        outcome:
          | { result: ContinueTurnResult }
          | { outcome: 'failed'; failure: ReturnType<typeof failureFields> }
      ) =>
        record(
          sessionId,
          {
            type: 'command',
            command: 'continue',
            state: 'settled',
            commandId: id,
            ...outcome
          },
          `continue/result/${sessionId}/${id}`
        )
      // `began`: the host saw the continue's turn start.
      const started = async (began: boolean): Promise<ContinueTurnResult> => {
        const result =
          began ||
          options.host.promptDelivery(session, id).state === 'confirmed'
            ? 'started'
            : 'handed-over'
        // The hold goes once the turn has begun, so the waiting messages
        // meet a running turn and follow it. Handed over only: it goes
        // when the turn's start is seen.
        if (isHeld(queue(sessionId))) {
          // The start may already be in the log by now.
          const seen = continueSeen.get(sessionId)
          if (result === 'started' || (seen?.id === id && seen.started))
            await releaseStopHold(sessionId, id, options.host.releaseHeldQueue)
          else continueAwaitingStart.set(sessionId, id)
        }
        settle({ result })
        return result
      }
      const asked = entries.some(
        entry =>
          entry.type === 'command' &&
          entry.command === 'continue' &&
          entry.state === 'intent'
      )
      if (asked) {
        // Asked before and not settled: a written continue is never
        // written again.
        const { entry } = await options.host.readCommand(session, id)
        if (
          entry !== null &&
          entry.unsubmitted !== true &&
          entry.result?.delivery !== 'not-written'
        )
          return started(false)
      } else {
        if (turn === null) refuse('The session has no turn to continue.')
        if (
          options.host.sessionSnapshot({ sessionId: session }).activeTurnId !==
          null
        )
          refuse('A turn is running.')
        if (options.question(session) !== undefined)
          refuse('A question is open.')
        record(
          sessionId,
          {
            type: 'command',
            command: 'continue',
            state: 'intent',
            commandId: id
          },
          `continue/intent/${sessionId}/${id}`
        )
      }
      if (turn === null) return refuse('The session has no turn to continue.')
      // Waiting messages stay put while the continue is on its way.
      actNowSending.set(sessionId, (actNowSending.get(sessionId) ?? 0) + 1)
      try {
        const receipt = await options.host.send({
          sessionId: session,
          id,
          command: { type: 'continue', turn },
          idleOnly: true
        })
        if (receipt.refused?.code === 'turn-running')
          refuse('A turn is running.')
        if (receipt.refused?.code === 'question-open')
          refuse('A question or approval is open.')
        requireDelivery(receipt, sessionId)
        return await started(receipt.turnId !== undefined)
      } catch (error) {
        if (error instanceof HyperFailure && error.kind !== 'hyper-unavailable')
          settle({ outcome: 'failed', failure: failureFields(error) })
        throw error
      } finally {
        const remaining = (actNowSending.get(sessionId) ?? 1) - 1
        if (remaining === 0) actNowSending.delete(sessionId)
        else actNowSending.set(sessionId, remaining)
        wake(sessionId)
      }
    })
  /**
   * Sends one goal call and returns the harness's answer. The caller has
   * checked the provider's support. `idle`: the request is a turn of its
   * own, refused while a turn runs or a question is open. A call already
   * written is never written again: a repeat returns its settled result.
   */
  const goal = (
    input: { sessionId: string; commandId: string; goal: GoalAction },
    idle: boolean
  ): Promise<GoalResult> =>
    serializeSession(input.sessionId, async () => {
      const { sessionId, commandId: id } = input
      const session = sessionId as SessionId
      assertIdentifier(id, 'The command id is not valid.')
      const entries = options.commandLog(sessionId, id)
      checkCommandKind(entries, id, 'goal', sessionId)
      const asked = entries.find(
        entry =>
          entry.type === 'command' &&
          entry.command === 'goal' &&
          entry.state === 'intent'
      )
      if (
        asked?.type === 'command' &&
        asked.command === 'goal' &&
        asked.state === 'intent' &&
        !isDeepStrictEqual(asked.goal, input.goal)
      )
        throw new HyperFailure(
          'invalid-request',
          'That command id was already used for a different request.',
          { sessionId, refusal: 'command-id-conflict' }
        )
      const prior = entries.findLast(
        entry =>
          entry.type === 'command' &&
          entry.command === 'goal' &&
          entry.state === 'settled'
      )
      if (
        prior?.type === 'command' &&
        prior.command === 'goal' &&
        prior.state === 'settled'
      ) {
        if ('result' in prior && prior.result !== undefined) return prior.result
        if (prior.outcome === 'failed' && prior.failure !== undefined)
          throw failureFromFields(prior.failure, { sessionId })
      }
      if (options.phase() !== 'open')
        throw new HyperFailure(
          'hyper-unavailable',
          'The session manager has released this folder.',
          { sessionId }
        )
      const turnRunning = (message: string): never => {
        throw new HyperFailure('invalid-request', message, {
          sessionId,
          refusal: 'turn-running'
        })
      }
      if (asked !== undefined) {
        const { entry } = await options.host.readCommand(session, id)
        if (
          entry !== null &&
          entry.unsubmitted !== true &&
          entry.result?.delivery !== 'not-written'
        )
          throw new HyperFailure(
            'other',
            'The harness may have taken the goal request; its answer is unknown.',
            { sessionId, delivery: 'unknown' }
          )
      }
      if (idle) {
        if (
          options.host.sessionSnapshot({ sessionId: session }).activeTurnId !==
          null
        )
          turnRunning('A turn is running.')
        if (options.question(session) !== undefined)
          throw new HyperFailure('invalid-request', 'A question is open.', {
            sessionId
          })
      }
      if (asked === undefined)
        record(
          sessionId,
          {
            type: 'command',
            command: 'goal',
            state: 'intent',
            commandId: id,
            goal: input.goal
          },
          `goal/intent/${sessionId}/${id}`
        )
      const settle = (
        outcome:
          | { result: GoalResult }
          | { outcome: 'failed'; failure: ReturnType<typeof failureFields> }
      ) =>
        record(
          sessionId,
          {
            type: 'command',
            command: 'goal',
            state: 'settled',
            commandId: id,
            ...outcome
          },
          `goal/result/${sessionId}/${id}`
        )
      const command: HostCommand =
        input.goal.action === 'set'
          ? {
              type: 'set-goal',
              objective: input.goal.objective,
              ...(input.goal.tokenBudget === undefined
                ? {}
                : { tokenBudget: input.goal.tokenBudget })
            }
          : { type: `${input.goal.action}-goal` }
      // Refused before anything was written: nothing is settled, so a
      // repeat of the command id is a new attempt.
      let sentNothing = false
      try {
        const receipt = await options.host.send({
          sessionId: session,
          id,
          command
        })
        if (
          receipt.delivery === 'not-written' &&
          receipt.refused !== undefined
        ) {
          sentNothing = true
          if (receipt.refused.code === 'turn-running')
            turnRunning(receipt.refused.message)
        }
        requireDelivery(receipt, sessionId, 'goal-outcome-unknown')
        const result = receipt.goal ?? { goal: null, turnId: null }
        settle({ result })
        return result
      } catch (error) {
        if (
          !sentNothing &&
          error instanceof HyperFailure &&
          error.kind !== 'hyper-unavailable'
        )
          settle({ outcome: 'failed', failure: failureFields(error) })
        throw error
      }
    })
  const hold = (sessionId: string, id: string, turnId?: string): void => {
    if (turnId !== undefined) stoppingTurns.set(sessionId, turnId)
    // A newer Stop is not lifted by an earlier continue.
    continueAwaitingStart.delete(sessionId)
    options.host.holdQueue(sessionId as SessionId, 'stop')
    // A Stop repeated after an earlier attempt failed may have recorded it.
    const key = `queue/held/${sessionId}/${id}`
    if (!options.hasHistoryEvent(sessionId, eventId(key)))
      record(sessionId, { type: 'message.held' }, key)
  }
  /**
   * Answers or declines one open ask, recorded as its own command and
   * replayed by command id. `prepare` checks the call against the ask and
   * builds what goes to the provider; a decline also waits for the ask to
   * close before it settles.
   */
  const respond = async <Kind extends 'answer' | 'decline'>(
    kind: Kind,
    input: {
      sessionId: string
      questionId: string
      commandId?: string
      metadata?: JsonObject
    },
    fields: Kind extends 'answer' ? { answers: QuestionAnswers } : object,
    prepare: (ask: OpenAsk) => QuestionReply
  ): Promise<AnswerResult> => {
    if (options.phase() !== 'open')
      throw new HyperFailure(
        'hyper-unavailable',
        'The session manager has released this folder.'
      )
    const id = input.commandId ?? createId()
    assertIdentifier(id, 'The command id is not valid.')
    const sessionId = input.sessionId as SessionId
    const identity = (entry: {
      questionId: string
      metadata?: JsonObject
      answers?: unknown
    }) => [entry.questionId, entry.answers, entry.metadata]
    const log = options.commandLog(sessionId, id)
    checkCommandKind(log, id, kind, sessionId)
    const previous = log.find(
      entry =>
        entry.type === 'command' &&
        entry.command === kind &&
        entry.state === 'intent' &&
        entry.commandId === id
    )
    if (
      previous?.type === 'command' &&
      (previous.command === 'answer' || previous.command === 'decline') &&
      previous.state === 'intent' &&
      !isDeepStrictEqual(identity(previous), identity({ ...input, ...fields }))
    )
      throw new HyperFailure(
        'invalid-request',
        'That command id was already used for a different request.',
        { sessionId, refusal: 'command-id-conflict' }
      )
    const settled = log.findLast(
      entry =>
        entry.type === 'command' &&
        entry.command === kind &&
        entry.state === 'settled' &&
        entry.commandId === id
    )
    if (
      settled?.type === 'command' &&
      (settled.command === 'answer' || settled.command === 'decline') &&
      settled.state === 'settled'
    ) {
      if (settled.outcome === undefined && settled.result !== undefined)
        return settled.result
      if (settled.outcome === 'failed' && settled.failure !== undefined)
        throw failureFromFields(settled.failure, { sessionId })
    }
    const ask = options.ask(sessionId, input.questionId)
    if (ask === undefined || ask.questionId !== input.questionId)
      throw new HyperFailure(
        'invalid-request',
        'That question is no longer open.',
        { sessionId }
      )
    const reply = prepare(ask)
    const release = claimAnswer(sessionId, ask.request)
    let delivered = false
    const settle = (data: object) =>
      record(
        sessionId,
        {
          type: 'command',
          command: kind,
          state: 'settled',
          commandId: id,
          ...data
        },
        `${kind}/result/${sessionId}/${id}`
      )
    try {
      if (previous === undefined)
        record(
          sessionId,
          {
            type: 'command',
            command: kind,
            state: 'intent',
            commandId: id,
            questionId: input.questionId,
            ...fields,
            ...(input.metadata === undefined
              ? {}
              : { metadata: input.metadata })
          },
          `${kind}/intent/${sessionId}/${id}`
        )
      const sent = await options.host.send({
        sessionId,
        id,
        command: {
          type: 'reply',
          request: ask.request,
          reply,
          ...(input.metadata === undefined ? {} : { metadata: input.metadata })
        }
      })
      try {
        requireDelivery(
          sent,
          sessionId,
          options.host.questionConfirmsAnswers(sessionId, ask.request)
            ? 'answer-outcome-unknown'
            : undefined
        )
      } catch (error) {
        if (error instanceof HyperFailure)
          settle({ outcome: 'failed', failure: failureFields(error) })
        throw error
      }
      delivered = true
      // A decline returns once the ask has closed, so a message sent next
      // is a message, not an answer.
      if (kind === 'decline')
        await options.host.requestClosed(sessionId, ask.request)
      const result: AnswerResult = {
        outcome: kind === 'decline' ? 'declined' : 'answered'
      }
      settle({ result })
      options.host.releaseHeldQueue(sessionId)
      return result
    } finally {
      release(delivered)
    }
  }

  const answer = (input: AnswerQuestionInput): Promise<AnswerResult> => {
    const parsed = questionAnswersSchema.safeParse(input.answers)
    if (!parsed.success)
      return Promise.reject(
        new HyperFailure(
          'invalid-request',
          'Each answer gives options, text, or both.',
          { sessionId: input.sessionId }
        )
      )
    const answers = parsed.data
    return respond('answer', input, { answers }, ask => {
      if (ask.questions === undefined)
        throw new HyperFailure(
          'other',
          "The provider's question could not be read.",
          { sessionId: input.sessionId }
        )
      const refusal = answersRefusal(ask.questions, answers)
      if (refusal !== undefined)
        throw new HyperFailure('invalid-request', refusal, {
          sessionId: input.sessionId
        })
      return { answers, text: answersText(ask.questions, answers) }
    })
  }

  const decline = (input: DeclineQuestionInput): Promise<AnswerResult> =>
    respond('decline', input, {}, () => ({ declined: true }))

  return {
    serializeSession,
    observe,
    restoreObserved(sessionId: string, state: ObservedQueue | undefined) {
      const restored = state ?? initialObservedQueue()
      observed.set(sessionId, restored)
      keepQueueRetry(sessionId, restored)
    },
    foldAdvanced,
    requestClosed(sessionId: string) {
      const handover = nextQueuedMessage(queue(sessionId))?.handover
      if (
        handover?.state === 'missed' &&
        handover.refusalCode === 'question-open'
      )
        foldAdvanced(sessionId)
    },
    clearQueueRetries,
    hasWaitingMessages: (sessionId: string) =>
      queue(sessionId).queued.length > 0,
    hasWaitingRecoverySend: (sessionId: string) =>
      queue(sessionId).queued.some(message => message.actNow),
    send,
    answer,
    decline,
    releaseQueue,
    continueTurn,
    goal,
    wake,
    hold,
    /** The command ids of this session's act-now sends that have not returned. */
    sendsInFlight: (sessionId: string): readonly InFlightSend[] => [
      ...(sendsStarted.get(sessionId) ?? [])
    ],
    /** Lets go of a Stop's hold, as a send or releaseQueue would. */
    releaseStop: (sessionId: string, id: string) =>
      releaseStopHold(sessionId, id, options.host.releaseHeldQueue),
    /** The turn a Stop that already holds the queue is stopping. */
    stopping(sessionId: string, turnId: string) {
      stoppingTurns.set(sessionId, turnId)
    },
    generationForSend,
    cancelWaitingSends(sessionId: string) {
      sendGeneration.set(sessionId, generationForSend(sessionId) + 1)
      cancelPromptWait.get(sessionId)?.()
      options.host.recheckWaits(sessionId as SessionId)
    },
    forget(sessionId: string) {
      observed.delete(sessionId)
      recoveryQueues.delete(sessionId)
      stoppingTurns.delete(sessionId)
      continueAwaitingStart.delete(sessionId)
      continueSeen.delete(sessionId)
      forgetQueueRetry(sessionId)
      wakeAgain.delete(sessionId)
      sendGeneration.delete(sessionId)
    },
    parkAtOpen(sessionId: string) {
      if (queue(sessionId).queued.length > 0) {
        recoveryQueues.add(sessionId)
        options.host.holdQueue(sessionId as SessionId)
      }
    },
    async reopen(sessionId: string) {
      const current = queue(sessionId)
      const session = sessionId as SessionId
      await settleSteers(sessionId)
      const recoveredBatches = new Set<string>()
      for (const pending of current.queued) {
        if (
          pending.handover.state !== 'handed-over' ||
          pending.handover.turnId !== undefined
        )
          continue
        if (await reconcileRecoveredSend(session, pending)) continue
        const id = pending.batch?.commandId ?? pending.messageId
        if (pending.batch !== undefined && recoveredBatches.has(id)) continue
        recoveredBatches.add(id)
        if (
          pending.batch !== undefined &&
          options.host.batchTurn(session, id) !== undefined
        ) {
          settleBatch(session, pending.batch)
          continue
        }
        const result =
          pending.batch === undefined
            ? undefined
            : await options.host.batchResult(session, id)
        if (
          pending.batch !== undefined &&
          result?.refused !== undefined &&
          (result.resumeMissing ||
            result.refused.code === 'resume-target-missing')
        ) {
          const retryable =
            result.delivery === 'not-written' || result.promptRejected === true
          holdMissingConversation({
            sessionId: session,
            messageId: pending.messageId,
            message: result.refused.message,
            handedOver: retryable,
            batch: pending.batch,
            refusalCode: result.refused.code
          })
          if (retryable) continue
        } else if (
          pending.batch !== undefined &&
          result?.refused !== undefined &&
          (result.promptRejected ||
            (result.delivery === 'not-written' &&
              ![
                'cancelled',
                'turn-running',
                'question-open',
                'host-releasing'
              ].includes(result.refused.code)))
        ) {
          recordBatchOutcome({
            session,
            batch: pending.batch,
            result: {
              outcome: 'failed',
              reason: result.refused.message || 'The message was not delivered.'
            }
          })
          continue
        }
        if (
          (await options.host.wasNotSubmitted(session, id)) &&
          (!pending.actNow ||
            (await options.host.wasNotSubmitted(
              session,
              privateCommandId(id, 'steer')
            )))
        ) {
          recordMissed(sessionId, pending.messageId, {
            batch: pending.batch,
            refusalCode: result?.refused?.code
          })
          continue
        }
        if (pending.batch !== undefined) continue
        record(sessionId, {
          type: 'message.resolved',
          messageId: pending.messageId,
          outcome: 'unknown',
          reason: 'Hyper stopped before it learned whether this arrived.'
        })
      }
      settleBatchMembers(
        session,
        'Hyper stopped before it learned whether this arrived.'
      )
    }
  }
}
