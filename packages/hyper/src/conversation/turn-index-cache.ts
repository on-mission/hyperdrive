import { randomUUID } from 'node:crypto'
import type { NamedModel } from '../events/model-name.js'
import type { LogEntry } from '../events/schema.js'
import { TurnId } from '../events/turn-id.js'
import type { SessionId, SessionSettings } from '../events/values.js'
import { HyperFailure } from '../failure.js'
import type { createKeeperHost } from '../host/host.js'
import { timeSlice } from '../host/time-slice.js'
import {
  createHistoryProjection,
  foldSnapshotSettings,
  projectHistory
} from './history.js'
import {
  measureRangeItem,
  type RangeFacts,
  type RangeHead,
  type RangeTurn,
  rangeBoundaries,
  rangeHeadSchema,
  rangeIndexVersion
} from './range-size.js'
import {
  type IndexedConversationItem,
  TurnIndex,
  type TurnIndexCheckpoint
} from './turn-index.js'
import { type TurnFactsCheckpoint, turnFacts } from './turns.js'

// The derived turn index: where each turn's entries lie in the projected
// log, what later compactions and restores cut, and a checkpoint of every
// pass a turn read needs at a fixed spacing, so a bounded read projects one
// checkpoint gap plus its range instead of the whole log. A cache in the
// session's root store, never a saved format: missing, stale or unreadable
// means rebuilt, and a change of shape gets a new table name.

/**
 * History entries between two checkpoints of the turn index. A window starts
 * from the nearest one at or before its start, so this is how far back it
 * re-reads. One pass over a copy of the 677 MB store (305,094 history rows,
 * 169,435 projected entries) wrote 61 checkpoints at a 5,000 spacing: median
 * 867 KB, the tail 1.6 MB, 54 MB together. That is too much to store, so the
 * spacing stays 25,000.
 */
export const TURN_INDEX_CHECKPOINT_EVERY = 25_000

/** Tests only: the spacing used when a call names none. */
export const turnIndexSpacing = { every: TURN_INDEX_CHECKPOINT_EVERY }

/**
 * Head shape. 2 adds the user-message map and the rolling tail checkpoint.
 * An older head is rebuilt on the next windowed
 * read. This is not TURN_INDEX_LOGIC: read output is unchanged, so a
 * historyVersion does not move because of it.
 */
const version = 2

/** The rolling tail checkpoint. Never a window start, so not 0 or 1, 2, ... */
const TAIL_ROW = -1

// A small row for session metadata. Reading the head blob would deserialize
// every turn span, message lookup and checkpoint just to count the turns.
const TURN_COUNT_ROW = -2
const RANGE_BATCH_ROWS = 128
const RANGE_REPLAY_ROWS = 128

type RangeCheckpoint = {
  from: TurnIndexCheckpointRow
  range: RangeFacts
}
type SavedRangeCheckpoint = {
  from: TurnIndexCheckpointRow
  revision: number
  prefix?: RangeFacts['prefix']
  context: RangeFacts['context']
  turns: number
  texts: number
  hidden: number
}

const readRangeCheckpoint = async (
  host: Host,
  id: SessionId,
  head: RangeHead,
  signal: AbortSignal
): Promise<RangeCheckpoint | undefined> => {
  const saved = host.readRangeRow?.(id, 'checkpoint', head) as
    | SavedRangeCheckpoint
    | undefined
  if (
    saved === undefined ||
    !Number.isSafeInteger(saved.turns) ||
    !Number.isSafeInteger(saved.texts) ||
    !Number.isSafeInteger(saved.hidden)
  )
    return undefined
  const range: RangeFacts = {
    ...(saved.prefix === undefined ? {} : { prefix: saved.prefix }),
    context: saved.context,
    turns: [],
    texts: [],
    hidden: []
  }
  const slice = timeSlice()
  for (const kind of ['turns', 'texts', 'hidden'] as const) {
    for (let part = 0; part < saved[kind]; part++) {
      signal.throwIfAborted()
      const chunk = host.readRangeRow?.(
        id,
        `checkpoint/${saved.revision}/${kind}/${part}`,
        head
      )
      if (!Array.isArray(chunk) || chunk.length > RANGE_BATCH_ROWS)
        return undefined
      if (kind === 'turns') range.turns.push(...chunk)
      else if (kind === 'texts') range.texts.push(...chunk)
      else range.hidden.push(...chunk)
      await slice()
    }
  }
  return { from: saved.from, range }
}

export const indexedTurnCount = (
  host: Pick<Host, 'readTurnIndexRow'>,
  sessionId: SessionId,
  epoch: string,
  revision: number
): number | undefined => {
  const value = host.readTurnIndexRow(sessionId, TURN_COUNT_ROW)
  if (value === null || typeof value !== 'object') return undefined
  const count = value as {
    epoch?: unknown
    revision?: unknown
    turns?: unknown
  }
  return count.epoch === epoch &&
    count.revision === revision &&
    typeof count.turns === 'number' &&
    Number.isSafeInteger(count.turns) &&
    count.turns >= 0
    ? count.turns
    : undefined
}

/**
 * The behaviour the index was built with. Bump it with any change to what
 * the projection, the turn index builder, the facts pass or model naming
 * produce from the same log, so an index built by older code is rebuilt
 * instead of trusted. It is also part of every historyVersion: raise it
 * whenever readConversation or readTurns output changes for the same log,
 * the items logic (conversation/items.ts) included.
 */
// Not raised for a vendor turn's `you` from a message.user with sentBy:
// that rule reads only entries carrying sentBy, a field no history saved
// before it existed has, so every index built earlier is still correct.
// A raise would rebuild every store's index on its first open.
// Keeping 2 assumes an older build never re-indexes a store this build
// wrote; that holds, since a rollback restores the pre-update backup and
// builds don't share a data folder.
export const TURN_INDEX_LOGIC = 2

type Host = Pick<
  ReturnType<typeof createKeeperHost>,
  'historySnapshot' | 'historyPages' | 'readTurnIndexRow' | 'saveTurnIndex'
> &
  Partial<
    Pick<
      ReturnType<typeof createKeeperHost>,
      | 'readRangeRow'
      | 'readRangeHead'
      | 'saveRangeRows'
      | 'publishRangeHead'
      | 'historySequenceHead'
    >
  >
type Names = (provider: string, model: string) => NamedModel

type Segment = { incarnation: string | null; base: number; last: number }

/**
 * Where a turn's entries lie: no entry of it comes before `first` or after
 * `last`. Built fresh, the bounds are tight; extended, they can be wider (a
 * later batch can take a turn's first message), never narrower.
 */
export type TurnSpan = {
  id: TurnId
  first: number
  last: number
  /** Not completed when last read: a read of it reaches the log's end. */
  open?: true
}

/** A compaction or restore at `at`, the smallest position it cut, and its turns. */
export type TurnIndexCut = {
  at: number
  smallest: number
  turnIds: readonly TurnId[]
}

export type TurnIndexHead = {
  version: typeof version
  epoch?: string
  segments: Segment[]
  /** Projected entries covered. */
  position: number
  /** The last history entry covered; pages resume after it. */
  cursor: number | null
  initialBindingId: string | null
  turns: TurnSpan[]
  cuts: TurnIndexCut[]
  checkpoints: { row: number; position: number; cursor: number | null }[]
  /**
   * User messages bound to a turn, by entry id and by messageId. A key the
   * head does not have (an unbound batch message, or one past this head)
   * sends the read to the whole log.
   */
  messages: [string, TurnId][]
  /**
   * Builder state at `position`, overwritten on each extension. Extension
   * resumes from it. A window never starts here: checkpoints stay at
   * multiples of the spacing, as a fresh build writes them. Ignored when
   * its position or cursor disagrees with this head.
   */
  tail: { row: number; position: number; cursor: number | null }
  /** TURN_INDEX_LOGIC, and the model name that seeds the facts pass. */
  logic: number
  model: string
  /**
   * Binding after the last row of the snapshot this head covers. A warm
   * summary reads it here instead of decoding the tail again.
   */
  tailBindingId?: string
  /**
   * Settings of that snapshot's current incarnation, folded while the rows
   * were indexed. Absent on a head built before this was recorded.
   */
  settings?: SessionSettings
}

/** What every pass a turn read needs, at `position`. */
export type TurnIndexCheckpointRow = {
  position: number
  cursor: number | null
  initialBindingId: string | null
  projection: ReturnType<typeof createHistoryProjection>
  turnIndex: TurnIndexCheckpoint
  facts: TurnFactsCheckpoint
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const asHead = (value: unknown): TurnIndexHead | undefined =>
  isObject(value) &&
  value['version'] === version &&
  value['logic'] === TURN_INDEX_LOGIC &&
  Array.isArray(value['segments']) &&
  Array.isArray(value['turns']) &&
  Array.isArray(value['cuts']) &&
  Array.isArray(value['checkpoints']) &&
  Array.isArray(value['messages']) &&
  isObject(value['tail']) &&
  value['tail']['row'] === TAIL_ROW &&
  typeof value['position'] === 'number'
    ? (value as TurnIndexHead)
    : undefined

const asCheckpoint = (value: unknown): TurnIndexCheckpointRow | undefined =>
  isObject(value) &&
  typeof value['position'] === 'number' &&
  isObject(value['projection']) &&
  isObject(value['turnIndex']) &&
  isObject(value['facts'])
    ? (value as TurnIndexCheckpointRow)
    : undefined

const segmentsOf = (view: ReturnType<Host['historySnapshot']>): Segment[] =>
  view.segments.map(segment => ({
    incarnation: segment.incarnation ?? null,
    base: segment.base,
    last: segment.last
  }))

/** Whether `stored` is `current` or a prefix of it: rows are only appended. */
const prefixOf = (stored: readonly Segment[], current: readonly Segment[]) =>
  stored.length <= current.length &&
  stored.every((segment, index) => {
    const now = current[index]
    return (
      now !== undefined &&
      now.incarnation === segment.incarnation &&
      now.base === segment.base &&
      (index < stored.length - 1
        ? now.last === segment.last
        : now.last >= segment.last)
    )
  })

/** A page cut after each entry numbered a multiple of `every`. */
const splitAt = <Row extends { cursor: { entry: number } }>(
  page: readonly Row[],
  every: number
): Row[][] => {
  const chunks: Row[][] = [[]]
  for (const row of page) {
    chunks.at(-1)?.push(row)
    if (row.cursor.entry % every === 0) chunks.push([])
  }
  return chunks.filter(chunk => chunk.length > 0)
}

const modelOf = (view: {
  definition: { settings: Record<string, unknown> }
}) =>
  typeof view.definition.settings['model'] === 'string'
    ? view.definition.settings['model']
    : 'unknown'

const numberOf = (turnId: TurnId): number => Number(turnId.slice(1))

const same = (a: readonly Segment[], b: readonly Segment[]) =>
  a.length === b.length && prefixOf(a, b) && prefixOf(b, a)

/**
 * The session's turn index brought up to its log: read, extended a page at a
 * time from its tail checkpoint (or the last spacing checkpoint when the
 * tail is missing or stale), and saved. `every` overrides the checkpoint
 * spacing for tests.
 */
export const extendTurnIndex = async (
  host: Host,
  sessionId: string,
  options: {
    name: Names
    signal?: AbortSignal
    every?: number
    /** The log this build and any window taken from it must share. */
    view?: ReturnType<Host['historySnapshot']>
  }
): Promise<TurnIndexHead> => {
  const id = sessionId as SessionId
  const every = options.every ?? turnIndexSpacing.every
  const view = options.view ?? host.historySnapshot(id)
  const current = segmentsOf(view)
  const stored = asHead(host.readTurnIndexRow(id, 0))
  const usable =
    stored !== undefined &&
    stored.model === modelOf(view) &&
    (stored.epoch === undefined || stored.epoch === view.epoch) &&
    prefixOf(stored.segments, current)
      ? stored
      : undefined
  if (usable !== undefined && same(usable.segments, current)) return usable
  const tail = asCheckpoint(host.readTurnIndexRow(id, TAIL_ROW))
  // The tail is the head's own end. Anything else (a gap, a torn write)
  // falls back to the last real checkpoint.
  const tailFrom =
    usable !== undefined &&
    tail !== undefined &&
    tail.position === usable.tail.position &&
    tail.cursor === usable.tail.cursor &&
    tail.position === usable.position &&
    tail.cursor === usable.cursor
      ? tail
      : undefined
  const last = usable?.checkpoints.at(-1)
  const row =
    usable === undefined || last === undefined
      ? undefined
      : asCheckpoint(host.readTurnIndexRow(id, last.row))
  // The row read must be the one the head names (a rebuild may land between).
  const checkpointFrom =
    row !== undefined &&
    row.position === last?.position &&
    row.cursor === last.cursor
      ? row
      : undefined
  const from = tailFrom ?? checkpointFrom
  const resumed =
    from === undefined || usable === undefined
      ? undefined
      : { head: usable, from }
  const run = await feed(host, view, current, resumed, every, options)
  // A cut of an entry fed before the checkpoint is only exact from the start.
  const result =
    run === 'from-start'
      ? await feed(host, view, current, undefined, every, options)
      : run
  if (result === 'from-start')
    throw new Error('A fresh turn index cannot need a fresh start.')
  options.signal?.throwIfAborted()
  host.saveTurnIndex(
    id,
    [
      ...result.rows,
      {
        id: TAIL_ROW,
        position: result.tail.position,
        value: result.tail.value
      },
      ...(result.head.epoch === undefined
        ? []
        : [
            {
              id: TURN_COUNT_ROW,
              position: result.head.position,
              value: {
                epoch: result.head.epoch,
                revision: view.historyRevision,
                turns: result.head.turns.length
              }
            }
          ]),
      { id: 0, position: result.head.position, value: result.head }
    ],
    resumed === undefined || run === 'from-start'
  )
  return result.head
}

const feed = async (
  host: Host,
  view: ReturnType<Host['historySnapshot']>,
  segments: Segment[],
  resumed:
    | {
        head: TurnIndexHead
        from: TurnIndexCheckpointRow
        rangeFrom?: RangeFacts
      }
    | undefined,
  every: number,
  options: { name: Names; signal?: AbortSignal; range?: true }
): Promise<
  | 'from-start'
  | {
      head: TurnIndexHead
      rows: { id: number; position: number; value: TurnIndexCheckpointRow }[]
      tail: { position: number; value: TurnIndexCheckpointRow }
      range?: { facts: RangeFacts }
    }
> => {
  const { from } = resumed ?? {}
  const range: RangeFacts | undefined = options.range
    ? (resumed?.rangeFrom ?? {
        turns: [],
        hidden: [],
        texts: [],
        context: { used: null, compactions: 0 }
      })
    : undefined
  const resumedVendors = new Set(
    from?.turnIndex.vendorTurns.map(([vendor]) => vendor)
  )
  const unknownVendors = new Set<string>()
  const carriedMessages = new Set(from?.turnIndex.messages.map(([key]) => key))
  const aliases = new Map<string, string>()
  const helperItems = new Set<string>()
  const rangeTurns = new Map<TurnId, RangeTurn>(
    range?.turns.map(turn => [turn.id, turn])
  )
  const sessionId = view.sessionId
  const projection = structuredClone(
    from?.projection ?? createHistoryProjection()
  )
  const pendingCuts: { at: number; positions: readonly number[] }[] = []
  // A resumed checkpoint already carries its binding. A build from the start
  // does not: the session's incarnation may be a later relaunch, and the
  // first projected row still names the binding the log began in.
  const observe = {
    cut: (at: number, positions: readonly number[]) =>
      pendingCuts.push({ at, positions })
  }
  let index: ReturnType<typeof TurnIndex.builder> | undefined
  const openIndex = (binding: string | null) => {
    index ??= TurnIndex.builder(
      from === undefined ? binding : (from.initialBindingId ?? binding),
      from?.turnIndex,
      observe
    )
    return index
  }
  if (from !== undefined) openIndex(from.initialBindingId)
  const starts = new Map<string, { id: TurnId }>()
  const model = modelOf(view)
  const facts = turnFacts({
    start: starts,
    // Every entry counts toward a turn's last position here: a superset of
    // what a read shows, so a range read never stops short.
    visibleIds: { has: () => true },
    model: options.name(view.definition.providerId, model),
    name: options.name,
    ...(from === undefined ? {} : { from: from.facts })
  })
  let turnCount = from?.turnIndex.turnCount ?? 0
  let position = from?.position ?? 0
  let cursor = from?.cursor ?? null
  let initialBindingId = from?.initialBindingId ?? null
  // Settings stay with the snapshot the index covers. A warm summary looks
  // them up here; it does not decode the log a second time to find them.
  // A head from before this was recorded has none, and a suffix folded on
  // its own would miss the selection that prefix already applied. A
  // same-model relaunch keeps that head, but its selection belongs to the
  // old incarnation: the whole read starts again from the new definition.
  const previousIncarnation = resumed?.head.segments.at(-1)?.incarnation ?? null
  const activeIncarnation = segments.at(-1)?.incarnation ?? null
  const sameIncarnation =
    resumed !== undefined && previousIncarnation === activeIncarnation
  const settingsKnown =
    resumed === undefined ||
    !sameIncarnation ||
    resumed.head.settings !== undefined
  let snapshotSettings: SessionSettings | undefined
  if (
    sameIncarnation &&
    resumed !== undefined &&
    resumed.head.settings !== undefined
  )
    snapshotSettings = resumed.head.settings
  /** Where each entry fed in this pass lies, and which ended a turn. */
  const fed = new Map<string, number>()
  const completed = new Set<string>()
  const startedAt: [TurnId, number][] = []
  const cutEntries = new Map<
    number,
    { eventIds: readonly string[]; turnIds: readonly TurnId[] }
  >()
  const rows: {
    id: number
    position: number
    value: TurnIndexCheckpointRow
  }[] = []
  const checkpoints = [...(resumed?.head.checkpoints ?? [])].filter(
    checkpoint => checkpoint.position <= position
  )
  const slice = timeSlice()
  const pages = host.historyPages(view, {
    raw: false,
    ...(cursor === null ? {} : { after: { entry: cursor, eventIndex: null } })
  })
  try {
    for (const page of pages) {
      if (options.signal?.aborted)
        throw new HyperFailure('cancelled', 'The reader left.')
      // A checkpoint falls after every history entry numbered a multiple of
      // the spacing, wherever pages happen to end, so an index extended from
      // any point is the one built fresh.
      for (const chunk of splitAt(page, every)) {
        if (settingsKnown)
          snapshotSettings = foldSnapshotSettings(
            view.definition,
            chunk,
            snapshotSettings
          )
        const part = projectHistory(
          sessionId,
          {
            entries: chunk,
            historyRevision: view.historyRevision,
            definition: view.definition,
            resume: view.resume
          },
          projection
        )
        if (initialBindingId === null && chunk.length > 0)
          initialBindingId = part.initialBindingId ?? null
        const turnIndex = openIndex(
          part.initialBindingId ?? view.definition.incarnation
        )
        for (const entry of part.entries) {
          if (range?.prefix !== undefined && from !== undefined) {
            if (
              entry.type === 'session.compacted' ||
              entry.type === 'session.restored' ||
              entry.type === 'session.rebound' ||
              entry.type === 'session.switched' ||
              entry.type === 'session.forked'
            )
              return 'from-start'
            if (entry.type === 'turn.started' && entry.turnId !== undefined) {
              resumedVendors.add(entry.turnId)
              unknownVendors.delete(entry.turnId)
            }
            if (
              (entry.type === 'message.user' ||
                entry.type === 'text.completed' ||
                entry.type === 'question.answered' ||
                entry.type === 'usage') &&
              entry.turnId !== undefined &&
              !resumedVendors.has(entry.turnId)
            )
              unknownVendors.add(entry.turnId)
            if (entry.type === 'message.user' && entry.messageId !== undefined)
              carriedMessages.add(entry.messageId)
            if (
              entry.type === 'message.resolved' &&
              entry.outcome === 'delivered' &&
              !carriedMessages.has(entry.messageId)
            )
              return 'from-start'
          }
          if (entry.type === 'session.compacted')
            cutEntries.set(position, {
              eventIds: entry.collapsedEventIds,
              turnIds: entry.collapsedTurnIds
            })
          if (entry.type === 'session.restored')
            cutEntries.set(position, {
              eventIds: entry.discardedEventIds,
              turnIds: entry.discardedTurnIds
            })
          // Restored from a checkpoint, a cut of an entry fed before it
          // can't be measured here: start again from the beginning.
          const cutting = cutEntries.get(position)
          if (
            from !== undefined &&
            cutting !== undefined &&
            cutting.eventIds.some(eventId => !fed.has(eventId))
          )
            return 'from-start'
          fed.set(entry.id, position)
          if (entry.type === 'turn.completed') completed.add(entry.id)
          turnIndex.push(entry)
          if (entry.type === 'turn.started') {
            turnCount++
            starts.set(entry.id, { id: TurnId.nth(turnCount) })
            startedAt.push([TurnId.nth(turnCount), position])
          }
          const attributed = facts.push(entry, position)
          if (range !== undefined) {
            const helper =
              entry.helperId !== undefined ||
              (attributed != null &&
                rangeTurns.get(attributed)?.helper === true)
            if (helper) helperItems.add(entry.id)
            if (entry.type === 'message.user' && entry.messageId !== undefined)
              aliases.set(entry.id, entry.messageId)
            if (
              !helper &&
              (entry.type === 'session.compacted' ||
                (entry.type === 'compaction.finished' &&
                  entry.outcome === 'completed'))
            )
              range.context = {
                used: null,
                compactions: range.context.compactions + 1
              }
            if (entry.type === 'turn.started') {
              const id = TurnId.nth(turnCount)
              rangeTurns.set(id, {
                id,
                start: position,
                startId: entry.id,
                context: range.context,
                measured: null,
                helper
              })
            }
            if (
              !helper &&
              entry.type === 'usage' &&
              entry.context.used !== null
            ) {
              const turn =
                attributed == null ? undefined : rangeTurns.get(attributed)
              if (turn?.helper !== true) {
                range.context = { ...range.context, used: entry.context.used }
                if (turn !== undefined) turn.measured = entry.context.used
              }
            }
          }
          position++
        }
        const lastRow = chunk.at(-1)
        if (lastRow === undefined) continue
        cursor = lastRow.cursor.entry
        if (cursor % every !== 0) continue
        const row = (checkpoints.at(-1)?.row ?? 0) + 1
        rows.push({
          id: row,
          position,
          value: structuredClone({
            position,
            cursor,
            initialBindingId,
            projection,
            turnIndex: turnIndex.checkpoint(),
            facts: facts.checkpoint()
          })
        })
        checkpoints.push({ row, position, cursor })
      }
      await slice()
    }
  } finally {
    pages.return(undefined)
  }
  if (unknownVendors.size > 0) return 'from-start'
  const settled = openIndex(view.definition.incarnation)
  const spans = new Map<TurnId, TurnSpan>(
    (resumed?.head.turns ?? []).map(span => [span.id, { ...span }])
  )
  const span = (turnId: TurnId, at: number) => {
    const known = spans.get(turnId)
    if (known === undefined)
      spans.set(turnId, { id: turnId, first: at, last: at })
    else {
      known.first = Math.min(known.first, at)
      known.last = Math.max(known.last, at)
    }
  }
  const built = settled.finish()
  if (range !== undefined) {
    // The resumed turn builder no longer carries the earlier visible text.
    // Apply cuts to the saved numeric items before appending its new items.
    const cutEvents = new Set<string>()
    const cutTurns = new Set<TurnId>()
    for (const { eventIds, turnIds } of cutEntries.values()) {
      for (const event of eventIds) {
        cutEvents.add(event)
        await slice()
      }
      for (const turn of turnIds) {
        cutTurns.add(turn)
        await slice()
      }
    }
    const kept = []
    for (const text of range.texts) {
      if (
        !cutEvents.has(text.id) &&
        !(text.kind === 'compaction'
          ? text.turns.some(turn => cutTurns.has(turn))
          : text.turn !== null && !text.late && cutTurns.has(text.turn))
      )
        kept.push(text)
      await slice()
    }
    range.texts = kept
    const priorByPosition = new Map(range.texts.map(item => [item.at, item]))
    for (const { turn, position, reboundAt } of settled.messageRefs()) {
      const text = priorByPosition.get(position)
      if (text?.kind === 'message') {
        // Binding a waiting message moves its counts out of earlier
        // boundaries already published in the numeric prefix.
        if (text.inPrefix && turn !== null) return 'from-start'
        const started = turn === null ? undefined : rangeTurns.get(turn)
        text.turn = turn
        if (started !== undefined && reboundAt !== undefined) text.late = false
      }
      await slice()
    }
    for (const item of built.items) {
      if (
        helperItems.has(item.item.id) ||
        (item.turn !== null && rangeTurns.get(item.turn.id)?.helper === true)
      )
        continue
      const measured = measureRangeItem(item, aliases.get(item.item.id))
      if (measured !== undefined) range.texts.push(measured)
      await slice()
    }
    range.turns = [...rangeTurns.values()]
    for (const id of range.hidden) cutTurns.add(id)
    for (const turn of range.turns) {
      if (cutEvents.has(turn.startId)) cutTurns.add(turn.id)
      await slice()
    }
    range.hidden = [...cutTurns]
  }
  for (const [turnId, at] of startedAt) span(turnId, at)
  // Every entry the index attributes to a turn, as resolve() names it: for
  // the turns begun in this pass and the one carried in, still open.
  const at = (entryId: string) =>
    fed.get(entryId) ?? settled.positionOf(entryId)
  const carriedActive = from?.turnIndex.active ?? null
  for (const turnId of [
    ...(carriedActive === null ? [] : [carriedActive]),
    ...built.turns.map(turn => turn.id)
  ])
    for (const ref of [turnId, TurnId.you(turnId), TurnId.agent(turnId)])
      for (const entryId of built.resolve(ref) ?? []) {
        const position = at(entryId)
        if (position !== undefined) span(turnId, position)
      }
  for (const turn of built.turns) {
    for (const messageId of [
      ...(turn.you === null ? [] : [turn.you]),
      ...(turn.batchMessages ?? [])
    ]) {
      const at = settled.positionOf(messageId)
      if (at !== undefined) span(turn.id, at)
    }
  }
  for (const item of built.items) {
    if (item.turn === null) continue
    span(item.turn.id, item.position)
    if (item.reboundAt !== undefined) span(item.turn.id, item.reboundAt)
  }
  // Messages carried from before the checkpoint can be bound here.
  for (const message of settled.messageRefs()) {
    if (message.turn === null) continue
    span(message.turn, message.position)
    if (message.reboundAt !== undefined) span(message.turn, message.reboundAt)
  }
  for (const [turnId, at] of facts.latestPosition) span(turnId, at)
  for (const turn of built.turns) {
    const known = spans.get(turn.id)
    if (known === undefined) continue
    if (turn.completed === null) known.open = true
    else delete known.open
  }
  if (carriedActive !== null) {
    const known = spans.get(carriedActive)
    if (
      known !== undefined &&
      (built.resolve(carriedActive) ?? []).some(entryId =>
        completed.has(entryId)
      )
    )
      delete known.open
  }
  const cuts = new Map<number, TurnIndexCut>(
    (resumed?.head.cuts ?? []).map(cut => [cut.at, cut])
  )
  for (const { at, positions } of pendingCuts) {
    const turnIds = cutEntries.get(at)?.turnIds ?? []
    const firsts = turnIds.flatMap(turnId => {
      const known = spans.get(turnId)
      return known === undefined ? [] : [known.first]
    })
    cuts.set(at, {
      at,
      smallest: Math.min(at, ...positions, ...firsts),
      turnIds
    })
  }
  const bound = new Map<string, TurnId>(resumed?.head.messages ?? [])
  const current = settled.boundUserMessages()
  // A resumed builder still names a settled message's entry id, but not its
  // messageId: that lives on the message, and a checkpoint keeps only messages
  // a later entry can rebind. Drop a key the builder no longer reports only
  // when it reported a messageId for every entry id it still binds. That is
  // when a turn's first batch message replaces the one the turn started with.
  const byTurn = new Map<TurnId, { ids: Set<string>; named: Set<string> }>()
  const reported = new Map<TurnId, Set<string>>()
  for (const message of current) {
    const group = byTurn.get(message.turn) ?? {
      ids: new Set<string>(),
      named: new Set<string>()
    }
    group.ids.add(message.id)
    bound.set(message.id, message.turn)
    if (message.messageId !== undefined) {
      group.named.add(message.id)
      bound.set(message.messageId, message.turn)
      const names = reported.get(message.turn) ?? new Set<string>()
      names.add(message.messageId)
      reported.set(message.turn, names)
    }
    byTurn.set(message.turn, group)
  }
  for (const [key, turnId] of bound) {
    const group = byTurn.get(turnId)
    if (group === undefined) continue
    if (group.ids.has(key)) continue
    if (reported.get(turnId)?.has(key)) continue
    const everyIdNamed = [...group.ids].every(id => group.named.has(id))
    if (everyIdNamed) bound.delete(key)
  }
  const tailValue: TurnIndexCheckpointRow = structuredClone({
    position,
    cursor,
    initialBindingId,
    projection,
    turnIndex: settled.checkpoint(),
    facts: facts.checkpoint()
  })
  const head: TurnIndexHead = {
    version,
    ...(resumed === undefined || resumed.head.epoch !== undefined
      ? { epoch: view.epoch }
      : {}),
    segments,
    position,
    cursor,
    initialBindingId,
    turns: [...spans.values()].sort((a, b) => numberOf(a.id) - numberOf(b.id)),
    cuts: [...cuts.values()].sort((a, b) => a.at - b.at),
    checkpoints,
    messages: [...bound].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    tail: { row: TAIL_ROW, position, cursor },
    logic: TURN_INDEX_LOGIC,
    model,
    tailBindingId: projection.bindingId ?? view.definition.incarnation,
    ...(settingsKnown
      ? { settings: snapshotSettings ?? view.definition.settings }
      : {})
  }
  return {
    head,
    rows,
    tail: { position, value: tailValue },
    ...(range === undefined ? {} : { range: { facts: range } })
  }
}

/**
 * Background-only range production. Each completed batch of a fresh build
 * leaves a resumable head in a private generation. The published head and
 * its boundaries stay readable until the new generation reaches its target.
 */
export const buildRangeIndex = async (
  host: Host,
  id: SessionId,
  name: Names,
  signal: AbortSignal,
  rebuild = false
): Promise<void> => {
  if (host.saveRangeRows === undefined || host.publishRangeHead === undefined)
    return
  const snapshot = host.historySnapshot(id)
  const readHead = (staged?: true) => {
    try {
      const parsed = rangeHeadSchema.safeParse(host.readRangeHead?.(id, staged))
      if (parsed.success && parsed.data.epoch === snapshot.epoch)
        return parsed.data
    } catch {
      // The head is derived data and can be rebuilt from the log.
    }
    return undefined
  }
  const readCheckpoint = async (head: RangeHead | undefined) => {
    if (head === undefined || head.revision > snapshot.historyRevision)
      return undefined
    try {
      return await readRangeCheckpoint(host, id, head, signal)
    } catch {
      signal.throwIfAborted()
      return undefined
    }
  }
  const published = rebuild ? undefined : readHead()
  if (published?.revision === snapshot.historyRevision) return
  let previous = readHead(true)
  let from = await readCheckpoint(previous)
  if (previous !== undefined && from === undefined) previous = undefined
  if (previous === undefined && published !== undefined) {
    const warm = await readCheckpoint(published)
    if (warm !== undefined) {
      const result = await buildRangeBatch(
        host,
        snapshot,
        name,
        signal,
        published,
        warm,
        false
      )
      if (result !== 'from-start') return
    }
  }
  while (true) {
    signal.throwIfAborted()
    const revision = Math.min(
      (previous?.revision ?? 0) + RANGE_REPLAY_ROWS,
      snapshot.historyRevision
    )
    const staged = revision < snapshot.historyRevision
    const view = staged
      ? { ...snapshot, historyRevision: revision, through: revision }
      : snapshot
    const result = await buildRangeBatch(
      host,
      view,
      name,
      signal,
      previous,
      from,
      staged
    )
    if (result === 'from-start') {
      // A cut or a late bind can affect an already sealed boundary. Replay
      // those histories with the full fold until their cuts can be applied
      // directly to staged numeric rows.
      await buildRangeBatch(
        host,
        snapshot,
        name,
        signal,
        undefined,
        undefined,
        false
      )
      return
    }
    if (result === undefined || !staged) return
    previous = result.head
    from = result.checkpoint
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

const buildRangeBatch = async (
  host: Host,
  view: ReturnType<Host['historySnapshot']>,
  name: Names,
  signal: AbortSignal,
  previous: RangeHead | undefined,
  from: RangeCheckpoint | undefined,
  staged: boolean
) => {
  const { sessionId: id } = view
  const segments = segmentsOf(view)
  const { saveRangeRows, publishRangeHead } = host
  if (saveRangeRows === undefined || publishRangeHead === undefined) return
  // This head supplies only carried metadata. The range producer never
  // loads the foreground index's history-sized span and message arrays.
  const waitingAt = (checkpoint: TurnIndexCheckpointRow) =>
    new Set([
      ...checkpoint.turnIndex.messages
        .filter(([, message]) => message.turn === null)
        .map(([, message]) => message.position),
      ...(checkpoint.turnIndex.latest?.turn === null
        ? [checkpoint.turnIndex.latest.position]
        : [])
    ])
  const oldBoundaries =
    from === undefined
      ? []
      : (await rangeBoundaries(from.range, waitingAt(from.from))).boundaries
  const carried: TurnIndexHead | undefined =
    from === undefined
      ? undefined
      : {
          version,
          segments,
          position: from.from.position,
          cursor: from.from.cursor,
          initialBindingId: from.from.initialBindingId,
          turns: [],
          cuts: [],
          checkpoints: [],
          messages: [],
          tail: {
            row: TAIL_ROW,
            position: from.from.position,
            cursor: from.from.cursor
          },
          logic: TURN_INDEX_LOGIC,
          model: modelOf(view)
        }
  const append = from !== undefined && carried !== undefined
  const built = await feed(
    host,
    view,
    segments,
    from === undefined || carried === undefined
      ? undefined
      : { head: carried, from: from.from, rangeFrom: from.range },
    Infinity,
    { name, signal, range: true }
  )
  if (built === 'from-start') return built
  if (built.range === undefined) return
  const { end, boundaries, suffix } = await rangeBoundaries(
    built.range.facts,
    waitingAt(built.tail.value)
  )
  const head: RangeHead = {
    version: rangeIndexVersion,
    generation:
      append && previous !== undefined ? previous.generation : randomUUID(),
    epoch: view.epoch,
    revision: view.historyRevision,
    end
  }
  // An append leaves the captured prefix valid. Publishing it lets the
  // next run resume even when the session is still committing new rows.
  const check = () => {
    signal.throwIfAborted()
    const current = host.historySequenceHead?.(id)
    return (
      current === undefined ||
      (current.epoch === view.epoch &&
        current.tail.entry >= view.historyRevision)
    )
  }
  const nextKeys = new Set(boundaries.map(item => item.messageId))
  const oldByKey = new Map(oldBoundaries.map(item => [item.messageId, item]))
  const outgoing: { key: string; value: unknown }[] = boundaries
    .filter(
      item =>
        !append ||
        JSON.stringify(item) !== JSON.stringify(oldByKey.get(item.messageId))
    )
    .map(value => ({ key: `message/${value.messageId}`, value }))
  if (append)
    for (const { messageId } of oldBoundaries)
      if (!nextKeys.has(messageId))
        outgoing.push({ key: `message/${messageId}`, value: null })
  const slice = timeSlice()
  for (let offset = 0; offset < outgoing.length; offset += RANGE_BATCH_ROWS) {
    if (!check()) return
    saveRangeRows(id, head, outgoing.slice(offset, offset + RANGE_BATCH_ROWS))
    await slice()
  }
  const last = built.tail.value
  const retained = new Set(suffix.turns.map(turn => turn.id))
  if (last.turnIndex.active !== null) retained.add(last.turnIndex.active)
  const retain = (turn: TurnId | null) => turn === null || retained.has(turn)
  const checkpoint: SavedRangeCheckpoint = {
    revision: head.revision,
    ...(suffix.prefix === undefined ? {} : { prefix: suffix.prefix }),
    context: suffix.context,
    turns: Math.ceil(suffix.turns.length / RANGE_BATCH_ROWS),
    texts: Math.ceil(suffix.texts.length / RANGE_BATCH_ROWS),
    hidden: Math.ceil(suffix.hidden.length / RANGE_BATCH_ROWS),
    from: {
      ...last,
      turnIndex: {
        ...last.turnIndex,
        turns: last.turnIndex.turns.filter(turn => retained.has(turn.id)),
        vendorTurns: last.turnIndex.vendorTurns.filter(([, turn]) =>
          retained.has(turn)
        ),
        messages: last.turnIndex.messages.filter(([, message]) =>
          retain(message.turn)
        ),
        latest: retain(last.turnIndex.latest?.turn ?? null)
          ? last.turnIndex.latest
          : null,
        tools: [],
        requests: [],
        settledBatches: []
      },
      facts: {
        ...last.facts,
        vendorTurns: last.facts.vendorTurns.filter(([, turn]) =>
          retained.has(turn)
        ),
        openTools: []
      }
    }
  }
  for (const kind of ['turns', 'texts', 'hidden'] as const) {
    for (let part = 0; part < checkpoint[kind]; part++) {
      if (!check()) return
      const offset = part * RANGE_BATCH_ROWS
      saveRangeRows(id, head, [
        {
          key: `checkpoint/${head.revision}/${kind}/${part}`,
          value: suffix[kind].slice(offset, offset + RANGE_BATCH_ROWS)
        }
      ])
      await slice()
    }
  }
  if (!check()) return
  saveRangeRows(id, head, [{ key: 'checkpoint', value: checkpoint }])
  if (!check()) return
  publishRangeHead(id, head, staged)
  return { head, checkpoint: { from: checkpoint.from, range: suffix } }
}

/** A part of the log a bounded turn read needs, read from a checkpoint. */
export type TurnReadWindow = {
  entries: LogEntry[]
  offset: number
  index: ReturnType<ReturnType<typeof TurnIndex.builder>['finish']>
  facts: TurnFactsCheckpoint | undefined
  initialBindingId: string | null
  definition: ReturnType<Host['historySnapshot']>['definition']
  /** The turns no cut names: the ones the whole log shows. */
  visibleOutside: ReadonlySet<TurnId>
  /** Vendor binding after the entries in this window. */
  bindingId: string
  /** History cursor of the last row folded in, when a row was read. */
  cursor: number | null
  /** Projection after this window, so a caller can fold what follows. */
  projection: ReturnType<typeof createHistoryProjection>
  /** The window reaches the index head: nothing follows it. */
  coversEnd: boolean
  /** Binding after the indexed snapshot, when the head recorded it. */
  tailBindingId?: string
  /** Settings of that snapshot, when the head recorded them. */
  settings?: SessionSettings
}

/**
 * The part of the log a read of turns `fromTurn` through `toTurn` needs, as
 * the whole read would see them, or undefined when only the whole read can
 * answer exactly (a turn the index doesn't know, a decision whose request
 * lies outside the part). The part covers the turns in range, the nearest
 * earlier and later turns no cut names (so its own visible order frames the
 * range as the whole log's does), the log's end for an open turn, every
 * turn with an entry inside it (read through, so a later binding is seen),
 * and every cut that reaches into it: one inside starts it at the cut's
 * smallest position, one after it that reaches back ends it at that cut.
 */
export const readTurnWindow = async (
  host: Host,
  sessionId: string,
  range: { fromTurn?: TurnId | undefined; toTurn?: TurnId | undefined },
  options: {
    name: Names
    signal?: AbortSignal
    every?: number
    /** One log for the head, the pages and coversEnd. */
    view?: ReturnType<Host['historySnapshot']>
  }
): Promise<TurnReadWindow | undefined> => {
  const id = sessionId as SessionId
  const view = options.view ?? host.historySnapshot(id)
  const head = await extendTurnIndex(host, sessionId, { ...options, view })
  const spans = new Map(head.turns.map(span => [span.id, span]))
  const numbers = head.turns.map(span => numberOf(span.id))
  if (numbers.length === 0) return undefined
  const fromN =
    range.fromTurn === undefined
      ? Math.min(...numbers)
      : numberOf(range.fromTurn)
  const toN =
    range.toTurn === undefined ? Math.max(...numbers) : numberOf(range.toTurn)
  if (
    (range.fromTurn !== undefined && !spans.has(range.fromTurn)) ||
    (range.toTurn !== undefined && !spans.has(range.toTurn))
  )
    return undefined
  const named = new Set(head.cuts.flatMap(cut => cut.turnIds))
  const uncut = head.turns.filter(span => !named.has(span.id))
  const before = uncut.filter(span => numberOf(span.id) < fromN).at(-1)
  const after = uncut.find(span => numberOf(span.id) > toN)
  let start =
    range.fromTurn === undefined || before === undefined ? 0 : before.first
  let end =
    range.toTurn === undefined || after === undefined
      ? head.position - 1
      : after.last
  for (const span of head.turns) {
    const n = numberOf(span.id)
    if (n < Math.min(fromN, toN) || n > Math.max(fromN, toN)) continue
    start = Math.min(start, span.first)
    end = Math.max(end, span.open ? head.position - 1 : span.last)
  }
  for (let changed = true; changed; ) {
    changed = false
    for (const cut of head.cuts) {
      if (cut.at >= start && cut.at <= end && cut.smallest < start) {
        start = cut.smallest
        changed = true
      }
      if (cut.at > end && cut.smallest <= end) {
        end = cut.at
        changed = true
      }
    }
    // A turn with an entry inside the part (a waiting message it will
    // start, a batch it will take) is read through, so the binding is seen.
    for (const span of head.turns) {
      const last = span.open ? head.position - 1 : span.last
      if (span.first <= end && last >= start && last > end) {
        end = last
        changed = true
      }
    }
  }
  const readFrom = async (
    from: number
  ): Promise<TurnReadWindow | 'missing-request' | undefined> => {
    const checkpoint = head.checkpoints
      .filter(candidate => candidate.position <= from)
      .at(-1)
    const row =
      checkpoint === undefined
        ? undefined
        : asCheckpoint(host.readTurnIndexRow(id, checkpoint.row))
    if (
      checkpoint !== undefined &&
      (row === undefined ||
        row.position !== checkpoint.position ||
        row.cursor !== checkpoint.cursor)
    )
      return undefined
    const projection = structuredClone(
      row?.projection ?? createHistoryProjection()
    )
    // A checkpoint carries the binding it was built with. A read from the
    // start has no checkpoint: use the first projected row's binding, not
    // the incarnation a relaunch has since given the session.
    let index: ReturnType<typeof TurnIndex.builder> | undefined
    const openIndex = (binding: string | null) => {
      index ??= TurnIndex.builder(
        row === undefined ? binding : (row.initialBindingId ?? binding),
        row?.turnIndex
      )
      return index
    }
    if (row !== undefined)
      openIndex(row.initialBindingId ?? view.definition.incarnation)
    const entries: LogEntry[] = []
    let position = row?.position ?? 0
    let initialBindingId = row?.initialBindingId ?? null
    let cursor = row?.cursor ?? null
    const slice = timeSlice()
    const pages = host.historyPages(view, {
      raw: false,
      ...(row?.cursor == null
        ? {}
        : { after: { entry: row.cursor, eventIndex: null } })
    })
    try {
      for (const page of pages) {
        if (options.signal?.aborted)
          throw new HyperFailure('cancelled', 'The reader left.')
        const part = projectHistory(
          view.sessionId,
          {
            entries: page,
            historyRevision: view.historyRevision,
            definition: view.definition,
            resume: view.resume
          },
          projection
        )
        if (initialBindingId === null && page.length > 0)
          initialBindingId = part.initialBindingId ?? null
        const turnIndex = openIndex(
          part.initialBindingId ?? view.definition.incarnation
        )
        const lastRow = page.at(-1)
        if (lastRow !== undefined) cursor = lastRow.cursor.entry
        for (const entry of part.entries) {
          turnIndex.push(entry)
          entries.push(entry)
          position++
        }
        if (position > end) break
        await slice()
      }
    } finally {
      pages.return(undefined)
    }
    const built = openIndex(view.definition.incarnation).finish()
    // A turn's decision shows its request: one outside the part needs the
    // whole read.
    // Requests a later cut replaced still count, as the whole read finds them.
    const ids = new Set<string>()
    const collect = (
      items: readonly { item: { id: string }; replaced?: readonly unknown[] }[]
    ): void => {
      for (const { item, replaced } of items) {
        ids.add(item.id)
        if (replaced !== undefined) collect(replaced as typeof items)
      }
    }
    collect(built.items)
    const low = Math.min(fromN, toN)
    const high = Math.max(fromN, toN)
    // A compaction keeps the decision it replaced. original:true shows that
    // decision, so a request missing under it is the same gap as one on top.
    const requestMissing = (
      items: readonly IndexedConversationItem[]
    ): boolean =>
      items.some(
        ({ item, turn, replaced }) =>
          (item.kind === 'decision' &&
            item.of !== null &&
            !ids.has(item.of) &&
            turn !== null &&
            numberOf(turn.id) >= low &&
            numberOf(turn.id) <= high) ||
          (replaced !== undefined && requestMissing(replaced))
      )
    // From the log's start the part sees every request the whole read does.
    if (from > 0 && requestMissing(built.items)) return 'missing-request'
    return {
      entries,
      offset: row?.position ?? 0,
      index: built,
      facts: row?.facts,
      initialBindingId,
      definition: view.definition,
      visibleOutside: new Set(uncut.map(span => span.id)),
      bindingId: projection.bindingId ?? view.definition.incarnation,
      cursor,
      projection,
      coversEnd: position >= head.position,
      ...(head.tailBindingId === undefined
        ? {}
        : { tailBindingId: head.tailBindingId }),
      ...(head.settings === undefined ? {} : { settings: head.settings })
    }
  }
  // A decision in range whose request lies earlier: start a checkpoint
  // earlier, as far back as the log's start.
  for (let from = start; ; ) {
    const read = await readFrom(from)
    if (read !== 'missing-request') return read
    from =
      head.checkpoints.filter(candidate => candidate.position < from).at(-1)
        ?.position ?? 0
  }
}

/**
 * The part a bounded read needs, or undefined to read the whole log. The
 * index is a cache: any failure of its own (a busy or full store, a damaged
 * row) goes to `diagnose` and the read goes on the whole way. Only a
 * cancellation ends the read.
 */
export const tryTurnWindow = async (
  host: Host,
  sessionId: string,
  range: { fromTurn?: TurnId | undefined; toTurn?: TurnId | undefined },
  options: {
    name: Names
    signal?: AbortSignal
    diagnose?: ((diagnostic: TurnIndexDiagnostic) => void) | undefined
  }
): Promise<TurnReadWindow | undefined> => {
  try {
    return await readTurnWindow(host, sessionId, range, {
      name: options.name,
      ...(options.signal === undefined ? {} : { signal: options.signal })
    })
  } catch (error) {
    if (
      options.signal?.aborted === true ||
      (error instanceof HyperFailure && error.kind === 'cancelled')
    )
      throw error
    try {
      options.diagnose?.({
        message: `The turn index could not be used, so the whole log was read: ${
          error instanceof Error ? error.message : String(error)
        }`,
        sessionId,
        error
      })
    } catch {}
    return undefined
  }
}

/** The turn a saved user-message key names, when this head bound it. */
export const turnOfMessage = (
  head: TurnIndexHead,
  messageKey: string
): TurnId | undefined => {
  for (const [key, turnId] of head.messages)
    if (key === messageKey) return turnId
  return undefined
}

/** What a failure of the turn index tells the consumer's report callback. */
export type TurnIndexDiagnostic = {
  message: string
  sessionId: string
  error: unknown
}
