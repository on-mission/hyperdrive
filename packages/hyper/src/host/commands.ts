import type { JsonObject } from '../events/json.js'
import type { MessageRole, OmitEach } from '../events/schema.js'
import type { RequestId } from '../keeper/record.js'
import type {
  OpenRequest,
  PromptBatch,
  PromptMessage,
  Command as ProviderCommand
} from '../providers/contract.js'
import type { CommandResult } from './ledger.js'

/**
 * A command as the host holds and saves it. A message carries what the log
 * records with it, `metadata` and a non-user `kind`, apart from its text.
 * `metadata` is the log's own and does not reach the provider. An answer
 * carries the `metadata` of the send that made it.
 */
export type HostCommand =
  | Exclude<
      ProviderCommand,
      { type: 'prompt' | 'prompt-batch' | 'steer' | 'answer' | 'reply' }
    >
  | {
      readonly type: 'prompt-batch'
      readonly messages: PromptBatch<HostPromptMessage>
    }
  | (Extract<ProviderCommand, { type: 'answer' | 'reply' }> & {
      readonly metadata?: JsonObject
    })
  | (OmitEach<
      Extract<ProviderCommand, { type: 'prompt' | 'steer' }>,
      'role'
    > & {
      readonly metadata?: JsonObject
      readonly kind?: Exclude<MessageRole, 'user'>
    })

export type HostPromptMessage = Omit<PromptMessage, 'role'> & {
  readonly metadata?: JsonObject
  readonly kind?: Exclude<MessageRole, 'user'>
}

/**
 * A command that starts a turn: a message, a batch of them, or a continue,
 * which starts one with no message.
 */
export const isPrompt = (
  command: HostCommand
): command is Extract<
  HostCommand,
  { type: 'prompt' | 'prompt-batch' | 'continue' }
> =>
  command.type === 'prompt' ||
  command.type === 'prompt-batch' ||
  command.type === 'continue'

/** One of the consumer's goal calls. */
export const isGoalCommand = (
  command: HostCommand
): command is Extract<
  HostCommand,
  { type: 'set-goal' | 'pause-goal' | 'resume-goal' | 'clear-goal' }
> =>
  command.type === 'set-goal' ||
  command.type === 'pause-goal' ||
  command.type === 'resume-goal' ||
  command.type === 'clear-goal'

/** A command that carries a message to the harness. */
export const carriesMessage = (
  command: HostCommand
): command is Extract<HostCommand, { type: 'prompt' | 'prompt-batch' }> =>
  command.type === 'prompt' || command.type === 'prompt-batch'

export const requestTurn = (request: OpenRequest | undefined): string | null =>
  request?.origin.owningTurnId ?? request?.origin.turnId ?? null

/** An approval the harness does not wait on (`blocking: false`). */
export const isNonBlockingApproval = (request: OpenRequest): boolean => {
  if (request.kind !== 'approval') return false
  const subject = request.subject
  return (
    subject !== null &&
    typeof subject === 'object' &&
    !Array.isArray(subject) &&
    subject['blocking'] === false
  )
}

/**
 * A question or a blocking approval. A non-blocking approval, such as
 * Grok's folder trust, is not one of these.
 */
export const blocksDelivery = (request: OpenRequest): boolean =>
  request.kind === 'question' ||
  (request.kind === 'approval' && !isNonBlockingApproval(request))

/** Any open request except a non-blocking approval. Tool calls still count. */
export const requestHoldsSession = (
  requests: Iterable<OpenRequest> | undefined
): boolean => {
  if (requests === undefined) return false
  for (const request of requests)
    if (!isNonBlockingApproval(request)) return true
  return false
}

/** Whether a queue hold blocks this command. */
export const isHeldQueueCommand = (
  command: HostCommand,
  requests: ReadonlyMap<RequestId, OpenRequest> | undefined
): boolean => {
  // A continue is sent while the queue is still held; the hold is released
  // once its turn has started, so waiting messages follow it.
  if (carriesMessage(command) || command.type === 'steer') return true
  if (command.type !== 'answer' && command.type !== 'reply') return false
  const request = requests?.get(command.request)
  return request?.kind === 'question' && requestTurn(request) === null
}

export type PendingCommand = {
  readonly id: string
  readonly messageId?: string
  readonly command: HostCommand
  readonly owningTurnId: string | null | undefined
  /** Sent with `queue: true`, or taken from the queue. */
  readonly queued: true | undefined
  readonly stopRequested?: () => boolean
  readonly resolve: (result: CommandResult) => void
  readonly reject: (error: Error) => void
}
export type DeferredCommand = Pick<
  PendingCommand,
  'id' | 'messageId' | 'command' | 'owningTurnId' | 'queued'
>

/** Commands are encoded and saved by the pump while it owns the session. */
const canPassWaitingPrompt = (command: HostCommand): boolean =>
  command.type === 'interrupt' ||
  command.type === 'answer' ||
  command.type === 'reply'

export class CommandInbox {
  private pending: PendingCommand[] = []
  private waitingForAgent:
    | { command: PendingCommand; folded: number }
    | undefined
  private wakeup: (() => void) | undefined
  private waiting: Promise<void> | undefined
  private closed = false
  private notified = false
  private interactive = 0
  /** Stops that cancelled a waiting prompt, not yet recorded. */
  private cancelledWaits: string[] = []

  get hasInteractiveWork(): boolean {
    return this.interactive > 0
  }
  submit(
    id: string,
    command: HostCommand,
    owningTurnId?: string | null,
    queued?: true,
    messageId?: string
  ): Promise<CommandResult> {
    return this.send(id, command, owningTurnId, queued, messageId)
  }
  send(
    id: string,
    command: HostCommand,
    owningTurnId?: string | null,
    queued?: true,
    messageId?: string,
    stopRequested?: () => boolean
  ): Promise<CommandResult> {
    if (this.closed) return Promise.reject(new Error('Session is closed.'))
    if (id.length === 0)
      return Promise.reject(new Error('Command id is required.'))
    const interactive = isPrompt(command) || command.type === 'steer'
    if (interactive) this.interactive++
    return new Promise<CommandResult>((resolve, reject) => {
      this.pending.push({
        id,
        ...(messageId === undefined ? {} : { messageId }),
        command,
        owningTurnId,
        queued,
        ...(stopRequested === undefined ? {} : { stopRequested }),
        resolve,
        reject
      })
      this.wakeup?.()
    }).finally(() => {
      if (interactive) this.interactive--
    })
  }
  hasCancellableSend(id: string): boolean {
    return (
      (this.waitingForAgent?.command.id === id &&
        this.waitingForAgent.command.stopRequested !== undefined) ||
      this.pending.some(
        command => command.id === id && command.stopRequested !== undefined
      )
    )
  }
  get hasAgentWait(): boolean {
    return this.waitingForAgent !== undefined
  }
  waitForAgent(command: PendingCommand, folded: number): void {
    this.waitingForAgent = { command, folded }
  }
  /**
   * Cancels a prompt that waits for the agent, and every prompt behind it.
   * With a stop's id, the pump records that the wait was cancelled before
   * it takes another command, so the provider can drop what held the
   * prompt back.
   */
  cancelAgentWait(stopId?: string): boolean {
    const waiting = this.waitingForAgent
    if (waiting === undefined) return false
    this.waitingForAgent = undefined
    if (stopId !== undefined) this.cancelledWaits.push(stopId)
    const result = {
      delivery: 'not-written' as const,
      refused: {
        code: 'cancelled',
        message: 'The message was stopped before it was sent.'
      }
    }
    waiting.command.resolve(result)
    this.pending = this.pending.filter(command => {
      if (!isPrompt(command.command)) return true
      command.resolve(result)
      return false
    })
    this.notify()
    return true
  }
  /** The stops that cancelled a waiting prompt since the last call. */
  takeCancelledWaits(): readonly string[] {
    const stops = this.cancelledWaits
    this.cancelledWaits = []
    return stops
  }
  take(folded: number): PendingCommand | undefined {
    const waiting = this.waitingForAgent
    if (waiting === undefined) return this.pending.shift()
    if (folded !== waiting.folded) return waiting.command
    const index = this.pending.findIndex(item =>
      canPassWaitingPrompt(item.command)
    )
    if (index < 0) return undefined
    return this.pending.splice(index, 1)[0]
  }
  releaseAgentWait(command: PendingCommand): void {
    if (this.waitingForAgent?.command === command)
      this.waitingForAgent = undefined
  }
  notify(): void {
    this.notified = this.wakeup === undefined
    this.wakeup?.()
  }
  ready(): Promise<void> {
    if (this.notified) {
      this.notified = false
      return Promise.resolve()
    }
    if (
      (!this.hasAgentWait && this.pending.length > 0) ||
      (this.hasAgentWait &&
        this.pending.some(item => canPassWaitingPrompt(item.command)))
    )
      return Promise.resolve()
    this.waiting ??= new Promise(resolve => {
      this.wakeup = () => {
        this.waiting = undefined
        this.wakeup = undefined
        resolve()
      }
    })
    return this.waiting
  }
  close(error = new Error('Session is closed.')): void {
    this.closed = true
    this.waitingForAgent?.command.reject(error)
    this.waitingForAgent = undefined
    for (const item of this.pending.splice(0)) item.reject(error)
    this.wakeup?.()
  }
}
