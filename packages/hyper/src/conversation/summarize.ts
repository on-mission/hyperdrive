import { z } from 'zod'
import { createId } from '../events/id.js'
import type { JsonValue } from '../events/json.js'
import { unreadModelName } from '../events/model-name.js'
import { sharedEntries } from '../events/projection.js'
import { summarySide } from '../events/public-entry.js'
import type {
  CommandRequestData,
  LogEntry,
  SummarizeResult
} from '../events/schema.js'
import type { TurnId } from '../events/turn-id.js'
import type { SessionId } from '../events/values.js'
import {
  captureThrownError,
  failureDataSchema,
  failureFields,
  failureText,
  HyperFailure,
  operationFailure,
  unsupportedByProvider
} from '../failure.js'
import type { createKeeperHost } from '../host/host.js'
import type {
  ConversationExpectation,
  ConversationTarget,
  CreateSessionInput,
  HistoryEntry
} from '../host/session-store.js'
import { timeSlice } from '../host/time-slice.js'
import type { Diagnostic } from '../manager/public.js'
import { formatHandoffInSteps } from './format-handoff.js'
import {
  earlierConversationEnd,
  Handoff,
  isConversationEvent
} from './handoff.js'
import {
  changesSettings,
  configuredSessionSettings,
  conversationChange,
  historyNow,
  projectHistory,
  projectHistoryInPages,
  recheckHistory
} from './history.js'
import { withImageReferences } from './image-text.js'
import { handoffParts, prepareTurns } from './prepared-turns.js'
import {
  operationFingerprint,
  prefixReplacement,
  unfinishedWork
} from './replacement.js'
import { openScratch, reportScratch } from './scratch.js'
import {
  type CompactionSlice,
  conversationRow,
  inTurnRange,
  resolvePivotIndexInSteps,
  type SummaryRow,
  turnDataInSteps
} from './slice.js'
import { writeSummaryTranscript } from './transcript.js'
import {
  extendTurnIndex,
  readTurnWindow,
  type TurnReadWindow,
  turnOfMessage
} from './turn-index-cache.js'
import type { ConversationPart, PreparedTurns } from './turns.js'
import { finishWorkInSlices, sliceWork } from './work.js'

export type { CompactionSlice, CompactionTurnItem } from './slice.js'

/** What a summarize records of its input; the call's input is typed from it. */
type SummarizeData = CommandRequestData['summarize']

/**
 * Who writes the summary: a provider and model to ask, or a function. A
 * function is logged only as `{ hook: true }`.
 */
export type SummarizerHook =
  | Exclude<NonNullable<SummarizeData['summarizer']>, { hook: true }>
  | ((slice: CompactionSlice) => Promise<string>)

type SummaryPoint = SummarizeData['target']

/**
 * What `summarize()` takes.
 *
 * @useDeclaredType
 */
export type SummarizeInput = Omit<
  SummarizeData,
  'direction' | 'target' | 'summarizer' | 'prompt'
> & {
  sessionId: string
  /**
   * Optional, as on `send`. A repeat with the same id and the same input
   * returns the first result. Without one, the call is not journaled
   * and cannot be retried.
   */
  commandId?: string
  summarizer?: SummarizerHook
  /** Asked in place of Hyper's own request for a summary. */
  prompt?: string
} & (
    | {
        /** Summarize the turns before this one. */
        above: SummaryPoint
        below?: undefined
      }
    | {
        /** Summarize this turn and the turns after it. */
        below: SummaryPoint
        above?: undefined
      }
  )

/** A summarize as the log records it and its digest is taken over. */
export type SummarizeRequest = Omit<SummarizeData, 'target' | 'summarizer'> & {
  sessionId: string
  commandId?: string
  at: SummaryPoint
  summarizer?: SummarizerHook
}

/** The one point a caller named, refusing none and two. */
export const summaryPointOf = (input: {
  sessionId: string
  above?: SummaryPoint | undefined
  below?: SummaryPoint | undefined
}): { above: SummaryPoint } | { below: SummaryPoint } => {
  if (input.above !== undefined && input.below === undefined)
    return { above: input.above }
  if (input.below !== undefined && input.above === undefined)
    return { below: input.below }
  throw new HyperFailure('invalid-request', 'Choose above or below.', {
    sessionId: input.sessionId
  })
}

export const summarizeRequestOf = (input: SummarizeInput): SummarizeRequest => {
  const point = summaryPointOf(input)
  const { above: _above, below: _below, prompt, ...given } = input
  const rest = {
    ...given,
    ...(prompt === undefined ? {} : { prompt: { template: prompt } })
  }
  return 'above' in point
    ? { ...rest, direction: 'up', at: point.above }
    : { ...rest, direction: 'down', at: point.below }
}

/** The turns as text for a summarizer that has not seen them. */
export function* formatSliceInSteps(
  slice: CompactionSlice
): Generator<void, string> {
  const chunks: string[] = []
  for (const turn of slice.turns) {
    const lines: string[] = [
      turn.turnId === null ? '### Unassigned' : `### Turn ${turn.turnId}`
    ]
    for (const item of turn.items) {
      yield
      if (item.type === 'user_message') {
        lines.push(`User: ${withImageReferences(item.text, item.images)}`)
      } else if (item.type === 'assistant_message') {
        lines.push(`Assistant: ${item.text}`)
      } else if (item.type === 'conversation_item') {
        lines.push(item.context ?? JSON.stringify(item.item))
      } else if (item.type === 'tool_call') {
        const fileNote =
          item.files.length > 0 ? ` files=[${item.files.join(', ')}]` : ''
        lines.push(
          `Tool ${item.toolName} (${item.status}${fileNote}):\nArguments: ${JSON.stringify(item.args)}\nOutput: ${item.output}`
        )
      }
    }
    chunks.push(lines.join('\n'))
  }
  return chunks.join('\n\n')
}

/** The request sent to the summarizer. The caller's text is sent as given. */
export const buildSummarizerPrompt = (input: {
  /** Null for everything so far; otherwise the message the summary starts from. */
  startsAt: string | null
  instructions?: string
  /** Asked in place of Hyper's own request. */
  prompt?: string
  sliceText?: string
}): string => {
  const request =
    input.prompt ??
    (input.startsAt === null
      ? 'Summarize the whole conversation so far, up to and including its last message.'
      : `Summarize what happened from this message on, up to and including the last message: "${input.startsAt}". Anything earlier is background.`)
  return [
    request,
    ...(input.instructions === undefined ? [] : [input.instructions]),
    ...(input.sliceText === undefined
      ? []
      : [
          ...(input.prompt === undefined
            ? ['Conversation turns to summarize:']
            : []),
          input.sliceText
        ])
  ].join('\n\n')
}

type CompactedEntry = Extract<LogEntry, { type: 'session.compacted' }>

/**
 * What a summarize returns, read from the session.compacted entry it wrote.
 * A repeat under the same command id reads the same entry back, so it
 * returns what the first call did.
 */
export const summarizeResultOf = (entry: CompactedEntry): SummarizeResult => ({
  compactionId: entry.compactionId,
  direction: summarySide(entry.direction),
  pivotTurn: entry.pivotTurn,
  collapsedTurns: entry.collapsedTurns,
  collapsedTurnIds: entry.collapsedTurnIds,
  collapsedEventIds: entry.collapsedEventIds,
  summary: entry.summary,
  composedText: entry.composedText,
  userMessages: entry.userMessages,
  filesChanged: entry.filesChanged,
  transcriptPath: entry.transcriptPath,
  bindingId: entry.toBindingId,
  nativePrefix: entry.nativePrefix
})

/** Select the visible span and freeze the transcript inputs at one history revision. */
export function* planSummaryInSteps(
  input: SummarizeRequest,
  log: readonly LogEntry[],
  { byId, positions, index, visibleTurns: items }: PreparedTurns,
  options: {
    includePrefix?: boolean
    /** Where `log` begins when it is a window of the whole. Positions are absolute. */
    offset?: number
  } = {}
) {
  const { includePrefix = false, offset = 0 } = options
  const throughEventId = Handoff.through(log)
  if (throughEventId === undefined)
    throw new HyperFailure('other', 'The session log is empty.', {
      sessionId: input.sessionId
    })

  const pivotIndex = yield* resolvePivotIndexInSteps(
    items,
    byId,
    input.at,
    input.sessionId
  )
  const pivotItem = items[pivotIndex]
  if (pivotItem?.kind !== 'turn')
    throw new HyperFailure(
      'invalid-request',
      'The target turn could not be resolved.',
      { sessionId: input.sessionId }
    )
  const pivotTurn = pivotItem.turn.id

  if (input.direction === 'up' && pivotIndex === 0)
    throw new HyperFailure(
      'invalid-request',
      'There are no earlier turns above that message to summarize.',
      { sessionId: input.sessionId }
    )

  const collapsedItems = includePrefix
    ? items
    : input.direction === 'up'
      ? items.slice(0, pivotIndex)
      : items.slice(pivotIndex)
  const keptItems = includePrefix
    ? []
    : input.direction === 'up'
      ? items.slice(pivotIndex)
      : items.slice(0, pivotIndex)

  const collapsedTurnIds: TurnId[] = []
  const collapsedSet = new Set<TurnId>()
  const priorCompactionIds: string[] = []
  for (const item of collapsedItems) {
    yield
    if (item.kind === 'turn') {
      collapsedTurnIds.push(item.turn.id)
      collapsedSet.add(item.turn.id)
      continue
    }
    for (const id of item.compaction.collapsedTurnIds) {
      collapsedTurnIds.push(id)
      collapsedSet.add(id)
      yield
    }
    priorCompactionIds.push(item.compaction.id)
  }
  const firstCollapsed = collapsedTurnIds[0]
  const lastCollapsed = collapsedTurnIds.at(-1)
  if (firstCollapsed === undefined || lastCollapsed === undefined)
    throw new HyperFailure(
      'invalid-request',
      'There are no turns to summarize in the requested range.',
      { sessionId: input.sessionId }
    )
  const collapsedTurns = { from: firstCollapsed, to: lastCollapsed }

  const pivotPosition = positions.get(pivotItem.turn.started) ?? 0
  const collapsed: (typeof index.items)[number][] = []
  const keptIds = new Set<string>()
  for (const item of index.items) {
    yield
    if (
      includePrefix ||
      inTurnRange(item, collapsedSet, position =>
        input.direction === 'up'
          ? position < pivotPosition
          : position >= pivotPosition
      )
    )
      collapsed.push(item)
    else keptIds.add(item.item.id)
  }

  const rows: SummaryRow[] = []
  const eventIds = new Set<string>()
  const changedPaths = new Set<string>()
  for (const item of collapsedItems) {
    if (item.kind !== 'turn') continue
    const data = yield* turnDataInSteps(item.turn, log, positions, offset)
    for (const row of data.rows) rows.push(row)
    for (const path of data.filesChanged) changedPaths.add(path)
    for (const id of data.eventIds) {
      if (!keptIds.has(id)) eventIds.add(id)
      yield
    }
  }
  const presentation = (item: (typeof index.items)[number]): number =>
    item.replaced?.[0] === undefined
      ? (item.presentationPosition ?? item.position)
      : presentation(item.replaced[0])
  for (const item of collapsed) {
    eventIds.add(item.item.id)
    rows.push({ ...conversationRow(item, byId), position: presentation(item) })
    yield
  }
  for (const id of priorCompactionIds) eventIds.add(id)
  const collapsedEventIds = [...eventIds]
  const filesChanged = [...changedPaths].sort()
  rows.sort((a, b) => a.position - b.position)

  const userMessages: SummarizeResult['userMessages'] = []
  const transcriptLines: SummaryRow['transcript'][] = []
  const runs: CompactionSlice['turns'] = []
  for (const row of rows) {
    yield
    transcriptLines.push(row.transcript)
    if (row.userMessage !== undefined) userMessages.push(row.userMessage)
    let run = runs.at(-1)
    if (run === undefined || run.turnId !== row.item.turnId) {
      run = { turnId: row.item.turnId, items: [] }
      runs.push(run)
    }
    run.items.push(row.item)
  }
  const slice: CompactionSlice = {
    sessionId: input.sessionId,
    direction: summarySide(input.direction),
    pivotTurn,
    collapsedTurns,
    collapsedTurnIds,
    turns: runs,
    filesChanged,
    ...(input.instructions === undefined
      ? {}
      : { instructions: input.instructions })
  }

  const pivotYouEntry =
    pivotItem.turn.you === null ? undefined : byId.get(pivotItem.turn.you)

  return {
    throughEventId,
    slice,
    collapsedEventIds,
    userMessages,
    filesChanged,
    transcriptLines,
    keptLastItem: keptItems.at(-1),
    collapsedLastItem: collapsedItems.at(-1),
    pivotUserPreview:
      pivotYouEntry?.type === 'message.user' ? pivotYouEntry.text : ''
  }
}

type SummaryPlan =
  ReturnType<typeof planSummaryInSteps> extends Generator<void, infer Plan>
    ? Plan
    : never

export const summaryOverride = (
  input: SummarizeRequest
): string | undefined => {
  if (input.summary === undefined) return undefined
  if (input.summary.trim().length === 0)
    throw new HyperFailure(
      'invalid-request',
      'The summary override cannot be empty.',
      { sessionId: input.sessionId }
    )
  return input.summary
}

export function* summaryHandoffInSteps(
  input: SummarizeRequest,
  plan: {
    slice: Pick<CompactionSlice, 'collapsedTurns'>
    collapsedParts: readonly ConversationPart[]
    keptParts: readonly ConversationPart[]
  },
  summary: string,
  transcriptPath: string | null,
  nativePrefix: boolean
): Generator<void, { composedText: string; handoff: string }> {
  const { from, to } = plan.slice.collapsedTurns
  const callerSupplied =
    input.summary !== undefined || typeof input.summarizer === 'function'
  const includeCollapsed = callerSupplied
    ? input.includeUserMessages === true
    : (input.includeUserMessages ?? true)
  const summaryOption = {
    text: summary,
    from,
    to,
    source: callerSupplied ? ('caller' as const) : ('agent' as const)
  }
  const collapsed = includeCollapsed ? plan.collapsedParts : []
  const kept = nativePrefix ? [] : plan.keptParts
  const parts =
    input.direction === 'up' ? [...collapsed, ...kept] : [...kept, ...collapsed]
  const render = function* (
    items: readonly ConversationPart[]
  ): Generator<void, string> {
    const { text: formatted } = yield* formatHandoffInSteps(items, {
      summary: summaryOption
    })
    if (items.length !== 0 || callerSupplied) return formatted
    const suffix = `\n\n[Turns]\n${earlierConversationEnd}`
    return `${formatted.slice(0, -suffix.length)}\n${earlierConversationEnd}`
  }
  const composedText =
    callerSupplied && collapsed.length === 0
      ? summary
      : (yield* render(collapsed)).slice(0, -earlierConversationEnd.length - 1)
  let handoff = yield* render(parts)
  if (transcriptPath !== null)
    handoff = `${handoff.slice(0, -earlierConversationEnd.length)}Transcript JSONL: ${transcriptPath}\n${earlierConversationEnd}`
  return { composedText, handoff }
}

type SummaryHost = Pick<
  ReturnType<typeof createKeeperHost>,
  | 'readHistory'
  | 'historySnapshot'
  | 'historyPages'
  | 'sessionSnapshot'
  | 'send'
  | 'interactiveRequest'
  | 'createSession'
  | 'forksAsItIs'
  | 'deleteSession'
  | 'deleteScratch'
  | 'cleanupWork'
  | 'replaceConversation'
  | 'continueConversationReplacement'
  | 'getConversationReplacement'
  | 'hasPendingPrompt'
  | 'hasPendingSteer'
  | 'hasPendingDeferredCommands'
> &
  Partial<
    Pick<
      ReturnType<typeof createKeeperHost>,
      'readTurnIndexRow' | 'saveTurnIndex'
    >
  >

type SummaryOptions = {
  signal?: AbortSignal
  sessionDirectory: (sessionId: string) => string
  /** Resolve a fresh one-shot launch with host tools and MCP disabled. */
  scratchTarget: (
    source: ConversationTarget,
    override?: Exclude<SummarizerHook, (...args: never[]) => unknown>
  ) => Promise<ConversationTarget>
  canDeliverHandoff?: (providerId: string) => boolean
  report?: (diagnostic: Diagnostic) => void
}

/** The conversation a summary is planned from, as one snapshot read it. */
type SummaryView = {
  source: ReturnType<SummaryHost['historySnapshot']>
  bindingId: string
  definition: ReturnType<typeof projectHistory>['definition']
}

type ReadForSummary = {
  view: SummaryView
  entries: readonly LogEntry[]
  initialBindingId: string | null
}

const viewOf = (
  read: Awaited<ReturnType<typeof projectHistoryInPages>>
): ReadForSummary => ({
  entries: read.entries,
  initialBindingId: read.initialBindingId,
  view: {
    source: read.source,
    bindingId: read.bindingId,
    definition: read.configured
  }
})

const generateSummary = async (
  host: SummaryHost,
  input: SummarizeRequest,
  options: SummaryOptions,
  view: SummaryView,
  plan: Pick<
    SummaryPlan,
    'slice' | 'throughEventId' | 'pivotUserPreview' | 'collapsedLastItem'
  >,
  operationId: string,
  /** Set for summarizeRange. */
  range?: { words?: number; whole: boolean; fallback?: false; pinned?: true }
): Promise<{
  summary: string
  expected: ConversationExpectation
  summaryUsage: CompactedEntry['summaryUsage']
}> => {
  const sessionId = input.sessionId as SessionId
  const { source, definition, bindingId } = view
  let expected: ConversationExpectation = {
    incarnation: source.definition.incarnation,
    historyRevision: source.historyRevision
  }
  const prompt = (sliceText?: string) =>
    buildSummarizerPrompt({
      startsAt:
        input.direction === 'up' || range?.whole === true
          ? null
          : plan.pivotUserPreview,
      ...(range?.words !== undefined
        ? {
            instructions: `Use at most ${range.words} words.`
          }
        : input.instructions === undefined
          ? {}
          : { instructions: input.instructions }),
      ...(input.prompt === undefined ? {} : { prompt: input.prompt.template }),
      ...(sliceText === undefined ? {} : { sliceText })
    })
  let summaryUsage: CompactedEntry['summaryUsage']
  const scratch = async (
    target: ConversationTarget,
    text: string,
    start?: CreateSessionInput['start']
  ) => {
    const { answer, close } = await openScratch(host, {
      sourceSessionId: sessionId,
      operationId,
      target,
      start,
      report: options.report,
      signal: options.signal
    })
    let reply = ''
    try {
      reply = await answer(text)
      return reply
    } finally {
      summaryUsage = await close(reply.length > 0)
    }
  }

  const generate = async (): Promise<string> => {
    const override = summaryOverride(input)
    if (override !== undefined) return override
    if (typeof input.summarizer === 'function')
      return input.summarizer(plan.slice)
    const custom = input.summarizer
    if (
      source.resume !== undefined &&
      host.sessionSnapshot({ sessionId, view: true }).pendingHandoff == null &&
      custom?.provider === undefined &&
      custom?.model === undefined &&
      custom?.settings === undefined &&
      (await host.forksAsItIs(sessionId))
    ) {
      const last = plan.collapsedLastItem
      const point =
        input.direction === 'down'
          ? { kind: 'latest' as const }
          : last?.kind === 'turn' &&
              last.turn.bindingId === bindingId &&
              last.turn.vendorTurnId !== null
            ? { kind: 'through-turn' as const, turnId: last.turn.vendorTurnId }
            : undefined
      if (point !== undefined) {
        try {
          // Connecting again to a running agent reads what it did meanwhile,
          // which moves the revision without changing what was planned from. A
          // window already pinned its expected revision to one snapshot, and
          // reading the whole log again would replace that with a later one.
          if (range?.pinned !== true) {
            const now = await historyNow(
              host,
              sessionId,
              source,
              plan.throughEventId,
              options.signal
            )
            if (now.unchanged) expected = now.expected
          }
          options.signal?.throwIfAborted()
          const reply = await scratch(definition, prompt(), {
            kind: 'fork',
            point,
            sourceSessionId: sessionId,
            expected
          })
          if (reply.length > 0) return reply
          if (range?.fallback === false)
            throw new HyperFailure(
              'other',
              'The summarizer returned an empty summary.',
              { sessionId }
            )
        } catch (error) {
          options.signal?.throwIfAborted()
          if (range?.fallback === false) throw error
          reportScratch(options.report, {
            message: `Summarizer fork fell back to a fresh conversation: ${failureText(error)}`,
            sessionId,
            provider: definition.providerId,
            error
          })
        }
      }
    }
    if (range?.fallback === false)
      throw new HyperFailure(
        'provider-unavailable',
        'A fork of the source agent is unavailable.',
        { sessionId }
      )
    const target = await options.scratchTarget(definition, custom)
    const sliceText = await finishWorkInSlices(
      formatSliceInSteps(plan.slice),
      sliceWork(options.signal)
    )
    return scratch(target, prompt(sliceText))
  }
  const summary = await generate()
  options.signal?.throwIfAborted()
  if (summary.length === 0)
    throw new HyperFailure(
      'other',
      'The summarizer returned an empty summary.',
      { sessionId }
    )

  return { summary, expected, summaryUsage }
}

/** What `summarizeRange()` takes. */
export type SummarizeRangeInput = {
  sessionId: string
  signal?: AbortSignal
  above?: { messageId: string } | undefined
  below?: { messageId: string } | undefined
  /** Ask for at most this many words. No length is asked for without it. */
  words?: number | undefined
  /** Asked in place of Hyper's own request for a summary. */
  prompt?: string | undefined
  /** Do not start a fresh summarizer if the source cannot be forked. */
  fallback?: false | undefined
}

export const summarizeRangeResultSchema = z.union([
  z.object({ text: z.string() }),
  z.object({ text: z.null(), reason: z.string(), failure: failureDataSchema })
])
/**
 * The summary, or why there is none.
 *
 * @useDeclaredType
 */
export type SummarizeRangeResult = z.infer<typeof summarizeRangeResultSchema>

/** Keep the harness failure when a handoff can proceed without a summary. */
export const failedSummary = (
  error: unknown
): Extract<SummarizeRangeResult, { text: null }> => {
  const failure =
    error instanceof HyperFailure
      ? { ...failureFields(error), raw: error.raw ?? captureThrownError(error) }
      : {
          kind: 'other' as const,
          message:
            error instanceof Error ? error.message : 'The summarizer failed.',
          raw: captureThrownError(error)
        }
  return { text: null, reason: failure.message, failure }
}

type IndexHost = Pick<
  ReturnType<typeof createKeeperHost>,
  'historySnapshot' | 'historyPages' | 'readTurnIndexRow' | 'saveTurnIndex'
>

const messageWindowHost = (host: SummaryHost): IndexHost | undefined => {
  const { historySnapshot, historyPages, readTurnIndexRow, saveTurnIndex } =
    host
  if (readTurnIndexRow === undefined || saveTurnIndex === undefined)
    return undefined
  return { historySnapshot, historyPages, readTurnIndexRow, saveTurnIndex }
}

const indexNames = (_provider: string, model: string) => unreadModelName(model)

/** The turn window for a message, or undefined to read the whole log. */
const messageWindow = async (
  host: IndexHost,
  sessionId: SessionId,
  messageKey: string,
  options: {
    below: boolean
    signal?: AbortSignal
    view: ReturnType<IndexHost['historySnapshot']>
  }
): Promise<TurnReadWindow | undefined> => {
  const named = {
    name: indexNames,
    view: options.view,
    ...(options.signal === undefined ? {} : { signal: options.signal })
  }
  try {
    const head = await extendTurnIndex(host, sessionId, named)
    const turn = turnOfMessage(head, messageKey)
    if (turn === undefined) return undefined
    return await readTurnWindow(
      host,
      sessionId,
      options.below ? { fromTurn: turn } : { toTurn: turn },
      named
    )
  } catch (error) {
    if (
      options.signal?.aborted === true ||
      (error instanceof HyperFailure && error.kind === 'cancelled')
    )
      throw error
    return undefined
  }
}

/**
 * What a summary needs beyond a message window. When a fork is possible and
 * the window stops short of the log, the tail is folded only far enough to
 * learn the binding and the handoff's through-id.
 */
const viewFromWindow = async (
  host: IndexHost,
  sessionId: SessionId,
  part: TurnReadWindow,
  source: ReturnType<IndexHost['historySnapshot']>,
  signal?: AbortSignal
): Promise<ReadForSummary & { throughEventId: string | undefined }> => {
  const { entries, initialBindingId } = part
  // A warm index already folded this snapshot: its tail binding and its
  // settings. Decoding every page again would re-read the log the window
  // did not need.
  if (part.settings !== undefined && part.tailBindingId !== undefined)
    return {
      entries,
      initialBindingId,
      throughEventId: undefined,
      view: {
        source,
        bindingId: part.coversEnd ? part.bindingId : part.tailBindingId,
        definition: { ...part.definition, settings: part.settings }
      }
    }
  // One pass over this snapshot. Settings keep only the current
  // incarnation's rows. The tail is projected, not stored: the fork needs
  // its binding and the last conversation event, not the entries themselves.
  let throughEventId: string | undefined
  let settingsRows: HistoryEntry<JsonValue>[] = []
  const { definition } = source
  const { cursor } = part
  const projection =
    !part.coversEnd && source.resume !== undefined && cursor !== null
      ? structuredClone(part.projection)
      : undefined
  const slice = timeSlice()
  for (const page of host.historyPages(source, { raw: false })) {
    signal?.throwIfAborted()
    for (const row of page)
      if (row.incarnation !== definition.incarnation) settingsRows = []
      else if (changesSettings(row)) settingsRows.push(row)
    const fresh =
      projection === undefined || cursor === null
        ? []
        : page.filter(row => row.cursor.entry > cursor)
    if (fresh.length > 0) {
      const folded = projectHistory(
        sessionId,
        { ...source, entries: fresh },
        projection
      )
      for (const entry of folded.entries)
        if (isConversationEvent(entry.type)) throughEventId = entry.id
    }
    await slice()
  }
  return {
    entries,
    initialBindingId,
    throughEventId,
    view: {
      source,
      bindingId: projection?.bindingId ?? part.bindingId,
      definition: {
        ...part.definition,
        settings: configuredSessionSettings({
          definition,
          entries: settingsRows
        })
      }
    }
  }
}

/** Ask a temporary agent for a summary without changing the conversation. */
export const summarizeRange = async (
  host: SummaryHost,
  input: SummarizeRangeInput,
  options: SummaryOptions,
  fromTurn?: TurnId
): Promise<SummarizeRangeResult> => {
  if (input.above !== undefined && input.below !== undefined)
    throw new HyperFailure(
      'invalid-request',
      'Choose above or below, not both.'
    )
  const sessionId = input.sessionId as SessionId
  if (!host.sessionSnapshot({ sessionId }).idle)
    throw new HyperFailure(
      'invalid-request',
      'A running turn, question, or approval prevents summarizing.',
      { sessionId }
    )
  const boundary = input.above ?? input.below
  const indexed = boundary === undefined ? undefined : messageWindowHost(host)
  // One snapshot for the message lookup, the window, its tail and the fork.
  const snapshot =
    indexed === undefined || boundary === undefined
      ? undefined
      : indexed.historySnapshot(sessionId)
  const opened =
    indexed === undefined || boundary === undefined || snapshot === undefined
      ? undefined
      : await messageWindow(indexed, sessionId, boundary.messageId, {
          below: input.below !== undefined,
          view: snapshot,
          ...(input.signal === undefined ? {} : { signal: input.signal })
        })
  const window =
    opened !== undefined &&
    opened.entries.some(
      entry =>
        entry.type === 'message.user' &&
        (entry.id === boundary!.messageId ||
          entry.messageId === boundary!.messageId)
    )
      ? opened
      : undefined
  const viewed =
    window === undefined || indexed === undefined || snapshot === undefined
      ? undefined
      : await viewFromWindow(
          indexed,
          sessionId,
          window,
          snapshot,
          options.signal
        )
  const budget = sliceWork(options.signal)
  const { view, entries, initialBindingId } =
    viewed ??
    viewOf(
      await projectHistoryInPages(host, sessionId, undefined, options.signal)
    )
  const prepared = await prepareTurns(entries, initialBindingId, budget, window)
  const { byId, index, visibleTurns: active } = prepared
  const first = active.find(item => item.kind === 'turn')
  const visibleFrom =
    fromTurn !== undefined &&
    active.some(item => item.kind === 'turn' && item.turn.id === fromTurn)
      ? fromTurn
      : undefined
  const summarized = new Set<TurnId>()
  for (const { item } of index.items) {
    if (item.kind === 'compaction')
      for (const id of item.collapsedTurnIds) summarized.add(id)
    const pause = budget()
    if (pause !== undefined) await pause
  }
  const summaryIds = [...summarized]
  const whole =
    input.above === undefined &&
    input.below === undefined &&
    visibleFrom === undefined
  const summaryOnly = whole && first === undefined && summaryIds.length > 0
  const message =
    boundary === undefined
      ? undefined
      : entries.find(
          entry =>
            entry.type === 'message.user' &&
            (entry.id === boundary.messageId ||
              entry.messageId === boundary.messageId)
        )
  const boundaryTurn =
    message === undefined
      ? undefined
      : index.items.find(({ item }) => item.id === message.id)?.turn?.id
  if (boundary !== undefined && boundaryTurn === undefined)
    throw new HyperFailure(
      'invalid-request',
      'The message has no turn in this conversation.',
      { sessionId }
    )
  const target =
    (boundaryTurn === undefined ? undefined : { turnId: boundaryTurn }) ??
    (visibleFrom !== undefined
      ? { turnId: visibleFrom }
      : first?.kind === 'turn'
        ? { turnId: first.turn.id }
        : summaryOnly
          ? { turnId: summaryIds[0]! }
          : undefined)
  if (target === undefined)
    throw new HyperFailure(
      'invalid-request',
      'There are no turns to summarize.',
      { sessionId }
    )
  const summaryInput: SummarizeRequest = {
    sessionId,
    direction: input.above === undefined ? 'down' : 'up',
    at: target,
    ...(input.prompt === undefined
      ? {}
      : { prompt: { template: input.prompt } })
  }
  const plan: Pick<
    SummaryPlan,
    'slice' | 'throughEventId' | 'pivotUserPreview' | 'collapsedLastItem'
  > = summaryOnly
    ? {
        throughEventId: Handoff.through(entries)!,
        pivotUserPreview: '',
        collapsedLastItem: active.at(-1),
        slice: {
          sessionId,
          direction: 'below',
          pivotTurn: summaryIds[0]!,
          collapsedTurns: { from: summaryIds[0]!, to: summaryIds.at(-1)! },
          collapsedTurnIds: summaryIds,
          filesChanged: [],
          turns: index.items.map(item => ({
            turnId: item.item.turnId,
            items: [conversationRow(item, byId).item]
          }))
        }
      }
    : await finishWorkInSlices(
        planSummaryInSteps(summaryInput, entries, prepared, {
          includePrefix: whole,
          offset: window?.offset ?? 0
        }),
        budget
      )
  if (viewed?.throughEventId !== undefined)
    plan.throughEventId = viewed.throughEventId

  try {
    const generated = await generateSummary(
      host,
      summaryInput,
      options,
      view,
      plan,
      createId(),
      {
        ...(input.words === undefined ? {} : { words: input.words }),
        whole,
        ...(input.fallback === false ? { fallback: false } : {}),
        ...(viewed === undefined ? {} : { pinned: true as const })
      }
    )
    return { text: generated.summary }
  } catch (error) {
    options.signal?.throwIfAborted()
    return failedSummary(error)
  }
}

export const summarize = async (
  host: SummaryHost,
  input: SummarizeRequest,
  options: SummaryOptions
): Promise<SummarizeResult> => {
  const sessionId = input.sessionId as SessionId
  const operationId = input.commandId ?? createId()
  const fingerprint = operationFingerprint({
    ...input,
    summarizer:
      typeof input.summarizer === 'function' ? { hook: true } : input.summarizer
  })
  const replacement = prefixReplacement(
    host,
    sessionId,
    operationId,
    fingerprint,
    'session.compacted'
  )
  const existing = await replacement.replay()
  if (existing !== undefined) return summarizeResultOf(existing)

  const { view, entries, initialBindingId } = viewOf(
    await projectHistoryInPages(host, sessionId, undefined, options.signal)
  )
  if (!host.sessionSnapshot({ sessionId }).idle)
    throw new HyperFailure(
      'invalid-request',
      'A running turn, question, or approval prevents summarizing.',
      { sessionId }
    )
  const unfinished = unfinishedWork(host, sessionId, 'summarizing')
  if (unfinished !== undefined) throw unfinished
  const budget = sliceWork(options.signal)
  const prepared = await prepareTurns(entries, initialBindingId, budget)
  const plan = await finishWorkInSlices(
    planSummaryInSteps(input, entries, prepared),
    budget
  )
  const { source, definition, bindingId } = view
  if (options.canDeliverHandoff?.(definition.providerId) === false)
    throw unsupportedByProvider(
      definition.providerId,
      'handoff',
      'The target provider cannot deliver a handoff.',
      sessionId
    )

  const generated = await generateSummary(
    host,
    input,
    options,
    view,
    plan,
    operationId
  )
  const { summary, summaryUsage } = generated

  const last = plan.keptLastItem
  const point =
    input.direction === 'down' &&
    source.resume !== undefined &&
    last?.kind === 'turn' &&
    last.turn.bindingId === bindingId &&
    last.turn.vendorTurnId !== null
      ? { kind: 'through-turn' as const, turnId: last.turn.vendorTurnId }
      : undefined
  const compactionId = createId()
  const transcriptPath =
    input.writeTranscriptFile === true
      ? await writeSummaryTranscript({
          sessionDirectory: options.sessionDirectory(sessionId),
          compactionId,
          collapsedTurns: plan.slice.collapsedTurns,
          lines: plan.transcriptLines
        })
      : null
  const partsOf = (range: { above: TurnId } | { below: TurnId }) =>
    handoffParts(
      budget,
      entries,
      initialBindingId,
      { providerId: '', settings: {} },
      { sessionId },
      (_provider, model) => unreadModelName(model),
      false,
      range,
      undefined,
      prepared
    )
  const { pivotTurn } = plan.slice
  const above = await partsOf({ above: pivotTurn })
  const below = await partsOf({ below: pivotTurn })
  const [collapsedParts, keptParts] =
    input.direction === 'up' ? [above, below] : [below, above]
  const compacted = await replacement.apply(point, async (id, mode) => {
    const nativePrefix = mode.kind === 'fork'
    const { composedText, handoff } = await finishWorkInSlices(
      summaryHandoffInSteps(
        input,
        { slice: plan.slice, collapsedParts, keptParts },
        summary,
        transcriptPath,
        nativePrefix
      ),
      budget
    )
    const marker: CompactedEntry = {
      formatVersion: 1,
      type: 'session.compacted',
      ...(summaryUsage === undefined ? {} : { summaryUsage }),
      id: createId(),
      at: Date.now(),
      sessionId,
      compactionId,
      direction: input.direction,
      pivotTurn: plan.slice.pivotTurn,
      collapsedTurns: plan.slice.collapsedTurns,
      collapsedTurnIds: plan.slice.collapsedTurnIds,
      collapsedEventIds: plan.collapsedEventIds,
      summary,
      composedText,
      handoff,
      userMessages: plan.userMessages,
      filesChanged: plan.filesChanged,
      transcriptPath,
      fromBindingId: bindingId,
      toBindingId: createId(),
      nativePrefix
    }
    return {
      marker,
      input: {
        sessionId,
        operationId: id,
        expected: await recheckHistory(
          host,
          sessionId,
          source,
          plan.throughEventId,
          options.signal
        ),
        mode,
        historyChange: conversationChange(id, fingerprint, marker),
        firstPrompt: { text: handoff }
      }
    }
  })
  return summarizeResultOf(compacted)
}
