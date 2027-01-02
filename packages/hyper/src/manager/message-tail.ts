import { randomUUID } from 'node:crypto'
import { deserialize, serialize } from 'node:v8'
import {
  createSharedProjection,
  eventId,
  fitsProjectionBytes,
  isRawSlot,
  nameUsage,
  projectionVersion,
  rawSlot
} from '../events/projection.js'
import type { SharedEntry } from '../events/schema.js'
import {
  rowEndSequence,
  sequenceProjectionVersion,
  sequenceStride
} from '../events/sequence.js'
import { createSequencedProjection } from '../events/sequenced-projection.js'
import type { TurnId } from '../events/turn-id.js'
import { deliversEntry } from '../events/typed-read.js'
import type { SessionId } from '../events/values.js'
import { HyperFailure } from '../failure.js'
import { DerivedFilePending } from '../host/derived-file.js'
import {
  type HistorySnapshot,
  pageRows,
  wholePages
} from '../host/files/session-history.js'
import type { createKeeperHost } from '../host/host.js'
import {
  type ReleasePayload,
  type ReleasePublication,
  releasePayloadChunk,
  releaseReplayRows,
  type TailRelease
} from '../host/message-tail-release.js'
import { createMessageTailSaver } from '../host/message-tail-save.js'
import type {
  MessageTailHead,
  MessageTailPoint,
  MessageTailPositions,
  MessageTailSlot,
  MessageTailStore,
  TailMessage,
  TailPosition,
  TailRawSlot
} from '../host/message-tail-store.js'
import {
  legacyReleaseCoverageSlot,
  releaseCoverageSlot,
  UnreadableMessageTail
} from '../host/message-tail-store.js'
import { createSaveTimes } from '../host/save-times.js'
import { encodeSavedValue } from '../host/saved-value.js'
import type { StoreWork } from '../host/store-work.js'
import { backgroundTurn, foregroundRead } from '../host/time-slice.js'
import type { BackgroundJob, BackgroundWork } from './background-work.js'
import {
  createHistoryJobScheduler,
  isParkedHistoryJob,
  retryHistoryJob
} from './history-job-scheduler.js'
import { createPacer } from './pacing.js'

type Host = Pick<
  ReturnType<typeof createKeeperHost>,
  | 'historySnapshot'
  | 'extendHistorySnapshot'
  | 'guardHistoryEpoch'
  | 'messageTailPages'
  | 'messageTailSourcePath'
  | 'prepareIndex'
  | 'readHistory'
  | 'saveIndexCopy'
  | 'withRecent'
  | 'withRecentReader'
>
/**
 * Builds take turns, in order, across sessions. A turn is held from `take`
 * until `drop`; a paced build drops its turn while it rests, so another
 * session's build runs in the rest, and takes it back when it resumes.
 */
const createBuildTurns = () => {
  let last: Promise<void> = Promise.resolve()
  return () => {
    let free: (() => void) | undefined
    return {
      async take(): Promise<void> {
        const previous = last
        last = new Promise<void>(resolve => {
          free = resolve
        })
        await previous
      },
      drop(): void {
        free?.()
        free = undefined
      }
    }
  }
}
type BuildTurn = ReturnType<ReturnType<typeof createBuildTurns>>

type Project = ReturnType<typeof createSequencedProjection>
type SequencedEntry = SharedEntry & { seq: number }
type Page = ReturnType<Host['readHistory']>['entries']
type Direction = {
  before?: string
  after?: string | null
  raw?: boolean
  types?: readonly SharedEntry['type'][]
}

const checkpointRows = 256
const freshnessRows = 2 * checkpointRows
// How long a session's first read waits for its index's file to be ready.
const filePatienceMs = 250
export const maxEntrySeekRows = 2 * checkpointRows + pageRows
const entryChunk = 128
// Typed entries are written with their checkpoint. One saved row can release
// far more than a checkpoint should write at once, and those spill early.
const heldReleaseEntries = 4096
const stagedSizeBatch = 128
const maxPartialPayloads = 8
let packedBuilderRunning = false
const rawReleaseBytes = 256 * 1024
const packedRangeBytes = 512 * 1024
const packedRangeEntries = 1024
const releaseWriteBytes = 128 * 1024
const maxReleaseRetryMs = 60_000
const legacyIndexLogic = `${projectionVersion}:2`
const indexLogic = `${legacyIndexLogic}:seq:${sequenceProjectionVersion}`
const maxUnindexedRows = 2048
const vendorRaw = 'vendor-raw'

// Full pages are immutable once written. Re-project the active store's last
// partial page so an appended approval closure sees the same page as a full read.
const stableThrough = (view: HistorySnapshot): number => {
  let through = 0
  for (const [index, segment] of view.segments.entries()) {
    const rows =
      index === view.segments.length - 1
        ? segment.last - (segment.last % pageRows)
        : segment.last
    if (rows > 0) through = segment.base + rows
  }
  return through
}

const prefixAt = (view: HistorySnapshot, cursor: number): string =>
  JSON.stringify(
    view.segments
      .filter(segment => segment.base <= cursor)
      .map(segment => [
        segment.incarnation ?? null,
        segment.base,
        Math.min(segment.last, cursor - segment.base),
        segment.seeds.size > 0
      ])
  )

const projectPage = (
  project: Project,
  view: HistorySnapshot,
  entries: Page,
  observeUsage?: (id: string, provider: string) => void
) => project.iterate({ ...view, entries }, undefined, observeUsage)

const sequenceCapacity = (sessionId: SessionId) =>
  new HyperFailure(
    'sequence-capacity',
    'This conversation exceeds the available sequence positions.',
    { sessionId }
  )

const resolvesApproval = (row: Page[number]): boolean => {
  if (row.type === 'batch')
    return row.batch.display.some(
      ({ event }) => event.type === 'approval.resolved'
    )
  const change = row.change
  if (change === null || typeof change !== 'object' || Array.isArray(change))
    return false
  const event = change['event']
  return (
    change['type'] === 'approval.resolved' ||
    (event !== null &&
      typeof event === 'object' &&
      !Array.isArray(event) &&
      event['type'] === 'approval.resolved')
  )
}

const addEntry = (
  point: MessageTailPositions,
  entry: SharedEntry
): TailMessage | undefined => {
  const type =
    entry.type === 'raw' && entry.issue === undefined ? vendorRaw : entry.type
  const position = { page: point.cursor, entry: ++point.entries }
  point.lastByType.set(type, position)
  if (type === 'message.user' || type === 'text.completed')
    return { ...position, number: ++point.messages, id: entry.id, type }
  return undefined
}

const lastDelivered = (
  point: MessageTailPositions,
  input: Direction
): TailPosition => {
  let last = { page: 0, entry: 0 }
  for (const [type, position] of point.lastByType) {
    const entry = type === vendorRaw ? { type: 'raw' } : { type, issue: '' }
    if (position.entry > last.entry && deliversEntry(entry, input))
      last = position
  }
  return last
}

export type BeginMessagePhase = (
  phase: 'checkpoint' | 'suffixFold' | 'windowReplay'
) => () => void

type MessagePositions = Pick<
  MessageTailStore,
  'anchor' | 'seek' | 'readCheckpointBefore'
>

/** Merge the unindexed suffix with the committed prefix. Staged messages
 * beyond the captured head can be rewritten by the background builder. */
const withSuffix = (
  store: MessageTailStore,
  head: MessageTailHead,
  suffix: readonly TailMessage[]
): MessagePositions => ({
  anchor: (id, type) =>
    suffix.findLast(
      message =>
        message.id === id && (type === undefined || type === message.type)
    ) ?? store.anchor(id, type, head.messages),
  seek(side, pivot, offset, type) {
    const matching = suffix.filter(
      message =>
        (type === undefined || message.type === type) &&
        (side === 'before' ? message.number < pivot : message.number > pivot)
    )
    if (side === 'before')
      return offset < matching.length
        ? matching[matching.length - offset - 1]
        : store.seek(side, pivot, offset - matching.length, type, head.messages)
    const saved = store.seek(side, pivot, offset, type, head.messages)
    if (saved !== undefined) return saved
    const prefixCount =
      pivot < head.messages ? store.countAfter(pivot, head.messages, type) : 0
    return matching[offset - prefixCount]
  },
  readCheckpointBefore: (number, check, turn) =>
    store.readCheckpointBefore(number, check, turn)
})

const locate = async (
  store: MessagePositions,
  headMessages: number,
  tail: MessageTailPositions,
  count: number,
  input: Direction,
  assertOpen: () => void,
  loadHead: () => Promise<MessageTailHead>,
  turn: () => Promise<void>
) => {
  const user = input.types === undefined || input.types.includes('message.user')
  const text =
    input.types === undefined || input.types.includes('text.completed')
  const type =
    user === text ? undefined : user ? 'message.user' : 'text.completed'
  const id = input.before ?? input.after
  const anchor =
    id == null || !(user || text) ? undefined : store.anchor(id, type)
  if (id != null && anchor === undefined) return undefined
  const before = (pivot: number, offset: number) =>
    user || text ? store.seek('before', pivot, offset, type) : undefined
  const after = (pivot: number, offset: number) =>
    user || text ? store.seek('after', pivot, offset, type) : undefined
  const end = lastDelivered(tail, input)
  const first =
    input.before !== undefined
      ? before(anchor!.number, count)
      : input.after !== undefined
        ? anchor
        : before(tail.messages + 1, count)
  const last =
    input.before !== undefined
      ? (before(anchor!.number, 0) ?? { page: 0, entry: 0 })
      : input.after !== undefined
        ? (after(anchor?.number ?? 0, count - 1) ?? end)
        : end
  // A checkpoint at the page containing the boundary may already have
  // consumed entries which follow that message. Start strictly before it.
  const point =
    first === undefined
      ? undefined
      : headMessages < first.number
        ? await loadHead()
        : await store.readCheckpointBefore(first.number, assertOpen, turn)
  return { from: first?.entry ?? 0, last, newer: last.entry < end.entry, point }
}

export const createMessageTail = (
  host: Host,
  nameModel: Parameters<typeof createSharedProjection>[1],
  reportRejectedEvent: Parameters<typeof createSharedProjection>[2],
  assertReadable: () => void,
  report: (message: string, id: SessionId) => void,
  timedStoreWork?: (
    step: string,
    id: SessionId,
    incarnation: string | (() => string | undefined)
  ) => StoreWork,
  checkpointPublished?: (
    id: SessionId,
    epoch: string,
    canResume: (seq: number) => boolean
  ) => void,
  prepareTurnIndex?: (
    id: SessionId,
    rebuild: boolean,
    check: () => void,
    checkpoint: number | undefined,
    forkCuts: ReadonlySet<TurnId>,
    ordinary: boolean
  ) => Promise<void>,
  backgroundWork?: BackgroundWork
) => {
  let closed = false
  // Every saver with a worker that may still be running, from its start until it is
  // closed. Several builds can be mid-encode at once while one rests, so close
  // cancels all of them, not only the latest.
  const liveSavers = new Set<ReturnType<typeof createMessageTailSaver>>()
  const startSaver = () => {
    // Refused after close: close has taken its snapshot, so a saver started now
    // would be one it never cancels. Checked before the worker exists.
    assertOpen()
    const saver = createMessageTailSaver()
    liveSavers.add(saver)
    return saver
  }
  const assertOpen = () => {
    if (closed) throw new Error('The message tail is closed.')
    assertReadable()
  }
  const seen = new Set<SessionId>()
  type ReleaseDemand = {
    epoch: string
    version: string
    revision: number
    state: 'queued' | 'running' | 'complete' | 'failed'
    failures: number
    retryAt: number
    /** Rows without coverage when this was queued. Set by its first run. */
    tailRows?: number
  }
  const releaseRequests = new Map<SessionId, ReleaseDemand>()
  const releaseViews = new Map<SessionId, HistorySnapshot>()
  const brokenReleases = new Map<
    SessionId,
    { version: string; pending: boolean }
  >()
  /**
   * How far builds wrote release payloads past the published coverage. The
   * next build reuses them, so giving way does not write a payload again. Only
   * this process knows it: one that starts anew trims what it finds. The sizes
   * stay in the store, so a burst of payloads takes no memory here.
   */
  type StagedReleases = {
    epoch: string
    incarnation: string | undefined
    /** The last entry with a written payload. */
    through: number
    /** Payloads up to there that are not completely written. */
    partial: Set<number>
    /** Entries were written ahead of their checkpoint. */
    spilled: boolean
  }
  const stagedReleases = new Map<SessionId, StagedReleases>()
  type LegacySweep = { slot: 0 | 1; after: number | undefined }
  const sweeps = new Map<SessionId, LegacySweep | null>()
  const cleanups = new Map<SessionId, Set<MessageTailSlot>>()
  const queueCleanup = (id: SessionId, ...slots: MessageTailSlot[]) => {
    if (closed) return
    const pending = cleanups.get(id) ?? new Set<MessageTailSlot>()
    for (const slot of slots) pending.add(slot)
    cleanups.set(id, pending)
    jobs.request(id)
  }
  const queueSweep = (id: SessionId) => {
    if (closed || sweeps.has(id)) return
    sweeps.set(id, { slot: 0, after: undefined })
    queueCleanup(id, 0, 1, legacyReleaseCoverageSlot, releaseCoverageSlot)
  }
  const turnIndexRequested = new Map<
    SessionId,
    {
      rebuild: boolean
      checkpoint: number | undefined
      forkCuts: ReadonlySet<TurnId>
      ordinary: boolean
    }
  >()
  const tailRequested = new Map<SessionId, symbol>()
  const jobs = createHistoryJobScheduler({
    assertOpen,
    run: prepareSession,
    prefer: id => tailRequested.has(id),
    report: (error, id) =>
      report(`Could not update message tail: ${String(error)}`, id)
  })
  const { foreground } = jobs
  backgroundWork?.setQueued(() => jobs.queued())
  const request = (id: SessionId, urgent = false) => {
    tailRequested.set(id, Symbol())
    jobs.request(id, urgent)
  }
  const committed = (id: SessionId) => {
    tailRequested.set(id, Symbol())
    jobs.committed(id)
  }
  const preparing = new Map<SessionId, Promise<void>>()
  const copying = new Map<SessionId, Promise<void>>()
  /** Sessions whose files are being removed: nothing new may open them. */
  const fenced = new Map<SessionId, number>()
  /** Sessions whose first read has checked the index's file. */
  const awaited = new Set<SessionId>()
  /** Sessions whose file was ready, until a use of it fails. */
  const ready = new Set<SessionId>()
  /** Makes the index's file ready to open, off the host thread. */
  const prepareFile = (id: SessionId): Promise<void> | undefined => {
    if (closed || fenced.has(id) || ready.has(id)) return undefined
    const running = preparing.get(id)
    if (running !== undefined) return running
    const start = host.prepareIndex(id)
    if (start === undefined) {
      ready.add(id)
      return undefined
    }
    const work = start
      .then(() => void ready.add(id))
      .finally(() => preparing.delete(id))
    preparing.set(id, work)
    return work
  }
  const failedFiles = new Map<SessionId, unknown>()
  /** Gives a job up while its file is prepared, so that other sessions' run. */
  const needFile = (id: SessionId): void => {
    if (failedFiles.has(id)) {
      const error = failedFiles.get(id)
      failedFiles.delete(id)
      throw error
    }
    const work = prepareFile(id)
    if (work === undefined) return
    jobs.parkUntil(
      id,
      work.catch(error => {
        failedFiles.set(id, error)
      })
    )
  }
  /**
   * Lets a session's first read wait a moment for a file that starts from its
   * saved copy, because a long session reads far more without it. Only that
   * read waits, never the host, and then it goes on with what it can use.
   */
  const awaitFile = async (id: SessionId): Promise<void> => {
    if (closed || fenced.has(id) || awaited.has(id)) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const work = prepareFile(id)
      if (work === undefined) return
      const patience = new Promise<void>(resolve => {
        timer = setTimeout(resolve, filePatienceMs)
      })
      await Promise.race([work, patience])
    } catch {
      // The read meets the same error, or can do without the file.
    } finally {
      clearTimeout(timer)
      awaited.add(id)
    }
  }
  const views = new Map<SessionId, HistorySnapshot>()
  const invalid = new Map<
    SessionId,
    { slot: MessageTailSlot; version: string }
  >()
  const index = <T>(id: SessionId, read: (store: MessageTailStore) => T) =>
    host.withRecent(id, store => read(store.messageTailIndex()))

  const pages = (
    view: HistorySnapshot,
    from: number,
    through = view.historyRevision,
    raw: boolean | 'slots' | 'prepare-slots' = false,
    rowsPerPage?: number
  ) =>
    rowsPerPage === undefined
      ? host.messageTailPages(view, from, through, raw)
      : host.messageTailPages(view, from, through, raw, { rowsPerPage })

  /** The same rows for a page read, where a page of many bytes comes in parts. */
  const readPages = (
    view: HistorySnapshot,
    from: number,
    through: number,
    raw: boolean | 'slots'
  ) => host.messageTailPages(view, from, through, raw, { parts: true })

  const observedSlots = new Map<
    SessionId,
    {
      epoch: string
      layouts: Map<string, TailRawSlot>
      sources: Set<string>
      bytes: number
    }
  >()

  const rawLayout = (
    view: HistorySnapshot,
    row: Page[number]
  ): TailRawSlot | undefined => {
    if (row.type !== 'batch' || row.missingRawSlots !== true) return undefined
    const source = view.segments.findLast(
      segment => segment.base < row.cursor.entry
    )
    if (source === undefined)
      throw new UnreadableMessageTail('A raw slot has no source store.')
    return {
      ...(source.incarnation === undefined
        ? {}
        : {
            file: host.messageTailSourcePath(view.sessionId, source.incarnation)
          }),
      position: row.cursor.entry - source.base,
      keys:
        row.rawSlots === true
          ? encodeSavedValue(row.batch.raw.map(frame => frame.key))
          : null
    }
  }

  const rememberRawSlots = (view: HistorySnapshot, page: Page): void => {
    const id = view.sessionId
    let pending = observedSlots.get(id)
    for (const row of page) {
      const layout = rawLayout(view, row)
      if (layout === undefined) continue
      if (pending?.epoch !== view.epoch) {
        pending = {
          epoch: view.epoch,
          layouts: new Map(),
          sources: new Set(),
          bytes: 0
        }
        observedSlots.set(id, pending)
      }
      const key = JSON.stringify([layout.file, layout.position])
      if (pending.layouts.has(key) || pending.bytes >= 128 * 1024) continue
      if (
        layout.file !== undefined &&
        !pending.sources.has(layout.file) &&
        pending.sources.size >= 4
      )
        continue
      if (layout.file !== undefined) pending.sources.add(layout.file)
      pending.layouts.set(key, layout)
      pending.bytes += 32 + (layout.keys?.byteLength ?? 0)
      request(id)
    }
  }

  const projection = (
    id: SessionId,
    point?: MessageTailPoint,
    naming = true,
    takeCheckpoint = true
  ) =>
    createSequencedProjection(
      checkpoint =>
        createSharedProjection(
          id,
          naming ? nameModel : undefined,
          naming ? reportRejectedEvent : undefined,
          undefined,
          checkpoint,
          takeCheckpoint
        ),
      point?.sequence === undefined
        ? undefined
        : { ...point.sequence, projection: point.checkpoint }
    )

  const checkpoint = (project: Project, epoch: string) => {
    const { projection, ...sequence } = project.checkpoint(false)
    return { checkpoint: projection, sequence, epoch }
  }

  const validHeadPrefix = (
    view: HistorySnapshot,
    saved: Pick<MessageTailHead, 'cursor' | 'epoch' | 'logic' | 'prefix'>
  ): boolean =>
    saved.logic === indexLogic &&
    saved.epoch === view.epoch &&
    saved.cursor <= stableThrough(view) &&
    saved.prefix === prefixAt(view, saved.cursor)

  const validHead = (
    view: HistorySnapshot,
    saved: MessageTailHead | undefined
  ): saved is MessageTailHead =>
    saved !== undefined &&
    saved.sequence !== undefined &&
    validHeadPrefix(view, saved)

  const legacyHead = (
    view: HistorySnapshot,
    saved: Pick<MessageTailHead, 'cursor' | 'logic' | 'prefix'>
  ): boolean =>
    saved.logic === legacyIndexLogic &&
    saved.prefix === prefixAt(view, saved.cursor)

  const readableHead = async (
    store: MessageTailStore,
    beforeChunk: () => Promise<void>
  ) => {
    try {
      return await store.readHead(assertOpen, backgroundTurn, beforeChunk)
    } catch (error) {
      if (!(error instanceof UnreadableMessageTail)) throw error
      return undefined
    }
  }

  const clearRows = async (
    id: SessionId,
    slot: MessageTailSlot,
    pause = () => jobs.waitUntilIdle(id)
  ) => {
    await pause()
    while (index(id, store => store.at(slot).clearRows())) {
      await backgroundTurn()
      await pause()
    }
  }

  const cleanRetired = async (
    id: SessionId,
    pause = () => jobs.waitUntilIdle(id)
  ) => {
    await pause()
    const retired = index(id, store => store.retired())
    if (retired === undefined) return
    await clearRows(id, retired, pause)
    await pause()
    index(id, store => store.at(retired).finishRetirement())
  }

  /** Sessions whose copy of the old tables has begun in this process. */
  const copyingOld = new Set<SessionId>()
  /** Sessions whose old tables could not be copied. */
  const unusableOld = new Set<SessionId>()
  /** Starts an empty index from the tables an older Hyper left, if they hold. */
  const copyOldIndex = async (
    view: HistorySnapshot,
    pause: () => Promise<void>
  ) => {
    const id = view.sessionId
    if (unusableOld.has(id)) return
    try {
      const holds = await host.withRecentReader(id, async store => {
        const old = store.readable()
        return old.old && validHead(view, await readableHead(old, pause))
      })
      if (!holds) return
      await pause()
      if (!copyingOld.has(id)) {
        // Rows without a head can come from an index that was dropped.
        const slot = index(id, store => store.slot)
        await clearRows(id, slot, pause)
        copyingOld.add(id)
      }
      while (index(id, store => store.copyFromMain())) {
        await backgroundTurn()
        await pause()
      }
      copyingOld.delete(id)
    } catch (error) {
      // Damage may lie in the old tables: the next build does without them.
      if (
        error instanceof UnreadableMessageTail &&
        !(error instanceof DerivedFilePending)
      )
        unusableOld.add(id)
      throw error
    }
  }

  /**
   * Starts a copy that survives a power loss, while the session is quiet.
   * Only this session's jobs wait for the disk.
   */
  const saveCopy = (id: SessionId): 'idle' | void => {
    if (closed || tailRequested.has(id)) return
    if (!jobs.isQuiet(id)) return 'idle'
    jobs.check(id)
    const job = backgroundWork?.begin('derived-copy', id)
    const copy = host.saveIndexCopy(id)
    // Only the synchronous start of the copy runs on this thread; the rest waits on the disk.
    job?.pause()
    const settled = copy
      .catch(error => {
        if (error instanceof UnreadableMessageTail) ready.delete(id)
        // The working file is unharmed, and the next quiet moment tries again.
        if (!closed)
          report(
            `Could not save a copy of the message tail: ${String(error)}`,
            id
          )
      })
      .finally(() => {
        copying.delete(id)
        job?.finish()
      })
    copying.set(id, settled)
    jobs.hold(id, settled)
  }

  const heldReleases = Symbol('typed release coverage held by an approval')
  const staleReleaseCoverage = Symbol('stale typed release coverage')
  const deprioritizeReleases = Symbol('defer typed release coverage')

  const build = (
    view: HistorySnapshot,
    background: boolean,
    onIdle: boolean,
    indexReleases: boolean,
    turn: BuildTurn
  ): Promise<boolean> => {
    // Counted per job. CPU is counted between yields, so the awaits a run makes
    // without yielding can include other work on the thread.
    const job = backgroundWork?.begin(
      indexReleases ? 'typed-coverage' : 'index',
      view.sessionId
    )
    // Without counting there is nothing to finish: the build's own promise is kept.
    if (job === undefined)
      return buildFolds(
        view,
        background,
        onIdle,
        indexReleases,
        undefined,
        turn
      )
    return buildFolds(
      view,
      background,
      onIdle,
      indexReleases,
      job,
      turn
    ).finally(() => job.finish())
  }

  const buildFolds = async (
    view: HistorySnapshot,
    background: boolean,
    onIdle: boolean,
    indexReleases: boolean,
    job: BackgroundJob | undefined,
    turn: BuildTurn
  ): Promise<boolean> => {
    const id = view.sessionId
    const timing = timedStoreWork?.(
      indexReleases ? 'typed-release-coverage' : 'message-tail',
      id,
      view.tail.incarnation
    )
    const saveTimes = timing === undefined ? undefined : createSaveTimes()
    const timedIndex = <T>(use: (store: MessageTailStore) => T) =>
      index(id, store => {
        store.saveTimes = saveTimes
        return use(store)
      })
    const publishOpen = () =>
      indexReleases || (onIdle && (!background || jobs.isQuiet(id)))
    const wait = async () =>
      background ? jobs.check(id) : jobs.waitUntilIdle(id)
    await wait()
    const epoch = host.guardHistoryEpoch(id, view.epoch)
    const check = () => {
      assertOpen()
      if (!epoch.check())
        throw indexReleases ? staleReleaseCoverage : retryHistoryJob
    }
    // Work since the last saved point is folded again after giving way. Other
    // sessions commit more often than one checkpoint takes to encode, so each
    // run saves one before it gives way to them.
    let progressed = false
    // An approval hold prevents saving. A run folds this many held rows, then
    // gives way with nothing saved and waits longer before each new try.
    let heldRows = 0
    // A typed build rests as long as each slice took, so a large session
    // uses about half a core. Other sessions' work runs in the rest.
    const pacer = indexReleases ? createPacer() : undefined
    const pause = async () => {
      // A rest gives the slot up, so queued work runs in it; this build keeps
      // its state and gets the slot back before it goes on.
      const owed = pacer?.owed() ?? 0
      job?.pause()
      if (owed >= 1) {
        job?.paused()
        // Other sessions' builds run in the rest, so this build's turn goes too.
        turn.drop()
        await jobs.yieldSlot(id, owed)
        await turn.take()
      }
      await wait()
      job?.resume()
      if (
        indexReleases &&
        (!jobs.isQuiet(id) || (progressed && jobs.hasUrgentWork()))
      )
        throw deprioritizeReleases
      if (indexReleases && heldRows >= checkpointRows && jobs.hasUrgentWork())
        throw heldReleases
      check()
      pacer?.resume()
    }
    const yieldPage = async () => {
      job?.pause()
      job?.yielded()
      await backgroundTurn()
      job?.resume()
      await pause()
    }
    let slice: ReturnType<NonNullable<typeof timing>['start']> | undefined
    let saver: ReturnType<typeof createMessageTailSaver> | undefined
    const through = stableThrough(view)
    let unfinishedPayload: MessageTailSlot | undefined
    let clearingReleases = false
    try {
      await pause()
      if (!onIdle && !invalid.has(id)) {
        const metadata = index(id, store => store.seekMetadata(0))
        if (
          metadata?.epoch === view.epoch &&
          view.historyRevision - metadata.cursor < freshnessRows
        )
          return true
      }
      slice = timing?.start()
      timedIndex(store => {
        if (indexReleases) {
          const typed = store.at(releaseCoverageSlot)
          const broken = brokenReleases.get(id)
          if (broken?.pending === true) {
            typed.beginClear()
            clearingReleases = true
            broken.pending = false
          }
          return
        }
        store.ensure()
        const broken = invalid.get(id)
        if (broken !== undefined) {
          store.at(broken.slot).invalidatePublished(broken.version)
          invalid.delete(id)
        }
        if (store.hasHead()) store.other().ensure()
      })
      slice?.end('selectSlot')
      slice = undefined
      if (!indexReleases) await copyOldIndex(view, pause)
      const selection = await host.withRecentReader(id, async store => {
        if (indexReleases) {
          const typed = store.at(releaseCoverageSlot)
          const saved = await readableHead(typed, pause)
          return {
            slot: typed.slot,
            saved:
              validHead(view, saved) &&
              (typed.releases().through(view.epoch) ?? -1) >=
                (rowEndSequence(saved.cursor) ?? Infinity)
                ? saved
                : undefined
          }
        }
        const active = await readableHead(store, pause)
        if (validHead(view, active)) return { slot: store.slot, saved: active }
        if (!store.hasHead()) return { slot: store.slot, saved: undefined }
        const staged = store.other()
        const saved = await readableHead(staged, pause)
        return {
          slot: staged.slot,
          retire: store.slot,
          saved: validHead(view, saved) ? saved : undefined
        }
      })
      await pause()
      slice = timing?.start()
      const { slot, retire } = selection
      const write = <T>(use: (store: MessageTailStore) => T) => {
        check()
        if (background) jobs.check(id)
        return timedIndex(store => use(store.at(slot)))
      }
      const staged = write(store => store.stagedPayload())
      if (staged !== undefined) {
        unfinishedPayload = slot
        slice?.end('loadHead')
        slice = undefined
        while (write(store => store.discardPayload(staged))) await yieldPage()
        unfinishedPayload = undefined
        slice = timing?.start()
      }
      const published = (point: MessageTailHead) => {
        checkpointPublished?.(id, view.epoch, seq => {
          const row = Math.floor(seq / sequenceStride)
          const limit = rowEndSequence(row) === seq ? row : row - 1
          if (
            point.sequence?.overflow === false &&
            point.cursor > 0 &&
            point.cursor <= limit
          )
            return true
          return index(id, store => {
            const cursor = store.seekCheckpointCursor(limit)
            const facts =
              cursor === undefined ? undefined : store.seekMetadata(cursor)
            return facts?.epoch === view.epoch && facts.complete
          })
        })
      }
      const covered =
        indexReleases && selection.saved !== undefined
          ? (write(store => store.releases().through(view.epoch)) ?? 0)
          : 0
      if (indexReleases) {
        slice?.end('loadHead')
        slice = undefined
        const kept = stagedReleases.get(id)
        const reusable =
          selection.saved !== undefined &&
          kept?.epoch === view.epoch &&
          kept.incarnation === view.tail.incarnation
        if (!reusable) stagedReleases.delete(id)
        if (!reusable || kept.spilled)
          while (write(store => store.trimUnpublishedReleases(reusable)))
            await yieldPage()
        if (reusable) kept.spilled = false
        else
          stagedReleases.set(id, {
            epoch: view.epoch,
            incarnation: view.tail.incarnation,
            through: -1,
            partial: new Set(),
            spilled: false
          })
        slice = timing?.start()
      }
      const stagedRelease = indexReleases ? stagedReleases.get(id) : undefined
      const releases: TailRelease[] = []
      const payloads: ReleasePayload[] = []
      let payloadBytes = 0
      const payloadsWritten = () => {
        for (const { seq, offset, bytes, size } of payloads) {
          if (stagedRelease === undefined) break
          const written = offset + bytes.byteLength
          if (written === size) stagedRelease.partial.delete(seq)
          else stagedRelease.partial.add(seq)
          stagedRelease.through = Math.max(stagedRelease.through, seq)
        }
        // Each stopped build can leave one more. The next one starts over then.
        if ((stagedRelease?.partial.size ?? 0) > maxPartialPayloads)
          stagedReleases.delete(id)
        payloads.length = 0
        payloadBytes = 0
      }
      const releasesPublished = (cursor: number) => {
        payloadsWritten()
        releases.length = 0
        if (stagedRelease === undefined) return
        // An earlier build can have written payloads past this point.
        const through = rowEndSequence(cursor) ?? Infinity
        for (const seq of stagedRelease.partial)
          if (seq <= through) stagedRelease.partial.delete(seq)
        if (stagedRelease.through <= through) stagedRelease.through = -1
        stagedRelease.spilled = false
      }
      // Entries come in order, so one batch of sizes at a time is enough.
      const reusableThrough = stagedRelease?.through ?? -1
      let sizes = new Map<number, number>()
      let sizesThrough = -1
      const stagedBytes = (seq: number): number | undefined => {
        if (seq > reusableThrough) return undefined
        if (seq > sizesThrough) {
          const batch = write(store =>
            store.releases().payloadSizes(seq, reusableThrough, stagedSizeBatch)
          )
          sizes = new Map(batch.map(({ seq, bytes }) => [seq, bytes]))
          sizesThrough =
            batch.length === stagedSizeBatch
              ? batch.at(-1)!.seq
              : reusableThrough
        }
        return sizes.get(seq)
      }
      const publication = (cursor: number): ReleasePublication | undefined => {
        if (!indexReleases) return undefined
        const through = rowEndSequence(cursor)
        if (through === undefined) return undefined
        return {
          epoch: view.epoch,
          through: Math.max(covered, through),
          entries: releases,
          payloads
        }
      }
      slice?.phase('loadHead')
      const observed = indexReleases ? undefined : observedSlots.get(id)
      const heldLayouts =
        observed?.epoch === view.epoch ? [...observed.layouts.values()] : []
      const finishLayouts = () => {
        if (observedSlots.get(id) === observed) observedSlots.delete(id)
      }
      const foldThrough = publishOpen() ? view.historyRevision : through
      let head = selection.saved
      if (head !== undefined) {
        const tail = write(store => store.open(view.version))
        slice?.phase('loadOpenTail')
        if (
          tail !== undefined &&
          retire === undefined &&
          (!indexReleases ||
            covered >= (rowEndSequence(view.historyRevision) ?? Infinity))
        ) {
          if (heldLayouts.length === 0) return false
          if (!publishOpen()) return true
          write(store =>
            store.saveOpen(view.version, tail, [], undefined, heldLayouts)
          )
          finishLayouts()
          return false
        }
        const previous = (indexReleases ? releaseViews : views).get(id)
        if (
          retire === undefined &&
          previous !== undefined &&
          previous.historyRevision < view.historyRevision &&
          previous.segments.length === view.segments.length &&
          previous.tail.incarnation === view.tail.incarnation &&
          prefixAt(previous, previous.historyRevision) ===
            prefixAt(view, previous.historyRevision)
        ) {
          const held = write(store => store.open(previous.version))
          if (held?.held === true) {
            // Appends with no closure cannot release this hold. Avoid re-reading
            // its entire suffix on each commit; the durable restart point stays put.
            let released = false
            let checkedThrough = previous.historyRevision
            for (const page of pages(
              view,
              previous.historyRevision,
              foldThrough
            )) {
              slice?.phase('loadPage')
              if (page.some(resolvesApproval)) {
                released = true
                break
              }
              checkedThrough = page.at(-1)?.cursor.entry ?? checkedThrough
              if (checkedThrough < foldThrough) {
                slice?.end('checkHold')
                slice = undefined
                await yieldPage()
                slice = timing?.start()
              }
            }
            if (!released) {
              if (checkedThrough !== view.historyRevision || !publishOpen())
                return true
              const tail = { ...held, cursor: checkedThrough }
              assertOpen()
              slice?.phase('checkHold')
              write(store =>
                store.saveOpen(
                  view.version,
                  tail,
                  [],
                  undefined,
                  heldLayouts,
                  publication(tail.cursor)
                )
              )
              finishLayouts()
              slice?.phase('saveTail')
              return false
            }
          }
        }
      } else {
        if (indexReleases) {
          if (!clearingReleases) write(store => store.beginClear())
          clearingReleases = true
        } else {
          write(store => store.invalidate())
        }
        slice?.end('resetIndex')
        slice = undefined
        await clearRows(id, slot, pause)
        clearingReleases = false
        await pause()
        slice = timing?.start()
        const initial: MessageTailHead = {
          cursor: 0,
          messages: 0,
          entries: 0,
          lastByType: new Map(),
          ...checkpoint(projection(id, undefined, false), view.epoch),
          logic: indexLogic,
          prefix: prefixAt(view, 0),
          savedCheckpoint: 0
        }
        write(store => store.save(initial, [], undefined, [], publication(0)))
        head = initial
        slice?.phase('resetIndex')
      }

      const tail: MessageTailPositions = {
        cursor: head.cursor,
        entries: head.entries,
        messages: head.messages,
        lastByType: new Map(head.lastByType)
      }
      const project = projection(id, head, false)
      const messages: TailMessage[] = []
      const rawSlots: TailRawSlot[] = []
      const rawSources = new Set<string>()
      let rawSlotBytes = 0
      const takeRawSlots = () => {
        rawSlotBytes = 0
        rawSources.clear()
        return rawSlots.splice(0)
      }
      // Keep batching across history pages and only spill outside a publish
      // when a large slice actually accumulates this many message positions.
      const stageRows = 2048
      const flush = (limit: number) => {
        assertOpen()
        const staged = messages.splice(0, limit)
        if (stagedRelease !== undefined && releases.length > 0)
          stagedRelease.spilled = true
        if (staged.length > 0 || releases.length > 0)
          write(store => store.stage(staged, releases))
        releases.length = 0
      }
      slice?.phase('restoreProjection')
      // A resumable head can be ahead of the checkpoint used by readers.
      // Until a new checkpoint is saved, we have no budget proof for the
      // interval already folded before this run.
      let replayBytes =
        head.cursor === head.savedCheckpoint &&
        fitsProjectionBytes(head.checkpoint, 128 * 1024)
          ? 128 * 1024
          : Infinity
      let replayWork = 0
      const sourcePages = indexReleases
        ? host.messageTailPages(
            view,
            head.cursor,
            foldThrough,
            'prepare-slots',
            {
              parts: true,
              rowsPerPage: 8
            }
          )
        : pages(view, head.cursor, foldThrough, 'prepare-slots')
      // Sequence assignment folds one saved row at a time, so a materialized
      // page part can be folded and yielded without collecting the next part.
      for (const page of sourcePages) {
        slice?.phase('loadPage')
        for (const row of page) {
          const layout = rawLayout(view, row)
          if (layout === undefined) continue
          const { file } = layout
          if (
            file !== undefined &&
            !rawSources.has(file) &&
            rawSources.size >= 4
          ) {
            write(store => store.stageRawSlots(takeRawSlots()))
            slice?.end('stageRawSlots')
            slice = undefined
            await yieldPage()
            slice = timing?.start()
          }
          if (file !== undefined) rawSources.add(file)
          rawSlots.push(layout)
          rawSlotBytes += 32 + (layout.keys?.byteLength ?? 0)
          if (rawSlotBytes >= 128 * 1024) {
            write(store => store.stageRawSlots(takeRawSlots()))
            slice?.end('stageRawSlots')
            slice = undefined
            await yieldPage()
            slice = timing?.start()
          }
        }
        if (indexReleases) {
          for (const row of page) {
            replayBytes += row.releaseBytes?.display ?? 0
            if (
              row.type === 'batch' &&
              row.batch.display.length + row.batch.raw.length >
                packedRangeEntries
            )
              replayWork = Infinity
          }
        }
        job?.rows(page.length)
        const cursor = page.at(-1)?.cursor.entry
        if (cursor === undefined) continue
        tail.cursor = cursor
        const stageLimit = project.hasPending() ? entryChunk : stageRows
        let work = 0
        // One input row can release several pages of output. Bound the fold
        // and each index transaction by replayed entries, independently of rows.
        const providers = indexReleases ? new Map<string, string>() : undefined
        for (const entry of projectPage(project, view, page, (id, provider) =>
          providers?.set(id, provider)
        )) {
          if (!indexReleases) {
            const message = addEntry(tail, entry)
            if (message !== undefined) messages.push(message)
          }
          if (indexReleases) replayWork++
          if (indexReleases && entry.seq !== undefined && entry.seq > covered) {
            const release: TailRelease = {
              seq: entry.seq,
              type: entry.type,
              visible: deliversEntry(entry, {}),
              mode: 'replay',
              value: null,
              provider: providers?.get(entry.id) ?? null
            }
            const slotRef = isRawSlot(entry) ? entry[rawSlot] : undefined
            const releaseRow = Math.floor(entry.seq / sequenceStride)
            const smallRaw =
              slotRef !== undefined &&
              (slotRef.bytes ?? Infinity) <= rawReleaseBytes
            const staged = smallRaw ? undefined : stagedBytes(entry.seq)
            const partial = stagedRelease?.partial.has(entry.seq) === true
            if (smallRaw) {
              release.mode = 'raw'
              release.source = slotRef.row.position
              release.offset = slotRef.offset
            } else if (staged !== undefined && !partial) {
              release.mode = 'payload'
              release.size = staged
            } else if (
              staged === undefined &&
              slotRef === undefined &&
              head.savedCheckpoint < releaseRow &&
              releaseRow - head.savedCheckpoint <= releaseReplayRows &&
              replayBytes <= packedRangeBytes &&
              replayWork <= packedRangeEntries
            ) {
              release.checkpoint = head.savedCheckpoint
            } else {
              slice?.end('spillRelease')
              slice = undefined
              saver ??= startSaver()
              let bytes: Uint8Array
              if (slotRef === undefined) {
                bytes = fitsProjectionBytes(entry, 16 * 1024)
                  ? serialize(entry)
                  : await saver.encode(entry, pause)
              } else {
                const rawPosition = slotRef.row.position
                const source = view.segments.findLast(
                  segment => segment.base < rawPosition
                )
                if (source === undefined)
                  throw new UnreadableMessageTail(
                    'A raw release has no source store.'
                  )
                const { [rawSlot]: _, ...frame } = entry as Extract<
                  SharedEntry,
                  { type: 'raw' }
                > & {
                  [rawSlot]: unknown
                }
                // An oversized source is decoded once by the worker and is never
                // decoded by a typed read just to recover a small frame.
                bytes = await saver.encodeRaw(
                  host.messageTailSourcePath(id, source.incarnation),
                  rawPosition - source.base,
                  slotRef.offset,
                  slotRef.incarnation,
                  frame
                )
              }
              await pause()
              let offset = staged ?? 0
              for (; offset < bytes.byteLength; offset += releasePayloadChunk) {
                const part = bytes.subarray(
                  offset,
                  offset + releasePayloadChunk
                )
                if (payloadBytes + part.byteLength > releaseWriteBytes) {
                  const stage = timing?.start()
                  write(store => store.stageReleasePayloads(payloads))
                  payloadsWritten()
                  stage?.end('stageRelease')
                  await yieldPage()
                }
                payloads.push({
                  seq: release.seq,
                  offset,
                  bytes: part,
                  size: bytes.byteLength
                })
                payloadBytes += part.byteLength
              }
              release.mode = 'payload'
              release.size = bytes.byteLength
              slice = timing?.start()
            }
            releases.push(release)
          }
          providers?.delete(entry.id)
          if (++work === entryChunk || releases.length >= heldReleaseEntries) {
            slice?.phase('fold')
            if (
              messages.length >= stageLimit ||
              releases.length >= heldReleaseEntries
            )
              flush(stageLimit)
            work = 0
            slice?.end('stageMessages')
            slice = undefined
            await yieldPage()
            slice = timing?.start()
          }
        }
        slice?.phase('fold')
        heldRows = project.hasPending() ? cursor - head.cursor : 0
        // Pending output lives only in the replay. On restart, pick up from
        // the last complete page before the hold and replay its saved rows.
        if (
          cursor <= through &&
          (head.cursor === 0 ||
            cursor === through ||
            cursor - head.savedCheckpoint >= checkpointRows) &&
          !project.hasPending()
        ) {
          const saved: MessageTailHead = {
            ...tail,
            lastByType: new Map(tail.lastByType),
            logic: indexLogic,
            prefix: prefixAt(view, cursor),
            savedCheckpoint:
              cursor - head.savedCheckpoint >= checkpointRows
                ? cursor
                : head.savedCheckpoint,
            ...checkpoint(project, view.epoch)
          }
          slice?.end('saveCheckpoint')
          slice = undefined
          assertOpen()
          saver ??= startSaver()
          const bytes = await saver.encode(saved, pause)
          job?.bytes(bytes.byteLength)
          await pause()
          const chunk = 128 * 1024
          let value: Uint8Array | { messageTailPayload: string } = bytes
          if (bytes.byteLength > chunk) {
            const payload = randomUUID()
            unfinishedPayload = slot
            for (let offset = 0; offset < bytes.byteLength; offset += chunk) {
              assertOpen()
              const writeSlice = timing?.start()
              write(store =>
                store.stagePayload(
                  payload,
                  offset,
                  bytes.subarray(offset, offset + chunk)
                )
              )
              writeSlice?.end('stageCheckpoint')
              await yieldPage()
            }
            value = { messageTailPayload: payload }
          }
          assertOpen()
          slice = timing?.start()
          const retired = write(store =>
            store.save(
              saved,
              messages,
              value,
              takeRawSlots(),
              publication(saved.cursor)
            )
          )
          progressed = true
          unfinishedPayload = retired === undefined ? undefined : slot
          slice?.end('publishCheckpoint')
          slice = undefined
          if (!indexReleases && retire === undefined) published(saved)
          if (retired !== undefined) {
            for (;;) {
              assertOpen()
              const cleanup = timing?.start()
              const more = write(store => store.discardPayload(retired))
              cleanup?.end('retireCheckpoint')
              if (!more) break
              await yieldPage()
            }
            unfinishedPayload = undefined
          }
          slice = timing?.start()
          head = saved
          messages.length = 0
          releasesPublished(saved.cursor)
          if (saved.savedCheckpoint === cursor) {
            replayBytes = bytes.byteLength
            replayWork = 0
          }
        } else if (
          messages.length >= stageLimit ||
          releases.length >= heldReleaseEntries
        )
          flush(stageLimit)
        if (cursor < view.historyRevision) {
          slice?.end('saveCheckpoint')
          slice = undefined
          await yieldPage()
          slice = timing?.start()
        } else {
          slice?.phase('saveCheckpoint')
        }
      }
      // The quiet deadline can pass while folding a stable prefix. Only
      // a complete fold can publish an open tail for this snapshot version.
      if (tail.cursor !== view.historyRevision || !publishOpen()) return true
      assertOpen()
      while (
        !indexReleases &&
        write(store => store.trimMessages(tail.messages))
      ) {
        slice?.end('trimMessages')
        slice = undefined
        await yieldPage()
        slice = timing?.start()
      }
      write(store =>
        store.saveOpen(
          view.version,
          { ...tail, held: project.hasPending() },
          messages,
          retire,
          [...takeRawSlots(), ...heldLayouts],
          publication(tail.cursor)
        )
      )
      releasesPublished(tail.cursor)
      if (retire !== undefined) published(head)
      finishLayouts()
      slice?.phase('saveTail')
      return false
    } catch (error) {
      if (error !== staleReleaseCoverage) throw error
      return false
    } finally {
      slice?.end('tailBookkeeping')
      timing?.finish(undefined, undefined, saveTimes)
      epoch.close()
      if (unfinishedPayload !== undefined) queueCleanup(id, unfinishedPayload)
      if (clearingReleases) queueCleanup(id, releaseCoverageSlot)
      if (saver !== undefined) {
        liveSavers.delete(saver)
        await saver.close()
      }
    }
  }

  // At most one rebuild is encoding a checkpoint in this manager.
  const newBuildTurn = createBuildTurns()
  const prepare = async (
    view: HistorySnapshot,
    background = false,
    onIdle = true,
    indexReleases = false
  ): Promise<boolean> => {
    const turn = newBuildTurn()
    await turn.take()
    try {
      return await build(view, background, onIdle, indexReleases, turn)
    } finally {
      turn.drop()
    }
  }

  const failRelease = (demand: ReleaseDemand | undefined) => {
    if (demand === undefined || demand.state === 'complete') return
    demand.state = 'failed'
    demand.retryAt =
      Date.now() + Math.min(maxReleaseRetryMs, 50 * 2 ** demand.failures)
    demand.failures++
  }

  async function prepareSession(
    id: SessionId,
    priority: boolean,
    ownTurn: boolean
  ) {
    const turnIndex = turnIndexRequested.get(id)
    if (turnIndex !== undefined) {
      try {
        await prepareTurnIndex?.(
          id,
          turnIndex.rebuild,
          () => jobs.check(id),
          turnIndex.checkpoint,
          turnIndex.forkCuts,
          turnIndex.ordinary
        )
      } catch (error) {
        if (isParkedHistoryJob(error)) throw error
        if (!closed) report(`Could not update turn index: ${String(error)}`, id)
      }
      if (turnIndexRequested.get(id) === turnIndex)
        turnIndexRequested.delete(id)
    }
    const wanted = releaseRequests.get(id)
    if (!tailRequested.has(id) && wanted?.state !== 'queued') return tidy(id)
    const previous = views.get(id) ?? releaseViews.get(id)
    const timing = timedStoreWork?.(
      'message-tail-snapshot',
      id,
      () => previous?.tail.incarnation
    )
    const slice = timing?.start()
    let view: HistorySnapshot
    try {
      view =
        (previous === undefined
          ? undefined
          : host.extendHistorySnapshot(previous)) ?? host.historySnapshot(id)
    } catch (error) {
      if (wanted?.state === 'queued') failRelease(wanted)
      throw error
    } finally {
      slice?.end('snapshot')
      timing?.finish()
    }

    const tail = tailRequested.get(id)
    let ordinaryNeedsIdle = false
    let retryOrdinary = false
    if (tail !== undefined) {
      try {
        if (
          view.historyRevision > 0 &&
          (view.version !== views.get(id)?.version || observedSlots.has(id))
        ) {
          const pause = async () => jobs.check(id)
          needFile(id)
          await cleanRetired(id, pause)
          if (await prepare(view, true, priority || jobs.isQuiet(id)))
            ordinaryNeedsIdle = true
          else {
            views.set(id, view)
            await cleanRetired(id, pause)
          }
        }
        if (!ordinaryNeedsIdle && tailRequested.get(id) === tail)
          tailRequested.delete(id)
      } catch (error) {
        if (isParkedHistoryJob(error)) throw error
        if (error instanceof UnreadableMessageTail) ready.delete(id)
        if (error === retryHistoryJob || error instanceof DerivedFilePending)
          retryOrdinary = true
        else {
          if (tailRequested.get(id) === tail) tailRequested.delete(id)
          if (!closed)
            report(`Could not update message tail: ${String(error)}`, id)
        }
      }
    }

    if (stagedReleases.get(id)?.epoch !== view.epoch) stagedReleases.delete(id)
    if (
      wanted?.state === 'queued' &&
      wanted.epoch !== view.epoch &&
      releaseRequests.get(id) === wanted
    )
      releaseRequests.delete(id)
    if (wanted?.state === 'queued' && wanted.epoch === view.epoch) {
      if (!jobs.isQuiet(id)) return 'idle'
      if (!ownTurn && jobs.hasUrgentWork()) return 'again'
      if (packedBuilderRunning) throw retryHistoryJob
      const queuedRevision = wanted.revision
      if (wanted.version !== view.version) {
        wanted.version = view.version
        wanted.revision = view.historyRevision
        wanted.failures = 0
      }
      wanted.state = 'running'
      packedBuilderRunning = true
      const started = performance.now()
      let firstWrite = ''
      try {
        const through = rowEndSequence(wanted.revision)
        if (through === undefined) throw sequenceCapacity(id)
        const coverage = () =>
          index(id, store =>
            store.at(releaseCoverageSlot).releases().through(view.epoch)
          ) ?? -1
        const covered = coverage()
        wanted.tailRows ??=
          queuedRevision - Math.floor(Math.max(covered, 0) / sequenceStride)
        if (covered < through || brokenReleases.get(id)?.pending === true) {
          // Ordinary tail work can run while admission is parked. Recheck
          // even if the previous attempt already committed the schema.
          jobs.checkAdmission()
          const schemaStarted = performance.now()
          const schema = index(id, store => {
            const openMs = performance.now() - schemaStarted
            const write = store
              .at(releaseCoverageSlot)
              .initializePackedSchema(jobs.checkAdmission)
            return write === undefined ? undefined : { ...write, openMs }
          })
          if (schema !== undefined) {
            firstWrite = ` firstWriteMs=${(performance.now() - schemaStarted).toFixed(1)} firstWriteOpenMs=${schema.openMs.toFixed(1)} firstWriteSqlMs=${schema.sqlMs.toFixed(1)} firstWriteCommitMs=${schema.commitMs.toFixed(1)}`
            // Foreground work admitted during the first write gets a full
            // turn to start. Park off the scheduler until it has drained.
            await backgroundTurn()
            jobs.checkAdmission()
          }
          await prepare(view, true, true, true)
          releaseViews.set(id, view)
        }
        wanted.state = coverage() >= through ? 'complete' : 'failed'
        if (wanted.state === 'failed') failRelease(wanted)
        else queueCleanup(id, releaseCoverageSlot)
      } catch (error) {
        if (isParkedHistoryJob(error)) {
          wanted.state = 'queued'
          throw error
        }
        if (error === heldReleases) {
          wanted.state = 'queued'
          throw retryHistoryJob
        }
        if (error === deprioritizeReleases) {
          wanted.state = 'queued'
          return jobs.isQuiet(id) ? 'again' : 'idle'
        }
        failRelease(wanted)
        if (!closed)
          report(`Could not update typed entry coverage: ${String(error)}`, id)
      } finally {
        packedBuilderRunning = false
        if (!closed)
          report(
            `typed-release-coverage build ms=${(performance.now() - started).toFixed(1)} queued=${[...releaseRequests.values()].filter(request => request.state === 'queued').length} state=${wanted.state} tailRows=${wanted.tailRows ?? 'unknown'}${firstWrite}`,
            id
          )
      }
    }
    if (retryOrdinary) throw retryHistoryJob
    if (ordinaryNeedsIdle) return 'idle'
    return tidy(id)
  }

  async function tidy(id: SessionId): Promise<'idle' | 'again' | void> {
    try {
      needFile(id)
      return runSweep(id) ?? saveCopy(id)
    } catch (error) {
      if (error instanceof UnreadableMessageTail) ready.delete(id)
      // The file has to be prepared, or a reader still holds the old one.
      throw error instanceof DerivedFilePending ? retryHistoryJob : error
    }
  }

  function runSweep(id: SessionId): 'idle' | 'again' | void {
    const sweep = sweeps.get(id)
    const cleanup = cleanups.get(id)
    if (sweep == null && cleanup === undefined) return
    jobs.check(id)
    if (tailRequested.has(id) || releaseRequests.get(id)?.state === 'queued')
      return
    if (!jobs.isQuiet(id)) return 'idle'

    const pending = cleanup?.values().next().value
    if (pending !== undefined) {
      const result = index(id, store => {
        const slot = store.at(pending)
        if (pending === releaseCoverageSlot) {
          const retired = store
            .inMain()
            .retireLegacyReleases(jobs.checkAdmission)
          if (retired !== undefined) return retired
        }
        if (slot.hasPendingClear()) return slot.clearRows()
        const payload = slot.stagedPayload()
        return payload !== undefined && slot.discardPayload(payload)
      })
      if (typeof result === 'object') {
        const { slot, chunks, sqlMs, sqlCpuMs, commitMs } = result
        report(
          `typed-release-coverage retirement slot=${slot} chunks=${chunks} sqlMs=${sqlMs.toFixed(1)} sqlCpuMs=${sqlCpuMs.toFixed(1)} commitMs=${commitMs.toFixed(1)}`,
          id
        )
      } else if (!result) {
        cleanup?.delete(pending)
        if (cleanup?.size === 0) cleanups.delete(id)
      }
      // Each scheduler run performs one retirement transaction. Returning
      // 'again' gives the event loop a turn before the next run.
      if (result || cleanups.has(id) || sweep != null) return 'again'
      return
    }

    if (sweep == null) return
    if (sweep.after === undefined) {
      const more = index(id, store =>
        store.inMain(sweep.slot).sweepLegacyRows()
      )
      if (!more) sweep.after = 0
    } else {
      const after = sweep.after
      sweep.after = index(id, store =>
        store.inMain(sweep.slot).sweepLegacyPayloads(after)
      )
      if (sweep.after === undefined) {
        if (sweep.slot === 1) sweeps.set(id, null)
        else sweep.slot = 1
      }
    }
    return 'again'
  }

  const firstUse = (id: SessionId): void => {
    if (closed || seen.has(id)) return
    seen.add(id)
    queueSweep(id)
    request(id, true)
  }

  const replayWindow = async (
    view: HistorySnapshot,
    direction: Direction,
    legacy: boolean,
    range: NonNullable<Awaited<ReturnType<typeof locate>>>
  ) => {
    const id = view.sessionId
    const { from, last, point, newer } = range
    const entries: SharedEntry[] = []
    const raw = direction.raw === true ? true : 'slots'
    const { slice } = view.reading ?? foregroundRead()
    await slice()
    if (legacy) {
      const start = point?.cursor ?? 0
      const project = createSharedProjection(
        id,
        nameModel,
        reportRejectedEvent,
        undefined,
        point?.checkpoint
      )
      let number = point?.entries ?? 0
      let work = 0
      // This projection depends on where a page ends, so it takes whole ones.
      legacyWindow: for await (const page of wholePages(
        readPages(view, start, last.page, raw),
        slice
      )) {
        if (raw !== true) rememberRawSlots(view, page)
        for (const entry of project.iterate({ ...view, entries: page }, true)) {
          if (number === last.entry) break legacyWindow
          if (
            entry !== undefined &&
            ++number > from &&
            deliversEntry(entry, direction)
          )
            entries.push(entry)
          if (entry === undefined || ++work === entryChunk) {
            work = 0
            await slice()
          }
        }
        await slice()
      }
      if (number < last.entry)
        throw new UnreadableMessageTail(
          'The message boundary is missing from the legacy index.'
        )
      return { entries, older: from > 0, newer }
    }
    if (rowEndSequence(view.historyRevision) === undefined)
      throw sequenceCapacity(id)
    let covered = 0
    let rowEnd = 0
    if (last.entry > 0) {
      const project = projection(id, point)
      let number = point?.entries ?? 0
      let work = 0
      window: for (const page of readPages(
        view,
        point?.cursor ?? 0,
        last.page,
        raw
      )) {
        if (raw !== true) rememberRawSlots(view, page)
        for (const row of page) {
          for (const entry of projectPage(project, view, [row])) {
            // One look-ahead distinguishes a cut inside this row from a
            // completed row without advancing the returned position further.
            if (number === last.entry) break window
            if (entry.seq === undefined) throw sequenceCapacity(id)
            number++
            if (number > from && deliversEntry(entry, direction))
              entries.push(entry)
            if (number === last.entry) {
              covered = entry.seq
              rowEnd =
                rowEndSequence(Math.floor(covered / sequenceStride)) ?? covered
            }
            // One row can release many held entries.
            if (++work === entryChunk) {
              work = 0
              await slice()
            }
          }
          await slice()
        }
      }
      if (covered === 0)
        throw new UnreadableMessageTail(
          'The message boundary is missing from the sequence index.'
        )
      covered = Math.max(covered, Math.min(rowEnd, project.position().through))
    }
    return { entries, older: from > 0, newer, through: covered }
  }

  const requestReleases = (view: HistorySnapshot): void => {
    const id = view.sessionId
    const previous = releaseRequests.get(id)
    if (
      previous?.epoch === view.epoch &&
      previous.revision > view.historyRevision
    )
      return
    const same =
      previous?.version === view.version && previous.epoch === view.epoch
    const broken = brokenReleases.get(id)
    if (
      same &&
      (previous.state === 'queued' ||
        previous.state === 'running' ||
        (previous.state === 'failed' && Date.now() < previous.retryAt) ||
        (previous.state === 'complete' &&
          broken?.version === view.version &&
          !broken.pending))
    )
      return
    releaseRequests.set(id, {
      epoch: view.epoch,
      version: view.version,
      revision: view.historyRevision,
      state: 'queued',
      failures: same ? previous.failures : 0,
      retryAt: 0
    })
    jobs.request(id)
  }

  const decodeRelease = <Value>(bytes: Uint8Array): Value => {
    try {
      return deserialize(bytes) as Value
    } catch (cause) {
      throw new UnreadableMessageTail(
        'Could not decode an indexed typed entry.',
        { cause }
      )
    }
  }

  type ReleaseKey = Omit<TailRelease, 'value'>
  /** Why a read could not fold a suffix. It holds until coverage advances. */
  type DeclinedSuffix = {
    epoch: string
    cursor: number
    covered: number
    /** Passed by a read's byte limit. Zero when none was. */
    bytes: number
    /** Holds a legacy row whose raw frames are too large to decode here. */
    largeRow: boolean
    /** The first raw frame whose source only the builder's worker decodes. */
    largeRaw: number
  }
  const declinedSuffixes = new Map<SessionId, DeclinedSuffix>()
  const declinedSuffix = (
    view: HistorySnapshot,
    { covered, cursor }: { covered: number; cursor: number }
  ): DeclinedSuffix => {
    const saved = declinedSuffixes.get(view.sessionId)
    return saved?.epoch === view.epoch &&
      saved.cursor === cursor &&
      saved.covered === covered
      ? saved
      : {
          epoch: view.epoch,
          cursor,
          covered,
          bytes: 0,
          largeRow: false,
          largeRaw: Infinity
        }
  }

  /** The typed coverage and saved head a read can fold a short suffix onto. */
  const partialCoverage = (view: HistorySnapshot, store: MessageTailStore) => {
    const covered = store.releases().through(view.epoch)
    const head = store.seekMetadata(0)
    if (
      covered === undefined ||
      head === undefined ||
      !head.complete ||
      !validHeadPrefix(view, head) ||
      covered < (rowEndSequence(head.cursor) ?? Infinity) ||
      view.historyRevision - head.cursor > maxUnindexedRows
    )
      return undefined
    return { covered, cursor: head.cursor }
  }

  /**
   * Typed entries released after the covered position, newest first by type.
   * Folds from the saved head in memory and saves nothing. Raw entries stay
   * references to their source rows, so only a selected one is decoded.
   * Undefined once the decoded rows pass the byte limit, or at a row or raw
   * match that would decode oversized raw frames on this thread.
   */
  const foldReleaseSuffix = async (
    view: HistorySnapshot,
    store: MessageTailStore,
    { covered, cursor }: { covered: number; cursor: number },
    types: ReadonlySet<SharedEntry['type']>,
    count: number,
    before: number | undefined,
    raw: boolean,
    maxBytes: number,
    { slice, turn }: Pick<ReturnType<typeof foregroundRead>, 'slice' | 'turn'>
  ) => {
    const head = await store.readHead(assertOpen, turn)
    if (!validHead(view, head) || head.cursor !== cursor)
      throw new UnreadableMessageTail(
        'The typed entry head does not match its saved position.'
      )
    const project = projection(view.sessionId, head)
    const found = new Map<
      SharedEntry['type'],
      { key: ReleaseKey; entry: SharedEntry }[]
    >()
    let bytes = 0
    let newer = false
    let work = 0
    for (const page of host.messageTailPages(
      view,
      cursor,
      view.historyRevision,
      'prepare-slots',
      { parts: true, maxRawBytes: Math.min(rawReleaseBytes, maxBytes) }
    )) {
      for (const row of page) {
        const size = row.releaseBytes
        const largeRow = size?.largeRaw === true
        bytes += (size?.decoded ?? 0) + (largeRow ? size.raw : 0)
        if (bytes > maxBytes || largeRow) {
          declinedSuffixes.set(view.sessionId, {
            ...declinedSuffix(view, { covered, cursor }),
            ...(bytes > maxBytes ? { bytes } : { largeRow })
          })
          return undefined
        }
        for (const entry of projectPage(project, view, [row])) {
          if (++work === entryChunk) {
            work = 0
            await slice()
            assertOpen()
          }
          const { seq, type } = entry
          const visible = deliversEntry(entry, {})
          if (
            seq === undefined ||
            seq <= covered ||
            !types.has(type) ||
            !(raw || visible)
          )
            continue
          if (before !== undefined && seq >= before) {
            newer = true
            continue
          }
          const slot = isRawSlot(entry) ? entry[rawSlot] : undefined
          if (slot !== undefined && slot.bytes > rawReleaseBytes) {
            declinedSuffixes.set(view.sessionId, {
              ...declinedSuffix(view, { covered, cursor }),
              largeRaw: seq
            })
            return undefined
          }
          const key: ReleaseKey = {
            seq,
            type,
            visible,
            mode: slot === undefined ? 'replay' : 'raw',
            provider: null,
            ...(slot === undefined
              ? {}
              : {
                  source: slot.row.position,
                  offset: slot.offset,
                  size: slot.bytes
                })
          }
          const latest = found.get(type) ?? []
          found.set(type, latest)
          latest.push({ key, entry })
          // One past the page tells whether an older match exists.
          if (latest.length > 2 * (count + 1))
            latest.splice(0, latest.length - (count + 1))
        }
        await slice()
        assertOpen()
      }
    }
    const keys = new Map<SharedEntry['type'], ReleaseKey[]>()
    const entries = new Map<number, SharedEntry>()
    for (const [type, latest] of found) {
      keys.set(type, latest.map(({ key }) => key).reverse())
      for (const { key, entry } of latest)
        if (key.mode === 'replay') entries.set(key.seq, entry)
    }
    return { keys, entries, newer, bytes }
  }

  const readEntries = (
    view: HistorySnapshot,
    count: number,
    types: readonly SharedEntry['type'][],
    before: number | undefined,
    raw: boolean,
    maxDecodeBytes?: number
  ) => {
    const through = rowEndSequence(view.historyRevision)
    if (through === undefined) throw sequenceCapacity(view.sessionId)
    let done: (() => void) | undefined
    queueSweep(view.sessionId)
    const reading = host.withRecentReader(view.sessionId, async active => {
      const typed = active.at(releaseCoverageSlot)
      const store =
        [typed, active.at(legacyReleaseCoverageSlot), active.inMain()].find(
          candidate =>
            (candidate.releases().through(view.epoch) ?? -1) >= through
        ) ?? typed
      const index = store.releases()
      const covered = index.through(view.epoch)
      if (covered === undefined) return undefined
      // Rows past this can belong to a build that has not published them.
      const end = Math.min(covered, through)
      const newerIndexed =
        before !== undefined &&
        types.some(type => index.hasNewer(type, raw, before, end))
      // An older page inside the coverage needs nothing from the suffix.
      const suffixed = covered < through && !newerIndexed
      const partial = suffixed ? partialCoverage(view, store) : undefined
      if (suffixed && partial === undefined) return undefined
      // Rows are only appended, so a suffix declined once stays declined.
      if (partial !== undefined) {
        const { bytes, largeRow, largeRaw } = declinedSuffix(view, partial)
        if (
          largeRow ||
          bytes > (maxDecodeBytes ?? Infinity) ||
          (raw && types.includes('raw') && largeRaw < (before ?? Infinity))
        )
          return undefined
      }
      // A miss reads only synchronous metadata. Polling must not repeatedly
      // park the build that will satisfy it. A selected slot is pinned before
      // the first yield and stays pinned through reconstruction.
      done = foreground(view.sessionId)
      const packed = store.slot === releaseCoverageSlot
      if (
        covered < through &&
        view.historyRevision - Math.floor(covered / sequenceStride) >
          freshnessRows
      )
        requestReleases(view)

      const bound = Math.min(before ?? Infinity, end + 1)
      const reading = view.reading ?? foregroundRead()
      const { slice, turn, away } = reading
      let steps = 0
      const pause = async () => {
        // A small operation budget also caps repeated SQLite fetches and
        // payload copies that individually finish inside the time budget.
        if (++steps === 4) {
          steps = 0
          await turn()
        } else await slice()
        assertOpen()
      }
      const suffix =
        partial === undefined
          ? undefined
          : await foldReleaseSuffix(
              view,
              store,
              partial,
              new Set(types),
              count,
              before,
              raw,
              maxDecodeBytes ?? Infinity,
              reading
            )
      if (partial !== undefined && suffix === undefined) return undefined
      const batch = 16
      const streams = [...new Set(types)].map(type => ({
        type,
        bound,
        entries: suffix?.keys.get(type) ?? [],
        more: true
      }))
      const selected: ReleaseKey[] = []
      const plannedRanges = new Set<number>()
      const plannedRaw = new Set<number>()
      const replayed = suffix?.entries ?? new Map<number, SharedEntry>()
      let budget =
        maxDecodeBytes === undefined
          ? undefined
          : maxDecodeBytes - (suffix?.bytes ?? 0)
      let shortened = false
      for (;;) {
        for (const source of streams) {
          if (source.more && source.entries.length === 0) {
            source.entries = index.before(source.type, raw, source.bound, batch)
            source.more = source.entries.length === batch
            source.bound = source.entries.at(-1)?.seq ?? source.bound
            await pause()
          }
        }
        let latest: (typeof streams)[number] | undefined
        for (const stream of streams)
          if ((stream.entries[0]?.seq ?? -1) > (latest?.entries[0]?.seq ?? -1))
            latest = stream
        if (latest === undefined) break
        const next = latest.entries.shift()!
        // A folded suffix is already decoded, counted and within the limit.
        if (budget !== undefined && !replayed.has(next.seq)) {
          const range = next.checkpoint
          const source = next.source
          const newRange = range !== undefined && !plannedRanges.has(range)
          const newSource = source !== undefined && !plannedRaw.has(source)
          let bytes: number
          if (packed) {
            bytes = newRange
              ? packedRangeBytes
              : newSource
                ? (next.size ?? rawReleaseBytes)
                : (next.size ?? 0)
          } else if (next.mode === 'inline') {
            bytes = index.valueBytes(next.seq) ?? Infinity
          } else {
            // Legacy replay and raw references do not carry a decode bound.
            // The newest match can still make progress using that index.
            bytes = Infinity
            if (next.mode === 'payload') {
              const marker = index.value(next.seq)
              if (marker !== undefined) {
                const size = decodeRelease<number>(marker)
                if (Number.isSafeInteger(size) && size > 0) bytes = size
              }
            }
          }
          if (selected.length > 0 && bytes > budget) {
            shortened = true
            break
          }
          if (range !== undefined) plannedRanges.add(range)
          if (source !== undefined) plannedRaw.add(source)
          budget -= bytes
        }
        selected.push(next)
        await pause()
        if (selected.length > count) break
      }
      const older = shortened || selected.length > count
      if (selected.length > count) selected.pop()
      const newer = newerIndexed || suffix?.newer === true

      const entries: SharedEntry[] = []
      const needed = new Set<number>()
      let lastReplayRow = 0
      const ends = new Map<number, number>()
      for (const release of selected) {
        if (release.mode === 'replay' && !replayed.has(release.seq)) {
          needed.add(release.seq)
          if (release.checkpoint !== undefined)
            ends.set(
              release.checkpoint,
              Math.max(
                ends.get(release.checkpoint) ?? 0,
                Math.floor(release.seq / sequenceStride)
              )
            )
          lastReplayRow = Math.max(
            lastReplayRow,
            Math.floor(release.seq / sequenceStride)
          )
        }
        await pause()
      }
      const restoreReplay = async (release: ReleaseKey) => {
        const row = Math.floor(release.seq / sequenceStride)
        const cursor = release.checkpoint
        const point =
          cursor === 0
            ? undefined
            : await store.checkpointAtOrBefore(
                cursor ?? row - 1,
                view.epoch,
                cursor === undefined
                  ? Math.max(0, row - releaseReplayRows - 1)
                  : cursor - 1,
                assertOpen,
                turn
              )
        if (
          cursor === undefined
            ? point === undefined && row > releaseReplayRows
            : cursor > 0 && point?.cursor !== cursor
        )
          throw new UnreadableMessageTail(
            'A typed entry has no compatible replay checkpoint.'
          )
        const project = projection(view.sessionId, point)
        const start = point?.cursor ?? 0
        const end =
          cursor === undefined
            ? Math.min(start + releaseReplayRows, lastReplayRow)
            : ends.get(cursor)!
        let work = 0
        const sourcePages =
          cursor === undefined
            ? pages(view, start, end, raw ? true : 'slots', 8)
            : readPages(view, start, end, 'slots')
        for (const page of sourcePages) {
          for (const entry of projectPage(project, view, page)) {
            if (entry.seq !== undefined && needed.has(entry.seq))
              replayed.set(entry.seq, entry)
            if (++work === 16) {
              work = 0
              await pause()
            }
          }
          await pause()
        }
      }
      const rawByRow = new Map<
        number,
        {
          seq: number
          frame?: Extract<SharedEntry, { type: 'raw' }>
          offset: number
        }[]
      >()
      for (const release of selected) {
        if (release.mode !== 'raw') continue
        const reference =
          release.source !== undefined
            ? {
                position: release.source,
                offset: release.offset!,
                frame: undefined
              }
            : decodeRelease<{
                frame: Extract<SharedEntry, { type: 'raw' }>
                position: number
                offset: number
              }>(index.value(release.seq) ?? new Uint8Array())
        const { frame, position, offset } = reference
        const item = {
          seq: release.seq,
          ...(frame === undefined ? {} : { frame }),
          offset
        }
        const group = rawByRow.get(position)
        if (group === undefined) rawByRow.set(position, [item])
        else group.push(item)
        await pause()
      }
      const rawEntries = new Map<number, SharedEntry>()
      for (const [position, references] of rawByRow) {
        await turn()
        assertOpen()
        // Keep just the selected frames. Each source row can be large, and
        // its frames may be interleaved with releases from other rows.
        const source = [...pages(view, position - 1, position, true)]
          .flat()
          .find(row => row.cursor.entry === position && row.type === 'batch')
        for (const { seq, frame, offset } of references) {
          const saved =
            source?.type === 'batch' ? source.batch.raw[offset] : undefined
          if (
            source === undefined ||
            saved === undefined ||
            (frame !== undefined &&
              eventId(`${source.incarnation}/raw/${saved.key}`) !== frame.id)
          )
            throw new HyperFailure(
              'other',
              'An indexed raw entry could not be read.',
              { sessionId: view.sessionId }
            )
          rawEntries.set(seq, {
            formatVersion: 1,
            id: eventId(`${source.incarnation}/raw/${saved.key}`),
            sessionId: view.sessionId,
            type: 'raw',
            seq,
            at: saved.at,
            ...(saved.label === undefined ? {} : { label: saved.label }),
            frame: saved.frame
          })
          await pause()
        }
      }
      let decoder: ReturnType<typeof createMessageTailSaver> | undefined
      try {
        for (let i = selected.length - 1; i >= 0; i--) {
          const release = selected[i]!
          let entry: SharedEntry | undefined
          if (release.mode === 'replay') {
            if (!replayed.has(release.seq)) await restoreReplay(release)
            entry = replayed.get(release.seq)
          } else if (release.mode === 'raw') {
            entry = rawEntries.get(release.seq)
          } else {
            const value = packed ? undefined : index.value(release.seq)
            if (value !== undefined && release.mode === 'inline')
              entry = decodeRelease<SharedEntry>(value)
            else if (release.size !== undefined || value !== undefined) {
              const size = release.size ?? decodeRelease<number>(value!)
              const bytes = await index.payload(
                release.seq,
                size,
                assertOpen,
                pause
              )
              if (bytes !== undefined) {
                if (bytes.byteLength > 16 * 1024) {
                  decoder ??= startSaver()
                  entry = await decoder.decode<SharedEntry>(bytes, pause, away)
                } else {
                  await pause()
                  entry = decodeRelease<SharedEntry>(bytes)
                }
              }
            }
            if (
              entry?.type === 'usage' &&
              nameModel !== undefined &&
              release.provider !== null
            )
              entry = nameUsage(entry, release.provider, nameModel)
          }
          if (
            entry === undefined ||
            entry.seq !== release.seq ||
            entry.type !== release.type
          )
            throw new UnreadableMessageTail(
              'Could not reconstruct an indexed typed entry.'
            )
          entries.push(entry)
          await pause()
        }
        return { entries, older, newer }
      } finally {
        if (decoder !== undefined) {
          liveSavers.delete(decoder)
          await decoder.close()
        }
      }
    })
    return reading
      .catch(error => {
        if (!(error instanceof UnreadableMessageTail)) throw error
        // One attempt to replace a damaged derived index for this snapshot.
        // A corrupt source must not trigger an unending rebuild on each poll.
        if (brokenReleases.get(view.sessionId)?.version !== view.version) {
          brokenReleases.set(view.sessionId, {
            version: view.version,
            pending: true
          })
          releaseRequests.delete(view.sessionId)
          stagedReleases.delete(view.sessionId)
        }
        return undefined
      })
      .finally(() => done?.())
  }

  const extendForRead = async (
    view: HistorySnapshot,
    head: MessageTailHead,
    direction: Direction
  ) => {
    const tail: MessageTailPositions = {
      cursor: head.cursor,
      messages: head.messages,
      entries: head.entries,
      lastByType: new Map(head.lastByType)
    }
    const messages: TailMessage[] = []
    // The final window can start at this same point. Only the speculative
    // fold owns its copy, so it cannot advance the captured checkpoint.
    const project = projection(view.sessionId, head, false, false)
    const through = view.through ?? view.historyRevision
    const raw = direction.raw === true ? true : 'slots'
    const { slice } = view.reading ?? foregroundRead()
    let work = 0
    await slice()
    assertOpen()
    for (const page of readPages(view, head.cursor, through, raw)) {
      assertOpen()
      if (raw !== true) rememberRawSlots(view, page)
      tail.cursor = page.at(-1)?.cursor.entry ?? tail.cursor
      for (const row of page) {
        for (const entry of projectPage(project, view, [row])) {
          if (entry.seq === undefined) throw sequenceCapacity(view.sessionId)
          const message = addEntry(tail, entry)
          if (message !== undefined) messages.push(message)
          if (++work === entryChunk) {
            work = 0
            await slice()
            assertOpen()
          }
        }
        await slice()
        assertOpen()
      }
    }
    return { tail, messages }
  }

  const readWindow = async (
    view: HistorySnapshot,
    count: number,
    direction: Direction,
    beginPhase?: BeginMessagePhase
  ) => {
    assertOpen()
    const id = view.sessionId
    const reading = view.reading ?? foregroundRead()
    view = { ...view, reading }
    let slot: MessageTailSlot | undefined
    let old = false
    async function capture(index: MessageTailStore) {
      const store = index.readable()
      slot = store.slot
      old = store.old
      if (!store.hasHead()) return null
      const published = store.open(view.version)
      const metadata = store.seekMetadata(0)
      const generation =
        published === undefined ? store.generation() : undefined
      const through = view.through ?? view.historyRevision
      if (
        published === undefined &&
        (metadata === undefined ||
          !metadata.complete ||
          !validHeadPrefix(view, metadata) ||
          metadata.cursor > through ||
          through - metadata.cursor > maxUnindexedRows)
      )
        return null
      // After a restart the index can be far behind with no commit to move it,
      // and every read would fold the same rows again.
      if (metadata !== undefined && through - metadata.cursor >= freshnessRows)
        request(id)
      let captured: MessageTailHead | undefined
      const loadHead = async (): Promise<MessageTailHead> => {
        if (captured !== undefined) return captured
        const head = await store.readHead(assertOpen, reading.turn)
        if (
          head === undefined ||
          (!legacyHead(view, head) && !validHead(view, head)) ||
          (metadata !== undefined &&
            (head.cursor !== metadata.cursor ||
              head.messages !== metadata.messages ||
              head.logic !== metadata.logic))
        )
          throw new UnreadableMessageTail(
            'The message head does not match its saved position.'
          )
        captured = head
        return head
      }
      if (published === undefined) {
        const head = await loadHead()
        return { head, legacy: false, range: null, generation }
      }
      // Old stores have an exact index without the side metadata. Preserve
      // their warm reads, but only new heads can serve a speculative suffix.
      const header = metadata ?? (await loadHead())
      const legacy = legacyHead(view, header)
      if (!legacy && !validHeadPrefix(view, header)) return null
      const range = await locate(
        store,
        header.messages,
        published,
        count,
        direction,
        assertOpen,
        metadata === undefined
          ? async () => header as MessageTailHead
          : loadHead,
        reading.turn
      )
      if (store.open(view.version) === undefined) return null
      return { legacy, range }
    }
    let endPhase = beginPhase?.('checkpoint')
    try {
      await awaitFile(id)
      const captured = await host.withRecentReader(id, capture)
      if (captured === null) return null
      const { legacy } = captured
      let { range } = captured
      if ('head' in captured && captured.head !== undefined) {
        const { head, generation } = captured
        endPhase?.()
        endPhase = beginPhase?.('suffixFold')
        const { tail, messages } = await extendForRead(view, head, direction)
        assertOpen()
        endPhase?.()
        endPhase = beginPhase?.('checkpoint')
        range = await host.withRecentReader(id, async index => {
          const store = index.readable()
          const stillPublished = () =>
            store.isActive() &&
            store.hasHead() &&
            store.generation() === generation
          if (store.slot !== slot || store.old !== old) return null
          if (!stillPublished()) return null
          const located = await locate(
            withSuffix(store, head, messages),
            head.messages,
            tail,
            count,
            direction,
            assertOpen,
            async () => head,
            reading.turn
          )
          return stillPublished() ? located : null
        })
      }
      if (range == null) return range
      const point = range.point
      if (
        !legacy &&
        point !== undefined &&
        (point.epoch !== view.epoch || point.sequence === undefined)
      )
        throw new UnreadableMessageTail(
          'The checkpoint does not match the sequence index.'
        )
      endPhase?.()
      endPhase = beginPhase?.('windowReplay')
      return await replayWindow(view, direction, legacy, range)
    } catch (error) {
      if (error instanceof UnreadableMessageTail && slot !== undefined)
        invalid.set(id, { slot, version: view.version })
      throw error
    } finally {
      endPhase?.()
    }
  }

  const read = (view: HistorySnapshot, count: number, direction: Direction) =>
    jobs.serial(view.sessionId, async () => {
      await prepareFile(view.sessionId)
      await cleanRetired(view.sessionId)
      await prepare(view)
      const part = await readWindow(view, count, direction)
      views.set(view.sessionId, view)
      await cleanRetired(view.sessionId)
      return part
    })

  const seekCheckpoint = async (
    view: HistorySnapshot,
    after: string,
    newerThan?: number
  ) => {
    await awaitFile(view.sessionId)
    return host.withRecentReader(view.sessionId, async index => {
      const store = index.readable()
      if (!store.hasHead()) return undefined
      const { turn } = view.reading ?? foregroundRead()
      const through = view.through ?? view.historyRevision
      const stable = Math.min(through, stableThrough(view))
      const compatible = (point: {
        cursor: number
        epoch?: string | undefined
        logic: string
        prefix: string
      }) =>
        point.cursor > 0 &&
        point.cursor <= stable &&
        point.epoch === view.epoch &&
        point.logic === indexLogic &&
        point.prefix === prefixAt(view, point.cursor)
      const head = store.seekMetadata(0)
      const anchor = store.seekAnchor(
        after,
        store.hasPublished(view.version)
          ? through
          : Math.min(stable, head?.cursor ?? stable)
      )
      if (anchor === undefined && newerThan !== undefined) return undefined
      // Use the index as a starting hint, then check the full suffix for the
      // last occurrence. Without a hint, only probe a fixed distance from the end.
      const limit = Math.min(
        stable,
        anchor === undefined ? through - pageRows : anchor.page - 1
      )
      const useHead =
        head !== undefined &&
        head.complete &&
        head.cursor <= limit &&
        compatible(head)
      const cursor = useHead ? head.cursor : store.seekCheckpointCursor(limit)
      if (
        cursor === undefined ||
        cursor <= (newerThan ?? 0) ||
        (anchor === undefined && through - cursor > maxEntrySeekRows)
      )
        return undefined
      const metadata = useHead ? head : store.seekMetadata(cursor)
      if (
        metadata !== undefined &&
        (!metadata.complete || !compatible(metadata))
      )
        return undefined
      // Legacy points have a relational cursor but no metadata. Validate just
      // that one payload, without opening the head on the way.
      const point = useHead
        ? await store.readHead(assertOpen, turn)
        : await store.readSeekCheckpoint(cursor, assertOpen, turn)
      if (
        point === undefined ||
        point.cursor !== cursor ||
        !compatible(point) ||
        point.sequence?.overflow !== false ||
        point.checkpoint.order.pending.length !== 0
      )
        return undefined
      return { point, indexed: anchor !== undefined }
    })
  }

  return {
    read,
    readEntries,
    requestReleases,
    requestTurnIndex(
      id: SessionId,
      rebuild = false,
      checkpoint?: number,
      forkCut?: TurnId
    ) {
      if (closed || prepareTurnIndex === undefined) return
      const pending = turnIndexRequested.get(id)
      const forkCuts = new Set(pending?.forkCuts)
      if (forkCut !== undefined) forkCuts.add(forkCut)
      turnIndexRequested.set(id, {
        rebuild: rebuild || pending?.rebuild === true,
        checkpoint: checkpoint ?? pending?.checkpoint,
        forkCuts,
        ordinary: forkCut === undefined || pending?.ordinary === true
      })
      jobs.request(id)
    },
    seekCheckpoint,
    awaitFile,
    async close() {
      closed = true
      observedSlots.clear()
      releaseRequests.clear()
      releaseViews.clear()
      brokenReleases.clear()
      stagedReleases.clear()
      declinedSuffixes.clear()
      tailRequested.clear()
      turnIndexRequested.clear()
      sweeps.clear()
      cleanups.clear()
      const finished = jobs.close()
      backgroundWork?.close()
      // Cancel every saver before waiting on the jobs: a job mid-encode waits on its
      // worker, and only closing the worker lets it finish.
      await Promise.allSettled([...liveSavers].map(saver => saver.close()))
      await finished
      await Promise.allSettled([...preparing.values(), ...copying.values()])
    },
    async readPrepared(
      view: HistorySnapshot,
      count: number,
      direction: Direction,
      beginPhase?: BeginMessagePhase
    ) {
      const id = view.sessionId
      try {
        return await readWindow(view, count, direction, beginPhase)
      } catch (error) {
        if (error instanceof UnreadableMessageTail) {
          ready.delete(id)
          views.delete(id)
          request(id)
        }
        throw error
      }
    },
    committed,
    foreground,
    foregroundSend: jobs.foregroundAdmission,
    async withoutBuild<T>(id: SessionId, work: () => Promise<T>): Promise<T> {
      // The exceptional raw worker may have a SQLite file open on Windows.
      // Park scheduled work and let that handle close before deleting the store.
      // The fence comes first: a read could start on the file after the wait.
      const done = foreground(id)
      fenced.set(id, (fenced.get(id) ?? 0) + 1)
      try {
        return await jobs.serial(id, async () => {
          await Promise.allSettled([preparing.get(id), copying.get(id)])
          return work()
        })
      } finally {
        const left = (fenced.get(id) ?? 1) - 1
        if (left > 0) fenced.set(id, left)
        else fenced.delete(id)
        done()
      }
    },
    firstUse,
    forget(id: SessionId) {
      seen.delete(id)
      observedSlots.delete(id)
      copyingOld.delete(id)
      unusableOld.delete(id)
      awaited.delete(id)
      ready.delete(id)
      failedFiles.delete(id)
      jobs.forget(id)
      releaseRequests.delete(id)
      releaseViews.delete(id)
      brokenReleases.delete(id)
      stagedReleases.delete(id)
      declinedSuffixes.delete(id)
      tailRequested.delete(id)
      turnIndexRequested.delete(id)
      sweeps.delete(id)
      cleanups.delete(id)
      views.delete(id)
      invalid.delete(id)
    }
  }
}
