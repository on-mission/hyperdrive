import { isDeepStrictEqual } from 'node:util'
import type { Failure, JsonValue } from '../events/values.js'
import { captureThrownError, operationFailure } from '../failure.js'
import type { KeeperPort } from '../keeper/port.js'
import type { WatchItem } from '../keeper/protocol.gen.js'
import { PROTOCOL_VERSION } from '../keeper/protocol.gen.js'
import type {
  ConnectionId,
  Incarnation,
  MessageAnchor,
  OpId,
  RecordEntry,
  RequestId,
  Seq,
  SourceKey
} from '../keeper/record.js'
import { opId, timerNoteId } from '../keeper/record.js'
import { KeeperRefusal } from '../keeper/refusal.js'
import type { KeeperIdentity } from '../platform/keeper-process.js'
import type {
  Driver,
  EncodedAction,
  Fold,
  FoldOutput,
  OpenRequest,
  ReplyDisposition,
  ResumeHandle,
  StartInput
} from '../providers/contract.js'
import type { ProviderSupport } from '../providers/index.js'
import type {
  CommandInbox,
  DeferredCommand,
  PendingCommand
} from './commands.js'
import {
  blocksDelivery,
  carriesMessage,
  isHeldQueueCommand,
  isPrompt,
  requestTurn
} from './commands.js'
import type {
  CommandDelivery,
  CommandEntry,
  CommandResult,
  SessionLedger
} from './ledger.js'
import { hasImages, prepareImages } from './prepare-images.js'
import { providerCommandOf } from './provider-command.js'
import { beginStartup, beginStartupCatchUp } from './startup-phases.js'

type Display<Body extends JsonValue> = Extract<
  FoldOutput<Body>,
  { type: 'event' | 'final' }
> & { readonly event: { readonly at: number } }
type Raw<Body extends JsonValue> = Extract<
  FoldOutput<Body>,
  { type: 'raw' }
> & { readonly at: number }
type SettledEnd<Body extends JsonValue> = Extract<
  FoldOutput<Body>,
  { type: 'turn-ended'; settled: true }
>
type Closed<Body extends JsonValue> = Extract<
  FoldOutput<Body>,
  { type: 'request-closed' }
>
type Send<Body extends JsonValue> = Extract<FoldOutput<Body>, { type: 'send' }>
type Delivery = CommandDelivery
type ReceiptCheckpoint = {
  readonly id: OpId
  readonly seq: Seq
  readonly delivery?: { readonly attempt: Seq; readonly state: Delivery }
}
type Position = { readonly seq: Seq; readonly byteOffset: number }

export type PumpStore = {
  readonly replayFrom: Position
  readonly previousReplayFrom?: Position
  readonly savedSeq: Seq | null
  readonly shownKeys: Pick<ReadonlySet<SourceKey>, 'has'>
  readonly rawKeys?: Pick<ReadonlySet<SourceKey>, 'has'>
  readonly finalizedItems: Pick<ReadonlySet<string>, 'has'>
  readonly confirmedPrompts?: Pick<ReadonlySet<string>, 'has'>
  readonly receiptCheckpoint?: readonly ReceiptCheckpoint[]
  readonly indexedKeys?: true
  readonly activeTurnId?: string | null
}

type ReportedSettings<Body extends JsonValue> = Extract<
  FoldOutput<Body>,
  { type: 'settings-result' }
>
type ReportedHostTools<Body extends JsonValue> = Extract<
  FoldOutput<Body>,
  { type: 'host-tools-result' }
>

export type PumpCommit<Body extends JsonValue> = {
  readonly savedSeq: Seq
  readonly activeTurnId: string | null
  readonly display: readonly Display<Body>[]
  readonly settings?: readonly ReportedSettings<Body>[]
  readonly hostTools?: readonly ReportedHostTools<Body>[]
  readonly starts?: readonly { turnId: string; commandId?: string }[]
  readonly raw: readonly Raw<Body>[]
  readonly receiptCheckpoint?: readonly ReceiptCheckpoint[]
  readonly ends: readonly SettledEnd<Body>[]
  readonly resume: ResumeHandle | undefined
  /**
   * Turns whose completion is published by this commit. A turn's steers
   * are settled from this list.
   */
  readonly completedTurns?: readonly string[]
  readonly promptsNotStarted?: readonly string[]
  /** The harness's reason for a prompt in `promptsNotStarted`, by command id. */
  readonly promptRejections?: Readonly<Record<string, Failure>>
  readonly resumeFailure?: Failure
  readonly resumeStatus?:
    | 'pending-first-turn'
    | 'confirmed'
    | 'missing'
    | 'unknown'
}

/** What a catch-up batch saves: history and display only, settling nothing. */
export type PumpBatch<Body extends JsonValue> = Pick<
  PumpCommit<Body>,
  'savedSeq' | 'activeTurnId' | 'display' | 'raw' | 'starts'
>

export interface PumpEffects<Body extends JsonValue> {
  /**
   * Saves a catch-up batch: history and display, with no settlement. Optional;
   * without it a catch-up saves everything in its final commit.
   */
  saveBatch?(batch: PumpBatch<Body>): Promise<void>
  /** Tells subscribers that a saved batch changed history. Settles nothing. */
  notifySaved?(batch: PumpBatch<Body>): void
  /** Atomically save the cursor and display changes before publishing them. A final replaces by vendorItemId. */
  commit(batch: PumpCommit<Body>, harnessAdvanced?: boolean): Promise<void>
  /** Admit through the request/effect ledger. Dispatch must not wait for the request's eventual answer. */
  openRequest(
    request: RequestId,
    what: OpenRequest,
    approval?: { readonly approvalId: RequestId; readonly at: number }
  ): void
  recoverTool?(request: RequestId, entry: import('./ledger.js').ToolEntry): void
  /** The fold opened (or, with undefined, closed) a request: known before its entries are published. */
  requestKnown?(request: RequestId, what: OpenRequest | undefined): void
  closeRequest(request: RequestId, how: Closed<Body>['how']): void
  unknownWrite(id: OpId): void
  userMessage?(id: string): void
  promptSubmitted?(id: string): void
  steerSubmitted?(id: string, turnId: string | null): void
  steerObserved?(id: string): void
  replayedTurnCompleted?(turnId: unknown): void
  stopIntent?(id: string, replaySeq?: Seq): void
  unreadableCommand?(id: string, error: unknown): void
  steerResult?(
    result: Extract<
      FoldOutput<Body>,
      {
        type:
          | 'steer-result'
          | 'steer-delivered'
          | 'steer-unknown'
          | 'steer-queued'
          | 'steer-cancelled'
      }
    >
  ): Promise<void>
  settingsResult?(output: ReportedSettings<Body>): void
  hostToolsResult?(output: ReportedHostTools<Body>): void
  forkResult?(
    commandId: string,
    result: import('../providers/contract.js').ForkResult
  ): void
  workResult?(
    commandId: string,
    result: import('../providers/contract.js').WorkResult
  ): void
  commandsResult?(
    commandId: string,
    result: import('../providers/contract.js').CommandsResult
  ): void
  goalResult?(
    commandId: string,
    result: Extract<FoldOutput<Body>, { type: 'goal-result' }>['result']
  ): void
  /** The harness's answer to a `read-resource` or `call-tool` read. */
  mcpResult?(output: McpOutput): void
  commandUpdated?(id: string, result: CommandResult): void
}

/** A fold's answer to a `read-resource` or `call-tool` read. */
export type McpOutput = Extract<
  FoldOutput<JsonValue>,
  { type: 'resource-result' | 'tool-call-result' }
>

type PumpFailure = {
  readonly failed: Failure
  readonly options: readonly 'restart-agent'[]
}

class PumpRefusal extends Error {
  readonly result: PumpFailure

  constructor(result: PumpFailure) {
    super(result.failed.message)
    this.result = result
  }
}

const gap = (firstSeq: Seq): PumpRefusal =>
  new PumpRefusal({
    failed: {
      code: 'replay-unavailable',
      message: 'The Keeper replay range is unavailable.',
      detail: firstSeq
    },
    options: ['restart-agent']
  })

type ArmedTimer = {
  readonly id: OpId
  readonly due: number
  readonly note: Uint8Array
}

type Next =
  | IteratorResult<WatchItem>
  | { readonly wake: true }
  | { readonly aborted: true }
  | { readonly command: true }

const waitFor = async (
  next: Promise<IteratorResult<WatchItem>>,
  signal: AbortSignal | undefined,
  delay: number | undefined,
  command?: Promise<void>
): Promise<Next> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  let abort: (() => void) | undefined
  const wake = new Promise<Next>(resolve => {
    if (delay !== undefined) {
      timer = setTimeout(
        () => resolve({ wake: true }),
        Math.min(delay, 2_147_483_647)
      )
    }
    if (signal !== undefined) {
      abort = () => resolve({ aborted: true })
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    }
  })
  try {
    return await Promise.race([
      next,
      wake,
      ...(command === undefined
        ? []
        : [command.then(() => ({ command: true }) as const)])
    ])
  } finally {
    clearTimeout(timer)
    if (abort !== undefined) signal?.removeEventListener('abort', abort)
  }
}

export const pump = async <
  State,
  Body extends JsonValue,
  Start extends StartInput<Body>
>(input: {
  readonly store: PumpStore
  readonly keeper: KeeperPort
  readonly epoch: number
  readonly images?: ProviderSupport['images']
  readonly agent: {
    fold: Fold<State, Body, Start>
    driver: Driver<State, EncodedAction>
  }
  readonly start: Start
  readonly effects: PumpEffects<Body>
  /** How much a catch-up folds before it saves a batch. */
  readonly catchUpBatch?: { readonly rows: number; readonly bytes: number }
  readonly signal?: AbortSignal
  readonly ledger?: SessionLedger
  readonly commands?: CommandInbox
  readonly writeCommandBytes?: (
    id: string,
    write: () => ReturnType<KeeperPort['write']>
  ) => ReturnType<KeeperPort['write']>
  readonly deferredCommands?: {
    next(
      idle: boolean,
      seq: Seq,
      admit: (item: DeferredCommand) => boolean
    ): DeferredCommand | undefined
    finish(id: string, result: CommandResult, dispatchedAt: Seq): void
  }
  readonly queueHeld?: () => boolean
  readonly queueOwnsPrompt?: (id: string) => boolean
  /** Already saved prompts need explicit admission after startup replay. */
  readonly recoverPromptReceiptsOnly?: boolean
  readonly promptBlocked?: () => 'held' | 'hidden' | null
  readonly onState?: (state: State) => void
  readonly onReplayedPromptStart?: (
    commandId: string,
    turnId: string,
    seq: Seq
  ) => void
  readonly onAcquired?: ((child: KeeperIdentity['child']) => void) | undefined
  readonly onReady?: (
    foldedDurableSeq: Seq | null,
    child: KeeperIdentity['child']
  ) => void
  readonly handoff?: () => string | undefined
  readonly hostOwnsMessages?: boolean
  readonly canDispatchTool?: () => boolean
  /** An abort saves the rows already received before the pump returns. */
  readonly saveOnAbort?: boolean
  /**
   * After an abort: the connection to save the rest of Keeper's record over,
   * when nothing will attach to this agent again. Without one, the next
   * attachment replays the rest. The pump only folds and saves on it; it
   * dispatches nothing. A pump whose signal is already aborted does just this.
   */
  readonly lastKeeper?: () => Promise<KeeperPort | null> | undefined
  /** Everything Keeper had recorded when `lastKeeper` was sampled is saved. */
  readonly onRecordSaved?: () => void
  /** The pump ends because Keeper's watch did, or could not be opened. */
  readonly onWatchLost?: () => void
  /** The agent exited, and what Keeper recorded is not all dealt with. */
  readonly onRecordUnread?: () => void
  readonly hasPendingHostOperations?: () => boolean
  readonly onExited?: (
    exit: Extract<RecordEntry, { kind: 'exit' }>,
    lease: Awaited<ReturnType<KeeperPort['acquire']>>,
    evidence: { stderr: string; stopped: boolean }
  ) => Failure | undefined | Promise<Failure | undefined>
}): Promise<{ readonly ok: true } | PumpFailure> => {
  const { store, agent, start, effects, signal, ledger, commands } = input
  let { keeper } = input
  if ((commands === undefined) !== (ledger === undefined))
    throw new Error('Commands and ledger must be supplied together.')
  const incarnation: Incarnation = start.incarnation
  const endBefore = beginStartup('keeper-identify', start.sessionId)
  let before: Awaited<ReturnType<typeof keeper.identify>>
  try {
    before = await keeper.identify()
  } finally {
    endBefore?.()
  }
  if (
    before.protocolVersion !== PROTOCOL_VERSION ||
    before.incarnation !== incarnation
  ) {
    return {
      failed: {
        code: 'incompatible-keeper',
        message: 'The Keeper identity does not match this session.'
      },
      options: ['restart-agent']
    }
  }
  let lease: Awaited<ReturnType<KeeperPort['acquire']>>
  const endLease = beginStartup('keeper-acquire', start.sessionId)
  try {
    lease = await keeper.acquire(input.epoch, before.protocolVersion)
  } catch (error) {
    if (error instanceof KeeperRefusal)
      return {
        failed: {
          code: error.refusal.code,
          message: 'Keeper refused acquisition.'
        },
        options: ['restart-agent']
      }
    throw error
  } finally {
    endLease?.()
  }
  let catchUp = beginStartupCatchUp(start.sessionId)
  input.onAcquired?.(before.child)
  let watch: AsyncIterator<WatchItem> | undefined
  let onEof: (() => Promise<void>) | undefined
  /** The agent has exited and Keeper may hold rows this pump has not read. */
  let recordUnread = false
  const interruptedWrite = { delivery: 'unknown' } as const
  /** Callers whose write lost its reply to an abort, answered at the end. */
  const interrupted: {
    id: string
    resolve: (result: CommandResult) => void
  }[] = []
  const recordCatchUp = (completed = false): void => {
    catchUp?.end(completed)
    catchUp = undefined
  }
  try {
    const endHead = beginStartup('keeper-identify', start.sessionId)
    let head: Awaited<ReturnType<typeof keeper.identify>>
    try {
      head = await keeper.identify()
    } finally {
      endHead?.()
    }
    if (store.replayFrom.seq < head.firstSeq) throw gap(head.firstSeq)
    if (
      store.savedSeq !== null &&
      (head.durableSeq === null || store.savedSeq > head.durableSeq)
    ) {
      throw gap(head.firstSeq)
    }
    watch = keeper.watch(store.replayFrom.seq)[Symbol.asyncIterator]()
    let stream = watch
    let pending: Promise<IteratorResult<WatchItem>> | undefined
    const next = () => {
      pending ??= stream.next()
      return pending
    }
    const take = async (
      delay?: number,
      commandsReady = false,
      abortable = true
    ): Promise<Next> => {
      const result = await waitFor(
        next(),
        abortable ? signal : undefined,
        delay,
        commandsReady ? commands?.ready() : undefined
      )
      if ('done' in result) pending = undefined
      return result
    }

    const fold = <T>(work: () => T): T => {
      try {
        return work()
      } catch (error) {
        throw new PumpRefusal({
          failed: {
            code: 'fold-failed',
            message:
              error instanceof Error
                ? error.message
                : 'The provider fold failed.',
            detail: captureThrownError(error)
          },
          options: ['restart-agent']
        })
      }
    }
    const initial = fold(() =>
      agent.fold.initial({ ...start, activeTurnId: store.activeTurnId ?? null })
    )
    let state = initial.state
    input.onState?.(state)
    let folded = store.replayFrom.seq - 1
    let harnessAdvanced = false
    const savedAtAttach = store.savedSeq
    let saved = savedAtAttach
    const batchLimit = input.catchUpBatch ?? { rows: 1000, bytes: 512 * 1024 }
    let batchRows = 0
    let batchBytes = 0
    let replayRows = 0
    let replayBytes = 0
    // What the store last saved for resume, so a batch can tell if it changed.
    let savedResume: ResumeHandle | undefined
    let savedResumeStatus: PumpCommit<Body>['resumeStatus']
    let savedResumeFailure: Failure | undefined
    let latestReplay = store.replayFrom
    let acknowledgement = store.previousReplayFrom
    let ackThrough = head.firstSeq - 1
    let opFloor = 0
    let durable = head.durableSeq ?? -1
    let monoNow = head.monoNowMs
    let ended = false
    let agentExit: Extract<RecordEntry, { kind: 'exit' }> | undefined
    const stderr: Uint8Array[] = []
    let stoppedTurn: string | null = null
    let resume: ResumeHandle | undefined
    let resumeStatus: PumpCommit<Body>['resumeStatus']
    let resumeFailure: Failure | undefined
    const promptsNotStarted = new Set<string>()
    const promptRejections = new Map<string, Failure>()
    const unread: RecordEntry[] = []
    let readIndex = 0
    const shown = new Set<SourceKey>()
    const confirmedPrompts = new Set<string>()
    const finals = new Set<string>()
    const display: Display<Body>[] = []
    // Whether `display` holds a turn completion. Kept with `display`, so a
    // batch check does not scan the whole list.
    let displayCompleted = false
    const steerResults: Extract<
      FoldOutput<Body>,
      {
        type:
          | 'steer-result'
          | 'steer-delivered'
          | 'steer-unknown'
          | 'steer-queued'
          | 'steer-cancelled'
      }
    >[] = []
    const settleSteerResults = async (): Promise<void> => {
      for (const result of steerResults.splice(0))
        await effects.steerResult?.(result)
    }
    const settingsResults: ReportedSettings<Body>[] = []
    const hostToolsResults: ReportedHostTools<Body>[] = []
    const forkResults: Extract<FoldOutput<Body>, { type: 'fork-result' }>[] = []
    const commandsResults: Extract<
      FoldOutput<Body>,
      { type: 'commands-result' }
    >[] = []
    const goalResults: Extract<FoldOutput<Body>, { type: 'goal-result' }>[] = []
    const mcpResults: McpOutput[] = []
    const workResults: Extract<FoldOutput<Body>, { type: 'work-result' }>[] = []
    const raw: Raw<Body>[] = []
    const rawKeys = new Set<SourceKey>()
    const approvalTimes = new Map<RequestId, number>()
    const ends: SettledEnd<Body>[] = []
    const starts: { turnId: string; commandId?: string }[] = []
    const requests = new Map<RequestId, OpenRequest>()
    // A question's public id, when it is not its request id (Codex's
    // `async:` questions): the answer's command is found by the request.
    const questionRequests = new Map<string, RequestId>()
    const exposed = new Set<RequestId>()
    const closed = new Map<RequestId, Closed<Body>['how']>()
    const endedTurns = new Set<string>()
    const activeTurns = new Set<string>()
    let activeTurnId = store.activeTurnId ?? null
    if (
      activeTurnId !== null &&
      (savedAtAttach === null || folded >= savedAtAttach)
    )
      activeTurns.add(activeTurnId)
    const dispositions = new Map<
      string,
      {
        request: RequestId
        commandId?: string
        status: ReplyDisposition
        failure?: Failure
      }
    >()
    const dispositionKey = (request: RequestId, commandId?: string) =>
      JSON.stringify([request, commandId ?? null])
    const sends = new Map<OpId, Send<Body>>()
    const unavailableSends = new Set<OpId>()
    const deliveries = new Map<OpId, { attempt: Seq; state: Delivery }>()
    const submitted = new Map<OpId, Seq>()
    const unknown = new Set<OpId>()
    const notes = new Set<OpId>()
    const resentToolChanges = new Set<string>()
    const savedCommands = (await ledger?.commands()) ?? []
    // Track receipts only for commands that were open at attach. A cut may
    // otherwise move their remaining Keeper evidence behind the replay start.
    const receiptSeqs = new Map<OpId, Seq>()
    const checkpointable = new Set<OpId>()
    const recoverableToolChanges = new Set(
      savedCommands
        .filter(
          entry =>
            entry.command.type === 'set-host-tools' &&
            (entry.result?.delivery === 'written' ||
              entry.result?.delivery === 'unknown')
        )
        .map(entry => entry.id)
    )
    // A saved prompt is not an instruction to submit it on open. Replay
    // can settle its receipt. Only the FIFO or an explicit retry can
    // submit it, even after the pump is ready and the startup hold lifts.
    const recoveringPrompts = new Set(
      input.recoverPromptReceiptsOnly
        ? savedCommands
            .filter(entry => entry.command.type === 'prompt')
            .map(entry => entry.id)
        : []
    )
    const timers = new Map<string, ArmedTimer>()

    const close = (id: RequestId, how: Closed<Body>['how']): void => {
      if (!closed.has(id)) closed.set(id, how)
      requests.delete(id)
      effects.requestKnown?.(id, undefined)
      approvalTimes.delete(id)
    }
    const anchorAt = (
      entry: RecordEntry,
      startByte: number,
      absoluteByteOffset: number
    ): MessageAnchor => {
      const size = 'bytes' in entry ? entry.bytes.length : 0
      if (
        !Number.isSafeInteger(absoluteByteOffset) ||
        absoluteByteOffset < startByte ||
        absoluteByteOffset > size
      ) {
        throw new RangeError('Keeper anchor is outside the entry.')
      }
      return {
        incarnation,
        connection: ('connection' in entry ? entry.connection : 'note') as
          | ConnectionId
          | 'note',
        dir: entry.kind === 'bytes' ? entry.dir : 'note',
        seq: entry.stamp.seq,
        byteOffset: absoluteByteOffset
      }
    }
    const collect = (
      outputs: readonly FoldOutput<Body>[],
      entry?: RecordEntry
    ): void => {
      // Replay rebuilds the turn sets, while the saved active turn describes
      // the session until the fold reaches entries beyond that saved state.
      const updatesActiveTurn =
        savedAtAttach === null ||
        (entry !== undefined && entry.stamp.seq > savedAtAttach)
      for (const output of outputs) {
        switch (output.type) {
          case 'host-tools-result':
            if (
              entry !== undefined &&
              (saved === null || entry.stamp.seq > saved)
            )
              hostToolsResults.push(output)
            break
          case 'settings-result':
            if (
              entry !== undefined &&
              (saved === null || entry.stamp.seq > saved)
            )
              settingsResults.push(output)
            break
          case 'steer-queued':
          case 'steer-cancelled':
            steerResults.push(output)
            break
          case 'steer-result':
            if (entry !== undefined) {
              if (output.outcome === 'accepted') {
                try {
                  effects.steerObserved?.(output.commandId)
                } catch (error) {
                  effects.unreadableCommand?.(output.commandId, error)
                }
              }
              steerResults.push(output)
            }
            break
          case 'steer-delivered':
          case 'steer-unknown':
            if (entry !== undefined) steerResults.push(output)
            break
          case 'fork-result':
            if (entry !== undefined) forkResults.push(output)
            break
          case 'commands-result':
            if (entry !== undefined) commandsResults.push(output)
            break
          case 'goal-result':
            if (entry !== undefined) goalResults.push(output)
            break
          case 'resource-result':
          case 'tool-call-result':
            if (entry !== undefined) mcpResults.push(output)
            break
          case 'work-result':
            if (entry !== undefined) workResults.push(output)
            break
          case 'event':
          case 'final':
            // The host writes the messages it sends; a provider's own
            // message.user is kept only for one the harness got elsewhere.
            if (
              output.event.type === 'message.user' &&
              input.hostOwnsMessages &&
              output.event['sentBy'] === undefined
            )
              break
            if (
              entry !== undefined &&
              (saved === null || entry.stamp.seq > saved)
            ) {
              if (output.event.type === 'turn.confirmed') {
                const id = output.event['commandId']
                if (typeof id !== 'string') break
                if (confirmedPrompts.has(id) || store.confirmedPrompts?.has(id))
                  break
                confirmedPrompts.add(id)
              }
              if (output.event.type === 'turn.completed')
                displayCompleted = true
              display.push({
                ...output,
                event: {
                  ...output.event,
                  at: output.event.at ?? entry.stamp.wallMs
                }
              })
            }
            break
          case 'raw':
            if (
              entry !== undefined &&
              (saved === null || entry.stamp.seq > saved) &&
              !rawKeys.has(output.key) &&
              !store.rawKeys?.has(output.key)
            ) {
              rawKeys.add(output.key)
              raw.push({ ...output, at: output.at ?? entry.stamp.wallMs })
            }
            break
          case 'send':
            sends.set(opId.send(incarnation, output.actionId), output)
            break
          case 'request-opened': {
            const publicId =
              output.what.kind === 'question'
                ? Reflect.get(Object(output.what.question), 'questionId')
                : undefined
            if (typeof publicId === 'string' && publicId !== output.request)
              questionRequests.set(publicId, output.request)
            if (closed.has(output.request)) break
            if (
              (output.what.origin.owningTurnId ?? output.what.origin.turnId) !==
                null &&
              endedTurns.has(
                (output.what.origin.owningTurnId ??
                  output.what.origin.turnId) as string
              )
            ) {
              close(output.request, 'turn-ended')
            } else {
              requests.set(output.request, output.what)
              effects.requestKnown?.(output.request, output.what)
              if (
                output.what.kind === 'approval' &&
                entry !== undefined &&
                !approvalTimes.has(output.request)
              ) {
                approvalTimes.set(output.request, entry.stamp.wallMs)
              }
            }
            break
          }
          case 'request-closed':
            close(output.request, output.how)
            break
          case 'arm-timer': {
            if (entry === undefined)
              throw new Error('A Keeper timer needs an arming entry.')
            timers.set(output.timerId, {
              id: opId.note(
                incarnation,
                'timer',
                timerNoteId(output.timerId, output.armedAt)
              ),
              due: entry.stamp.monoMs + output.afterMs,
              note: output.note
            })
            break
          }
          case 'cancel-timer':
            timers.delete(output.timerId)
            break
          case 'turn-started': {
            if (
              output.attributionOnly === true &&
              output.commandId !== undefined &&
              entry !== undefined &&
              saved !== null &&
              entry.stamp.seq <= saved
            )
              input.onReplayedPromptStart?.(
                output.commandId,
                output.turnId,
                entry.stamp.seq
              )
            const first =
              output.attributionOnly !== true &&
              !activeTurns.has(output.turnId) &&
              !endedTurns.has(output.turnId)
            if (first) activeTurns.add(output.turnId)
            if (output.helper !== true) {
              if (first && updatesActiveTurn) activeTurnId = output.turnId
              if (
                (first || output.commandId !== undefined) &&
                entry !== undefined &&
                (saved === null || entry.stamp.seq > saved)
              )
                starts.push({
                  turnId: output.turnId,
                  ...(output.commandId === undefined
                    ? {}
                    : { commandId: output.commandId })
                })
            }
            break
          }
          case 'turn-ended':
            endedTurns.add(output.turnId)
            activeTurns.delete(output.turnId)
            if (updatesActiveTurn && activeTurnId === output.turnId)
              activeTurnId = null
            for (const [id, request] of requests) {
              if (
                (request.origin.owningTurnId ?? request.origin.turnId) ===
                output.turnId
              )
                close(id, 'turn-ended')
            }
            if (output.settled && entry !== undefined) {
              // An attach starts at the saved boundary. Use that same
              // stderr window when the boundary is folded live.
              stderr.length = 0
              if (saved === null || entry.stamp.seq > saved) ends.push(output)
            }
            break
          case 'vendor-session':
            resume = output.resume
            break
          case 'prompt-rejected':
            promptsNotStarted.add(output.commandId)
            if (output.failure !== undefined)
              promptRejections.set(output.commandId, output.failure)
            break
          case 'resume-status':
            resumeStatus = output.status
            resumeFailure = output.failure
            if (
              output.status === 'missing' &&
              output.promptNotStarted !== undefined
            )
              promptsNotStarted.add(output.promptNotStarted)
            break
          case 'reply-disposition':
            dispositions.set(
              dispositionKey(output.request, output.commandId),
              output
            )
            if (output.status === 'rejected' && output.failure !== undefined)
              break
            close(
              output.request,
              output.status === 'accepted' ? 'answered' : 'cancelled'
            )
            break
          case 'problem':
            throw new PumpRefusal({
              failed: output.failure,
              options: output.options
            })
        }
      }
    }
    collect(initial.out)

    const foldThrough = async (target: Seq): Promise<void> => {
      while (readIndex < unread.length) {
        const entry = unread[readIndex]
        if (entry === undefined || entry.stamp.seq > target) break
        // Settle a completion before folding later turns. All other prefixes
        // are cut at the size budget. Replay of saved rows does not cut batches.
        if (
          catchingUp &&
          effects.saveBatch !== undefined &&
          (saved === null || entry.stamp.seq > saved) &&
          (displayCompleted ||
            batchRows >= batchLimit.rows ||
            batchBytes >= batchLimit.bytes)
        ) {
          if (storeSettlementPending()) await commit()
          else await saveBatch()
          // Other work runs between batches: that is why they are batches.
          await new Promise<void>(resolve => setImmediate(resolve))
        }
        const seq = entry.stamp.seq
        if (seq !== folded + 1) throw gap(seq)
        if (
          entry.kind === 'bytes' &&
          entry.dir === 'out' &&
          entry.opId !== null
        ) {
          const id = entry.opId as OpId
          const prefix = `command/${encodeURIComponent(incarnation)}/`
          if (id.startsWith(prefix)) {
            const parts = id.slice(prefix.length).split('/')
            if (parts.length === 2) {
              const commandId = decodeURIComponent(parts[0]!)
              try {
                const command = await ledger?.getCommand(commandId)
                if (command?.command.type === 'steer')
                  effects.steerSubmitted?.(command.id, command.owningTurnId)
              } catch (error) {
                effects.unreadableCommand?.(commandId, error)
              }
            }
          }
          if ((deliveries.get(id)?.attempt ?? -1) < seq) {
            deliveries.set(id, { attempt: seq, state: 'queued' })
            if (checkpointable.has(id)) receiptSeqs.set(id, seq)
          }
        } else if (entry.kind === 'write-outcome') {
          const id = entry.opId as OpId
          if (
            deliveries.get(id)?.attempt === entry.attemptSeq ||
            !deliveries.has(id)
          ) {
            deliveries.set(id, {
              attempt: entry.attemptSeq,
              state: entry.outcome
            })
            if (checkpointable.has(id)) receiptSeqs.set(id, seq)
          }
        } else if (entry.kind === 'note') {
          notes.add(entry.opId as OpId)
          if (checkpointable.has(entry.opId as OpId))
            receiptSeqs.set(entry.opId as OpId, seq)
          try {
            const note: unknown = JSON.parse(
              Buffer.from(entry.bytes).toString('utf8')
            )
            if (
              note !== null &&
              typeof note === 'object' &&
              Reflect.get(note, 'type') === 'interrupt-intent' &&
              Reflect.get(note, 'reason') === 'stop' &&
              typeof Reflect.get(note, 'commandId') === 'string'
            )
              effects.stopIntent?.(
                Reflect.get(note, 'commandId') as string,
                savedAtAttach !== null && seq <= savedAtAttach ? seq : undefined
              )
          } catch {
            /* Unrelated or unreadable notes are handled by the fold. */
          }
          if (
            entry.opId.startsWith(
              opId.note(incarnation, 'interrupt-intent', '')
            ) &&
            Buffer.from(entry.bytes).toString().endsWith(',"reason":"stop"}')
          )
            stoppedTurn = activeTurnId
        } else if (
          entry.kind === 'bytes' &&
          entry.connection === 'stderr#0' &&
          entry.dir === 'in'
        ) {
          stderr.push(entry.bytes)
        } else if (entry.kind === 'exit') {
          agentExit = entry
        }
        const startByte =
          seq === store.replayFrom.seq ? store.replayFrom.byteOffset : 0
        anchorAt(entry, 0, startByte)
        catchUp?.row('bytes' in entry ? entry.bytes.length : 0)
        try {
          const endFold = catchUp?.fold()
          let replayedCompletions: unknown[] | undefined
          try {
            const result = fold(() =>
              agent.fold.apply(state, entry, {
                incarnation,
                startByte,
                anchorAt: offset => anchorAt(entry, startByte, offset)
              })
            )
            state = result.state
            input.onState?.(state)
            folded = seq
            if (
              (saved === null || seq > saved) &&
              entry.kind === 'bytes' &&
              entry.dir === 'in' &&
              entry.connection !== 'stderr#0'
            )
              harnessAdvanced = true
            collect(result.out, entry)
            if (
              effects.replayedTurnCompleted !== undefined &&
              savedAtAttach !== null &&
              seq <= savedAtAttach
            ) {
              for (const output of result.out) {
                if (
                  (output.type === 'event' || output.type === 'final') &&
                  output.event.type === 'turn.completed'
                ) {
                  replayedCompletions ??= []
                  replayedCompletions.push(output.event['turnId'])
                }
              }
            }
          } finally {
            endFold?.()
          }
          if (replayedCompletions !== undefined) {
            await settleSteerResults()
            for (const turnId of replayedCompletions)
              effects.replayedTurnCompleted?.(turnId)
          }
        } catch (error) {
          // The fold can report a terminal problem after emitting valid
          // output from this entry. Save that output before reporting it.
          if (error instanceof PumpRefusal) await commit()
          throw error
        }
        if (seq === savedAtAttach && activeTurnId !== null)
          activeTurns.add(activeTurnId)
        if (catchingUp) {
          const bytes = 'bytes' in entry ? entry.bytes.length : 0
          if (saved === null || seq > saved) {
            batchRows += 1
            batchBytes += bytes
          } else {
            // A saved prefix of unsettled turns can have no replay boundary.
            // Rebuild it in bounded slices without saving its display again.
            replayRows += 1
            replayBytes += bytes
            if (
              replayRows >= batchLimit.rows ||
              replayBytes >= batchLimit.bytes
            ) {
              replayRows = 0
              replayBytes = 0
              await new Promise<void>(resolve => setImmediate(resolve))
            }
          }
        }
        readIndex += 1
      }
      if (readIndex === unread.length || readIndex >= 1024) {
        unread.splice(0, readIndex)
        readIndex = 0
      }
    }

    const accept = (item: WatchItem): void => {
      switch (item.type) {
        case 'entry':
          unread.push(item.entry)
          break
        case 'durable':
          durable = Math.max(durable, item.seq ?? -1)
          monoNow = Math.max(monoNow, item.monoNowMs)
          break
        case 'gap':
          throw gap(item.firstSeq)
      }
    }

    /**
     * An abort can close the watch. A row that arrives with the abort is
     * still taken: dropping it would leave a gap in what this pump saves.
     */
    const closedByAbort = (item: Next): boolean =>
      signal?.aborted === true && 'done' in item && item.done === true

    /** A last save that lost its Keeper. A failed fold keeps its own error. */
    const unreadable = (error: unknown): PumpRefusal => {
      if (!(error instanceof KeeperRefusal)) input.onWatchLost?.()
      return new PumpRefusal({
        failed: {
          code: 'watch-closed',
          message: `Keeper's record could not be read to its end: ${String(error)}`
        },
        options: ['restart-agent']
      })
    }
    let catchingUp = true
    const through = async (target: Seq, abortable = true): Promise<void> => {
      await foldThrough(target)
      while (folded < target && !ended) {
        const taking = take(undefined, false, abortable)
        const item = await (abortable
          ? taking
          : taking.catch(error => {
              throw unreadable(error)
            }))
        if ('aborted' in item || (abortable && closedByAbort(item))) {
          ended = true
          return
        }
        if ('wake' in item || 'command' in item) continue
        // Keeper can record more after the exit, such as how a write ended. A
        // last save must reach its target, whatever the rows before it say.
        if (item.done && agentExit !== undefined && abortable) return
        if (item.done) {
          input.onWatchLost?.()
          throw new PumpRefusal({
            failed: {
              code: 'watch-closed',
              message: 'Keeper watch closed during catch-up.'
            },
            options: ['restart-agent']
          })
        }
        accept(item.value)
        await foldThrough(target)
      }
    }

    const refresh = async (): Promise<void> => {
      const endIdentify = beginStartup('keeper-identify', start.sessionId)
      let current: Awaited<ReturnType<typeof keeper.identify>>
      try {
        current = await keeper.identify()
      } finally {
        endIdentify?.()
      }
      monoNow = Math.max(monoNow, current.monoNowMs)
      durable = Math.max(durable, current.durableSeq ?? -1)
      await through(durable)
    }
    /**
     * Folds what Keeper has recorded after `folded`, over the connection it
     * is given. The fold goes on from the state it has, so this reads only
     * the rows not folded yet. One sample: output after it belongs to the
     * stop that follows. `reopen` starts a new watch in place of one that
     * can give no more.
     */
    const saveRest = async (
      last: KeeperPort,
      reopen = last !== keeper
    ): Promise<void> => {
      try {
        if (last !== keeper) {
          const { maxEpochSeen, protocolVersion } = await last.identify()
          // Fences whatever the closed connection still had in flight.
          lease = await last.acquire(maxEpochSeen + 1, protocolVersion)
          keeper = last
        }
        const { durableSeq } = await keeper.identify()
        durable = Math.max(durable, durableSeq ?? -1)
        if (folded >= durable) return
        if (reopen) {
          void pending?.catch(() => undefined)
          void stream.return?.().catch(() => undefined)
          pending = undefined
          unread.length = 0
          readIndex = 0
          watch = keeper.watch(folded + 1)[Symbol.asyncIterator]()
          stream = watch
        }
      } catch (error) {
        throw unreadable(error)
      }
      await through(durable, false)
    }
    const activeTimers = () =>
      [...timers.values()].filter(timer => !notes.has(timer.id))
    const fireOverdue = async (): Promise<void> => {
      for (;;) {
        const due = activeTimers()
          .filter(timer => timer.due <= monoNow)
          .sort((a, b) => a.due - b.due)
        const timer = due[0]
        if (timer === undefined || ended || signal?.aborted) return
        const note = await keeper.note(lease, {
          opId: timer.id,
          bytes: timer.note
        })
        await through(note.seq)
        notes.add(timer.id)
        durable = Math.max(durable, note.seq)
      }
    }

    /**
     * A question's answer is written from the vendor's report, which knows
     * nothing of the call that made it: the call's answers, their text and
     * its `metadata` are added here. A fold that read answers from the
     * vendor keeps its own.
     */
    const withAnswerMetadata = async (
      display: Display<Body>
    ): Promise<Display<Body>> => {
      if (
        ledger === undefined ||
        display.type !== 'event' ||
        display.event.type !== 'question.answered' ||
        typeof display.event['questionId'] !== 'string'
      )
        return display
      const questionId = display.event['questionId']
      const answers = (
        await ledger.commandsForRequest(
          questionRequests.get(questionId) ?? (questionId as RequestId)
        )
      ).filter(entry => entry.command.type === 'reply')
      // A fold that read which answers were taken names them: the command
      // that sent those answers made this one. Otherwise the latest.
      const given = display.event['answers']
      const answer =
        (given === undefined
          ? undefined
          : answers.findLast(
              entry =>
                entry.command.type === 'reply' &&
                !('declined' in entry.command.reply) &&
                isDeepStrictEqual(entry.command.reply.answers, given)
            )) ?? answers.at(-1)
      const command = answer?.command.type === 'reply' ? answer.command : null
      const reply = command?.reply
      const metadata = command?.metadata
      return {
        ...display,
        event: {
          ...(reply !== undefined && !('declined' in reply)
            ? reply
            : {
                answers: {},
                text: '',
                ...(reply === undefined ? {} : { outcome: 'declined' })
              }),
          ...display.event,
          ...(metadata === undefined ? {} : { metadata })
        }
      }
    }
    const publishable = async (): Promise<Display<Body>[]> => {
      const publish: Display<Body>[] = []
      for (const event of display) {
        if (event.type === 'final') {
          if (
            finals.has(event.vendorItemId) ||
            store.finalizedItems.has(event.vendorItemId)
          )
            continue
          finals.add(event.vendorItemId)
        } else {
          if (shown.has(event.key) || store.shownKeys.has(event.key)) continue
          if (
            event.vendorItemId !== undefined &&
            (finals.has(event.vendorItemId) ||
              store.finalizedItems.has(event.vendorItemId))
          )
            continue
        }
        shown.add(event.key)
        publish.push(await withAnswerMetadata(event))
      }
      return publish
    }
    /** Whether the prefix needs the live commit path. */
    const storeSettlementPending = (): boolean =>
      ends.length > 0 ||
      displayCompleted ||
      steerResults.length > 0 ||
      dispositions.size > 0 ||
      forkResults.length > 0 ||
      commandsResults.length > 0 ||
      goalResults.length > 0 ||
      mcpResults.length > 0 ||
      workResults.length > 0 ||
      starts.some(start => start.commandId !== undefined) ||
      settingsResults.length > 0 ||
      hostToolsResults.length > 0 ||
      promptsNotStarted.size > 0 ||
      promptRejections.size > 0 ||
      resume !== savedResume ||
      resumeStatus !== savedResumeStatus ||
      resumeFailure !== savedResumeFailure
    const saveBatch = async (): Promise<void> => {
      const publish = await publishable()
      // Turn starts without a command are history only.
      const turnStarts = starts.splice(0)
      const endCommit = catchUp?.commit()
      try {
        const batch: PumpBatch<Body> = {
          savedSeq: folded,
          activeTurnId,
          display: publish,
          raw: raw.splice(0),
          ...(turnStarts.length === 0 ? {} : { starts: turnStarts })
        }
        await effects.saveBatch?.(batch)
        effects.notifySaved?.(batch)
      } finally {
        endCommit?.()
      }
      saved = folded
      savedResume = resume
      savedResumeStatus = resumeStatus
      savedResumeFailure = resumeFailure
      if (store.indexedKeys) {
        shown.clear()
        finals.clear()
        rawKeys.clear()
      }
      display.length = 0
      displayCompleted = false
      batchRows = 0
      batchBytes = 0
    }
    const commit = async (): Promise<void> => {
      await settleSteerResults()
      // A reply in this batch must be durable before its turn end is visible.
      await publishDispositions()
      if (folded < 0 || (saved !== null && folded <= saved)) {
        for (const fork of forkResults.splice(0))
          effects.forkResult?.(fork.commandId, fork.result)
        for (const list of commandsResults.splice(0))
          effects.commandsResult?.(list.commandId, list.result)
        for (const goal of goalResults.splice(0))
          effects.goalResult?.(goal.commandId, goal.result)
        for (const answer of mcpResults.splice(0)) effects.mcpResult?.(answer)
        for (const work of workResults.splice(0))
          effects.workResult?.(work.commandId, work.result)
        return
      }
      const receiptCheckpoint =
        effects.saveBatch !== undefined && receiptSeqs.size > 0
          ? await checkpointReceipts()
          : undefined
      const publish = await publishable()
      const completedTurns = publish.flatMap(event =>
        event.event.type === 'turn.completed'
          ? [String(event.event['turnId'])]
          : []
      )
      const settled = ends.splice(0)
      const settings = settingsResults.splice(0)
      const hostTools = hostToolsResults.splice(0)
      const endCommit = catchUp?.commit()
      try {
        await effects.commit(
          {
            savedSeq: folded,
            ...(settings.length === 0 ? {} : { settings }),
            ...(hostTools.length === 0 ? {} : { hostTools }),
            activeTurnId,
            display: publish,
            raw: raw.splice(0),
            ...(receiptCheckpoint === undefined ? {} : { receiptCheckpoint }),
            completedTurns,
            ...(starts.length === 0 ? {} : { starts: starts.splice(0) }),
            ends: settled,
            resume,
            ...(resumeStatus === undefined ? {} : { resumeStatus }),
            ...(resumeFailure === undefined ? {} : { resumeFailure }),
            ...(promptsNotStarted.size === 0
              ? {}
              : { promptsNotStarted: [...promptsNotStarted] }),
            ...(promptRejections.size === 0
              ? {}
              : { promptRejections: Object.fromEntries(promptRejections) })
          },
          harnessAdvanced
        )
      } finally {
        endCommit?.()
      }
      harnessAdvanced = false
      if (store.indexedKeys) {
        shown.clear()
        finals.clear()
        rawKeys.clear()
      }
      saved = folded
      savedResume = resume
      savedResumeStatus = resumeStatus
      savedResumeFailure = resumeFailure
      for (const report of settings) effects.settingsResult?.(report)
      for (const report of hostTools) effects.hostToolsResult?.(report)
      for (const end of settled) {
        acknowledgement = latestReplay
        latestReplay = end.replayFrom
      }
      promptsNotStarted.clear()
      promptRejections.clear()
      display.length = 0
      displayCompleted = false
      batchRows = 0
      batchBytes = 0
      for (const fork of forkResults.splice(0))
        effects.forkResult?.(fork.commandId, fork.result)
      for (const list of commandsResults.splice(0))
        effects.commandsResult?.(list.commandId, list.result)
      for (const goal of goalResults.splice(0))
        effects.goalResult?.(goal.commandId, goal.result)
      for (const answer of mcpResults.splice(0)) effects.mcpResult?.(answer)
      for (const work of workResults.splice(0))
        effects.workResult?.(work.commandId, work.result)
    }
    // This fence orders dispatch after everything already recorded by Keeper.
    // It cannot account for bytes still in the vendor's pipe.
    const admissionFence = async (id: string): Promise<void> => {
      if (ended || signal?.aborted) return
      const note = await keeper.note(lease, {
        opId: opId.note(incarnation, 'admission', `${id}:${folded}`),
        bytes: Buffer.from(JSON.stringify({ type: 'admission-fence', id }))
      })
      await through(note.seq)
      durable = Math.max(durable, note.seq)
    }
    const reportUnknown = (id: OpId): void => {
      if (unknown.has(id)) return
      unknown.add(id)
      effects.unknownWrite(id)
    }
    const rememberReceipt = (
      id: OpId,
      receipt: Awaited<ReturnType<KeeperPort['write']>>
    ): void => {
      submitted.set(id, receipt.seq)
      deliveries.set(id, {
        attempt: receipt.seq,
        state:
          receipt.state.type === 'queued' ? 'queued' : receipt.state.outcome
      })
    }
    const requestOf = (
      command: CommandEntry['command']
    ): RequestId | undefined =>
      command.type === 'answer' ||
      command.type === 'reply' ||
      command.type === 'tool-result'
        ? command.request
        : undefined
    const actionId = (
      entry: CommandEntry,
      index: number,
      action: EncodedAction
    ): OpId =>
      'note' in action
        ? opId.note(incarnation, 'command', JSON.stringify([entry.id, index]))
        : opId.command(incarnation, entry.id, index)
    for (const entry of savedCommands)
      for (const [index, action] of entry.writes.entries())
        checkpointable.add(actionId(entry, index, action))
    for (const { id, seq, delivery } of store.receiptCheckpoint ?? []) {
      if (seq >= store.replayFrom.seq || !checkpointable.has(id)) continue
      receiptSeqs.set(id, seq)
      if (delivery === undefined) notes.add(id)
      else deliveries.set(id, delivery)
    }

    const deliveryOf = (entry: CommandEntry): CommandDelivery => {
      const states = entry.writes.flatMap((action, i) => {
        const id = actionId(entry, i, action)
        if ('note' in action) return notes.has(id) ? [] : ['not-written']
        return (
          deliveries.get(id)?.state ??
          (entry.result?.delivery === 'queued' ? 'queued' : 'not-written')
        )
      })
      if (states.includes('partial')) return 'partial'
      if (states.includes('unknown')) return 'unknown'
      if (states.includes('queued')) return 'queued'
      if (states.includes('not-written'))
        return states.includes('written') ? 'partial' : 'not-written'
      return 'written'
    }
    const recordResult = async (
      entry: CommandEntry,
      delivery: CommandDelivery,
      refused?: Failure
    ): Promise<CommandResult> => {
      const request = requestOf(entry.command)
      const disposition =
        request === undefined
          ? undefined
          : (dispositions.get(dispositionKey(request, entry.id))?.status ??
            dispositions.get(dispositionKey(request))?.status ??
            entry.result?.disposition)
      const refusal = refused ?? entry.result?.refused
      const result: CommandResult = {
        delivery,
        ...(disposition === undefined ? {} : { disposition }),
        ...(refusal === undefined ? {} : { refused: refusal }),
        ...(entry.result?.promptRejected
          ? { promptRejected: entry.result.promptRejected }
          : {}),
        ...(entry.result?.resumeMissing
          ? { resumeMissing: entry.result.resumeMissing }
          : {})
      }
      const changed =
        entry.result?.delivery !== result.delivery ||
        entry.result?.disposition !== result.disposition ||
        entry.result?.refused?.code !== result.refused?.code
      if (changed) await ledger?.recordCommandResult(entry.id, result)
      if (
        changed ||
        (isPrompt(entry.command) &&
          (delivery === 'not-written' || refusal !== undefined))
      )
        effects.commandUpdated?.(entry.id, result)
      return result
    }
    const publishDispositions = async (failuresOnly = false): Promise<void> => {
      if (ledger === undefined) return
      for (const [key, reply] of dispositions) {
        const failure = reply.status === 'rejected' ? reply.failure : undefined
        if (failuresOnly && failure === undefined) continue
        const entries = (await ledger.commandsForRequest(reply.request)).filter(
          entry => reply.commandId === undefined || entry.id === reply.commandId
        )
        if (failure !== undefined) {
          const entry = entries.at(-1)
          if (entry !== undefined)
            await recordResult(
              entry,
              entry.result?.delivery ?? deliveryOf(entry),
              failure
            )
        } else {
          for (const entry of entries) {
            if (
              entry.result?.disposition === 'rejected' &&
              entry.result.refused !== undefined
            )
              continue
            await recordResult(
              entry,
              entry.result?.delivery ?? deliveryOf(entry)
            )
          }
        }
        dispositions.delete(key)
      }
    }
    const eligible = (entry: CommandEntry): Failure | undefined => {
      const turn = entry.owningTurnId
      const request = requestOf(entry.command)
      // A batch needs an idle session. A question or a blocking approval
      // holds it; a non-blocking approval does not.
      if (
        entry.command.type === 'prompt-batch' &&
        (activeTurnId !== null || [...requests.values()].some(blocksDelivery))
      )
        return activeTurnId !== null
          ? { code: 'turn-running', message: 'An idle session is required.' }
          : {
              code: 'question-open',
              message: 'An interactive request is pending.'
            }
      if (turn !== null && endedTurns.has(turn)) {
        return { code: 'turn-ended', message: 'The command’s turn has ended.' }
      }
      if (request !== undefined && !requests.has(request)) {
        return {
          code: 'request-closed',
          message: 'The request is no longer pending.'
        }
      }
      if (turn !== null && !activeTurns.has(turn) && request === undefined) {
        return {
          code: 'turn-unavailable',
          message: 'The command’s turn is not active.'
        }
      }
      if (
        turn === null &&
        (entry.command.type === 'interrupt' || entry.command.type === 'steer')
      ) {
        return {
          code: 'turn-unavailable',
          message: 'The command needs an active turn.'
        }
      }
      return undefined
    }
    const recordInterruptIntent = async (
      commandId: string,
      reason: string
    ): Promise<void> => {
      const id = opId.note(incarnation, 'interrupt-intent', commandId)
      if (notes.has(id)) return
      const recorded = await keeper.note(lease, {
        opId: id,
        bytes: Buffer.from(
          JSON.stringify({ type: 'interrupt-intent', commandId, reason })
        )
      })
      await through(recorded.seq)
    }
    /**
     * A stop cancelled a prompt that waited for the agent. The record says
     * so, and the fold reads it before the next command is encoded. Nothing
     * goes to the harness.
     */
    const recordWaitCancelled = async (stopId: string): Promise<void> => {
      const id = opId.note(incarnation, 'prompt-wait-cancelled', stopId)
      if (notes.has(id)) return
      const recorded = await keeper.note(lease, {
        opId: id,
        bytes: Buffer.from(
          JSON.stringify({ type: 'prompt-wait-cancelled', commandId: stopId })
        )
      })
      await through(recorded.seq)
    }
    const stoppedBeforeWrite = {
      delivery: 'not-written',
      refused: {
        code: 'cancelled',
        message: 'The message was stopped before it was sent.'
      }
    } as const
    /** Whether a Keeper call failed only because this pump was told to stop. */
    const closing = (error: unknown): boolean =>
      signal?.aborted === true && error === signal.reason
    const writeCommand = async (
      entry: CommandEntry,
      retry: boolean,
      stopRequested?: () => boolean
    ): Promise<CommandResult> => {
      if (
        retry &&
        entry.command.type === 'set-host-tools' &&
        recoverableToolChanges.has(entry.id) &&
        entry.result?.hostTools === undefined &&
        entry.result?.refused === undefined &&
        (entry.result?.delivery === 'written' ||
          entry.result?.delivery === 'unknown') &&
        !resentToolChanges.has(entry.id)
      ) {
        resentToolChanges.add(entry.id)
        for (const [index, action] of entry.writes.entries()) {
          if ('note' in action) continue
          if (ended || signal?.aborted) throw new Error('Session is closed.')
          const id = opId.command(
            incarnation,
            `${entry.id}/host-tools-retry/${lease.epoch}`,
            index
          )
          try {
            const receipt = await keeper.write(lease, {
              opId: id,
              connection: action.connection,
              bytes: action.bytes
            })
            rememberReceipt(id, receipt)
            if (
              receipt.state.type === 'done' &&
              receipt.state.outcome !== 'written'
            )
              return recordResult(entry, receipt.state.outcome)
          } catch {
            return recordResult(entry, 'unknown')
          }
        }
        return entry.result
      }
      if (retry && entry.command.type === 'prompt-batch') {
        const receipt = deliveries.get(opId.command(incarnation, entry.id, 0))
        // Catch-up has read Keeper's write records. The ledger submission
        // flag is saved before the Keeper call and cannot replace its receipt.
        return recordResult(
          entry,
          receipt?.state ?? entry.result?.delivery ?? 'not-written'
        )
      }
      if (
        entry.result?.delivery === 'written' ||
        entry.result?.delivery === 'unknown' ||
        entry.result?.delivery === 'partial'
      ) {
        return entry.result
      }
      const needsWrite = (id: OpId): boolean => {
        if (
          entry.result?.refused !== undefined ||
          (retry && entry.command.type === 'fork')
        )
          return false
        const evidence = deliveries.get(id)
        if (evidence !== undefined && evidence.state !== 'not-written')
          return false
        if (!retry && (evidence !== undefined || submitted.has(id)))
          return false
        const attempt = submitted.get(id)
        return (
          attempt === undefined ||
          (evidence !== undefined && evidence.attempt >= attempt)
        )
      }
      if (
        entry.writes.some(
          (action, i) =>
            !notes.has(actionId(entry, i, action)) &&
            needsWrite(actionId(entry, i, action))
        )
      ) {
        const initial = eligible(entry)
        if (initial !== undefined) {
          if (
            entry.command.type === 'interrupt' &&
            initial.code === 'turn-ended'
          ) {
            await recordInterruptIntent(
              entry.id,
              entry.command.reason ?? 'stop'
            )
          }
          return recordResult(entry, deliveryOf(entry), initial)
        }
        if (
          entry.command.type === 'prompt-batch' ||
          entry.owningTurnId !== null ||
          requestOf(entry.command) !== undefined
        ) {
          await admissionFence(entry.id)
          if (ended || signal?.aborted) throw new Error('Session is closed.')
          const after =
            input.queueHeld?.() === true &&
            entry.command.type === 'prompt-batch'
              ? {
                  code: 'cancelled',
                  message: 'The message was stopped before it was sent.'
                }
              : eligible(entry)
          if (after !== undefined) {
            if (
              entry.command.type === 'interrupt' &&
              after.code === 'turn-ended'
            ) {
              await recordInterruptIntent(
                entry.id,
                entry.command.reason ?? 'stop'
              )
            }
            return recordResult(entry, deliveryOf(entry), after)
          }
        }
      }
      if (
        entry.command.type === 'interrupt' &&
        entry.writes.some((action, i) => needsWrite(actionId(entry, i, action)))
      ) {
        await recordInterruptIntent(entry.id, entry.command.reason ?? 'stop')
      }
      let started = false
      for (const [i, write] of entry.writes.entries()) {
        if (ended || signal?.aborted) throw new Error('Session is closed.')
        const id = actionId(entry, i, write)
        if (deliveries.get(id)?.state === 'partial') {
          reportUnknown(id)
          break
        }
        if (notes.has(id) || !needsWrite(id)) continue
        if (!started && stopRequested?.()) return stoppedBeforeWrite
        if ('note' in write) {
          const recorded = await keeper.note(lease, {
            opId: id,
            bytes: Buffer.from(
              JSON.stringify({
                type: 'command-note',
                commandId: entry.id,
                note: write.note
              })
            )
          })
          await through(recorded.seq)
          notes.add(id)
          continue
        }
        let receipt: Awaited<ReturnType<KeeperPort['write']>>
        try {
          await ledger?.markCommandSubmitted(entry.id)
          if (!started && stopRequested?.()) {
            // No bytes reached Keeper. Restore the retryable disposition
            // without saving this attempt's cancellation as a command refusal.
            const result = { delivery: 'not-written' } as const
            await ledger?.recordCommandResult(entry.id, result)
            effects.commandUpdated?.(entry.id, result)
            return stoppedBeforeWrite
          }
          started = true
          if (isPrompt(entry.command)) effects.promptSubmitted?.(entry.id)
          if (entry.command.type === 'steer')
            effects.steerSubmitted?.(entry.id, entry.owningTurnId)
          const writeBytes = () =>
            keeper.write(lease, {
              opId: id,
              connection: write.connection,
              bytes: write.bytes
            })
          receipt = await (input.writeCommandBytes?.(entry.id, writeBytes) ??
            writeBytes())
        } catch (error) {
          if (error instanceof KeeperRefusal) {
            // The fold has read this command's earlier notes and will see
            // no outcome for a write Keeper never took. It is told here, so
            // a provider does not go on waiting for the write's effect.
            try {
              const recorded = await keeper.note(lease, {
                opId: opId.note(
                  incarnation,
                  'command',
                  JSON.stringify([entry.id, i, 'write-refused'])
                ),
                bytes: Buffer.from(
                  JSON.stringify({
                    type: 'command-write-refused',
                    commandId: entry.id,
                    action: i,
                    code: error.refusal.code
                  })
                )
              })
              await through(recorded.seq)
            } catch {
              // Keeper takes no note either; the command's result still
              // says what happened.
            }
            return recordResult(entry, deliveryOf(entry), {
              code:
                error.refusal.code === 'no-such-connection'
                  ? 'connection-closed'
                  : error.refusal.code,
              message: 'Keeper refused the command write.'
            })
          }
          // This host let go before Keeper answered. Keeper's record still
          // says what happened, so the next host reads it from there. Only
          // the caller waiting here is told the outcome is unknown.
          if (closing(error)) return interruptedWrite
          reportUnknown(id)
          if (entry.command.type === 'set-host-tools')
            recoverableToolChanges.add(entry.id)
          return recordResult(entry, 'unknown')
        }
        rememberReceipt(id, receipt)
        if (
          receipt.state.type === 'done' &&
          receipt.state.outcome === 'partial'
        ) {
          reportUnknown(id)
          break
        }
        if (
          receipt.state.type === 'done' &&
          receipt.state.outcome === 'not-written'
        )
          break
      }
      return recordResult(entry, deliveryOf(entry))
    }
    onEof = async () => {
      for (const [id, evidence] of deliveries) {
        if (evidence.state !== 'queued') continue
        deliveries.set(id, { ...evidence, state: 'unknown' })
        reportUnknown(id)
      }
      if (ledger === undefined) return
      for (const entry of await ledger.commands()) {
        if (
          entry.result?.delivery === 'queued' ||
          deliveryOf(entry) === 'unknown'
        ) {
          // Keeper may have said how the write ended after it was queued.
          const delivery = deliveryOf(entry)
          await recordResult(
            entry,
            delivery === 'queued' ? 'unknown' : delivery
          )
        }
      }
    }

    /**
     * Records what Keeper did with a write whose reply never came, or whose
     * end the last save read. One it has no record of stays open: no result
     * can be claimed.
     */
    const settleInterrupted = async (checkpointOnly = false): Promise<void> => {
      for (const entry of (await ledger?.commands()) ?? []) {
        if (
          entry.unsubmitted !== true &&
          (!checkpointOnly ||
            // Keep the original host-tool receipt in the checkpoint until
            // command recovery reads it. A saved result would make a fresh
            // attach eligible to resend while the provider report is pending.
            (entry.command.type !== 'set-host-tools' &&
              entry.writes.some((action, i) =>
                receiptSeqs.has(actionId(entry, i, action))
              ))) &&
          (entry.result === undefined || entry.result.delivery === 'queued') &&
          entry.writes.every((action, i) => {
            const id = actionId(entry, i, action)
            return 'note' in action ? notes.has(id) : deliveries.has(id)
          })
        )
          await recordResult(entry, deliveryOf(entry))
      }
    }

    // A new replay boundary can skip the first action of a command that is
    // still waiting for another receipt. Keep only evidence for open commands.
    const checkpointReceipts = async (): Promise<ReceiptCheckpoint[]> => {
      await settleInterrupted(true)
      const checkpoint: ReceiptCheckpoint[] = []
      for (const entry of (await ledger?.commands()) ?? []) {
        for (const [index, action] of entry.writes.entries()) {
          const id = actionId(entry, index, action)
          const seq = receiptSeqs.get(id)
          if (seq === undefined) continue
          const delivery = deliveries.get(id)
          checkpoint.push({
            id,
            seq,
            ...(delivery === undefined ? {} : { delivery })
          })
        }
      }
      receiptSeqs.clear()
      for (const { id, seq } of checkpoint) receiptSeqs.set(id, seq)
      return checkpoint
    }

    const heldByQueue = (command: CommandEntry['command']): boolean =>
      input.queueHeld?.() === true && isHeldQueueCommand(command, requests)

    const runCommands = async (): Promise<void> => {
      if (commands === undefined || ledger === undefined) return
      // Drain saved commands in store order before admitting requests.
      for (const entry of await ledger.commands()) {
        if (ended || signal?.aborted) return
        // An explicit retry carries its Stop check in the inbox. Let that
        // dispatch own the saved command so replay cannot bypass the check.
        if (commands.hasCancellableSend(entry.id)) continue
        if (entry.command.type === 'prompt-batch') {
          await writeCommand(entry, true)
          continue
        }
        const held = () =>
          heldByQueue(entry.command) ||
          (entry.command.type === 'prompt' &&
            (recoveringPrompts.has(entry.id) ||
              input.queueOwnsPrompt?.(entry.id) === true))
        if (
          held() ||
          (isPrompt(entry.command) &&
            entry.owningTurnId === null &&
            activeTurnId !== null)
        ) {
          const delivery = deliveryOf(entry)
          if (
            delivery !== 'not-written' ||
            (recoveringPrompts.has(entry.id) &&
              entry.unsubmitted === true &&
              entry.result === undefined &&
              entry.writes.every((action, index) => {
                const id = actionId(entry, index, action)
                return !notes.has(id) && !submitted.has(id)
              }))
          )
            await recordResult(entry, delivery)
          continue
        }
        await writeCommand(entry, true, held)
      }
      for (;;) {
        if (ended || signal?.aborted) return
        for (const stopId of commands.takeCancelledWaits())
          await recordWaitCancelled(stopId)
        const retryingAgentWait = commands.hasAgentWait
        const deferred = retryingAgentWait
          ? undefined
          : input.deferredCommands?.next(
              activeTurnId === null &&
                ![...requests.values()].some(
                  request => request.kind === 'question'
                ),
              folded,
              item => !heldByQueue(item.command)
            )
        const dispatchedAt = folded
        const pendingCommand: PendingCommand | undefined =
          deferred === undefined
            ? commands.take(folded)
            : {
                ...deferred,
                stopRequested: () => heldByQueue(deferred.command),
                resolve(result: CommandResult) {
                  // This attempt never reached Keeper. Leave the durable
                  // handover pending so queue release can dispatch it.
                  // An interrupted write stays pending the same way: the
                  // next host settles it from Keeper's record.
                  if (
                    result === stoppedBeforeWrite ||
                    result === interruptedWrite
                  )
                    return
                  input.deferredCommands?.finish(
                    deferred.id,
                    result,
                    dispatchedAt
                  )
                },
                reject(error: Error) {
                  if (!signal?.aborted)
                    input.deferredCommands?.finish(
                      deferred.id,
                      {
                        delivery: 'unknown',
                        refused: {
                          code: 'command-failed',
                          message: error.message
                        }
                      },
                      dispatchedAt
                    )
                }
              }
        if (pendingCommand === undefined) return
        try {
          if (
            pendingCommand.command.type === 'tool-result' &&
            pendingCommand.id !== pendingCommand.command.request
          )
            throw new Error('Tool result command id must equal request id.')
          const { command } = pendingCommand
          const prior = await ledger.getCommand(pendingCommand.id)
          // Nothing may wait between the checks below and encoding.
          const prepared =
            prior === null &&
            (command.type === 'prompt-batch' || hasImages(command))
              ? await prepareImages(command, input.images)
              : command
          if (retryingAgentWait && !commands.hasAgentWait) continue
          if (ended || signal?.aborted) throw new Error('Session is closed.')
          if (
            pendingCommand.stopRequested?.() &&
            (prior === null ||
              prior.unsubmitted === true ||
              prior.result?.delivery === 'not-written')
          ) {
            commands.releaseAgentWait(pendingCommand)
            pendingCommand.resolve(stoppedBeforeWrite)
            continue
          }
          const promptBlocked = input.promptBlocked?.() ?? null
          if (
            prior === null &&
            isPrompt(pendingCommand.command) &&
            promptBlocked !== null &&
            // A continue is sent under a Stop hold and releases it once
            // its turn has started.
            !(
              pendingCommand.command.type === 'continue' &&
              promptBlocked === 'held'
            )
          ) {
            pendingCommand.resolve({
              delivery: 'not-written',
              refused: {
                code: promptBlocked === 'held' ? 'cancelled' : 'host-releasing',
                message:
                  promptBlocked === 'held'
                    ? 'The message was stopped before it was sent.'
                    : 'The host is not ready to send.'
              }
            })
            continue
          }
          const request = requestOf(pendingCommand.command)
          const owningTurnId =
            pendingCommand.owningTurnId !== undefined
              ? pendingCommand.owningTurnId
              : prior !== null
                ? prior.owningTurnId
                : request === undefined
                  ? isPrompt(pendingCommand.command)
                    ? null
                    : activeTurnId
                  : requestTurn(requests.get(request))
          if (
            prior === null &&
            pendingCommand.command.type === 'steer' &&
            activeTurnId === null
          ) {
            pendingCommand.resolve({
              delivery: 'not-written',
              refused: {
                code: 'turn-idle',
                message: 'There is no open turn to steer.'
              }
            })
            continue
          }
          if (
            prior === null &&
            isPrompt(pendingCommand.command) &&
            resumeStatus === 'missing'
          ) {
            commands.releaseAgentWait(pendingCommand)
            pendingCommand.resolve({
              delivery: 'not-written',
              resumeMissing: true,
              refused: {
                code: 'resume-target-missing',
                message:
                  resumeFailure?.message ??
                  'The vendor could not find the saved conversation.',
                ...resumeFailure,
                kind: 'conversation-missing'
              }
            })
            continue
          }
          const handoff =
            prior === null && carriesMessage(command)
              ? input.handoff?.()
              : undefined
          if ('refused' in prepared) {
            commands.releaseAgentWait(pendingCommand)
            pendingCommand.resolve({
              delivery: 'not-written',
              refused: prepared.refused
            })
            continue
          }
          const encoded =
            prior?.writes ??
            agent.driver.encode(
              state,
              providerCommandOf(
                prepared,
                handoff,
                agent.driver.handoffAsItem === true
              ),
              pendingCommand.id
            )
          if ('wait' in encoded) {
            commands.waitForAgent(pendingCommand, folded)
            return
          }
          commands.releaseAgentWait(pendingCommand)
          if ('refused' in encoded) {
            if (
              command.type === 'interrupt' &&
              encoded.refused.code === 'turn-ended'
            ) {
              await recordInterruptIntent(
                pendingCommand.id,
                command.reason ?? 'stop'
              )
            }
            pendingCommand.resolve({
              delivery: 'not-written',
              refused: encoded.refused
            })
            continue
          }
          if (
            command.type === 'prompt-batch' &&
            (encoded.length !== 1 || encoded.some(action => 'note' in action))
          ) {
            pendingCommand.resolve({
              delivery: 'not-written',
              refused: {
                code: 'invalid-prompt-batch',
                message: 'A queued prompt batch requires one provider write.'
              }
            })
            continue
          }
          if (
            command.type === 'list-commands' ||
            command.type === 'read-resource' ||
            command.type === 'call-tool'
          ) {
            // A read: its bytes go to the agent and nothing is saved.
            let delivery: CommandDelivery = 'written'
            for (const [index, write] of encoded.entries()) {
              if ('note' in write) continue
              const receipt = await keeper.write(lease, {
                opId: opId.command(incarnation, pendingCommand.id, index),
                connection: write.connection,
                bytes: write.bytes
              })
              if (
                receipt.state.type === 'done' &&
                receipt.state.outcome !== 'written'
              ) {
                delivery = receipt.state.outcome
                break
              }
            }
            pendingCommand.resolve(
              delivery === 'written'
                ? { delivery }
                : {
                    delivery,
                    refused: {
                      code: 'not-written',
                      message: 'The request did not reach the agent.'
                    }
                  }
            )
            continue
          }
          const answeredRequest =
            request === undefined ? undefined : requests.get(request)
          const entry = await ledger.saveCommand({
            id: pendingCommand.id,
            ...(pendingCommand.messageId === undefined
              ? {}
              : { messageId: pendingCommand.messageId }),
            command: pendingCommand.command,
            owningTurnId,
            ...(pendingCommand.queued === undefined ? {} : { queued: true }),
            ...(handoff === undefined ? {} : { carriesHandoff: true }),
            ...(answeredRequest?.kind === 'question' &&
            answeredRequest.confirmsAnswers === true
              ? { confirmsAnswers: true as const }
              : {}),
            writes: encoded,
            unsubmitted: true
          })
          if (prior === null && entry.command.type === 'prompt')
            effects.userMessage?.(entry.id)
          if (ended || signal?.aborted) throw new Error('Session is closed.')
          const result = await writeCommand(
            entry,
            pendingCommand.stopRequested !== undefined &&
              prior?.result?.delivery === 'not-written',
            pendingCommand.stopRequested
          )
          if (result === interruptedWrite)
            interrupted.push({ id: entry.id, resolve: pendingCommand.resolve })
          else pendingCommand.resolve(result)
        } catch (error) {
          commands.releaseAgentWait(pendingCommand)
          pendingCommand.reject(
            closing(error)
              ? new Error('Session is closed.')
              : error instanceof Error
                ? error
                : new Error('Command failed.')
          )
          if (error instanceof PumpRefusal) throw error
        }
      }
    }
    const acknowledgeSettled = async (): Promise<void> => {
      if (acknowledgement === undefined || signal?.aborted) return
      // A replay position names the first entry still needed, even when
      // replay starts partway through it. Keeper's acknowledgement is inclusive.
      const through = Math.min(acknowledgement.seq - 1, durable, saved ?? -1)
      if (through < 0 || (through <= ackThrough && through + 1 <= opFloor))
        return
      const unresolved =
        requests.size > 0 ||
        activeTimers().length > 0 ||
        input.hasPendingHostOperations?.() === true ||
        (await ledger?.commands())?.some(
          // A standalone prompt with a proven unwritten result can be
          // retried under its existing ID without preserving a receipt.
          entry =>
            entry.result?.refused === undefined &&
            !(
              entry.command.type === 'prompt' &&
              entry.unsubmitted === true &&
              entry.result?.delivery === 'not-written'
            )
        ) === true ||
        [...sends].some(
          ([id, send]) =>
            !unavailableSends.has(id) &&
            (send.request === undefined || !closed.has(send.request)) &&
            (deliveries.get(id)?.state === undefined ||
              deliveries.get(id)?.state === 'queued' ||
              deliveries.get(id)?.state === 'not-written')
        )
      // Keep the already-established receipt floor while any owner still
      // needs receipts. This also covers attempts whose origin is before
      // the latest replay boundary and is therefore invisible after attach.
      let floor = unresolved ? opFloor : Math.max(opFloor, through + 1)
      if (through <= ackThrough && floor <= opFloor) return
      let cut = through
      try {
        await keeper.ack(lease, { through: cut, opIdFloor: floor })
      } catch (error) {
        if (
          !(error instanceof KeeperRefusal) ||
          error.refusal.code !== 'invalid-op-id-floor'
        )
          throw error
        const { minimum, maximum } = error.refusal
        opFloor = minimum
        floor = Math.max(minimum, Math.min(floor, maximum))
        // A Keeper-side write may still be pending even if its owner has
        // already recorded a result. Never move the cut across that write.
        if (maximum < through + 1) cut = maximum - 1
        if (cut < 0 || (cut <= ackThrough && floor <= opFloor)) return
        await keeper.ack(lease, { through: cut, opIdFloor: floor })
      }
      ackThrough = Math.max(ackThrough, cut)
      opFloor = floor
    }

    let actedThrough = folded
    const act = async (): Promise<void> => {
      actedThrough = folded
      if (agentExit !== undefined) {
        await commit()
        await publishDispositions()
        return
      }
      await fireOverdue()
      if (ended || signal?.aborted) return
      await commit()
      if (ended || signal?.aborted) return
      let wrote = false
      for (const [id, send] of sends) {
        if (ended || signal?.aborted) return
        if (unavailableSends.has(id)) continue
        if (send.request !== undefined && closed.has(send.request)) continue
        const previous = deliveries.get(id)
        if (previous?.state === 'partial') {
          reportUnknown(id)
          continue
        }
        if (previous?.state === 'written' || previous?.state === 'queued')
          continue
        const submittedAttempt = submitted.get(id)
        if (
          submittedAttempt !== undefined &&
          (previous === undefined || previous.attempt < submittedAttempt)
        )
          continue
        if (send.request !== undefined) await admissionFence(send.request)
        if (ended || signal?.aborted) return
        if (send.request !== undefined && closed.has(send.request)) continue
        const evidence = deliveries.get(id)
        if (evidence?.state === 'partial') {
          reportUnknown(id)
          continue
        }
        if (evidence?.state === 'written' || evidence?.state === 'queued')
          continue
        const attempt = submitted.get(id)
        if (
          attempt !== undefined &&
          (evidence === undefined || evidence.attempt < attempt)
        )
          continue
        wrote = true
        try {
          const receipt = await keeper.write(lease, {
            opId: id,
            connection: send.connection,
            bytes: send.bytes
          })
          rememberReceipt(id, receipt)
          if (
            receipt.state.type === 'done' &&
            receipt.state.outcome === 'partial'
          )
            reportUnknown(id)
        } catch (error) {
          if (
            error instanceof KeeperRefusal &&
            error.refusal.code === 'child-exited'
          ) {
            await refresh()
            await commit()
            await publishDispositions()
            return
          }
          if (
            !(error instanceof KeeperRefusal) ||
            (error.refusal.code !== 'connection-closed' &&
              error.refusal.code !== 'no-such-connection')
          )
            throw error
          unavailableSends.add(id)
        }
      }
      if (wrote) {
        // Vendor output may close a request while the send is being accepted.
        await refresh()
        await fireOverdue()
        if (ended || signal?.aborted) return
        await commit()
      }
      if (ended || signal?.aborted) return
      if ([...requests.keys()].some(id => !exposed.has(id))) await refresh()
      if (ended || signal?.aborted) return
      // Report a harness refusal before publishing any closure in the same record.
      await publishDispositions(true)
      for (const [id, how] of closed) {
        if (exposed.delete(id)) effects.closeRequest(id, how)
      }
      // Reconcile saved commands before admitting effects, including a saved interrupt.
      await runCommands()
      if (ended || signal?.aborted) return
      for (const [id, request] of requests) {
        if (ended || signal?.aborted) return
        if (exposed.has(id)) continue
        if (request.kind === 'tool-call' && input.canDispatchTool?.() === false)
          continue
        if (request.kind === 'tool-call' && ledger === undefined) {
          throw new PumpRefusal({
            failed: {
              code: 'ledger-required',
              message: 'Tool execution requires a session ledger.'
            },
            options: ['restart-agent']
          })
        }
        const existing =
          request.kind === 'tool-call' ? await ledger?.readTool(id) : undefined
        const turn = requestTurn(request)
        if (
          request.kind === 'tool-call' &&
          turn !== null &&
          ledger !== undefined
        ) {
          const interrupts = await ledger.interruptsForTurn(turn)
          if (
            interrupts.some(
              ({ result }) =>
                result === undefined ||
                (result.refused === undefined &&
                  (result.delivery === 'queued' ||
                    result.delivery === 'not-written'))
            )
          )
            continue
        }
        await admissionFence(id)
        if (ended || signal?.aborted || !requests.has(id)) continue
        if (request.kind === 'tool-call' && input.canDispatchTool?.() === false)
          continue
        if (request.kind === 'tool-call' && ledger !== undefined) {
          if (existing) {
            const unanswered =
              existing.state === 'admitted' || existing.state === 'dispatched'
            if (unanswered) await ledger.markToolUnknown(id)
            if (ended || signal?.aborted) return
            effects.recoverTool?.(
              id,
              unanswered ? { ...existing, state: 'unknown' } : existing
            )
            exposed.add(id)
            continue
          }
          if (
            !(await ledger.admitTool({
              request: id,
              what: request,
              state: 'admitted'
            }))
          )
            continue
          if (ended || signal?.aborted) return
          await ledger.dispatchTool(id)
          if (ended || signal?.aborted) return
        }
        exposed.add(id)
        const at = approvalTimes.get(id)
        if (request.kind === 'approval' && at !== undefined) {
          effects.openRequest(id, request, { approvalId: id, at })
        } else {
          effects.openRequest(id, request)
        }
      }
      await runCommands()
      await publishDispositions()
      await acknowledgeSettled()
    }

    try {
      // One target sampled after taking the lease. A busy writer cannot keep moving it.
      if (!signal?.aborted) {
        await through(durable)
        // The tail sample can include a new turn after the sampled completion.
        if (
          !ended &&
          !signal?.aborted &&
          effects.saveBatch !== undefined &&
          (displayCompleted || receiptSeqs.size > 0)
        )
          await commit()
      }
      catchingUp = false
      if (!ended && !signal?.aborted) {
        // Apply one bounded ordered tail sample before offering requests.
        if (agentExit === undefined) await refresh()
        await act()
        if (!ended && agentExit === undefined && !signal?.aborted) {
          recordCatchUp(true)
          input.onReady?.(folded < 0 ? null : folded, head.child)
        }
      }
      recordCatchUp()
      while (!ended && !signal?.aborted) {
        // Acting can fold receipts and notes without receiving another watch wake.
        if (agentExit === undefined && folded > actedThrough) {
          await act()
          continue
        }
        const delay =
          agentExit !== undefined
            ? undefined
            : activeTimers().reduce<number | undefined>(
                (first, timer) =>
                  first === undefined ? timer.due : Math.min(first, timer.due),
                undefined
              )
        const item = await take(
          delay === undefined ? undefined : Math.max(0, delay - monoNow),
          agentExit === undefined
        )
        if ('aborted' in item || closedByAbort(item)) break
        if ('wake' in item || 'command' in item) {
          await refresh()
          await act()
          continue
        }
        if (item.done && agentExit !== undefined) {
          // Keeper can record how a write ended after this watch closed, and
          // nothing can read its record once it is stopped.
          recordUnread = true
          try {
            await saveRest(keeper, true)
            await act()
          } catch (error) {
            // Whoever asked for the abort saves the rest, or leaves it.
            if (signal?.aborted) break
            input.onRecordUnread?.()
            throw error
          }
          recordUnread = false
          if (signal?.aborted) break
          await onEof()
          const failure = await input.onExited?.(agentExit, lease, {
            stderr: Buffer.concat(stderr).toString(),
            stopped: stoppedTurn !== null && stoppedTurn === activeTurnId
          })
          commands?.close(
            failure === undefined
              ? new Error('The agent exited before taking the command.', {
                  cause: agentExit
                })
              : operationFailure(failure, { sessionId: start.sessionId })
          )
          break
        }
        if (item.done) {
          input.onWatchLost?.()
          throw new PumpRefusal({
            failed: {
              code: 'watch-closed',
              message: 'Keeper watch closed unexpectedly.'
            },
            options: ['restart-agent']
          })
        }
        accept(item.value)
        if (item.value.type === 'durable') {
          await through(item.value.seq ?? -1)
          await act()
        }
      }
    } catch (error) {
      recordCatchUp()
      if (!closing(error)) throw error
    }
    if (signal?.aborted && input.saveOnAbort) {
      ended = false
      await foldThrough(durable)
      await commit()
      await publishDispositions()
      // A failed connection saves nothing more. Whoever opened it hears why.
      const last = await input.lastKeeper?.()?.catch(() => null)
      if (last != null) {
        try {
          await saveRest(last)
        } finally {
          // Keep what is folded even if Keeper fails during the drain.
          await commit()
          await publishDispositions()
        }
        await settleInterrupted()
        input.onRecordSaved?.()
      }
    }
    return { ok: true }
  } catch (error) {
    recordCatchUp()
    if (error instanceof PumpRefusal) {
      // After an abort, or an exit whose record was not read to its end,
      // Keeper lives on and can still say how a write ended.
      if (
        error.result.failed.code === 'watch-closed' &&
        !signal?.aborted &&
        !recordUnread
      )
        await onEof?.()
      commands?.close(
        operationFailure(error.result.failed, {
          sessionId: start.sessionId,
          cause: error.result.failed
        })
      )
      return error.result
    }
    if (error instanceof Error) commands?.close(error)
    throw error
  } finally {
    for (const { id, resolve } of interrupted) {
      const saved = await ledger?.getCommand(id).catch(() => null)
      resolve(saved?.result ?? interruptedWrite)
    }
    commands?.close()
    try {
      // After an abort, whoever asked for it closes the connection, and that
      // gives up the lease. A reply here could be one that never comes.
      if (!signal?.aborted) await keeper.release(lease)
    } catch {
      // Cleanup failure must not replace the pump result or original error.
    } finally {
      void watch?.return?.().catch(() => undefined)
    }
  }
}
