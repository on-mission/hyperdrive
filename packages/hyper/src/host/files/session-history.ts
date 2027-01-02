import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tryit } from 'radash'
import { TURN_INDEX_LOGIC } from '../../conversation/turn-index-cache.js'
import {
  fitsProjectionBytes,
  projectionVersion
} from '../../events/projection.js'
import {
  type ActiveFrom,
  rowEndSequence,
  sequenceProjectionVersion,
  sequenceStride
} from '../../events/sequence.js'
import type {
  HistoryVersion,
  JsonValue,
  SessionId
} from '../../events/values.js'
import { HyperFailure } from '../../failure.js'
import type { Incarnation } from '../../keeper/record.js'
import type { Diagnostic } from '../../manager/public.js'
import type { ResumeHandle } from '../../providers/contract.js'
import { type CompactionMark, moveMarks } from '../active-pointers.js'
import type {
  DurableSessionStore,
  HistoryCursor,
  HistoryEntry,
  HistoryRaw,
  HistoryTail,
  ReplacementPlan,
  SessionDefinition
} from '../session-store.js'
import { storeWork } from '../store-work.js'
import type { ForegroundRead } from '../time-slice.js'
import type { SessionFiles } from './session-files.js'

/** Rows read from the store at once, and the most a page gathers; fixed internal sizes. */
const chunkRows = 64
export const pageRows = 64
/** A page is handed on once it holds this many display events and raw frames. */
const pageEvents = 128
const eventsIn = (entry: HistoryEntry<JsonValue>): number =>
  entry.type === 'batch'
    ? entry.batch.display.length + entry.batch.raw.length
    : 1

/** Saved bytes a part of a page reads before it is handed on; fixed. */
const partBytes = 128 * 1024

/**
 * One page of rows. `partial` marks a page handed on before its usual end
 * because of its bytes: the rest of the page follows.
 */
export type HistoryPage = HistoryEntry<JsonValue>[] & { partial?: true }

const partialPage = (rows: HistoryEntry<JsonValue>[]): HistoryPage =>
  Object.assign(rows, { partial: true as const })

/**
 * Puts `parts` pages together again, running `pause` between the parts. For
 * readers whose result depends on where a page ends.
 */
export async function* wholePages(
  pages: Iterable<HistoryPage>,
  pause: () => Promise<void>
): AsyncGenerator<HistoryEntry<JsonValue>[]> {
  let held: HistoryEntry<JsonValue>[] = []
  for (const page of pages) {
    if (held.length === 0) held = page
    else for (const row of page) held.push(row)
    if (page.partial === true) {
      await pause()
      continue
    }
    yield held
    held = []
  }
}

/** Saved rows changed in place after the read's snapshot was taken. */
export class HistoryRewritten extends HyperFailure {
  constructor(sessionId: string) {
    super('other', 'The conversation changed during the read.', { sessionId })
  }
}

type HistorySegment = {
  /** Undefined for the root store. */
  incarnation: Incarnation | undefined
  /** The history entry number just before this store's first row. */
  base: number
  /** This store's last position when the snapshot was taken. */
  last: number
  /** The store's most recent rewrite when the snapshot was taken. */
  rewrite: string | null
  /** The replacement row that opens this store, at entry `base`. */
  change?: HistoryEntry<JsonValue>
  /** The store's bindings as the snapshot found them, so later pages decode with the same ones. */
  bindings: ReturnType<DurableSessionStore<JsonValue>['savedBindings']>
  /** Fork seed rows' resume as the snapshot found it; that row value is rewritten in place. */
  seeds: ReadonlyMap<number, ResumeHandle | undefined>
}

export type HistorySnapshot = {
  sessionId: SessionId
  segments: readonly HistorySegment[]
  historyRevision: number
  /** Entries after this one are left out. */
  through: number | undefined
  definition: SessionDefinition
  resume: import('../../providers/contract.js').ResumeHandle | undefined
  tail: HistoryTail & { entry: number }
  /** The history version of what this view reads. */
  version: HistoryVersion
  /**
   * The compactions the saved summary has at the view's end, by history row.
   * Empty for a view that leaves later entries out.
   */
  compactions: readonly CompactionMark[]
  epoch: string
  activeRewrite: string | null
  /** Per-store versions for extending a write-side snapshot on the same active store. */
  counters?: readonly string[]
  /** Optional synchronous tracing for a single message-page request. */
  measurePage?: (
    next: () => IteratorResult<HistoryEntry<JsonValue>[]>
  ) => IteratorResult<HistoryEntry<JsonValue>[]>
  /** The turns of the read this view was taken for; its steps share them. */
  reading?: ForegroundRead
}

const marksOf = (
  store: DurableSessionStore<JsonValue>,
  base: number
): readonly CompactionMark[] =>
  // Marks that can't be read say nothing. The log still can.
  moveMarks(tryit(() => store.compactionMarks())()[1] ?? [], base)

/** Where the active conversation begins, from a view's compactions. */
export const activeFromOf = (
  compactions: readonly CompactionMark[]
): ActiveFrom => {
  const start = compactions.at(-1)
  const seq =
    start !== undefined && start.row > 0
      ? rowEndSequence(start.row - 1)
      : undefined
  if (start === undefined || seq === undefined) return 'unknown'
  return {
    entryId: start.entryId,
    seq,
    ...(start.turn === undefined ? {} : { turn: start.turn }),
    evidence: { type: 'compaction', entryId: start.by }
  }
}

const historyVersion = (
  counters: readonly string[],
  revision: number,
  incarnation: Incarnation
): HistoryVersion =>
  createHash('sha256')
    .update(
      JSON.stringify([
        projectionVersion,
        TURN_INDEX_LOGIC,
        counters,
        revision,
        incarnation
      ])
    )
    .digest('hex')
    .slice(0, 32) as HistoryVersion

const historyEpoch = (generation: readonly unknown[]): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        sequenceProjectionVersion,
        TURN_INDEX_LOGIC,
        sequenceStride,
        generation
      ])
    )
    .digest('hex')
    .slice(0, 32)

const addSegmentGeneration = (
  generation: unknown[],
  plan: ReplacementPlan,
  local: ReturnType<DurableSessionStore<JsonValue>['historyGeneration']>
): void => {
  const baseline = plan.sequenceBaseline
  if (
    baseline === undefined
      ? local.rewrite !== null
      : local.id !== baseline.id || local.rewrite !== baseline.rewrite
  )
    generation.push([plan.result.to, local.id, local.rewrite])
}

export const createSessionHistory = (
  files: SessionFiles,
  report?: (diagnostic: Diagnostic) => void,
  /** The attached agent's store, when one is already open for this session. */
  borrowActive?: (
    sessionId: SessionId
  ) => DurableSessionStore<JsonValue> | undefined
) => {
  /** What the active store saved after `from`, on the same incarnation. */
  const since = (
    store: ReturnType<SessionFiles['openActive']>['store'],
    tail: HistoryTail,
    from: HistoryTail & { entry: number },
    raw: HistoryRaw
  ) => {
    const base = from.entry - from.position
    const entries = store.historySince(from, raw).map(row => ({
      ...row,
      cursor: { entry: base + row.cursor.entry, eventIndex: null }
    }))
    const historyRevision = base + tail.position
    return {
      entries,
      historyRevision,
      definition: store.definition,
      resume: store.state().resume,
      tail: { ...tail, entry: historyRevision },
      reset: false
    }
  }
  const readLive = (
    sessionId: SessionId,
    from?: HistoryTail & { entry: number },
    raw = true
  ): {
    entries: HistoryEntry<JsonValue>[]
    historyRevision: number
    definition: SessionDefinition
    resume: import('../../providers/contract.js').ResumeHandle | undefined
    tail: HistoryTail & { entry: number }
    reset: boolean
  } => {
    const { store, close } = files.openActive(sessionId)
    try {
      const tail = store.historyTail()
      if (from === undefined || from.incarnation !== tail.incarnation) {
        const full = read({ sessionId, raw })
        return {
          ...full,
          tail: { ...tail, entry: full.historyRevision },
          reset: true
        }
      }
      return since(store, tail, from, raw)
    } finally {
      close()
    }
  }

  /** Compute cutoffs in the original chain before compacting missing segments. */
  const boundedChain = (
    sessionId: SessionId,
    index: DurableSessionStore<JsonValue>,
    active: DurableSessionStore<JsonValue>,
    promotion: ReturnType<DurableSessionStore<JsonValue>['promotion']>,
    onSegment?: (
      store: DurableSessionStore<JsonValue>,
      base: number,
      last: number,
      plan: ReplacementPlan | undefined
    ) => void
  ): { epoch: string; base: number } => {
    const root = index.historyGeneration()
    const generation: unknown[] = [root.id, root.rewrite]
    const plans = index.replacements().filter(plan => plan.step === 'committed')
    const recorded = plans.map(plan =>
      plan.result.to === promotion?.incarnation
        ? promotion.historyBase
        : plan.historyBase
    )
    // Recover old bases from the surviving prefix. A missing store prevents
    // carrying its length forward, but does not erase the preceding bases.
    // Admission can predate a final flush and supplies no committed cutoff.
    const fromLengths = (): number[] | undefined => {
      let next = index.historyRevision() + 1
      const bases: number[] = []
      for (const [i, plan] of plans.entries()) {
        const bound = recorded[i]
        if (bound !== undefined && bound !== next) return undefined
        bases.push(next)
        if (plan.result.to === promotion?.incarnation) return bases
        if (!files.has(sessionId, plan.result.to)) return bases
        const retired = files.open(sessionId, plan.result.to)
        try {
          next += retired.historyRevision() + 1
        } finally {
          retired.close()
        }
      }
      return undefined
    }
    const inferred = recorded.some(base => base === undefined)
      ? fromLengths()
      : undefined
    const bases = recorded.map((base, i) => base ?? inferred?.[i])
    let base = 0
    const visit = (
      store: DurableSessionStore<JsonValue>,
      originalBase: number | undefined,
      nextBase: number | undefined,
      plan: ReplacementPlan | undefined
    ) => {
      if (plan !== undefined) {
        addSegmentGeneration(generation, plan, store.historyGeneration())
        base++
      }
      const position = store.historyRevision()
      const last =
        nextBase === undefined || originalBase === undefined
          ? position
          : Math.min(position, Math.max(0, nextBase - originalBase - 1))
      onSegment?.(store, base, last, plan)
      if (store !== active) base += last
    }
    visit(index, 0, bases[0], undefined)
    for (const [i, plan] of plans.entries()) {
      const incarnation = plan.result.to
      if (incarnation === promotion?.incarnation) {
        visit(active, bases[i], bases[i + 1], plan)
        continue
      }
      if (!files.has(sessionId, incarnation)) {
        generation.push([incarnation, 'missing'])
        continue
      }
      const store = files.open(sessionId, incarnation)
      try {
        visit(store, bases[i], bases[i + 1], plan)
      } finally {
        store.close()
      }
    }
    return { epoch: historyEpoch(generation), base }
  }

  /** A fixed view of the bounded history stores and the active tail. */
  const snapshot = (
    sessionId: SessionId,
    through?: number,
    forkFacts = false
  ): HistorySnapshot => {
    const { index, store, promotion, close } = files.openActive(sessionId)
    try {
      const counters: string[] = []
      const segments: HistorySegment[] = []
      const { base, epoch } = boundedChain(
        sessionId,
        index,
        store,
        promotion,
        (segment, start, last, plan) => {
          if (plan !== undefined) counters.push(plan.result.to)
          counters.push(segment.historyVersion())
          segments.push({
            incarnation: plan?.result.to,
            base: start,
            last,
            rewrite: segment.historyGeneration().rewrite,
            bindings: segment.savedBindings(),
            seeds: forkFacts ? new Map() : segment.seedResumes(),
            ...(plan === undefined
              ? {}
              : {
                  change: {
                    type: 'change',
                    cursor: { entry: start, eventIndex: null },
                    incarnation: plan.result.to,
                    definition: plan.definition,
                    resume: plan.resume,
                    change: plan.input.historyChange
                  }
                })
          })
        }
      )
      const physical = store.historyTail()
      const revision = base + physical.position
      const tail = { ...physical, entry: revision }
      const cached = epochs.get(sessionId)
      if (
        cached !== undefined &&
        (cached.epoch !== epoch || cached.base !== base)
      )
        forgetEpoch(sessionId)
      return {
        sessionId,
        segments,
        historyRevision: revision,
        through,
        definition: store.definition,
        resume: store.snapshotState().resume,
        tail,
        counters,
        epoch,
        activeRewrite: store.historyGeneration().rewrite,
        version: historyVersion(counters, revision, tail.incarnation),
        compactions:
          through === undefined && !forkFacts ? marksOf(store, base) : []
      }
    } finally {
      close()
    }
  }

  type CachedSequenceChain = {
    key: string
    token: symbol | null
    epoch: string
    base: number
    prefix: string[]
    replacementBinding?: string
  }
  const epochs = new Map<SessionId, CachedSequenceChain>()
  const forgetEpoch = (sessionId: SessionId): void => {
    epochs.delete(sessionId)
  }
  const clearEpochs = (): void => epochs.clear()

  /**
   * The archive chain for these open stores. A generation key fences the
   * shared memo: appends keep the key, so a later check does not walk again.
   */
  const rememberedChain = (
    sessionId: SessionId,
    index: DurableSessionStore<JsonValue>,
    store: DurableSessionStore<JsonValue>,
    promotion: ReturnType<SessionFiles['openActive']>['promotion']
  ): CachedSequenceChain => {
    const root = index.historyGeneration()
    const active = promotion?.incarnation
    const local = store === index ? root : store.historyGeneration()
    const rootRows = store === index ? 0 : index.historyRevision()
    const key = JSON.stringify([root, active, rootRows, local])
    const token = files.historyCacheToken(sessionId)
    const cached = epochs.get(sessionId)
    if (token !== undefined && cached?.key === key && cached.token === token)
      return cached
    const prefix: string[] = []
    let replacementBinding: string | undefined
    const { epoch, base } = boundedChain(
      sessionId,
      index,
      store,
      promotion,
      (segment, _start, _last, plan) => {
        if (plan !== undefined) {
          prefix.push(plan.result.to)
          const row = plan.input.historyChange
          if (row !== null && typeof row === 'object' && !Array.isArray(row)) {
            const event = row['event'] ?? row
            if (
              event !== null &&
              typeof event === 'object' &&
              !Array.isArray(event)
            ) {
              const to = event['to']
              if (
                event['type'] === 'session.switched' &&
                to !== null &&
                typeof to === 'object' &&
                !Array.isArray(to) &&
                typeof to['bindingId'] === 'string'
              )
                replacementBinding = to['bindingId']
              if (
                [
                  'session.compacted',
                  'session.restored',
                  'session.rebound'
                ].some(type => type === event['type']) &&
                typeof event['toBindingId'] === 'string'
              )
                replacementBinding = event['toBindingId']
            }
          }
        }
        if (segment !== store) prefix.push(segment.historyVersion())
      }
    )
    const chain = {
      key,
      token: token ?? null,
      epoch,
      base,
      prefix,
      ...(replacementBinding === undefined ? {} : { replacementBinding })
    }
    if (token !== undefined) epochs.set(sessionId, chain)
    else forgetEpoch(sessionId)
    return chain
  }

  /** Check the mutable stores and reuse the effective base of their archive chain. */
  const readHead = (sessionId: SessionId, forked?: boolean) => {
    const { index, store, promotion, close } = files.openActive(sessionId)
    try {
      const chain = rememberedChain(sessionId, index, store, promotion)
      const physical = store.historyTail()
      const tail = { ...physical, entry: chain.base + physical.position }
      return {
        epoch: chain.epoch,
        tail,
        ...(forked === undefined
          ? {}
          : {
              bindingId:
                chain.replacementBinding ??
                (forked ? sessionId : index.initialBindingId())
            }),
        version: historyVersion(
          [...chain.prefix, store.historyVersion()],
          tail.entry,
          tail.incarnation
        )
      }
    } finally {
      close()
    }
  }
  const sequenceHead = (sessionId: SessionId) => readHead(sessionId)
  const forkHead = (sessionId: SessionId, forked: boolean) => {
    const head = readHead(sessionId, forked)
    return { ...head, bindingId: head.bindingId ?? head.tail.incarnation }
  }
  const epoch = (sessionId: SessionId): string => sequenceHead(sessionId).epoch

  /** Where the active conversation begins, as the saved summary has it. Reads no history. */
  const activeFrom = (sessionId: SessionId): ActiveFrom => {
    const { index, store, promotion, close } = files.openActive(sessionId)
    try {
      const { base } = rememberedChain(sessionId, index, store, promotion)
      return activeFromOf(marksOf(store, base))
    } finally {
      close()
    }
  }

  /**
   * Watch one epoch. Checks keep the stores they open, so a read or a
   * catch-up pays for one open. `release` drops those handles while a watch
   * is waiting; the next check opens them again. A borrowed agent store is
   * reused and never closed here. Each check confirms the roster still
   * returns that same object and that the promotion token is unchanged.
   * Either change drops the pair and opens the current one before the epoch
   * is memoized, so a restarted agent or an extending promotion cannot be
   * read from a store that has already been closed or replaced. Deletion
   * and folder release still cancel the registration and close whatever
   * this guard has open.
   */
  const guardEpoch = (sessionId: SessionId, expected: string) => {
    let held: ReturnType<typeof openForCheck> | undefined
    let heldToken: symbol | null | undefined
    const dropHeld = (): void => {
      const opened = held
      held = undefined
      heldToken = undefined
      opened?.close()
    }
    const reader = files.pinHistoryReader(sessionId, dropHeld)
    let current = true
    let closed = false
    const once = (close: () => void) => {
      let done = false
      return () => {
        if (done) return
        done = true
        close()
      }
    }
    const openForCheck = () => {
      const borrowed = borrowActive?.(sessionId)
      const rootDir = files.root(sessionId)
      if (borrowed !== undefined && borrowed.directory === rootDir) {
        const promotion = borrowed.promotion()
        if (promotion === undefined)
          return {
            index: borrowed,
            store: borrowed,
            promotion,
            borrowed,
            close: once(() => {})
          }
        const store = files.open(sessionId, promotion.incarnation)
        return {
          index: borrowed,
          store,
          promotion,
          borrowed,
          close: once(() => store.close())
        }
      }
      if (borrowed !== undefined) {
        const index = files.open(sessionId)
        try {
          const promotion = index.promotion()
          const activeDir =
            promotion === undefined
              ? rootDir
              : files.incarnation(sessionId, promotion.incarnation)
          if (borrowed.directory === activeDir)
            return {
              index,
              store: borrowed,
              promotion,
              borrowed,
              close: once(() => index.close())
            }
          const store =
            promotion === undefined
              ? index
              : files.open(sessionId, promotion.incarnation)
          return {
            index,
            store,
            promotion,
            borrowed,
            close: once(() => {
              if (store !== index) store.close()
              index.close()
            })
          }
        } catch (error) {
          index.close()
          throw error
        }
      }
      const opened = files.openActive(sessionId)
      return { ...opened, borrowed, close: once(() => opened.close()) }
    }
    // Reopen when the roster store or the promotion token changed. The
    // epoch memo keys off the stores passed in, so a stale pair would
    // record the new child as an archive and then miss a rewrite there.
    const ensure = () => {
      const token = files.historyCacheToken(sessionId)
      const borrowedNow = borrowActive?.(sessionId)
      if (
        held !== undefined &&
        held.borrowed === borrowedNow &&
        heldToken === token
      )
        return held
      dropHeld()
      const opened = openForCheck()
      held = opened
      heldToken = token
      return opened
    }
    return {
      assertOpen: reader.assertOpen,
      check() {
        reader.assertOpen()
        if (closed || !current) return false
        if (files.historyCacheToken(sessionId) === undefined) {
          dropHeld()
          return false
        }
        let opened = ensure()
        // Opening can race a promotion. Do not memoize that pair.
        let attempts = 2
        while (attempts > 0) {
          attempts -= 1
          const tokenNow = files.historyCacheToken(sessionId)
          if (
            tokenNow !== undefined &&
            tokenNow === heldToken &&
            borrowActive?.(sessionId) === opened.borrowed
          )
            break
          dropHeld()
          if (files.historyCacheToken(sessionId) === undefined) return false
          opened = ensure()
        }
        if (files.historyCacheToken(sessionId) === undefined) {
          dropHeld()
          return false
        }
        try {
          reader.assertOpen()
          current =
            rememberedChain(
              sessionId,
              opened.index,
              opened.store,
              opened.promotion
            ).epoch === expected
          reader.assertOpen()
          if (!current) dropHeld()
          return current
        } catch (error) {
          dropHeld()
          throw error
        }
      },
      /** Drop the stores opened for checks. The next check opens them again. */
      release() {
        if (!closed) dropHeld()
      },
      close() {
        if (closed) return
        closed = true
        dropHeld()
        reader.close()
      }
    }
  }

  /** Extend the indexer's view without reopening its immutable predecessors. */
  const extendSnapshot = (
    previous: HistorySnapshot
  ): HistorySnapshot | undefined => {
    const last = previous.segments.at(-1)
    if (
      last === undefined ||
      previous.counters === undefined ||
      last.base + last.last !== previous.historyRevision
    )
      return undefined
    const { index, store, close } = files.openActive(previous.sessionId)
    try {
      if (
        index.promotion()?.incarnation !== last.incarnation ||
        store.definition.incarnation !== previous.tail.incarnation
      )
        return undefined
      const root = index.historyVersion()
      if (store !== index && root !== previous.counters[0]) return undefined
      const local = store.historyTail()
      if (store.historyGeneration().rewrite !== previous.activeRewrite)
        return undefined
      if (local.position < last.last) return undefined
      const localVersion = store === index ? root : store.historyVersion()
      const revision = last.base + local.position
      if (
        localVersion === previous.counters.at(-1) &&
        revision === previous.historyRevision
      )
        return previous
      const counters = [...previous.counters]
      counters[counters.length - 1] = localVersion
      const version = historyVersion(counters, revision, local.incarnation)
      const { resume } = store.snapshotState()
      return {
        ...previous,
        definition: store.definition,
        resume,
        historyRevision: revision,
        tail: { ...local, entry: revision },
        counters,
        version,
        compactions: marksOf(store, last.base),
        segments: [
          ...previous.segments.slice(0, -1),
          {
            ...last,
            last: local.position,
            bindings: last.bindings.map(binding =>
              binding.definition.incarnation === local.incarnation
                ? { definition: store.definition, resume }
                : binding
            ),
            seeds: resume === undefined ? last.seeds : new Map()
          }
        ]
      }
    } finally {
      close()
    }
  }

  const assertUnchanged = (
    sessionId: SessionId,
    segment: HistorySegment,
    store: DurableSessionStore<JsonValue>
  ): void => {
    if (store.historyGeneration().rewrite !== segment.rewrite)
      throw new HistoryRewritten(sessionId)
  }

  const assertExists = (sessionId: SessionId): void => {
    if (!existsSync(join(files.root(sessionId), 'session.sqlite')))
      throw new HyperFailure(
        'session-not-found',
        'No session exists with that id.',
        { sessionId }
      )
  }

  /**
   * The snapshot's rows in log order, a page at a time. Reuse one store
   * connection per segment. Each page is materialized before yielding, so
   * no SQLite statement or transaction stays active between pages. With
   * `parts`, a page of many bytes arrives in several parts, and a store
   * rewritten since the snapshot throws HistoryRewritten: rows of two
   * versions never meet in one read. `maxRawBytes` leaves larger raw frames
   * undecoded in a `parts` read that prepares slots.
   */
  /** Preflight an appended display range without opening archived stores. */
  const fitsActiveDisplayRange = (
    view: HistorySnapshot,
    after: number,
    bytes: number
  ): boolean => {
    const from = after - (view.historyRevision - view.tail.position)
    if (from < 0 || after > view.historyRevision) return false
    const { store, close } = files.openActive(view.sessionId)
    try {
      const tail = store.historyTail()
      return (
        tail.incarnation === view.tail.incarnation &&
        tail.position >= view.tail.position &&
        store.historyGeneration().rewrite === view.activeRewrite &&
        store.displayHistoryBytes(from, view.tail.position) <= bytes
      )
    } finally {
      close()
    }
  }

  /** Read an appended fork suffix out of the active store alone. */
  const boundedForkSuffix = (
    sessionId: SessionId,
    head: ReturnType<typeof sequenceHead>,
    after: number
  ): HistoryEntry<JsonValue>[] | undefined => {
    const count = head.tail.entry - after
    const from = head.tail.position - count
    if (count < 0 || count > 64 || from < 0) return undefined
    const { store, close } = files.openActive(sessionId)
    try {
      const tail = store.historyTail()
      if (
        tail.incarnation !== head.tail.incarnation ||
        tail.position !== head.tail.position ||
        store.displayHistoryBytes(from, tail.position) > 256 * 1024
      )
        return undefined
      const [error, rows] = tryit(() =>
        store.historyRange(from, tail.position, false, [
          { definition: store.definition, resume: undefined }
        ])
      )()
      if (error !== undefined || rows.some(row => row.decodeIssues?.length))
        return undefined
      const base = head.tail.entry - tail.position
      return rows.map(row => ({
        ...row,
        cursor: { entry: base + row.cursor.entry, eventIndex: null }
      }))
    } finally {
      close()
    }
  }

  /** Bounded display-only proof for small cold cuts. */
  const boundedForkHistory = (view: HistorySnapshot, after: number) => {
    if (after < 0 || view.historyRevision - after > 64) return undefined
    const entries: HistoryEntry<JsonValue>[] = []
    let remaining = 256 * 1024
    for (const segment of view.segments) {
      if (segment.base > after && segment.change !== undefined) {
        if (!fitsProjectionBytes(segment.change, remaining)) return undefined
        // Reserve the whole remaining payload budget for a replacement row.
        remaining = 0
        entries.push(segment.change)
      }
      const from = Math.max(0, after - segment.base)
      if (from >= segment.last) continue
      const store = files.open(view.sessionId, segment.incarnation)
      try {
        const bytes = store.displayHistoryBytes(from, segment.last)
        if (bytes > remaining) return undefined
        remaining -= bytes
        const rows = store.historyRange(
          from,
          segment.last,
          false,
          segment.bindings
        )
        assertUnchanged(view.sessionId, segment, store)
        for (const row of rows) {
          const position = row.cursor.entry
          entries.push({
            ...row,
            ...(segment.seeds.has(position)
              ? { resume: segment.seeds.get(position) }
              : {}),
            cursor: { entry: segment.base + position, eventIndex: null }
          })
        }
      } finally {
        store.close()
      }
    }
    return entries
  }

  function* historyPages(
    view: HistorySnapshot,
    options: {
      raw?: HistoryRaw
      after?: HistoryCursor
      rowsPerPage?: number
      parts?: boolean
      maxRawBytes?: number
      onDecoded?: (rows: number, bytes: number) => void
    } = {}
  ): Generator<HistoryPage> {
    const { after, onDecoded } = options
    const parts = options.parts === true || onDecoded !== undefined
    const raw = options.raw ?? true
    const rowsPerPage = options.rowsPerPage ?? pageRows
    const limit = view.through ?? Infinity
    const trim = (
      entry: HistoryEntry<JsonValue>
    ): HistoryEntry<JsonValue>[] => {
      if (after === undefined || entry.cursor.entry > after.entry)
        return [entry]
      if (
        entry.cursor.entry !== after.entry ||
        entry.type !== 'batch' ||
        after.eventIndex === null
      )
        return []
      const display = entry.batch.display.slice(after.eventIndex + 1)
      return display.length === 0
        ? []
        : [{ ...entry, batch: { ...entry.batch, display } }]
    }
    let pending: HistoryEntry<JsonValue>[] = []
    let events = 0
    for (const segment of view.segments) {
      if (
        segment.change !== undefined &&
        (after === undefined || segment.base > after.entry) &&
        segment.base <= limit
      )
        pending.push(segment.change)
      const end = Math.min(segment.last, Math.max(0, limit - segment.base))
      const start =
        after === undefined
          ? 0
          : Math.max(
              0,
              after.entry - segment.base - (after.eventIndex === null ? 0 : 1)
            )
      if (start >= end) continue
      let reader: ReturnType<SessionFiles['pinHistoryReader']> | undefined
      let store: DurableSessionStore<JsonValue> | undefined
      try {
        for (let from = start; from < end; ) {
          // A deleted session ends the read before another page is opened.
          assertExists(view.sessionId)
          if (store === undefined) {
            const opened = files.open(view.sessionId, segment.incarnation)
            store = opened
            reader = files.pinHistoryReader(view.sessionId, () =>
              opened.close()
            )
          }
          // One page: chunks of rows until the page holds enough events.
          let rows = 0
          // The chunk being read ends at `to`, in one part or several.
          let to = from
          let split = false
          while (
            from < to ||
            (from < end && rows < rowsPerPage && events < pageEvents)
          ) {
            if (from >= to) {
              to = Math.min(from + Math.min(chunkRows, rowsPerPage - rows), end)
              split = false
            }
            const part = parts
              ? store.historyPart(
                  from,
                  to,
                  raw,
                  partBytes,
                  segment.bindings,
                  options.maxRawBytes,
                  onDecoded
                )
              : {
                  entries: store.historyRange(from, to, raw, segment.bindings),
                  more: false
                }
            // Checked after the rows, so what was read is the snapshot's.
            if (parts) assertUnchanged(view.sessionId, segment, store)
            const chunk = part.entries
            if (chunk.length === 0 && !split && to < end) {
              const next = store.nextHistoryPosition(to, end)
              from = next === undefined ? end : next - 1
              to = from
              continue
            }
            const last = chunk.at(-1)
            const decodedLegacy =
              raw === 'prepare-slots' && last?.missingRawSlots === true
            const next =
              last !== undefined && (decodedLegacy || part.more)
                ? last.cursor.entry
                : to
            for (const row of chunk) {
              // A freshly decoded row: its cursor becomes the entry number.
              const entry = row as HistoryEntry<JsonValue>
              if (segment.seeds.has(row.cursor.entry))
                entry.resume = segment.seeds.get(row.cursor.entry)
              entry.cursor = {
                entry: segment.base + row.cursor.entry,
                eventIndex: null
              }
              if (after === undefined) {
                pending.push(entry)
                events += eventsIn(entry)
              } else
                for (const kept of trim(entry)) {
                  pending.push(kept)
                  events += eventsIn(kept)
                }
            }
            rows += next - from
            from = next
            if (decodedLegacy) break
            if (part.more) {
              split = true
              yield partialPage(pending)
              reader?.assertOpen()
              assertExists(view.sessionId)
              pending = []
            }
          }
          yield pending
          reader?.assertOpen()
          pending = []
          events = 0
        }
      } finally {
        reader?.close()
      }
    }
    if (pending.length > 0) yield pending
  }

  function* measuredPages(
    source: Generator<HistoryPage>,
    measure: NonNullable<HistorySnapshot['measurePage']>
  ): Generator<HistoryPage> {
    try {
      for (;;) {
        const page = measure(() => source.next())
        if (page.done) return
        yield page.value
      }
    } finally {
      source.return(undefined)
    }
  }

  const pages = (
    view: HistorySnapshot,
    options?: Parameters<typeof historyPages>[1]
  ) => {
    const source = historyPages(view, options)
    return view.measurePage === undefined
      ? source
      : measuredPages(source, view.measurePage)
  }

  /**
   * What was saved after `from`, read in the same store operation that
   * checks it is near: undefined, without reading any row, when the active
   * store is another incarnation or more than `maxRows` rows on.
   */
  const readLiveNear = (
    sessionId: SessionId,
    from: HistoryTail & { entry: number },
    maxRows: number,
    raw: HistoryRaw = true
  ): ReturnType<typeof readLive> | undefined => {
    const { store, close } = files.openActive(sessionId)
    try {
      const tail = store.historyTail()
      if (
        from.incarnation !== tail.incarnation ||
        tail.position - from.position > maxRows
      )
        return undefined
      return since(store, tail, from, raw)
    } finally {
      close()
    }
  }

  /**
   * The snapshot's rows that carry one of `types`, a page at a time. A raw
   * request or an unavailable index returns undefined for a full scan.
   * Await each store's index through the snapshot before serving any pages.
   */
  const typedPages = async (
    view: HistorySnapshot,
    types: readonly string[],
    raw: HistoryRaw = true,
    readOnly = false,
    parts = false
  ): Promise<Generator<HistoryPage> | undefined> => {
    if (types.includes('raw')) return undefined
    const limit = view.through ?? Infinity
    const endOf = (segment: HistorySegment): number =>
      Math.min(segment.last, Math.max(0, limit - segment.base))
    for (const segment of view.segments) {
      try {
        const store =
          segment.incarnation === undefined
            ? files.open(view.sessionId)
            : files.open(view.sessionId, segment.incarnation)
        const timing = storeWork(
          report,
          'typed-backfill',
          view.sessionId,
          store.definition.incarnation
        )
        try {
          if (
            readOnly
              ? store.typedThrough() < endOf(segment)
              : !(await store.ensureHistoryTypes(endOf(segment), timing))
          )
            return undefined
        } finally {
          try {
            store.close()
          } finally {
            timing?.finish()
          }
        }
      } catch {
        return undefined
      }
    }
    const source = walkTyped(view, types, endOf, raw, parts)
    return view.measurePage === undefined
      ? source
      : measuredPages(source, view.measurePage)
  }

  function* walkTyped(
    view: HistorySnapshot,
    types: readonly string[],
    endOf: (segment: HistorySegment) => number,
    raw: HistoryRaw,
    parts: boolean
  ): Generator<HistoryPage> {
    const limit = view.through ?? Infinity
    let pending: HistoryEntry<JsonValue>[] = []
    const yieldPending = function* (): Generator<HistoryPage> {
      if (pending.length === 0) return
      yield pending
      pending = []
    }
    for (const segment of view.segments) {
      if (
        segment.change !== undefined &&
        segment.base <= limit &&
        segment.base > 0
      )
        pending.push(segment.change)
      const end = endOf(segment)
      if (end <= 0) {
        yield* yieldPending()
        continue
      }
      // The rows of a page that its earlier parts left unread.
      let rest: number[] = []
      let split = false
      for (let position = 0; position < end || rest.length > 0; ) {
        assertExists(view.sessionId)
        const store = files.open(view.sessionId, segment.incarnation)
        try {
          let positions = rest
          if (positions.length === 0) {
            positions = store.historyTypePositions(
              types,
              position,
              end,
              pageRows
            )
            const last = positions.at(-1)
            if (last === undefined) break
            position = positions.length < pageRows ? end : last
          }
          split = rest.length > 0
          rest = []
          let rows: readonly HistoryEntry<JsonValue>[]
          if (parts) {
            const part = store.historyPartAt(
              positions,
              raw,
              partBytes,
              segment.bindings
            )
            assertUnchanged(view.sessionId, segment, store)
            rows = part.entries
            const read = rows.at(-1)?.cursor.entry
            if (part.more && read !== undefined)
              rest = positions.filter(at => at > read)
          } else rows = store.historyAt(positions, raw, segment.bindings)
          for (const row of rows) {
            const entry = row as HistoryEntry<JsonValue>
            if (segment.seeds.has(row.cursor.entry))
              entry.resume = segment.seeds.get(row.cursor.entry)
            entry.cursor = {
              entry: segment.base + row.cursor.entry,
              eventIndex: null
            }
            pending.push(entry)
          }
        } finally {
          store.close()
        }
        if (rest.length > 0) {
          yield partialPage(pending)
          pending = []
        } else if (split) {
          yield pending
          pending = []
        } else yield* yieldPending()
      }
      yield* yieldPending()
    }
  }

  const read = (input: {
    sessionId: SessionId
    after?: HistoryCursor
    raw?: boolean
    through?: number
  }) => {
    const view = snapshot(input.sessionId, input.through)
    const entries: HistoryEntry<JsonValue>[] = []
    for (const page of pages(view, {
      raw: input.raw ?? true,
      ...(input.after === undefined ? {} : { after: input.after })
    }))
      for (const entry of page) entries.push(entry)
    return {
      entries,
      historyRevision: view.historyRevision,
      definition: view.definition,
      resume: view.resume
    }
  }

  const append = (input: {
    sessionId: SessionId
    operationId: string
    entries: readonly JsonValue[]
  }) => {
    const started = report === undefined ? 0 : performance.now()
    let opened = false
    try {
      return files.withActive(input.sessionId, (store, index) => {
        opened = true
        const promotion = index.promotion()
        store.appendHistory(input.operationId, input.entries, report)
        return {
          historyRevision:
            (promotion?.historyBase ?? 0) + store.historyRevision()
        }
      })
    } catch (error) {
      if (!opened && report !== undefined) {
        const elapsed = performance.now() - started
        if (elapsed >= 500) {
          const code =
            error instanceof Error &&
            'errcode' in error &&
            typeof error.errcode === 'number'
              ? ` sqliteExtendedCode=${error.errcode}`
              : ''
          try {
            report({
              sessionId: input.sessionId,
              message: `Slow store work appendHistory session=${input.sessionId} incarnation=unknown connectionId=unknown journalMode=unknown openMs=${elapsed.toFixed(1)}${code}`
            })
          } catch {
            // Diagnostic observers cannot change the result of store work.
          }
        }
      }
      throw error
    }
  }
  const confirmedMessage = (
    sessionId: SessionId,
    incarnation: Incarnation,
    id: string
  ) => {
    const root = files.open(sessionId)
    if (root.definition.incarnation === incarnation) {
      try {
        return root.confirmedMessage(id)
      } finally {
        root.close()
      }
    }
    root.close()
    const store = files.open(sessionId, incarnation)
    try {
      return store.confirmedMessage(id)
    } finally {
      store.close()
    }
  }
  return {
    read,
    readLive,
    readLiveNear,
    snapshot,
    epoch,
    guardEpoch,
    sequenceHead,
    forkHead,
    activeFrom,
    forgetEpoch,
    clearEpochs,
    extendSnapshot,
    pages,
    boundedForkHistory,
    boundedForkSuffix,
    fitsActiveDisplayRange,
    typedPages,
    append,
    confirmedMessage
  }
}

export type SessionHistory = ReturnType<typeof createSessionHistory>
