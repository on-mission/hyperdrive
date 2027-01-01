import { z } from 'zod'
import { identifierSchema } from '../events/id.js'
import { jsonValueSchema } from '../events/json.js'
import { type NamedModel, namedModelSchema } from '../events/model-name.js'
import {
  instantSchema,
  type LogEntry,
  toolStatusSchema,
  turnOutcomeSchema,
  turnStartedBySchema
} from '../events/schema.js'
import { TurnId } from '../events/turn-id.js'
import type { SessionId } from '../events/values.js'
import { HyperFailure } from '../failure.js'
import type { createKeeperHost } from '../host/host.js'
import { projectHistoryInPages, readOneEpoch } from './history.js'
import {
  type ConversationItem,
  conversationItemSchema,
  itemSources
} from './items.js'
import {
  type ActiveLogItem,
  type IndexedConversationItem,
  type IndexedTurn,
  TurnIndex,
  type TurnIndexResult
} from './turn-index.js'
import {
  extendTurnIndex,
  foregroundTurnIndex,
  readTurnWindow,
  type TurnIndexDiagnostic,
  type TurnReadWindow,
  tryTurnWindow,
  turnOfMessage
} from './turn-index-cache.js'

type Message = Omit<
  Extract<ConversationItem, { kind: 'message' }>,
  'kind' | 'turnId'
>
type Answer = Omit<
  Extract<ConversationItem, { kind: 'answer' }>,
  'kind' | 'turnId'
>
type Request = Extract<ConversationItem, { kind: 'question' | 'approval' }>
type Decision = Extract<ConversationItem, { kind: 'decision' }>
/** What `readTurns()` takes. With no range it reads the whole conversation. */
export type ReadTurnsInput = {
  sessionId: string
  above?: { messageId: string } | undefined
  below?: { messageId: string } | undefined
  after?: string | undefined
  original?: boolean | undefined
  /** Include the saved arguments and result on tool summaries. */
  toolDetails?: boolean | undefined
  /** The parts from this turn on; with `original`, a turn before any summary. */
  fromTurn?: TurnId | undefined
  /** The parts through this turn; with `original`, a turn before any summary. */
  toTurn?: TurnId | undefined
  signal?: AbortSignal | undefined
}
const messageSchema = conversationItemSchema.options[0].omit({
  kind: true,
  turnId: true
})
const answerSchema = conversationItemSchema.options[1].omit({
  kind: true,
  turnId: true
})
const turnPartSchema = z.object({
  kind: z.literal('turn'),
  id: TurnId.schema,
  /** The `turnId` this turn's saved entries carry: from `turn.started`, else its first tagged entry. Null when the vendor gave none. */
  vendorTurnId: z.string().min(1).nullable(),
  startedBy: turnStartedBySchema.nullable(),
  outcome: turnOutcomeSchema.nullable(),
  model: namedModelSchema.nullable(),
  startedAt: instantSchema,
  endedAt: instantSchema.nullable(),
  messages: z.array(messageSchema),
  first: messageSchema.nullable(),
  answers: z.array(answerSchema),
  final: answerSchema.nullable(),
  requests: z.array(
    z.object({
      request: z
        .union([
          conversationItemSchema.options[2],
          conversationItemSchema.options[3]
        ])
        .nullable(),
      decision: conversationItemSchema.options[4].nullable(),
      requestEarlier: z.literal(true).optional()
    })
  ),
  tools: z.array(
    z.object({
      name: z.string(),
      status: z.union([toolStatusSchema, z.literal('running')]),
      exitCode: z.number().optional(),
      files: z.array(z.string()),
      details: z
        .object({
          arguments: z.string(),
          result: jsonValueSchema.optional(),
          position: z.number().int().nonnegative()
        })
        .optional()
    })
  ),
  harnessSummary: z.string().nullable(),
  continued: z.literal(true).optional()
})
const partSchema = z.discriminatedUnion('kind', [
  turnPartSchema,
  z.object({
    kind: z.literal('summary'),
    replaces: z.array(TurnId.schema),
    text: z.string()
  }),
  z.object({ kind: z.literal('harness-summary'), text: z.string() }),
  z.object({
    kind: z.literal('between'),
    items: z.array(conversationItemSchema)
  })
])
export const conversationPartSchema = partSchema.and(
  z.object({ throughEntryId: identifierSchema })
)
/**
 * One turn as `readTurns()` yields it.
 *
 * @useDeclaredType
 */
export type TurnPart = z.infer<typeof turnPartSchema> & {
  throughEntryId: string
}
/**
 * One part `readTurns()` yields: a turn, a summary, or what lies between
 * turns.
 *
 * @useDeclaredType
 */
export type ConversationPart = z.infer<typeof conversationPartSchema>

type Host = Pick<
  ReturnType<typeof createKeeperHost>,
  'historySnapshot' | 'historyPages' | 'guardHistoryEpoch' | 'prepareHistory'
> &
  Partial<
    Pick<
      ReturnType<typeof createKeeperHost>,
      'readTurnIndexRow' | 'saveTurnIndex'
    >
  > & { requestTurnIndex?(sessionId: SessionId): void }

type Names = (provider: string, model: string) => NamedModel

type Positioned = {
  position: number
  through: number
  make: () =>
    | z.infer<typeof partSchema>
    | Generator<undefined, z.infer<typeof partSchema>>
}
const latestItemPosition = (item: IndexedConversationItem): number =>
  item.reboundAt ?? item.position

const itemTypes = new Set<string>(Object.values(itemSources).flat())
/** A summary of the conversation or a turn, not of a helper's own work. */
export const summaryNotice = (
  entry: LogEntry
): entry is Extract<LogEntry, { type: 'notice' }> =>
  entry.type === 'notice' &&
  entry.kind !== undefined &&
  entry.helperId === undefined
const cursorEntry = (entry: LogEntry): boolean =>
  entry.type === 'text.completed' && entry.helperId !== undefined
    ? false
    : itemTypes.has(entry.type) ||
      [
        'turn.started',
        'turn.completed',
        'tool.started',
        'tool.completed',
        'usage'
      ].includes(entry.type) ||
      summaryNotice(entry)

const turnsFromWindow = (
  part: TurnReadWindow,
  input: ReadTurnsInput,
  name: Names
) =>
  turnsFromEntries(
    part.entries,
    part.initialBindingId,
    part.definition,
    input,
    name,
    false,
    undefined,
    {
      offset: part.offset,
      index: part.index,
      facts: part.facts,
      visibleOutside: part.visibleOutside
    }
  )

/** Pass the throughEntryId of the last part of a finished read to after to get everything saved since. If you stop a read early while turns overlap, items of turns not yet yielded may be skipped; read to the end, or read again without after. readConversation and read retain exact cross-turn order. */
export async function* readTurns(
  host: Host,
  input: ReadTurnsInput,
  name: Names,
  report?: (message: string, entryId: string) => void,
  diagnose?: (diagnostic: TurnIndexDiagnostic) => void
): AsyncGenerator<ConversationPart> {
  if (input.signal?.aborted)
    throw new HyperFailure('cancelled', 'The reader left.')
  if (
    (input.above !== undefined && input.below !== undefined) ||
    (input.after !== undefined &&
      (input.above !== undefined || input.below !== undefined))
  )
    throw new HyperFailure(
      'invalid-request',
      'Choose only one of above, below, or after.'
    )
  const ranged = input.fromTurn !== undefined || input.toTurn !== undefined
  if (
    ranged &&
    (input.above !== undefined ||
      input.below !== undefined ||
      input.after !== undefined)
  )
    throw new HyperFailure(
      'invalid-request',
      'A turn range goes without above, below, or after.'
    )
  // A turn range reads only the part of the log it needs, from the turn
  // index, unless only the whole read can answer it exactly.
  const { readTurnIndexRow, saveTurnIndex } = host
  if (
    ranged &&
    input.original !== true &&
    readTurnIndexRow !== undefined &&
    saveTurnIndex !== undefined
  ) {
    const part = await tryTurnWindow(
      { ...host, readTurnIndexRow, saveTurnIndex },
      input.sessionId,
      { fromTurn: input.fromTurn, toTurn: input.toTurn },
      {
        name,
        diagnose,
        ...(input.signal === undefined ? {} : { signal: input.signal })
      }
    )
    if (part !== undefined) {
      yield* turnsFromWindow(part, input, name)
      return
    }
  }
  // above/below names a message. Its turn comes from the index head, and the
  // same window a turn range uses then frames it. A message the head does
  // not know, or a window it cannot answer exactly, reads the whole log.
  const target = input.above ?? input.below
  if (
    target !== undefined &&
    readTurnIndexRow !== undefined &&
    saveTurnIndex !== undefined
  ) {
    const indexing = foregroundTurnIndex({
      ...host,
      readTurnIndexRow,
      saveTurnIndex
    })
    const options = {
      name,
      ...(input.signal === undefined ? {} : { signal: input.signal })
    }
    try {
      const part = await readOneEpoch(
        indexing,
        input.sessionId as SessionId,
        async at => {
          const head = await extendTurnIndex(indexing, input.sessionId, {
            ...options,
            at
          })
          const turn = turnOfMessage(head, target.messageId)
          return turn === undefined
            ? undefined
            : readTurnWindow(
                indexing,
                input.sessionId,
                input.below === undefined
                  ? { toTurn: turn }
                  : { fromTurn: turn },
                { ...options, at, head }
              )
        }
      )
      if (part !== undefined) {
        yield* turnsFromWindow(part, input, name)
        return
      }
    } catch (error) {
      if (
        input.signal?.aborted === true ||
        (error instanceof HyperFailure && error.kind === 'cancelled')
      )
        throw error
      try {
        diagnose?.({
          message: `The turn index could not be used, so the whole log was read: ${
            error instanceof Error ? error.message : String(error)
          }`,
          sessionId: input.sessionId,
          error
        })
      } catch {
        // Reporting is an observer.
      }
    }
  }
  const view = await projectHistoryInPages(
    host,
    input.sessionId,
    report,
    input.signal
  )
  yield* turnsFromEntries(
    view.entries,
    view.initialBindingId,
    view.definition,
    input,
    name
  )
}

type TurnRefId = IndexedTurn['id']

/** What the per-turn facts pass carries past a point in the log. */
export type TurnFactsCheckpoint = {
  readonly model: NamedModel
  readonly vendorTurns: readonly (readonly [string, TurnRefId])[]
  readonly openTools: readonly (readonly [string, string])[]
  readonly active: TurnRefId | null
  /** Whether the active turn's vendor id is known yet. */
  readonly activeTagged: boolean
}

/**
 * The facts a turn's part shows that come from entries around it: its
 * model, the last entry it shows, its harness summary and how its tools
 * ended. Fed the log in order; `checkpoint` is what a pass restored from it
 * needs to go on, and such a pass holds the facts from that point on.
 */
export const turnFacts = (input: {
  start: ReadonlyMap<string, { readonly id: TurnRefId }>
  visibleIds: { has: (id: string) => boolean }
  model: NamedModel
  name: Names
  from?: TurnFactsCheckpoint
}) => {
  const carried =
    input.from === undefined ? undefined : structuredClone(input.from)
  let model = carried?.model ?? input.model
  const vendorTurns = new Map<string, TurnRefId>(carried?.vendorTurns ?? [])
  const openTools = new Map<string, string>(carried?.openTools ?? [])
  let active: TurnRefId | null = carried?.active ?? null
  let activeTagged = carried?.activeTagged ?? false
  const turnModels = new Map<TurnRefId, NamedModel>()
  const latestPosition = new Map<TurnRefId, number>()
  const summaries = new Map<TurnRefId, { text: string; position: number }>()
  const unattachedSummaries = new Set<number>()
  const completedTools = new Map<
    string,
    Extract<LogEntry, { type: 'tool.completed' }>
  >()
  const push = (entry: LogEntry, position: number): void => {
    if (entry.type === 'session.started')
      model = entry.modelName ?? input.name(entry.provider, entry.model)
    if (entry.type === 'session.switched')
      model = input.name(entry.to.provider, entry.to.model)
    if (
      entry.type === 'session.forked' ||
      entry.type === 'session.switched' ||
      entry.type === 'session.rebound' ||
      entry.type === 'session.restored' ||
      entry.type === 'session.compacted'
    ) {
      vendorTurns.clear()
      openTools.clear()
    }
    if (entry.type === 'turn.started') {
      const started = input.start.get(entry.id) ?? null
      active = started?.id ?? null
      activeTagged = false
      if (started !== null) turnModels.set(started.id, model)
    }
    // A turn's vendor id is learned from its first tagged entry, as the
    // turn index learns it, so a pass fed in order needs nothing later.
    if (active !== null && !activeTagged && entry.turnId != null) {
      activeTagged = true
      vendorTurns.set(entry.turnId, active)
    }
    // undefined: a vendor turn this pass does not know; null: no turn.
    const turn: TurnRefId | null | undefined =
      entry.turnId == null ? active : vendorTurns.get(entry.turnId)
    if (
      turn != null &&
      cursorEntry(entry) &&
      (!itemTypes.has(entry.type) || input.visibleIds.has(entry.id))
    )
      latestPosition.set(turn, position)
    if (entry.type === 'tool.started' || entry.type === 'tool.completed') {
      const key = JSON.stringify([turn ?? null, entry.toolCallId])
      if (entry.type === 'tool.started') openTools.set(key, entry.id)
      else {
        const started = openTools.get(key)
        if (started !== undefined) completedTools.set(started, entry)
      }
    }
    if (entry.type === 'usage' && entry.modelName != null && turn != null)
      turnModels.set(turn, entry.modelName)
    if (summaryNotice(entry) && entry.kind === 'turn-summary' && turn != null)
      summaries.set(turn, { text: entry.message, position })
    if (summaryNotice(entry) && entry.kind === 'turn-summary' && turn == null)
      unattachedSummaries.add(position)
    if (entry.type === 'turn.completed' && turn === active) active = null
  }
  const checkpoint = (): TurnFactsCheckpoint =>
    structuredClone({
      model,
      vendorTurns: [...vendorTurns],
      openTools: [...openTools],
      active,
      activeTagged
    })
  return {
    push,
    checkpoint,
    turnModels,
    latestPosition,
    summaries,
    unattachedSummaries,
    completedTools
  }
}

/** A part of the log read from a turn index checkpoint, and the passes restored there. */
export type TurnWindow = {
  offset: number
  index: TurnIndexResult
  /** Undefined when the part begins at the log's start. */
  facts: TurnFactsCheckpoint | undefined
  /** Turns the whole log shows; those begun outside the part count as shown. */
  visibleOutside: ReadonlySet<IndexedTurn['id']>
}

export type PreparedTurns = {
  byId: ReadonlyMap<string, LogEntry>
  positions: ReadonlyMap<string, number>
  index: TurnIndexResult
  visibleTurns: readonly ActiveLogItem[]
}

export function* turnsFromEntries(
  ...args: Parameters<typeof turnsFromEntriesInSteps>
): Generator<ConversationPart> {
  for (const part of turnsFromEntriesInSteps(...args))
    if (part !== undefined) yield part.part
}

/** A part of a conversation, and where in the log it begins. */
export type PlacedPart = { position: number; part: ConversationPart }

/** The same projection used by readTurns, for internal handoff planning. */
export function* turnsFromEntriesInSteps(
  entries: readonly LogEntry[],
  initialBindingId: string | null,
  definition: { providerId: string; settings: Record<string, unknown> },
  input: ReadTurnsInput,
  name: Names,
  allowAnyAfter = false,
  range?: { above?: IndexedTurn['id']; below?: IndexedTurn['id'] },
  windowed?: TurnWindow,
  prepared?: PreparedTurns
): Generator<PlacedPart | undefined> {
  const cooperative = prepared !== undefined
  // A window is a part of the log read from a turn index checkpoint: its
  // entries begin at `offset`, and the index and facts go on from there.
  const offset = windowed?.offset ?? 0
  const index =
    prepared?.index ??
    windowed?.index ??
    TurnIndex.build(entries, initialBindingId)
  const byId =
    prepared?.byId ?? new Map(entries.map(entry => [entry.id, entry]))
  const positions =
    prepared?.positions ??
    new Map(entries.map((entry, position) => [entry.id, offset + position]))
  const entryAt = (position: number) => entries[position - offset]
  const start = new Map<string, IndexedTurn>()
  const turnMap = new Map<TurnRefId, IndexedTurn>()
  const turnNumbers = new Map<TurnRefId, number>()
  for (const [position, turn] of index.turns.entries()) {
    start.set(turn.started, turn)
    turnMap.set(turn.id, turn)
    turnNumbers.set(turn.id, position)
    if (cooperative) yield
  }
  let anchor = -1
  if (input.after !== undefined) {
    anchor = positions.get(input.after) ?? -1
    if (
      anchor < 0 ||
      (!allowAnyAfter &&
        !index.reboundPositions.has(anchor) &&
        !cursorEntry(entryAt(anchor)!))
    )
      throw new HyperFailure(
        'invalid-request',
        'The id is not a conversation entry.'
      )
  }
  const expand = (
    items: readonly IndexedConversationItem[]
  ): IndexedConversationItem[] =>
    items.flatMap(item =>
      input.original && item.item.kind === 'compaction' && item.replaced?.length
        ? expand(item.replaced)
        : [item]
    )
  const indexedItems = input.original ? expand(index.items) : index.items
  const visibleIds = new Set<string>()
  for (const { item } of indexedItems) {
    visibleIds.add(item.id)
    if (cooperative) yield
  }
  const visibleTurns =
    prepared?.visibleTurns ?? TurnIndex.activeItems(entries, { index })
  const turnIds = new Set<IndexedTurn['id']>()
  for (const item of visibleTurns) {
    if (cooperative) yield
    if (item.kind === 'turn') turnIds.add(item.turn.id)
    else if (input.original)
      for (const id of item.compaction.collapsedTurnIds) turnIds.add(id)
  }
  // Turns begun outside a window that the whole log shows: an item there
  // late for one of them belongs to it, not between turns.
  for (const id of windowed?.visibleOutside ?? [])
    if (!turnMap.has(id)) turnIds.add(id)
  // A recursively replaced summary can name turns that a later summary omitted.
  if (input.original)
    for (const indexed of indexedItems)
      if (indexed.turn !== null) turnIds.add(indexed.turn.id)
  const groups = new Map<IndexedTurn['id'], IndexedConversationItem[]>()
  const requestById = new Map<string, Request>()
  const collectRequests = function* (
    items: readonly IndexedConversationItem[]
  ): Generator<undefined> {
    for (const indexed of items) {
      if (indexed.item.kind === 'question' || indexed.item.kind === 'approval')
        requestById.set(indexed.item.id, indexed.item)
      if (cooperative) yield
      if (indexed.replaced !== undefined)
        yield* collectRequests(indexed.replaced)
    }
  }
  if (!cooperative) yield* collectRequests(index.items)
  for (const indexed of indexedItems) {
    if (cooperative) yield
    if (indexed.turn !== null && turnIds.has(indexed.turn.id)) {
      const group = groups.get(indexed.turn.id) ?? []
      group.push(indexed)
      groups.set(indexed.turn.id, group)
    }
  }
  let pivot: IndexedTurn['id'] | undefined = range?.above ?? range?.below
  const above = input.above !== undefined || range?.above !== undefined
  const below = input.below !== undefined || range?.below !== undefined
  const target = input.above ?? input.below
  if (target !== undefined) {
    const message = entries.find(
      entry =>
        entry.type === 'message.user' &&
        (entry.id === target.messageId || entry.messageId === target.messageId)
    )
    pivot =
      message === undefined
        ? undefined
        : indexedItems.find(item => item.item.id === message.id)?.turn?.id
    if (pivot === undefined || !turnIds.has(pivot))
      throw new HyperFailure(
        'invalid-request',
        'The message has no turn in this conversation.'
      )
  }
  const pivotIndex =
    pivot === undefined ? -1 : index.turns.findIndex(turn => turn.id === pivot)
  const pivotPosition =
    pivot === undefined
      ? 0
      : (positions.get(turnMap.get(pivot)?.started ?? '') ?? 0)
  // fromTurn/toTurn select as readConversation does: the visible turns and
  // summaries from the first named one through the last, by visible id (a
  // summary stands under its collapsedTurns.from), and turnless items in the
  // window from the first selected one's start to the next visible one's
  // start, each end open when it is the first or last. With `original`, the
  // visible turns are the ones this read would show, summaries expanded.
  const ranged = input.fromTurn !== undefined || input.toTurn !== undefined
  const chosen = new Set<IndexedTurn['id']>()
  const summaryTurn = new Map<string, IndexedTurn['id']>()
  const window = { start: -Infinity, end: Infinity }
  if (ranged) {
    const startOf = (id: IndexedTurn['id']): number =>
      positions.get(turnMap.get(id)?.started ?? '') ?? -1
    const visible: IndexedTurn['id'][] = input.original
      ? index.turns.filter(turn => turnIds.has(turn.id)).map(turn => turn.id)
      : visibleTurns.map(item => {
          if (item.kind === 'turn') return item.turn.id
          summaryTurn.set(
            item.compaction.id,
            item.compaction.collapsedTurns.from
          )
          return item.compaction.collapsedTurns.from
        })
    const first =
      input.fromTurn === undefined ? 0 : visible.indexOf(input.fromTurn)
    const last =
      input.toTurn === undefined
        ? visible.length - 1
        : visible.indexOf(input.toTurn)
    if (first < 0 || (input.toTurn !== undefined && last < 0))
      throw new HyperFailure(
        'invalid-request',
        'The requested turn is outside this conversation.'
      )
    if (last < first) window.end = window.start
    else {
      for (const id of visible.slice(first, last + 1)) chosen.add(id)
      const next = visible[last + 1]
      window.start = first === 0 ? -Infinity : startOf(visible[first]!)
      window.end = next === undefined ? Infinity : startOf(next)
    }
  }
  const inPosition = (position: number): boolean =>
    position >= window.start &&
    position < window.end &&
    (above
      ? position < pivotPosition
      : below
        ? position >= pivotPosition
        : true)
  const selected = (turn: IndexedTurn): boolean => {
    if (ranged) return chosen.has(turn.id)
    const n = turnNumbers.get(turn.id) ?? -1
    return above ? n < pivotIndex : below ? n >= pivotIndex : true
  }
  const facts = turnFacts({
    start,
    visibleIds,
    model: name(
      definition.providerId,
      typeof definition.settings['model'] === 'string'
        ? definition.settings['model']
        : 'unknown'
    ),
    name,
    ...(windowed?.facts === undefined ? {} : { from: windowed.facts })
  })
  for (const [position, entry] of entries.entries()) {
    facts.push(entry, offset + position)
    if (cooperative) yield
  }
  const {
    turnModels,
    latestPosition,
    summaries,
    unattachedSummaries,
    completedTools
  } = facts
  const parts: Positioned[] = []
  for (const turn of index.turns) {
    if (cooperative) yield
    if (!turnIds.has(turn.id) || !selected(turn)) continue
    const started = byId.get(turn.started)
    if (started?.type !== 'turn.started') continue
    const completed =
      turn.completed === null ? undefined : byId.get(turn.completed)
    const turnItems = groups.get(turn.id) ?? []
    const turnPosition = positions.get(turn.started) ?? 0
    if (
      input.after !== undefined &&
      !turnItems.some(item => latestItemPosition(item) > anchor) &&
      (latestPosition.get(turn.id) ?? -1) <= anchor
    )
      continue
    parts.push({
      position: turnPosition,
      through: turnItems.reduce(
        (last, item) => Math.max(last, latestItemPosition(item)),
        latestPosition.get(turn.id) ?? turnPosition
      ),
      make: function* () {
        const messages: Message[] = []
        const answers: Answer[] = []
        const requests: {
          request: Request | null
          decision: Decision | null
          requestEarlier?: true
        }[] = []
        for (const indexed of turnItems) {
          if (cooperative) yield
          if (latestItemPosition(indexed) <= anchor) continue
          const { item } = indexed
          if (item.kind === 'message') {
            const { kind: _kind, turnId: _turnId, ...message } = item
            messages.push(message)
          } else if (item.kind === 'answer') {
            const { kind: _kind, turnId: _turnId, ...answer } = item
            answers.push(answer)
          } else if (cooperative) continue
          else if (item.kind === 'question' || item.kind === 'approval')
            requests.push({ request: item, decision: null })
          else if (item.kind === 'decision') {
            const request = requests.find(
              request => request.request?.id === item.of && item.of !== null
            )
            if (request !== undefined) request.decision = item
            else {
              const earlier =
                item.of === null ? undefined : requestById.get(item.of)
              requests.push({
                request: earlier ?? null,
                decision: item,
                ...(earlier !== undefined && earlier.turnId !== turn.id
                  ? { requestEarlier: true as const }
                  : {})
              })
            }
          }
        }
        const tools: z.infer<typeof turnPartSchema>['tools'] = []
        for (const tool of cooperative && !input.toolDetails
          ? []
          : turn.tools) {
          if (cooperative) yield
          if (
            input.after !== undefined &&
            (positions.get(tool.started) ?? -1) <= anchor &&
            (tool.completed === null ||
              (positions.get(tool.completed) ?? -1) <= anchor) &&
            (positions.get(completedTools.get(tool.started)?.id ?? '') ?? -1) <=
              anchor
          )
            continue
          const opened = byId.get(tool.started)
          const ended =
            completedTools.get(tool.started) ??
            (tool.completed === null ? undefined : byId.get(tool.completed))
          tools.push({
            name: opened?.type === 'tool.started' ? opened.name : '',
            status: ended?.type === 'tool.completed' ? ended.status : 'running',
            ...(ended?.type === 'tool.completed' &&
            ended.status !== 'stopped' &&
            ended.exitCode !== undefined
              ? { exitCode: ended.exitCode }
              : {}),
            files: cooperative ? [] : TurnIndex.toolFiles(opened, ended),
            ...(input.toolDetails && opened?.type === 'tool.started'
              ? {
                  details: {
                    arguments: opened.input,
                    position: positions.get(tool.started) ?? turnPosition,
                    ...(ended?.type === 'tool.completed'
                      ? {
                          result:
                            ended.output === '' &&
                            ended.structured !== undefined
                              ? ended.structured
                              : ended.output
                        }
                      : {})
                  }
                }
              : {})
          })
        }
        return {
          kind: 'turn',
          id: turn.id,
          vendorTurnId: turn.vendorTurnId,
          startedBy: turn.startedBy,
          outcome:
            completed?.type === 'turn.completed' ? completed.outcome : null,
          model: turnModels.get(turn.id) ?? null,
          startedAt: started.at,
          endedAt: completed?.type === 'turn.completed' ? completed.at : null,
          messages,
          first: messages.find(message => message.id === turn.you) ?? null,
          answers,
          final: answers.at(-1) ?? null,
          requests,
          tools,
          harnessSummary:
            (summaries.get(turn.id)?.position ?? -1) > anchor
              ? (summaries.get(turn.id)?.text ?? null)
              : null,
          ...(turnPosition <= anchor ? { continued: true as const } : {})
        }
      }
    })
  }
  const presentationPosition = (item: IndexedConversationItem): number =>
    item.replaced?.[0] === undefined
      ? item.position
      : presentationPosition(item.replaced[0])
  for (const indexed of indexedItems) {
    if (cooperative) yield
    if (indexed.position <= anchor) continue
    if (indexed.item.kind === 'compaction') {
      const summary = indexed.item
      const position = presentationPosition(indexed)
      if (
        ranged
          ? !chosen.has(
              summaryTurn.get(summary.id) ?? ('' as IndexedTurn['id'])
            )
          : !inPosition(position)
      )
        continue
      parts.push({
        position,
        through: indexed.position,
        make: () => ({
          kind: 'summary',
          replaces: summary.collapsedTurnIds,
          text: summary.summary
        })
      })
    } else if (indexed.turn === null || !turnIds.has(indexed.turn.id)) {
      if (!inPosition(indexed.position)) continue
      parts.push({
        position: indexed.position,
        through: indexed.position,
        make: () => ({ kind: 'between', items: [indexed.item] })
      })
    }
  }
  for (const [at, entry] of entries.entries()) {
    if (cooperative) yield
    const position = offset + at
    if (
      summaryNotice(entry) &&
      (entry.kind === 'conversation-summary' ||
        unattachedSummaries.has(position)) &&
      position > anchor &&
      inPosition(position)
    )
      parts.push({
        position,
        through: position,
        make: () => ({ kind: 'harness-summary', text: entry.message })
      })
    // The harness's own summary of a compaction rides on its finish.
    else if (
      entry.type === 'compaction.finished' &&
      entry.summary !== undefined &&
      position > anchor &&
      inPosition(position)
    ) {
      const { summary } = entry
      parts.push({
        position,
        through: position,
        make: () => ({ kind: 'harness-summary', text: summary })
      })
    }
  }
  parts.sort((a, b) => a.position - b.position)
  let between: ConversationItem[] = []
  let betweenFrom = anchor
  let through = anchor
  for (const item of parts) {
    if (cooperative) yield
    if (input.signal?.aborted)
      throw new HyperFailure('cancelled', 'The reader left.')
    const made = item.make()
    const part = 'kind' in made ? made : yield* made
    if (part.kind === 'between') {
      through = Math.max(through, item.through)
      if (between.length === 0) betweenFrom = item.position
      between.push(...part.items)
    } else {
      if (between.length) {
        yield {
          position: betweenFrom,
          part: {
            kind: 'between',
            items: between,
            throughEntryId: entryAt(through)!.id
          }
        }
        between = []
        if (input.signal?.aborted)
          throw new HyperFailure('cancelled', 'The reader left.')
      }
      through = Math.max(through, item.through)
      yield {
        position: item.position,
        part: { ...part, throughEntryId: entryAt(through)!.id }
      }
    }
  }
  if (input.signal?.aborted)
    throw new HyperFailure('cancelled', 'The reader left.')
  if (between.length)
    yield {
      position: betweenFrom,
      part: {
        kind: 'between',
        items: between,
        throughEntryId: entryAt(through)!.id
      }
    }
}
