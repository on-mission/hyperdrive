import { serialize } from 'node:v8'
import type { NamedModel } from '../events/model-name.js'
import { fitsProjectionBytes } from '../events/projection.js'
import type { LogEntry } from '../events/schema.js'
import { TurnId } from '../events/turn-id.js'
import type { SessionId, SessionSettings } from '../events/values.js'
import { HyperFailure } from '../failure.js'
import type { createKeeperHost } from '../host/host.js'
import { timeSlice } from '../host/time-slice.js'
import {
  type ActiveCheckpointRow,
  activeCheckpoint,
  type OversizedCheckpointRow
} from './active-checkpoint.js'
import {
  createHistoryProjection,
  eventId,
  foldSnapshotSettings,
  projectHistory,
  readOneEpoch,
  type SnapshotRead
} from './history.js'
import { itemSources } from './items.js'
import {
  type IndexedConversationItem,
  TurnIndex,
  type TurnIndexCheckpoint
} from './turn-index.js'
import { type TurnFactsCheckpoint, turnFacts } from './turns.js'
import { finishWorkInSlices, sliceWork } from './work.js'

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

/** Optional, byte-capped checkpoint for the request-path restore overlay. */
const RESTORE_TAIL_ROW = Number.MIN_SAFE_INTEGER
const RESTORE_HEAD_ROW = RESTORE_TAIL_ROW + 1
const maxRestorePublicationBytes = 64 * 1024
const maxRestoreCheckpointBytes = 512 * 1024
const maxRestoreHeadBytes = 2 * 1024 * 1024
type RestoreTail = TurnIndexCheckpointRow & { uniqueStarts: boolean }

/**
 * Which log the index covers, for a read that needs no more of the head. Its
 * size doesn't grow with the turns or the checkpoints. Present only when every
 * checkpoint has its small one (`activeRow`).
 */
const LOG_ROW = -2

/** The small checkpoint a read of the active conversation starts from. */
const activeRow = (checkpoint: number) => LOG_ROW - checkpoint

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
  | 'historySnapshot'
  | 'historyPages'
  | 'guardHistoryEpoch'
  | 'prepareHistory'
  | 'readTurnIndexRow'
  | 'saveTurnIndex'
> &
  Partial<
    Pick<
      ReturnType<typeof createKeeperHost>,
      'stageRestoreIds' | 'readRestoreIdsProgress' | 'fitsActiveDisplayRange'
    >
  > & {
    /** `checkpoint` is the one whose small row a read could not use. */
    requestTurnIndex?(
      sessionId: SessionId,
      rebuild?: boolean,
      checkpoint?: number
    ): void
  }
/** Foreground range preparation can consult the published cache and fold
 * an appended suffix, while keeping any new rows local to the request. */
export const foregroundTurnIndex = (host: Host): Host => {
  const {
    stageRestoreIds: _stage,
    readRestoreIdsProgress: _readProgress,
    ...reads
  } = host
  const rows = new Map<number, unknown>()
  let fresh = false
  return {
    ...reads,
    readTurnIndexRow: (id, row, maxBytes) =>
      rows.has(row) || fresh
        ? rows.get(row)
        : host.readTurnIndexRow(id, row, maxBytes),
    saveTurnIndex: (id, saved, replace) => {
      if (replace) {
        rows.clear()
        fresh = true
      }
      for (const row of saved) rows.set(row.id, row.value)
      host.requestTurnIndex?.(id)
    }
  }
}

type Names = (provider: string, model: string) => NamedModel

type Segment = { incarnation: string | null; base: number; last: number }

/**
 * Where a turn's entries lie: no entry of it comes before `first` or after
 * `last`. Built fresh, the bounds are tight; extended, they can be wider (a
 * later batch can take a turn's first message), never narrower.
 */
export type TurnSpan = {
  id: TurnId
  startId?: string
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
  /** Includes explicit cut ids, even entries the display fold never showed. */
  explicit?: true
}

type RestoreVisibleItem = {
  id: string
  kind: 'turn' | 'compaction'
  turnIds: readonly TurnId[]
}

/** Apply the same visibility cut as the conversation's active items. */
const cutRestoreItems = (
  items: RestoreVisibleItem[],
  entry: Extract<LogEntry, { type: 'session.compacted' | 'session.restored' }>
) => {
  const compacted = entry.type === 'session.compacted'
  const turnIds = compacted ? entry.collapsedTurnIds : entry.discardedTurnIds
  const turns = new Set(turnIds)
  const ids = new Set(
    compacted ? entry.collapsedEventIds : entry.discardedEventIds
  )
  let first = -1
  let kept = 0
  for (const item of items) {
    if (ids.has(item.id) || item.turnIds.some(id => turns.has(id))) {
      if (first < 0) first = kept
    } else items[kept++] = item
  }
  items.length = kept
  if (compacted && first >= 0)
    items.splice(first, 0, { id: entry.id, kind: 'compaction', turnIds })
}

/** What `LOG_ROW` holds. */
type IndexedLog = Pick<
  TurnIndexHead,
  'version' | 'epoch' | 'segments' | 'logic' | 'model'
> & {
  /** Checkpoint `n` is the one after history row `n * every`. */
  every: number
  /** False when only the whole log tells its turns apart. */
  usable: boolean
}

export type TurnIndexHead = {
  version: typeof version
  /** The history epoch it was built at: rows rewritten since make it stale. */
  epoch: string
  segments: Segment[]
  /** Projected entries covered. */
  position: number
  /** The last history entry covered; pages resume after it. */
  cursor: number | null
  initialBindingId: string | null
  turns: TurnSpan[]
  cuts: TurnIndexCut[]
  /** Visible turn and summary order, without their payloads. */
  restoreItems?: RestoreVisibleItem[]
  /** Message keys that appeared more than once and need the whole resolver. */
  restoreAmbiguousMessages?: string[]
  restoreIdPositions?: 'history-rows'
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

type SavedCheckpointRow = TurnIndexCheckpointRow | OversizedCheckpointRow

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

const asLog = (value: unknown): IndexedLog | undefined =>
  isObject(value) &&
  value['version'] === version &&
  value['logic'] === TURN_INDEX_LOGIC &&
  Array.isArray(value['segments']) &&
  typeof value['every'] === 'number'
    ? (value as IndexedLog)
    : undefined

const asRestorePublication = (value: unknown): string | undefined =>
  isObject(value) &&
  value['logic'] === TURN_INDEX_LOGIC &&
  typeof value['historyVersion'] === 'string'
    ? value['historyVersion']
    : undefined

const restoreHeadRow = (head: TurnIndexHead, view: SnapshotRead['view']) => ({
  id: RESTORE_HEAD_ROW,
  position: head.position,
  value: { logic: TURN_INDEX_LOGIC, historyVersion: view.version }
})

/** None for a head saved without all this needs: a read asks for its repair. */
const logRows = (head: TurnIndexHead, every: number) => {
  if (!hasRestoreMetadata(head) || head.settings === undefined) return []
  const { epoch, segments, logic, model, turns, position } = head
  const starts = new Set(turns.map(({ startId }) => startId))
  const value: IndexedLog = {
    version,
    epoch,
    segments,
    logic,
    model,
    every,
    usable: starts.size === turns.length
  }
  return [{ id: LOG_ROW, position, value }]
}

const asCheckpoint = (value: unknown): TurnIndexCheckpointRow | undefined =>
  isObject(value) &&
  typeof value['position'] === 'number' &&
  isObject(value['projection']) &&
  isObject(value['turnIndex']) &&
  isObject(value['facts'])
    ? (value as TurnIndexCheckpointRow)
    : undefined

const asActiveCheckpoint = (
  value: unknown
): ActiveCheckpointRow | OversizedCheckpointRow | undefined =>
  isObject(value) &&
  (value['oversized'] === true ||
    (isObject(value['settings']) && asCheckpoint(value) !== undefined))
    ? (value as ActiveCheckpointRow | OversizedCheckpointRow)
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

const cachedRow = <T>(read: () => T): T | undefined => {
  try {
    return read()
  } catch {
    // A cache read failure leaves the saved conversation available.
    return undefined
  }
}

type RestoreTurnIndexHead = TurnIndexHead &
  Required<Pick<TurnIndexHead, 'restoreItems' | 'restoreAmbiguousMessages'>>

const hasRestoreMetadata = (
  head: TurnIndexHead
): head is RestoreTurnIndexHead =>
  Array.isArray(head.restoreItems) &&
  Array.isArray(head.restoreAmbiguousMessages) &&
  head.cuts.every(cut => cut.explicit) &&
  head.turns.every(turn => typeof turn.startId === 'string')

/** A stale head can extend by at most 1,024 rows and 8 MiB of display data. */
const maxRestoreOverlayRows = 1024
const maxRestoreOverlayBytes = 8 * 1024 * 1024
/** Cut replay can also include one checkpoint gap. It has its own 8 MiB cap. */
export const maxRestoreOverlayWindow =
  TURN_INDEX_CHECKPOINT_EVERY + maxRestoreOverlayRows

/** Keep the turn index and prefix ID proof at their independently covered cursors. */
export const restoreTurnIndex = async (
  host: Host,
  at: SnapshotRead,
  options: { name: Names; signal?: AbortSignal },
  miss: (reason: string) => undefined,
  coverage: (published: number | null, proof: number | null) => void
): Promise<
  | {
      head: RestoreTurnIndexHead
      proofThrough: number | null
      overlay: boolean
    }
  | undefined
> => {
  const { view } = at
  const segments = segmentsOf(view)
  const readHead = (maxBytes?: number) =>
    cachedRow(() => asHead(host.readTurnIndexRow(view.sessionId, 0, maxBytes)))
  const boundedHead = readHead(maxRestoreHeadBytes)
  const readPublication = (row: number) =>
    cachedRow(() =>
      host.readTurnIndexRow(view.sessionId, row, maxRestorePublicationBytes)
    )
  const stamp =
    boundedHead === undefined
      ? asRestorePublication(readPublication(RESTORE_HEAD_ROW))
      : undefined
  const legacy =
    boundedHead === undefined && stamp !== view.version
      ? asLog(readPublication(LOG_ROW))
      : undefined
  const legacyCurrent =
    legacy?.epoch === view.epoch &&
    legacy.model === modelOf(view) &&
    same(legacy.segments, segments)
  // Pre-publication stores keep the old exact path. Only a byte-capped
  // head can seed an overlay, even if the legacy read decoded a stale head.
  const head =
    boundedHead ??
    (stamp === view.version ||
    legacyCurrent ||
    (stamp === undefined && legacy === undefined)
      ? readHead()
      : undefined)
  const progress = cachedRow(() =>
    host.readRestoreIdsProgress?.(view.sessionId)
  )
  const proofThrough =
    isObject(progress) &&
    progress['logic'] === TURN_INDEX_LOGIC &&
    progress['epoch'] === view.epoch &&
    typeof progress['cursor'] === 'number' &&
    Number.isSafeInteger(progress['cursor']) &&
    progress['cursor'] >= 0 &&
    progress['cursor'] <= view.historyRevision
      ? progress['cursor']
      : null
  coverage(head?.cursor ?? null, proofThrough)
  if (head === undefined) return miss('head-missing-unreadable-or-oversized')
  if (head.epoch !== view.epoch) return miss('head-epoch-mismatch')
  if (head.model !== modelOf(view)) return miss('head-model-mismatch')
  if (!hasRestoreMetadata(head)) return miss('head-restore-metadata-missing')
  if (!prefixOf(head.segments, segments)) return miss('head-chain-mismatch')
  const ready = (candidate: TurnIndexHead, overlay: boolean) =>
    hasRestoreMetadata(candidate)
      ? { head: candidate, proofThrough, overlay }
      : miss('overlay-restore-metadata-missing')

  if (same(head.segments, segments)) {
    if (boundedHead === undefined && stamp !== view.version)
      host.requestTurnIndex?.(view.sessionId)
    return ready(head, false)
  }
  if (boundedHead === undefined) return miss('overlay-head-oversized')
  if (head.segments.length !== segments.length)
    return miss('overlay-crosses-promotion')
  if (
    head.cursor === null ||
    head.cursor <= 0 ||
    head.cursor > view.historyRevision ||
    view.historyRevision - head.cursor > maxRestoreOverlayRows
  )
    return miss('overlay-row-budget')
  if (
    host.fitsActiveDisplayRange?.(view, head.cursor, maxRestoreOverlayBytes) ===
    false
  )
    return miss('overlay-active-display-budget')

  const tail = cachedRow(() => {
    const value = host.readTurnIndexRow(
      view.sessionId,
      RESTORE_TAIL_ROW,
      maxRestoreCheckpointBytes
    )
    return isObject(value) && typeof value['uniqueStarts'] === 'boolean'
      ? (asCheckpoint(value) as RestoreTail | undefined)
      : undefined
  })
  if (
    tail === undefined ||
    tail.position !== head.position ||
    tail.cursor !== head.cursor
  )
    return miss('overlay-tail-checkpoint-missing-or-oversized')
  if (!tail.uniqueStarts) return miss('duplicate-turn-start')
  if (tail.turnIndex.active !== null) return miss('overlay-carried-open-turn')
  // Build metadata for the appended turns only. The bounded read decodes the
  // published head once and uses its existing prefix in saved order.
  const result = await feed(
    host,
    at,
    segments,
    {
      head: {
        ...head,
        turns: [],
        cuts: [],
        messages: [],
        restoreItems: [],
        restoreAmbiguousMessages: []
      },
      from: tail
    },
    Infinity,
    {
      ...options,
      restoreOverlay: true
    }
  )
  if (result === 'from-start') return miss('overlay-reaches-prefix')
  if (result.head.cursor !== view.historyRevision)
    return miss('overlay-tail-incomplete')
  const delta = result.head
  const lastTurn = head.turns.at(-1)
  if (
    delta.turns.some(
      turn =>
        lastTurn !== undefined && numberOf(turn.id) <= numberOf(lastTurn.id)
    )
  )
    return miss('overlay-changes-prefix-turn')
  const newStarts = new Set(delta.turns.map(turn => turn.startId))
  if (
    newStarts.size !== delta.turns.length ||
    head.turns.some(turn => newStarts.has(turn.startId))
  )
    return miss('duplicate-turn-start')
  const newKeys = result.overlayMessageKeys ?? new Set<string>()
  for (const [key] of delta.messages) newKeys.add(key)
  if (
    head.messages.some(([key]) => newKeys.has(key)) ||
    head.restoreAmbiguousMessages.some(key => newKeys.has(key))
  )
    return miss('overlay-changes-prefix-message')
  return ready(
    {
      ...delta,
      turns: [...head.turns, ...delta.turns],
      cuts: head.cuts,
      restoreItems: [...head.restoreItems, ...(delta.restoreItems ?? [])],
      restoreAmbiguousMessages: [
        ...head.restoreAmbiguousMessages,
        ...(delta.restoreAmbiguousMessages ?? [])
      ],
      messages: [...head.messages, ...delta.messages]
    },
    true
  )
}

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
    checkBackground?: () => void
    repairRestoreIndex?: boolean
    /** The checkpoint whose small row a read could not use. */
    checkpoint?: number | undefined
    rebuild?: boolean
    /** The log this build and any window taken from it must share. */
    at?: SnapshotRead
  }
): Promise<TurnIndexHead> => {
  const id = sessionId as SessionId
  const { at } = options
  if (at === undefined)
    return readOneEpoch(host, id, at =>
      extendTurnIndex(host, sessionId, { ...options, at })
    )
  const every = options.every ?? turnIndexSpacing.every
  const { view, check } = at
  const current = segmentsOf(view)
  const stored = asHead(host.readTurnIndexRow(id, 0))
  if (
    options.repairRestoreIndex &&
    options.checkpoint === undefined &&
    !options.rebuild &&
    stored !== undefined &&
    stored.epoch === view.epoch &&
    stored.model === modelOf(view) &&
    same(stored.segments, current) &&
    asRestorePublication(
      host.readTurnIndexRow(id, RESTORE_HEAD_ROW, maxRestorePublicationBytes)
    ) !== view.version
  ) {
    check()
    options.checkBackground?.()
    host.saveTurnIndex(id, [restoreHeadRow(stored, view)], false)
  }
  // A forced repair invalidates an already-published proof. An unfinished
  // background scan leaves its prepared turn head available for the retry.
  const rebuild =
    options.rebuild &&
    (options.repairRestoreIndex !== true ||
      stored?.restoreIdPositions === 'history-rows')
  // The one a read could not use is looked at again: it may only not have been
  // reached yet, or been written since.
  const doubted = stored?.checkpoints.find(
    ({ row }) => row === options.checkpoint
  )
  const told =
    asLog(host.readTurnIndexRow(id, LOG_ROW))?.every === every &&
    (doubted === undefined ||
      cachedRow(() =>
        asActiveCheckpoint(host.readTurnIndexRow(id, activeRow(doubted.row)))
      )?.cursor === doubted.cursor)
  const usable =
    stored !== undefined &&
    !rebuild &&
    stored.epoch === view.epoch &&
    stored.model === modelOf(view) &&
    (!options.repairRestoreIndex ||
      (hasRestoreMetadata(stored) &&
        (told || stored.checkpoints.length === 0))) &&
    prefixOf(stored.segments, current)
      ? stored
      : undefined
  const withRestoreIds = (head: TurnIndexHead) =>
    options.repairRestoreIndex === true &&
    head.restoreIdPositions !== 'history-rows'
      ? prepareRestoreIds(host, at, head, options, rebuild === true)
      : head
  // Whether the checkpoints kept, if any, all have their small one.
  const complete = told || usable?.checkpoints.length === 0
  if (usable !== undefined && same(usable.segments, current)) {
    // An index published before this row was has none yet.
    const rows = told || !complete ? [] : logRows(usable, every)
    if (rows.length > 0) host.saveTurnIndex(id, rows, false)
    return withRestoreIds(usable)
  }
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
  const run = await feed(host, at, current, resumed, every, options)
  // A cut of an entry fed before the checkpoint is only exact from the start.
  const result =
    run === 'from-start'
      ? await feed(host, at, current, undefined, every, options)
      : run
  if (result === 'from-start' || result.tail === undefined)
    throw new Error('The turn index build did not produce its tail checkpoint.')
  check()
  options.checkBackground?.()
  const overlayTail =
    fitsProjectionBytes(result.tail.value, 4 * maxRestoreCheckpointBytes) &&
    serialize(result.tail.value).byteLength <= maxRestoreCheckpointBytes
      ? {
          ...result.tail.value,
          uniqueStarts:
            new Set(result.head.turns.map(turn => turn.startId)).size ===
            result.head.turns.length
        }
      : {
          position: result.tail.position,
          cursor: result.head.cursor,
          oversized: true
        }
  host.saveTurnIndex(
    id,
    [
      ...result.rows,
      {
        id: TAIL_ROW,
        position: result.tail.position,
        value: result.tail.value
      },
      {
        id: RESTORE_TAIL_ROW,
        position: result.tail.position,
        value: overlayTail
      },
      restoreHeadRow(result.head, view),
      ...(resumed === undefined || run === 'from-start' || complete
        ? logRows(result.head, every)
        : []),
      { id: 0, position: result.head.position, value: result.head }
    ],
    resumed === undefined || run === 'from-start'
  )
  return withRestoreIds(result.head)
}

const feed = async (
  host: Host,
  { view, check }: SnapshotRead,
  segments: Segment[],
  resumed: { head: TurnIndexHead; from: TurnIndexCheckpointRow } | undefined,
  every: number,
  options: {
    name: Names
    signal?: AbortSignal
    checkBackground?: () => void
    restoreOverlay?: boolean
  }
): Promise<
  | 'from-start'
  | {
      head: TurnIndexHead
      rows: { id: number; position: number; value: SavedCheckpointRow }[]
      tail?: { position: number; value: TurnIndexCheckpointRow }
      overlayMessageKeys?: Set<string>
    }
> => {
  const { from } = resumed ?? {}
  const sessionId = view.sessionId
  const projection =
    from === undefined
      ? createHistoryProjection()
      : options.restoreOverlay
        ? from.projection
        : structuredClone(from.projection)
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
  const restoreItems: RestoreVisibleItem[] | undefined =
    resumed === undefined
      ? []
      : resumed.from.position === resumed.head.position &&
          resumed.head.restoreItems !== undefined &&
          resumed.head.restoreAmbiguousMessages !== undefined
        ? [...resumed.head.restoreItems]
        : undefined
  const restoreAmbiguousMessages = new Set(
    resumed?.head.restoreAmbiguousMessages
  )
  const seenMessageKeys = new Set(
    (resumed?.head.messages ?? []).map(([key]) => key)
  )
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
  const startedAt: [TurnId, number, string][] = []
  const cutEntries = new Map<
    number,
    { eventIds: readonly string[]; turnIds: readonly TurnId[] }
  >()
  const rows: {
    id: number
    position: number
    value: SavedCheckpointRow
  }[] = []
  const checkpoints = [...(resumed?.head.checkpoints ?? [])].filter(
    checkpoint => checkpoint.position <= position
  )
  const slice = timeSlice()
  const budget = options.restoreOverlay ? sliceWork(options.signal) : undefined
  const pages = host.historyPages(view, {
    raw: false,
    ...(options.restoreOverlay ? { parts: true } : {}),
    ...(cursor === null ? {} : { after: { entry: cursor, eventIndex: null } })
  })
  try {
    for (const page of pages) {
      check()
      options.checkBackground?.()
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
          if (
            options.restoreOverlay &&
            (cutEntries.has(position) ||
              entry.type === 'session.forked' ||
              entry.type === 'session.switched' ||
              entry.type === 'session.rebound' ||
              (entry.type === 'message.user' && entry.batchId !== undefined))
          )
            return 'from-start'
          const cutting = cutEntries.get(position)
          if (
            from !== undefined &&
            cutting !== undefined &&
            cutting.eventIds.some(eventId => !fed.has(eventId))
          )
            return 'from-start'
          if (entry.type === 'message.user') {
            const keys = new Set([entry.id, entry.messageId ?? entry.id])
            for (const key of keys) {
              if (seenMessageKeys.has(key)) restoreAmbiguousMessages.add(key)
              seenMessageKeys.add(key)
            }
          }
          fed.set(entry.id, position)
          if (entry.type === 'turn.completed') completed.add(entry.id)
          if (budget === undefined) turnIndex.push(entry)
          else {
            const work = turnIndex.pushInSteps(entry)
            if (work !== undefined) await finishWorkInSlices(work, budget)
            if (turnIndex.reachesTrimmed()) return 'from-start'
            const pause = budget()
            if (pause !== undefined) await pause
          }
          if (
            restoreItems !== undefined &&
            (entry.type === 'session.compacted' ||
              entry.type === 'session.restored')
          )
            cutRestoreItems(restoreItems, entry)
          if (entry.type === 'turn.started') {
            turnCount++
            starts.set(entry.id, { id: TurnId.nth(turnCount) })
            const id = TurnId.nth(turnCount)
            startedAt.push([id, position, entry.id])
            restoreItems?.push({ id: entry.id, kind: 'turn', turnIds: [id] })
          }
          facts.push(entry, position)
          position++
        }
        const lastRow = chunk.at(-1)
        if (lastRow === undefined) continue
        cursor = lastRow.cursor.entry
        if (cursor % every !== 0) continue
        const row = (checkpoints.at(-1)?.row ?? 0) + 1
        const value: TurnIndexCheckpointRow = structuredClone({
          position,
          cursor,
          initialBindingId,
          projection,
          turnIndex: turnIndex.checkpoint(),
          facts: facts.checkpoint()
        })
        rows.push({ id: row, position, value })
        if (settingsKnown)
          rows.push({
            id: activeRow(row),
            position,
            value: activeCheckpoint(value, {
              incarnation: view.definition.incarnation,
              settings: snapshotSettings ?? view.definition.settings
            })
          })
        checkpoints.push({ row, position, cursor })
      }
      await slice()
    }
  } finally {
    pages.return(undefined)
  }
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
  for (const [turnId, at, startId] of startedAt) {
    span(turnId, at)
    spans.get(turnId)!.startId = startId
  }
  // Every entry the index attributes to a turn, as resolve() names it: for
  // the turns begun in this pass and the one carried in, still open.
  const at = (entryId: string) =>
    fed.get(entryId) ?? settled.positionOf(entryId)
  const carriedActive = from?.turnIndex.active ?? null
  for (const turnId of [
    ...(carriedActive === null || options.restoreOverlay
      ? []
      : [carriedActive]),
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
    if (
      message.turn === null ||
      (options.restoreOverlay &&
        message.position < from!.position &&
        (message.reboundAt ?? -1) < from!.position)
    )
      continue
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
    const entry = cutEntries.get(at)
    const turnIds = entry?.turnIds ?? []
    let smallest = at
    for (const position of positions) smallest = Math.min(smallest, position)
    for (const turnId of turnIds)
      smallest = Math.min(smallest, spans.get(turnId)?.first ?? at)
    for (const id of entry?.eventIds ?? [])
      smallest = Math.min(smallest, fed.get(id) ?? at)
    cuts.set(at, { at, smallest, turnIds, explicit: true })
  }
  const bound = new Map<string, TurnId>(resumed?.head.messages ?? [])
  const current = settled
    .boundUserMessages()
    .filter(
      message =>
        !options.restoreOverlay ||
        numberOf(message.turn) > from!.turnIndex.turnCount
    )
  // A resumed builder still names a settled message's entry id, but not its
  // messageId: that lives on the message, and a checkpoint keeps only messages
  // a later entry can rebind. Drop a key the builder no longer reports only
  // when it reported a messageId for every entry id it still binds. That is
  // when a turn's first batch message replaces the one the turn started with.
  const byTurn = new Map<TurnId, { ids: Set<string>; named: Set<string> }>()
  const reported = new Map<TurnId, Set<string>>()
  for (const message of current) {
    for (const key of [message.id, message.messageId]) {
      if (key === undefined) continue
      const previous = bound.get(key)
      if (previous !== undefined && previous !== message.turn)
        restoreAmbiguousMessages.add(key)
    }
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
  const tailValue = options.restoreOverlay
    ? undefined
    : structuredClone({
        position,
        cursor,
        initialBindingId,
        projection,
        turnIndex: settled.checkpoint(),
        facts: facts.checkpoint()
      })
  const head: TurnIndexHead = {
    version,
    epoch: view.epoch,
    segments,
    position,
    cursor,
    initialBindingId,
    turns: [...spans.values()].sort((a, b) => numberOf(a.id) - numberOf(b.id)),
    cuts: [...cuts.values()].sort((a, b) => a.at - b.at),
    ...(restoreItems === undefined
      ? {}
      : {
          restoreItems,
          restoreAmbiguousMessages: [...restoreAmbiguousMessages].sort()
        }),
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
    ...(tailValue === undefined
      ? { overlayMessageKeys: seenMessageKeys }
      : { tail: { position, value: tailValue } })
  }
}

type RestoreIdProgress = {
  logic: typeof TURN_INDEX_LOGIC
  epoch: string
  cursor: number | null
}

const restoreItemTypes = new Set<unknown>(Object.values(itemSources).flat())

/** A conservative index of IDs that can produce visible conversation items.
 * Both local and batch items get their ID directly from the saved row.
 * Synthetic raw entries, notices, handoffs and compaction finishes are not
 * conversation items, so their projection state is irrelevant to this proof. */
const prepareRestoreIds = async (
  host: Host,
  { view, check }: SnapshotRead,
  head: TurnIndexHead,
  options: { checkBackground?: () => void; signal?: AbortSignal },
  rebuild: boolean
): Promise<TurnIndexHead> => {
  const { stageRestoreIds, readRestoreIdsProgress } = host
  if (stageRestoreIds === undefined || readRestoreIdsProgress === undefined)
    return head
  const id = view.sessionId
  const saved = rebuild ? undefined : readRestoreIdsProgress(id)
  const progress =
    isObject(saved) &&
    saved['logic'] === TURN_INDEX_LOGIC &&
    saved['epoch'] === view.epoch &&
    (saved['cursor'] === null ||
      (typeof saved['cursor'] === 'number' &&
        head.cursor !== null &&
        saved['cursor'] <= head.cursor))
      ? (saved as RestoreIdProgress)
      : undefined
  let cursor = progress?.cursor ?? null
  const slice = timeSlice()
  const fence = () => {
    options.signal?.throwIfAborted()
    check()
    options.checkBackground?.()
  }
  const commitBatch = (ids: ReadonlyMap<string, number>) => {
    fence()
    stageRestoreIds(id, view.epoch, ids, {
      logic: TURN_INDEX_LOGIC,
      epoch: view.epoch,
      cursor
    } satisfies RestoreIdProgress)
  }
  // Seed a cursor for this epoch, then resume after each committed raw row.
  if (progress === undefined) commitBatch(new Map())
  const ids = new Map<string, number>()
  const add = (id: string, row: number) => {
    if (!ids.has(id)) ids.set(id, row)
  }
  const addChange = (event: unknown, row: number) => {
    if (
      isObject(event) &&
      restoreItemTypes.has(event['type']) &&
      typeof event['id'] === 'string'
    )
      add(event['id'], row)
  }
  let stagedThrough = cursor
  for (const page of host.historyPages(view, {
    raw: false,
    ...(cursor === null ? {} : { after: { entry: cursor, eventIndex: null } })
  })) {
    fence()
    for (const row of page) {
      cursor = row.cursor.entry
      if (row.type === 'batch') {
        for (const display of row.batch.display)
          if (restoreItemTypes.has(display.event.type))
            add(eventId(row.incarnation, display.key), cursor)
      } else {
        addChange(row.change, cursor)
        if (isObject(row.change)) addChange(row.change['event'], cursor)
      }
    }
    if (ids.size >= 512 || (cursor ?? 0) - (stagedThrough ?? 0) >= 512) {
      commitBatch(ids)
      ids.clear()
      stagedThrough = cursor
    }
    await slice()
  }
  if (cursor !== stagedThrough) commitBatch(ids)
  if (cursor !== head.cursor) return head
  fence()
  const published = { ...head, restoreIdPositions: 'history-rows' as const }
  host.saveTurnIndex(
    id,
    [{ id: 0, position: head.position, value: published }],
    false
  )
  return published
}

/** A part of the log a bounded turn read needs, read from a checkpoint. */
export type TurnReadWindow = {
  entries: LogEntry[]
  /** Compactions among them not known to have happened. */
  unconfirmed: ReadonlySet<string>
  offset: number
  checkpointCursor: number | null
  index: ReturnType<ReturnType<typeof TurnIndex.builder>['finish']>
  facts: TurnFactsCheckpoint | undefined
  initialBindingId: string | null
  definition: ReturnType<Host['historySnapshot']>['definition']
  /** The turns no cut names: the ones the whole log shows. */
  visibleOutside: ReadonlySet<TurnId>
  /** The turns a message from before this window went to. */
  answersEarlier: ReadonlySet<TurnId>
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
 * The log from `row`, or from its start, until past position `end`, folded as
 * a read of the whole log folds it.
 */
const foldWindow = async (
  host: Host,
  { view, check }: SnapshotRead,
  row: TurnIndexCheckpointRow | undefined,
  end: number,
  options: {
    signal?: AbortSignal | undefined
    restore?: boolean
    ownedCheckpoint?: boolean
  },
  onPage?: (page: Parameters<typeof foldSnapshotSettings>[1]) => void
): Promise<
  Omit<TurnReadWindow, 'visibleOutside' | 'coversEnd'> & {
    /** It stopped at an entry that may name what the checkpoint left out. */
    reachesTrimmed: boolean
  }
> => {
  const projection =
    row === undefined
      ? createHistoryProjection()
      : options.ownedCheckpoint
        ? row.projection
        : structuredClone(row.projection)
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
  const unconfirmed = new Set<string>()
  let position = row?.position ?? 0
  let initialBindingId = row?.initialBindingId ?? null
  let cursor = row?.cursor ?? null
  const slice = timeSlice()
  const budget = options.restore ? sliceWork(options.signal) : undefined
  const pages = host.historyPages(view, {
    raw: false,
    ...(options.restore ? { parts: true } : {}),
    ...(row?.cursor == null
      ? {}
      : { after: { entry: row.cursor, eventIndex: null } })
  })
  try {
    for (const page of pages) {
      check()
      if (options.signal?.aborted)
        throw new HyperFailure('cancelled', 'The reader left.')
      onPage?.(page)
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
      for (const id of part.unconfirmed) unconfirmed.add(id)
      for (const entry of part.entries) {
        if (budget !== undefined) {
          const work = turnIndex.pushInSteps(entry)
          if (work !== undefined) await finishWorkInSlices(work, budget)
        } else turnIndex.push(entry)
        entries.push(entry)
        position++
      }
      if (options.restore) check()
      if (position > end || turnIndex.reachesTrimmed()) break
      await slice()
    }
  } finally {
    pages.return(undefined)
  }
  const builder = openIndex(view.definition.incarnation)
  const built =
    budget === undefined
      ? builder.finish()
      : await finishWorkInSlices(builder.finishInSteps(), budget)
  if (options.restore) check()
  const offset = row?.position ?? 0
  return {
    entries,
    unconfirmed,
    reachesTrimmed: builder.reachesTrimmed(),
    offset,
    answersEarlier: new Set(
      builder
        .messageRefs()
        .flatMap(({ turn, position }) =>
          turn !== null && position < offset ? [turn] : []
        )
    ),
    checkpointCursor: row?.cursor ?? null,
    index: built,
    facts: row?.facts,
    initialBindingId,
    definition: view.definition,
    bindingId: projection.bindingId ?? view.definition.incarnation,
    cursor,
    projection
  }
}

/**
 * The log from the checkpoint before history row `from` to its end. An index
 * behind the log is used when it has that checkpoint: what was saved since is
 * folded here anyway. Undefined before anything is folded, and an index asked
 * for in the background, when it doesn't. Also undefined when something after
 * the checkpoint may name what the small checkpoint left out, or when that one
 * would have been too large to save.
 */
export const readTailWindow = async (
  given: Partial<Host> & Omit<Host, 'readTurnIndexRow' | 'saveTurnIndex'>,
  at: SnapshotRead,
  from: number,
  { signal }: { signal?: AbortSignal | undefined }
): Promise<TurnReadWindow | undefined> => {
  const { readTurnIndexRow, saveTurnIndex } = given
  if (readTurnIndexRow === undefined || saveTurnIndex === undefined)
    return undefined
  const host = { ...given, readTurnIndexRow, saveTurnIndex }
  const { view } = at
  const id = view.sessionId
  const log = cachedRow(() => asLog(readTurnIndexRow(id, LOG_ROW)))
  const miss = (checkpoint?: number) => {
    host.requestTurnIndex?.(id, false, checkpoint)
    return undefined
  }
  if (
    log === undefined ||
    log.epoch !== view.epoch ||
    log.model !== modelOf(view) ||
    !prefixOf(log.segments, segmentsOf(view))
  )
    return miss()
  if (!log.usable) return undefined
  // None before the first: the log's own start is as near.
  const nearest = Math.floor((from - 1) / log.every)
  const row =
    nearest === 0
      ? undefined
      : cachedRow(() =>
          asActiveCheckpoint(readTurnIndexRow(id, activeRow(nearest)))
        )
  at.check()
  if (nearest > 0 && row?.cursor !== nearest * log.every) return miss(nearest)
  if (row !== undefined && 'oversized' in row) return undefined
  const { definition } = view
  // Settings belong to one agent: another's were left with it.
  const saved = row?.settings
  let settings =
    saved?.incarnation === definition.incarnation ? saved.settings : undefined
  const { reachesTrimmed, ...window } = await foldWindow(
    host,
    at,
    row,
    Infinity,
    { signal, restore: true },
    page => {
      settings = foldSnapshotSettings(definition, page, settings)
    }
  )
  if (reachesTrimmed) return undefined
  // A second finish of a compaction is not shown. Of one that neither began
  // here nor was open, only the ones left out could tell.
  if (row?.compactionsTrimmed) {
    const begun = new Set(row.projection.compactions.keys())
    for (const entry of window.entries)
      if (entry.type === 'compaction.started') begun.add(entry.attemptId)
      else if (
        entry.type === 'compaction.finished' &&
        !begun.has(entry.attemptId)
      )
        return undefined
  }
  return {
    ...window,
    visibleOutside: new Set(),
    coversEnd: true,
    tailBindingId: window.bindingId,
    settings: settings ?? definition.settings
  }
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
    at?: SnapshotRead
    head?: TurnIndexHead
    restore?: boolean
    maxRestoreRows?: number
    restoreProofThrough?: number | null
    restoreMiss?: (reason: string) => undefined
  }
): Promise<TurnReadWindow | undefined> => {
  const id = sessionId as SessionId
  const { at } = options
  if (at === undefined)
    return readOneEpoch(host, id, at =>
      readTurnWindow(host, sessionId, range, { ...options, at })
    )
  const { view, check } = at
  const head =
    options.head ?? (await extendTurnIndex(host, sessionId, { ...options, at }))
  const spans = options.restore
    ? undefined
    : new Map(head.turns.map(span => [span.id, span]))
  const spanFor = (id: TurnId) =>
    spans === undefined
      ? head.turns.find(span => span.id === id)
      : spans.get(id)
  if (head.turns.length === 0) return undefined
  const fromN =
    range.fromTurn === undefined
      ? numberOf(head.turns[0]!.id)
      : numberOf(range.fromTurn)
  const toN =
    range.toTurn === undefined
      ? numberOf(head.turns.at(-1)!.id)
      : numberOf(range.toTurn)
  if (
    (range.fromTurn !== undefined && spanFor(range.fromTurn) === undefined) ||
    (range.toTurn !== undefined && spanFor(range.toTurn) === undefined)
  )
    return undefined
  const named = options.restore
    ? undefined
    : new Set(head.cuts.flatMap(cut => cut.turnIds))
  const uncut =
    named === undefined ? [] : head.turns.filter(span => !named.has(span.id))
  let before = uncut.filter(span => numberOf(span.id) < fromN).at(-1)
  if (
    options.restore &&
    range.fromTurn !== undefined &&
    head.restoreItems !== undefined
  ) {
    const pivot = head.restoreItems.findIndex(
      item => item.kind === 'turn' && item.turnIds[0] === range.fromTurn
    )
    const previous = head.restoreItems[pivot - 1]
    before =
      previous?.kind === 'turn' ? spanFor(previous.turnIds[0]!) : undefined
  }
  const after = uncut.find(span => numberOf(span.id) > toN)
  let start =
    range.fromTurn === undefined
      ? 0
      : (before?.first ??
        (options.restore ? spanFor(range.fromTurn)!.first : 0))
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
  // The duplicate-ID proof only covers the prefix through its saved cursor.
  const proofThrough = options.restoreProofThrough
  const checkpoints =
    proofThrough === undefined
      ? head.checkpoints
      : head.checkpoints.filter(
          candidate =>
            proofThrough !== null &&
            candidate.cursor !== null &&
            candidate.cursor <= proofThrough
        )
  const readFrom = async (
    from: number
  ): Promise<TurnReadWindow | 'missing-request' | undefined> => {
    const checkpoint = checkpoints
      .filter(candidate => candidate.position <= from)
      .at(-1)
    if (
      checkpoint === undefined &&
      proofThrough !== undefined &&
      head.checkpoints.some(candidate => candidate.position <= from)
    )
      return options.restoreMiss?.('prefix-id-proof-incomplete')
    if (options.maxRestoreRows !== undefined) {
      if (checkpoint?.cursor == null || checkpoint.cursor <= 0)
        return options.restoreMiss?.('overlay-window-checkpoint-missing')
      if (
        view.historyRevision - checkpoint.cursor > options.maxRestoreRows ||
        host.fitsActiveDisplayRange?.(
          view,
          checkpoint.cursor,
          maxRestoreOverlayBytes
        ) === false
      )
        return options.restoreMiss?.('overlay-window-budget')
    }
    const readCheckpoint = (key: number) =>
      asCheckpoint(
        host.readTurnIndexRow(
          id,
          key,
          options.maxRestoreRows === undefined
            ? undefined
            : maxRestoreCheckpointBytes
        )
      )
    const row =
      checkpoint === undefined
        ? undefined
        : options.restore
          ? cachedRow(() => readCheckpoint(checkpoint.row))
          : readCheckpoint(checkpoint.row)
    check()
    if (
      checkpoint !== undefined &&
      (row === undefined ||
        row.position !== checkpoint.position ||
        row.cursor !== checkpoint.cursor)
    )
      return options.restoreMiss?.('window-checkpoint-missing')
    const folded = await foldWindow(
      host,
      at,
      row,
      options.maxRestoreRows === undefined ? end : Infinity,
      { ...options, ownedCheckpoint: options.maxRestoreRows !== undefined }
    )
    if (options.maxRestoreRows !== undefined && folded.reachesTrimmed)
      return options.restoreMiss?.('overlay-window-reaches-prefix')
    const { index: built } = folded
    // Restore compares event IDs. The carried request reference is enough
    // for the cut, and a fresh handoff reads its retained range from row zero.
    if (!options.restore && from > 0) {
      // A turn's decision shows its request: one outside the part needs the
      // whole read.
      // Requests a later cut replaced still count, as the whole read finds them.
      const ids = new Set<string>()
      const collect = (
        items: readonly {
          item: { id: string }
          replaced?: readonly unknown[]
        }[]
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
      if (requestMissing(built.items)) return 'missing-request'
    }
    return {
      ...folded,
      visibleOutside: new Set(uncut.map(span => span.id)),
      coversEnd: folded.offset + folded.entries.length >= head.position,
      ...(head.tailBindingId === undefined
        ? {}
        : { tailBindingId: head.tailBindingId }),
      ...(head.settings === undefined ? {} : { settings: head.settings })
    }
  }
  // Restore already includes the starts of the discarded turns in its
  // bounds. A late item on an earlier retained turn uses carried ownership.
  // Only a cut in the checkpoint prelude can require an earlier checkpoint.
  for (let from = start; ; ) {
    const checkpoint = checkpoints
      .filter(candidate => candidate.position <= from)
      .at(-1)
    const offset = checkpoint?.position ?? 0
    if (
      !options.restore ||
      !head.cuts.some(
        cut => cut.at >= offset && cut.at <= end && cut.smallest < offset
      )
    ) {
      const read = await readFrom(from)
      if (read !== 'missing-request') return read
    }
    from =
      checkpoints.filter(candidate => candidate.position < offset).at(-1)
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
    return await readTurnWindow(foregroundTurnIndex(host), sessionId, range, {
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
