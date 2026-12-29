import { unique } from 'radash'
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
import type { ConversationTarget, HistoryEntry } from '../host/session-store.js'
import type { Diagnostic } from '../manager/public.js'
import { ask } from './ask.js'
import { formatHandoff } from './format-handoff.js'
import {
  earlierConversationEnd,
  Handoff,
  isConversationEvent
} from './handoff.js'
import {
  configuredSessionSettings,
  conversationChange,
  projectHistory,
  sameHistoryAfterFork
} from './history.js'
import { withImageReferences } from './image-text.js'
import {
  operationFingerprint,
  prefixReplacement,
  unfinishedWork
} from './replacement.js'
import {
  type CompactionSlice,
  conversationRow,
  extractTurnData,
  inTurnRange,
  resolvePivotIndex
} from './slice.js'
import { writeSummaryTranscript } from './transcript.js'
import { TurnIndex, type TurnIndexResult } from './turn-index.js'
import {
  extendTurnIndex,
  readTurnWindow,
  type TurnReadWindow,
  turnOfMessage
} from './turn-index-cache.js'
import { turnsFromEntries } from './turns.js'

export type { CompactionSlice, CompactionTurnItem } from './slice.js'

/** What a summarize records of its input; the call's input is typed from it. */
type SummarizeData = CommandRequestData['summarize']

export type CompactionPrompt = NonNullable<SummarizeData['prompt']>

/**
 * Who writes the summary: a provider and model to ask, or a function. A
 * function is logged only as `{ hook: true }`.
 */
export type SummarizerHook =
  | Exclude<NonNullable<SummarizeData['summarizer']>, { hook: true }>
  | ((slice: CompactionSlice) => Promise<string>)

type SummaryPoint = SummarizeData['target']

export type SummarizeInput = Omit<
  SummarizeData,
  'direction' | 'target' | 'summarizer'
> & {
  sessionId: string
  /**
   * Optional, as on `send`. A repeat with the same id and the same input
   * returns the first result. Without one, the call is not journaled
   * and cannot be retried.
   */
  commandId?: string
  summarizer?: SummarizerHook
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
  const { above: _above, below: _below, ...rest } = input
  return 'above' in point
    ? { ...rest, direction: 'up', at: point.above }
    : { ...rest, direction: 'down', at: point.below }
}

export const formatSliceForPrompt = (slice: CompactionSlice): string => {
  const chunks: string[] = []
  for (const turn of slice.turns) {
    const lines: string[] = [
      turn.turnId === null ? '### Unassigned' : `### Turn ${turn.turnId}`
    ]
    for (const item of turn.items) {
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

export const buildSummarizerPrompt = (input: {
  /** Null for everything so far; otherwise the message the summary starts from. */
  startsAt: string | null
  instructions?: string
  prompt?: CompactionPrompt
  sliceText?: string
}): string => {
  if (input.prompt?.template !== undefined) {
    const base = input.prompt.template
    return input.sliceText === undefined
      ? base
      : `${base}\n\n${input.sliceText}`
  }
  const headingGuide = [
    'Organize your summary under these exact four markdown headings:',
    '## Intent & Context',
    '## Key Decisions & Findings',
    '## What Changed / What Was Tried',
    '## Carry-Forward'
  ].join('\n')
  const focus =
    input.startsAt === null
      ? 'Summarize the whole conversation so far, up to and including its last message, concisely and accurately.'
      : `Summarize what happened from this message on, up to and including the last message: "${input.startsAt}". Anything earlier is background.`
  const extra =
    input.instructions !== undefined && input.instructions.trim().length > 0
      ? `\nAdditional instructions: ${input.instructions}`
      : ''
  const systemPrefix =
    input.prompt?.system !== undefined ? `${input.prompt.system}\n\n` : ''
  const body =
    input.sliceText === undefined
      ? ''
      : `\n\nConversation turns to summarize:\n\n${input.sliceText}`
  return `${systemPrefix}${focus}\n\n${headingGuide}${extra}${body}`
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
export const planSummary = (
  input: SummarizeRequest,
  log: readonly LogEntry[],
  initialBindingId: string | null,
  includePrefix = false,
  /** A turn-index window standing in for the whole log. Positions in it are absolute. */
  windowed?: { offset: number; index: TurnIndexResult }
) => {
  const throughEventId = Handoff.through(log)
  if (throughEventId === undefined)
    throw new HyperFailure('other', 'The session log is empty.', {
      sessionId: input.sessionId
    })

  const offset = windowed?.offset ?? 0
  const byId = new Map(log.map(entry => [entry.id, entry]))
  const positions = new Map(
    log.map((entry, index) => [entry.id, offset + index])
  )
  const index = windowed?.index ?? TurnIndex.build(log, initialBindingId)
  const items = TurnIndex.activeItems(log, { index })
  const pivotIndex = resolvePivotIndex(items, byId, input.at, input.sessionId)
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
  const priorCompactionIds: string[] = []
  for (const item of collapsedItems) {
    if (item.kind === 'turn') collapsedTurnIds.push(item.turn.id)
    else {
      collapsedTurnIds.push(...item.compaction.collapsedTurnIds)
      priorCompactionIds.push(item.compaction.id)
    }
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

  const indexedTurns = index.turns
  const turnById = new Map(indexedTurns.map(turn => [turn.id, turn]))
  const sliceTurnsData: ReturnType<typeof extractTurnData>[] = []
  for (const selected of collapsedItems) {
    const turn =
      selected.kind === 'turn' ? turnById.get(selected.turn.id) : undefined
    if (turn !== undefined) {
      sliceTurnsData.push(extractTurnData(turn, log, positions, offset))
    }
  }

  const collapsedSet = new Set(collapsedTurnIds)
  const pivotPosition = positions.get(pivotItem.turn.started) ?? 0
  const isCollapsed = (item: (typeof index.items)[number]): boolean =>
    includePrefix ||
    inTurnRange(item, collapsedSet, position =>
      input.direction === 'up'
        ? position < pivotPosition
        : position >= pivotPosition
    )
  const collapsed: (typeof index.items)[number][] = []
  const kept: (typeof index.items)[number][] = []
  for (const item of index.items)
    (isCollapsed(item) ? collapsed : kept).push(item)
  const keptIds = new Set(kept.map(({ item }) => item.id))
  const conversation = collapsed
  const collapsedEventIds = unique([
    ...sliceTurnsData
      .flatMap(data => data.eventIds)
      .filter(id => !keptIds.has(id)),
    ...collapsed.map(({ item }) => item.id),
    ...priorCompactionIds
  ])
  const filesChanged = unique(
    sliceTurnsData.flatMap(data => data.filesChanged)
  ).sort()
  const presentation = (item: (typeof index.items)[number]): number =>
    item.replaced?.[0] === undefined
      ? (item.presentationPosition ?? item.position)
      : presentation(item.replaced[0])
  const rows = [
    ...sliceTurnsData.flatMap(data => data.rows),
    ...conversation.map(item => ({
      ...conversationRow(item, byId),
      position: presentation(item)
    }))
  ]
  rows.sort((a, b) => a.position - b.position)
  const userMessages: SummarizeResult['userMessages'] = rows.flatMap(row =>
    row.userMessage === undefined ? [] : [row.userMessage]
  )
  const runs: CompactionSlice['turns'] = []
  for (const row of rows) {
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
    transcriptLines: rows.map(row => row.transcript),
    keptLastItem: keptItems.at(-1),
    collapsedLastItem: collapsedItems.at(-1),
    collapsedParts: [
      ...turnsFromEntries(
        log,
        initialBindingId,
        { providerId: '', settings: {} },
        { sessionId: input.sessionId },
        (_provider, model) => unreadModelName(model),
        false,
        includePrefix
          ? undefined
          : input.direction === 'up'
            ? { above: pivotTurn }
            : { below: pivotTurn }
      )
    ],
    keptParts: [
      ...turnsFromEntries(
        log,
        initialBindingId,
        { providerId: '', settings: {} },
        { sessionId: input.sessionId },
        (_provider, model) => unreadModelName(model),
        false,
        input.direction === 'up' ? { below: pivotTurn } : { above: pivotTurn }
      )
    ],
    pivotUserPreview:
      pivotYouEntry?.type === 'message.user' ? pivotYouEntry.text : ''
  }
}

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

export const summaryHandoff = (
  input: SummarizeRequest,
  plan: ReturnType<typeof planSummary>,
  summary: string,
  transcriptPath: string | null,
  nativePrefix: boolean
) => {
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
  const render = (items: typeof parts) => {
    const formatted = formatHandoff(items, { summary: summaryOption }).text
    if (items.length !== 0 || callerSupplied) return formatted
    const suffix = `\n\n[Turns]\n${earlierConversationEnd}`
    return `${formatted.slice(0, -suffix.length)}\n${earlierConversationEnd}`
  }
  const composedText =
    callerSupplied && collapsed.length === 0
      ? summary
      : render(collapsed).slice(0, -earlierConversationEnd.length - 1)
  let handoff = render(parts)
  if (transcriptPath !== null)
    handoff = `${handoff.slice(0, -earlierConversationEnd.length)}Transcript JSONL: ${transcriptPath}\n${earlierConversationEnd}`
  return { composedText, handoff }
}

type SummaryHost = Pick<
  ReturnType<typeof createKeeperHost>,
  | 'readHistory'
  | 'sessionSnapshot'
  | 'send'
  | 'interactiveRequest'
  | 'createSession'
  | 'ensureAgent'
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
      'historySnapshot' | 'historyPages' | 'readTurnIndexRow' | 'saveTurnIndex'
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

const reportScratch = (
  report: SummaryOptions['report'],
  diagnostic: Diagnostic
): void => {
  try {
    report?.(diagnostic)
  } catch {
    // A cleanup observer cannot change whether the summary succeeds.
  }
}

const cleanupScratch = async (
  host: SummaryHost,
  scratchId: SessionId,
  operationId: string,
  report: SummaryOptions['report'],
  readSummaryUsage?: () => CompactedEntry['summaryUsage']
): Promise<CompactedEntry['summaryUsage']> => {
  try {
    const deletion = await host.deleteScratch({ scratchId, operationId })
    if ('refused' in deletion) throw new Error(deletion.refused.message)
    if (deletion.status === 'unknown')
      throw new Error('The vendor deletion outcome is unknown.')
  } catch (error) {
    reportScratch(report, {
      message: `Summarizer vendor scratch ${scratchId} could not be deleted: ${failureText(error)}`,
      sessionId: scratchId,
      error
    })
  }
  let usage: CompactedEntry['summaryUsage']
  try {
    usage = readSummaryUsage?.()
  } catch (error) {
    reportScratch(report, {
      message: `Summarizer usage could not be read: ${failureText(error)}`,
      sessionId: scratchId,
      error
    })
  }
  try {
    const result = await host.deleteSession({ sessionId: scratchId })
    if ('refused' in result) throw new Error(result.refused.message)
    return usage
  } catch (error) {
    reportScratch(report, {
      message: `Temporary summarizer session ${scratchId} could not be deleted: ${failureText(error)}`,
      sessionId: scratchId,
      error
    })
    return undefined
  }
}

const generateSummary = async (
  host: SummaryHost,
  input: SummarizeRequest,
  options: SummaryOptions,
  view: ReturnType<typeof projectHistory>,
  plan: Pick<
    ReturnType<typeof planSummary>,
    'slice' | 'throughEventId' | 'pivotUserPreview' | 'collapsedLastItem'
  >,
  operationId: string,
  /** Set for summarizeRange, which never starts the source agent. */
  range?: { words: number; whole: boolean; fallback?: false; pinned?: true }
): Promise<{
  summary: string
  expected: typeof view.expected
  summaryUsage: CompactedEntry['summaryUsage']
}> => {
  const sessionId = input.sessionId as SessionId
  const { definition, bindingId } = view
  let { expected } = view
  const prompt = (sliceText?: string) =>
    buildSummarizerPrompt({
      startsAt:
        input.direction === 'up' || range?.whole === true
          ? null
          : plan.pivotUserPreview,
      ...(range !== undefined
        ? {
            instructions: `Use at most ${range.words} words.`
          }
        : input.instructions === undefined
          ? {}
          : { instructions: input.instructions }),
      ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
      ...(sliceText === undefined ? {} : { sliceText })
    })
  let summaryUsage: CompactedEntry['summaryUsage']
  const scratch = async (
    target: ConversationTarget,
    text: string,
    start?: NonNullable<Parameters<SummaryHost['createSession']>[0]['start']>
  ) => {
    const id = createId() as SessionId
    let created = false
    let reply = ''
    const readUsage = () => {
      const events = sharedEntries(
        id,
        host.readHistory({ sessionId: id, raw: false }),
        false
      )
      const byTurn = new Map<string, Extract<LogEntry, { type: 'usage' }>>()
      for (const event of events)
        if (event.type === 'usage') byTurn.set(event.turnId, event)
      const records = [...byTurn.values()].map(event => ({
        model: event.model,
        ...(event.modelName === undefined
          ? {}
          : { modelName: event.modelName }),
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
      if (records.length > 0) return { provider: target.providerId, records }
      return undefined
    }
    try {
      await host.createSession(
        {
          ...target,
          sessionId: id,
          scratch: { sourceSessionId: sessionId, operationId },
          ...(start === undefined ? {} : { start })
        },
        range !== undefined
      )
      created = true
      reply = await ask(host, { sessionId: id, text }, options.signal, true)
      return reply
    } finally {
      if (created)
        summaryUsage = await host.cleanupWork(() =>
          cleanupScratch(
            host,
            id,
            operationId,
            options.report === undefined
              ? undefined
              : diagnostic =>
                  options.report?.({
                    ...diagnostic,
                    provider: target.providerId
                  }),
            reply.length === 0 ? undefined : readUsage
          )
        )
    }
  }

  const generate = async (): Promise<string> => {
    const override = summaryOverride(input)
    if (override !== undefined) return override
    if (typeof input.summarizer === 'function')
      return input.summarizer(plan.slice)
    const custom = input.summarizer
    if (
      view.resume !== undefined &&
      (range === undefined || !host.sessionSnapshot({ sessionId }).agentGone) &&
      host.sessionSnapshot({ sessionId, view: true }).pendingHandoff == null &&
      custom?.provider === undefined &&
      custom?.model === undefined &&
      custom?.settings === undefined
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
          // The fork needs a running agent, and starting one gives the session
          // a new incarnation. The history must still be the one planned from.
          if (
            range !== undefined &&
            host.sessionSnapshot({ sessionId }).agentGone
          )
            throw new Error('The source agent is no longer running.')
          const available =
            range === undefined
              ? await host.cleanupWork(() => host.ensureAgent(sessionId))
              : { ok: true as const }
          // Starting the source agent can give it a new incarnation. A window
          // already pinned its expected revision to one snapshot, and reading
          // the whole log again would replace that with a later one.
          if (range?.pinned !== true) {
            const latest = projectHistory(
              sessionId,
              host.readHistory({ sessionId, raw: false })
            )
            if (Handoff.through(latest.entries) === plan.throughEventId)
              expected = latest.expected
          }
          if ('refused' in available)
            throw operationFailure(available.refused, {
              sessionId,
              cause: available.refused
            })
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
    return scratch(target, prompt(formatSliceForPrompt(plan.slice)))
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

export type SummarizeRangeInput = {
  sessionId: string
  signal?: AbortSignal
  above?: { messageId: string } | undefined
  below?: { messageId: string } | undefined
  words?: number | undefined
  /** Replace the complete request sent to the summarizer. */
  prompt?: string | undefined
  /** Do not start a fresh summarizer if the source cannot be forked. */
  fallback?: false | undefined
}

export const summarizeRangeResultSchema = z.union([
  z.object({ text: z.string() }),
  z.object({ text: z.null(), reason: z.string(), failure: failureDataSchema })
])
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
  if (
    historySnapshot === undefined ||
    historyPages === undefined ||
    readTurnIndexRow === undefined ||
    saveTurnIndex === undefined
  )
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
 * A projectHistory-shaped view of a message window. When a fork is possible
 * and the window stops short of the log, the tail is folded only far enough
 * to learn the binding and the handoff's through-id.
 */
const viewFromWindow = (
  host: IndexHost,
  sessionId: SessionId,
  part: TurnReadWindow,
  snapshot: ReturnType<IndexHost['historySnapshot']>
): {
  view: ReturnType<typeof projectHistory>
  throughEventId: string | undefined
} => {
  let bindingId = part.bindingId
  let throughEventId: string | undefined
  // A warm index already folded this snapshot: its tail binding and its
  // settings. Decoding every page again would re-read the log the window
  // did not need.
  if (part.settings !== undefined && part.tailBindingId !== undefined) {
    return {
      throughEventId,
      view: {
        entries: part.entries,
        cursors: new Map(),
        initialBindingId: (part.initialBindingId ??
          snapshot.definition
            .incarnation) as typeof snapshot.definition.incarnation,
        bindingId: part.coversEnd ? part.bindingId : part.tailBindingId,
        resume: snapshot.resume,
        expected: {
          incarnation: snapshot.definition.incarnation,
          historyRevision: snapshot.historyRevision
        },
        definition: {
          ...part.definition,
          settings: part.settings
        }
      }
    }
  }
  // One pass over this snapshot. Settings keep only the current
  // incarnation's rows. The tail is projected, not stored: the fork needs
  // its binding and the last conversation event, not the entries themselves.
  const settingsRows: HistoryEntry<JsonValue>[] = []
  const incarnation = snapshot.definition.incarnation
  const foldTail =
    !part.coversEnd && snapshot.resume !== undefined && part.cursor !== null
  const projection = foldTail ? structuredClone(part.projection) : undefined
  const pages = host.historyPages(snapshot, { raw: false })
  try {
    for (const page of pages) {
      for (const row of page) {
        if (row.incarnation !== incarnation) settingsRows.length = 0
        else settingsRows.push(row)
      }
      const cursor = part.cursor
      if (projection === undefined || cursor === null) continue
      const fresh = page.filter(row => row.cursor.entry > cursor)
      if (fresh.length === 0) continue
      const folded = projectHistory(
        sessionId,
        {
          entries: fresh,
          historyRevision: snapshot.historyRevision,
          definition: snapshot.definition,
          resume: snapshot.resume
        },
        projection
      )
      for (const entry of folded.entries)
        if (isConversationEvent(entry.type)) throughEventId = entry.id
    }
  } finally {
    pages.return(undefined)
  }
  if (projection !== undefined) bindingId = projection.bindingId ?? bindingId
  return {
    throughEventId,
    view: {
      entries: part.entries,
      cursors: new Map(),
      // A checkpoint stores the id as text. It is the incarnation the window
      // started in, or the session's own when the window has none.
      initialBindingId: (part.initialBindingId ??
        snapshot.definition
          .incarnation) as typeof snapshot.definition.incarnation,
      bindingId,
      resume: snapshot.resume,
      expected: {
        incarnation: snapshot.definition.incarnation,
        historyRevision: snapshot.historyRevision
      },
      definition: {
        ...part.definition,
        settings: configuredSessionSettings({
          definition: snapshot.definition,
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
  const words = input.words ?? 300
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
      : viewFromWindow(indexed, sessionId, window, snapshot)
  const view =
    viewed?.view ??
    projectHistory(sessionId, host.readHistory({ sessionId, raw: false }))
  const index =
    window?.index ?? TurnIndex.build(view.entries, view.initialBindingId)
  const active = TurnIndex.activeItems(view.entries, { index })
  const first = active.find(item => item.kind === 'turn')
  const visibleFrom =
    fromTurn !== undefined &&
    active.some(item => item.kind === 'turn' && item.turn.id === fromTurn)
      ? fromTurn
      : undefined
  const summaryIds = unique(
    index.items.flatMap(({ item }) =>
      item.kind === 'compaction' ? item.collapsedTurnIds : []
    )
  )
  const whole =
    input.above === undefined &&
    input.below === undefined &&
    visibleFrom === undefined
  const summaryOnly = whole && first === undefined && summaryIds.length > 0
  const message =
    boundary === undefined
      ? undefined
      : view.entries.find(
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
  const byId = new Map(view.entries.map(entry => [entry.id, entry]))
  const plan: Pick<
    ReturnType<typeof planSummary>,
    'slice' | 'throughEventId' | 'pivotUserPreview' | 'collapsedLastItem'
  > = summaryOnly
    ? {
        throughEventId: Handoff.through(view.entries)!,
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
    : planSummary(
        summaryInput,
        view.entries,
        view.initialBindingId,
        whole,
        window === undefined
          ? undefined
          : { offset: window.offset, index: window.index }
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
        words,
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

  const view = projectHistory(
    sessionId,
    host.readHistory({ sessionId, raw: false })
  )
  if (!host.sessionSnapshot({ sessionId }).idle)
    throw new HyperFailure(
      'invalid-request',
      'A running turn, question, or approval prevents summarizing.',
      { sessionId }
    )
  const unfinished = unfinishedWork(host, sessionId, 'summarizing')
  if (unfinished !== undefined) throw unfinished
  const plan = planSummary(input, view.entries, view.initialBindingId)
  const { definition, bindingId } = view
  let { expected } = view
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
  expected = generated.expected
  const { summary, summaryUsage } = generated

  const last = plan.keptLastItem
  const point =
    input.direction === 'down' &&
    view.resume !== undefined &&
    last?.kind === 'turn' &&
    last.turn.bindingId === bindingId &&
    last.turn.vendorTurnId !== null
      ? { kind: 'through-turn' as const, turnId: last.turn.vendorTurnId }
      : undefined
  const compactionId = createId()
  const transcriptPath =
    input.writeTranscriptFile === false
      ? null
      : await writeSummaryTranscript({
          sessionDirectory: options.sessionDirectory(sessionId),
          compactionId,
          collapsedTurns: plan.slice.collapsedTurns,
          lines: plan.transcriptLines
        })
  const compacted = await replacement.apply(point, (id, mode) => {
    const nativePrefix = mode.kind === 'fork'
    const { composedText, handoff } = summaryHandoff(
      input,
      plan,
      summary,
      transcriptPath,
      nativePrefix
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
        expected: sameHistoryAfterFork(
          host,
          sessionId,
          expected,
          plan.throughEventId
        ),
        mode,
        historyChange: conversationChange(id, fingerprint, marker),
        firstPrompt: { text: handoff }
      }
    }
  })
  return summarizeResultOf(compacted)
}
