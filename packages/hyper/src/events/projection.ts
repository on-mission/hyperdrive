import { createHash } from 'node:crypto'
import {
  createHistoryProjection,
  projectHistoryRows,
  savedApprovalFact
} from '../conversation/history.js'
import type { createKeeperHost } from '../host/host.js'
import { applySessionState, type SessionState } from '../host/session-state.js'
import { type ForegroundRead, foregroundRead } from '../host/time-slice.js'
import { sourceKeyPosition } from '../keeper/record.js'
import { createId } from './id.js'
import type { NamedModel } from './model-name.js'
import type { LogEntry, SharedEntry } from './schema.js'
import { isEvent, logEntrySchema } from './schema.js'
import type { SubscriberDrop } from './session-types.js'
import { deliversEntry } from './typed-read.js'

// Raise this when the displayed feed or saved projection state changes. It
// is also part of every historyVersion: raise it (or TURN_INDEX_LOGIC)
// whenever read output changes for the same log, items logic included.
export const projectionVersion = 2

type History = ReturnType<
  ReturnType<typeof createKeeperHost>['readHistory']
> & {
  epoch?: string
}
type Batch = Extract<History['entries'][number], { type: 'batch' }>
/** An internal slot may be held past admission. Raw listeners resolve it on delivery. */
export const rawSlot = Symbol('raw slot')
type SlotRow = {
  position: number
  epoch: string | undefined
  frames?: Batch['batch']['raw']
}
type ProjectedRawSlot = Extract<SharedEntry, { type: 'raw' }> & {
  [rawSlot]: {
    row: SlotRow
    offset: number
    bytes: number
    incarnation: string
  }
}
export const isRawSlot = (entry: SharedEntry): entry is ProjectedRawSlot =>
  rawSlot in entry
export type ApprovalRequested = Extract<
  LogEntry,
  { type: 'approval.requested' }
>
export type ApprovalResolved = Extract<LogEntry, { type: 'approval.resolved' }>

export const eventId = (key: string): string =>
  `event-${createHash('sha256').update(key).digest('hex')}`

export const makeEntry = (
  sessionId: string,
  fields: object,
  id = createId(),
  at = Date.now()
): LogEntry =>
  logEntrySchema.parse({ ...fields, sessionId, id, at, formatVersion: 1 })

const initialSessionState = (sessionId: string): SessionState => ({
  sessionId,
  activeTurnId: null,
  pendingQuestionId: null,
  openApprovalIds: [],
  state: 'idle',
  since: 0
})

const createSessionStates = (
  sessionId: string,
  state = { record: initialSessionState(sessionId) }
) => {
  return function* (
    entries: Iterable<SharedEntry | undefined>,
    observe?: (record: SessionState, entry: SharedEntry) => void
  ): Generator<SharedEntry | undefined> {
    for (const entry of entries) {
      if (entry === undefined) {
        yield undefined
        continue
      }
      const record = state.record
      observe?.(record, entry)
      if (entry.type === 'raw' && entry.issue !== undefined) {
        yield entry
        const approval = savedApprovalFact(entry.frame)
        if (approval === undefined) continue
        const requested = approval.type === 'approval.requested'
        const openNonBlocking = record.openNonBlockingApprovalIds ?? []
        // A resolution rarely repeats blocking. Membership is what closes it,
        // the same way the history projection does.
        if (!requested && openNonBlocking.includes(approval.approvalId)) {
          state.record = {
            ...record,
            openNonBlockingApprovalIds: openNonBlocking.filter(
              id => id !== approval.approvalId
            )
          }
          continue
        }
        // A non-blocking approval does not make the session wait.
        if (requested && approval.blocking === false) {
          state.record = {
            ...record,
            openNonBlockingApprovalIds: openNonBlocking.includes(
              approval.approvalId
            )
              ? openNonBlocking
              : [...openNonBlocking, approval.approvalId]
          }
          continue
        }
        const openApprovalIds = requested
          ? [...new Set([...record.openApprovalIds, approval.approvalId])]
          : record.openApprovalIds.filter(id => id !== approval.approvalId)
        const stateName =
          record.state === 'failed'
            ? 'failed'
            : openApprovalIds.length > 0 || record.pendingQuestionId !== null
              ? 'waiting'
              : record.activeTurnId !== null
                ? 'working'
                : 'idle'
        state.record = {
          ...record,
          openApprovalIds,
          state: stateName,
          since: stateName === record.state ? record.since : entry.at
        }
        if (stateName !== record.state)
          yield {
            formatVersion: 1,
            id: eventId(`state/${entry.id}`),
            sessionId,
            at: entry.at,
            since: entry.at,
            type: 'session.state',
            state: stateName
          }
        continue
      }
      switch (entry.type) {
        case 'turn.started':
        case 'turn.completed':
        case 'question':
        case 'question.answered':
        case 'approval.requested':
        case 'approval.resolved':
        case 'session.state': {
          const applied = applySessionState(record, entry)
          // Turn-bound approvals already have explicit closures in this
          // projection. A remaining approval belongs to other work.
          let next =
            (entry.type === 'turn.started' ||
              entry.type === 'turn.completed') &&
            record.openApprovalIds.length > 0
              ? {
                  ...applied,
                  openApprovalIds: record.openApprovalIds,
                  state:
                    applied.state === 'failed'
                      ? ('failed' as const)
                      : ('waiting' as const)
                }
              : applied
          if (
            entry.type === 'approval.resolved' &&
            next.activeTurnId === null &&
            next.pendingQuestionId === null &&
            next.openApprovalIds.length === 0 &&
            next.state === 'working'
          )
            next = { ...next, state: 'idle' }
          if (entry.type !== 'session.state') yield entry
          if (next.state !== record.state) {
            if (entry.type === 'session.state') yield entry
            else if (
              !(
                entry.type === 'approval.resolved' &&
                entry.outcome === 'cancelled' &&
                (entry.by === 'turn-end' || entry.by === 'stop')
              )
            )
              yield {
                formatVersion: 1,
                id: eventId(`state/${entry.id}`),
                sessionId,
                at: next.since,
                since: next.since,
                type: 'session.state',
                state: next.state
              }
          } else if (entry.type === 'session.state') yield undefined
          state.record = next
          break
        }
        default:
          yield entry
      }
    }
  }
}

export const withSessionStates = (
  sessionId: string,
  entries: readonly SharedEntry[],
  observe?: (record: SessionState, entry: SharedEntry) => void
): SharedEntry[] =>
  [...createSessionStates(sessionId)(entries, observe)].filter(
    entry => entry !== undefined
  )

const initialApprovalOrder = () => ({
  open: new Map<string, string>(),
  sent: new Set<string>(),
  turn: undefined as string | undefined,
  pending: [] as readonly SharedEntry[]
})

const createApprovalOrder = (state = initialApprovalOrder()) => {
  const { open, sent } = state
  const pending: (SharedEntry | undefined)[] = []
  const closures = new Map<string, { index: number; entry: ApprovalResolved }>()
  let offset = 0
  const append = (entries: readonly SharedEntry[]) => {
    for (const entry of entries) {
      if (entry.type === 'approval.resolved')
        closures.set(entry.approvalId, { index: pending.length, entry })
      pending.push(entry)
    }
  }
  append(state.pending)

  const drain = function* (
    added: readonly SharedEntry[]
  ): Generator<SharedEntry | undefined> {
    append(added)
    // Lookahead is fixed for this page, including the part it just released.
    // A later page only looks at closures in the still-held part of the queue.
    const first = offset
    while (offset < pending.length) {
      const entry = pending[offset]!
      if (
        entry.type === 'turn.started' ||
        (entry.type === 'turn.completed' &&
          (entry.turnId === undefined ||
            state.turn === undefined ||
            entry.turnId === state.turn))
      ) {
        const closingTurn =
          entry.type === 'turn.started'
            ? state.turn
            : (entry.turnId ?? state.turn)
        const closing: ApprovalResolved[] = []
        for (const [id, owner] of open) {
          if (owner !== closingTurn) continue
          const closure = closures.get(id)
          if (closure === undefined || closure.index < first) return
          closing.push(closure.entry)
        }
        for (const closure of closing) {
          sent.add(closure.approvalId)
          open.delete(closure.approvalId)
          yield closure
        }
        state.turn = entry.type === 'turn.started' ? entry.turnId : undefined
      }
      pending[offset++] = undefined
      if (entry.type === 'approval.requested' && entry.turnId !== undefined)
        open.set(entry.approvalId, entry.turnId)
      if (entry.type === 'approval.resolved') {
        open.delete(entry.approvalId)
        if (sent.delete(entry.approvalId)) {
          yield undefined
          continue
        }
      }
      yield entry
    }
    pending.length = 0
    closures.clear()
    offset = 0
  }
  return {
    drain,
    pending: () => pending.slice(offset) as SharedEntry[],
    retained: () => [pending, closures],
    hasPending: () => offset < pending.length,
    hasPendingIssue: () =>
      pending.some(entry => entry?.type === 'raw' && entry.issue !== undefined)
  }
}

// Reuse the public state projection on the subset of entries that can
// affect it. Unrelated display and raw entries never enter this checkpoint.
export const initialHistoryState = (sessionId: string) => ({
  state: { record: initialSessionState(sessionId) },
  order: initialApprovalOrder(),
  since: undefined as number | undefined
})

export type HistoryState = ReturnType<typeof initialHistoryState>

export const affectsSessionState = (type: unknown): boolean =>
  type === 'session.state' ||
  type === 'turn.started' ||
  type === 'turn.completed' ||
  type === 'question' ||
  type === 'question.answered' ||
  type === 'approval.requested' ||
  type === 'approval.resolved'

export const advanceHistoryState = (
  head: HistoryState,
  sessionId: string,
  entries: readonly LogEntry[],
  observe?: (record: SessionState, entry: SharedEntry) => void
): void => {
  const relevant = entries.filter(
    (entry): entry is Extract<SharedEntry, LogEntry> =>
      (isEvent(entry) &&
        (affectsSessionState(entry.type) || entry.type === 'message.user')) ||
      (entry.type === 'raw' &&
        entry.issue !== undefined &&
        savedApprovalFact(entry.frame) !== undefined)
  )
  const order = createApprovalOrder(head.order)
  const states = createSessionStates(sessionId, head.state)
  for (const entry of states(order.drain(relevant), observe))
    if (entry?.type === 'session.state') head.since = entry.since
  head.order.pending = order.pending()
}

export type SharedProjectionCheckpoint = {
  projection: ReturnType<typeof createHistoryProjection>
  order: ReturnType<typeof initialApprovalOrder>
  state: { record: SessionState }
  quit: Map<string, number[]>
  usageProviders: Map<string, string>
}

// A bounded preflight for the optional reader cache. Charge even shared
// objects each time and reject deep values before recursing further.
export const fitsProjectionBytes = (
  value: unknown,
  budget: number
): boolean => {
  let remaining = budget
  const fits = (item: unknown, depth: number): boolean => {
    remaining -= 32
    if (typeof item === 'string') remaining -= item.length * 2
    if (remaining < 0 || depth === 40) return false
    if (item === null || typeof item !== 'object') return true
    if (ArrayBuffer.isView(item) || item instanceof ArrayBuffer) {
      remaining -= item.byteLength
    } else if (Array.isArray(item)) {
      if (item.length * 32 > remaining) return false
      for (const val of item) if (!fits(val, depth + 1)) return false
    } else if (item instanceof Map) {
      if (item.size * 64 > remaining) return false
      for (const [key, val] of item)
        if (!fits(key, depth + 1) || !fits(val, depth + 1)) return false
    } else if (item instanceof Set) {
      if (item.size * 32 > remaining) return false
      for (const val of item) if (!fits(val, depth + 1)) return false
    } else {
      for (const key in item) {
        if (!Object.hasOwn(item, key)) continue
        if (!fits(key, depth + 1) || !fits(Reflect.get(item, key), depth + 1))
          return false
      }
    }
    return remaining >= 0
  }
  return fits(value, 0)
}

export const nameUsage = (
  entry: Extract<SharedEntry, { type: 'usage' }>,
  provider: string,
  nameModel: (provider: string, model: string) => NamedModel
): typeof entry => ({
  ...entry,
  modelName: entry.model === null ? null : nameModel(provider, entry.model),
  ...(entry.byModel === undefined
    ? {}
    : {
        byModel: entry.byModel.map(share => ({
          ...share,
          name: nameModel(provider, share.model)
        }))
      })
})

export const createSharedProjection = (
  sessionId: string,
  nameModel?: (provider: string, model: string) => NamedModel,
  report?: (message: string, entryId: string) => void,
  seed?: SessionState,
  checkpoint?: SharedProjectionCheckpoint,
  takeCheckpoint = false
) => {
  const restored =
    checkpoint === undefined || takeCheckpoint
      ? checkpoint
      : structuredClone(checkpoint)
  const projection = restored?.projection ?? createHistoryProjection()
  const order = restored?.order ?? initialApprovalOrder()
  const orderApprovals = createApprovalOrder(order)
  const state = restored?.state ?? {
    record: seed ?? initialSessionState(sessionId)
  }
  const states = createSessionStates(sessionId, state)
  const quit = restored?.quit ?? new Map<string, number[]>()
  const usageProviders = restored?.usageProviders ?? new Map<string, string>()
  const iterate = function* (
    history: History,
    raw: boolean,
    observe?: (entries: readonly LogEntry[]) => void,
    observeUsage?: (id: string, provider: string) => void
  ): Generator<SharedEntry | undefined> {
    // `undefined` between rows shows nothing: a reader may pause there.
    const projected = yield* projectHistoryRows(
      sessionId,
      history,
      projection,
      report
    )
    observe?.(projected.entries)
    for (const row of history.entries) {
      if (row.type !== 'change') continue
      const { change } = row
      if (
        change === null ||
        typeof change !== 'object' ||
        Array.isArray(change)
      )
        continue
      const { kind, turnId } = change
      if (kind === 'quit-turn' && typeof turnId === 'string') {
        const markers = quit.get(turnId) ?? []
        markers.push(row.cursor.entry)
        quit.set(turnId, markers)
      }
    }
    const providers = new Map(
      history.entries.map(row => [row.cursor.entry, row.definition.providerId])
    )
    const rows = projected.entries
      .filter(
        entry =>
          isEvent(entry) ||
          (entry.type === 'raw' && (raw || entry.issue !== undefined))
      )
      .map(original => {
        const entry = original
        const location = projected.cursors.get(entry.id)
        const cursor = location?.entry ?? 0
        const order = location?.eventIndex ?? 0
        const provider = providers.get(cursor)
        if (entry.type === 'usage' && provider !== undefined)
          usageProviders.set(entry.id, provider)
        if (entry.type === 'turn.completed' && entry.turnId !== undefined) {
          const markers = quit.get(entry.turnId)
          if (markers?.[0] !== undefined && markers[0] < cursor) {
            markers.shift()
            if (entry.outcome === 'stopped' || entry.outcome === 'failed')
              return {
                entry: { ...entry, cutOffAt: entry.at } as SharedEntry,
                cursor,
                order
              }
          }
        }
        return { entry: entry as SharedEntry, cursor, order }
      })
    if (raw) {
      for (const row of history.entries) {
        if (row.type !== 'batch' || row.batch.raw.length === 0) continue
        if (history.entries.length > 1) yield undefined
        // The first display position at or after a frame is the first prefix
        // whose maximum reaches it. Prefixes also preserve out-of-order keys.
        const positions = new Map<
          string,
          ReturnType<typeof sourceKeyPosition>
        >()
        const positionOf = (key: string) => {
          if (!positions.has(key)) positions.set(key, sourceKeyPosition(key))
          return positions.get(key) ?? null
        }
        const atLeast = (
          a: NonNullable<ReturnType<typeof sourceKeyPosition>>,
          b: NonNullable<ReturnType<typeof sourceKeyPosition>>
        ) => a.seq > b.seq || (a.seq === b.seq && a.offset >= b.offset)
        let maximum: ReturnType<typeof sourceKeyPosition> = null
        const prefixes = row.batch.display.map(display => {
          const position = positionOf(display.key)
          if (
            position !== null &&
            (maximum === null || atLeast(position, maximum))
          )
            maximum = position
          return maximum
        })
        const slotRow = row.rawSlots
          ? { position: row.cursor.entry, epoch: history.epoch }
          : undefined
        for (const [offset, frame] of row.batch.raw.entries()) {
          // Built as the schema would build it, without parsing: the frame
          // was just read back from the store, and walking every frame
          // through the schema took a third of a whole read. The entry holds
          // the decoded row's frame itself, not a copy: every read decodes
          // its own rows, and nothing changes an entry or a row after it.
          const entry: Extract<LogEntry, { type: 'raw' }> = {
            formatVersion: 1,
            id: eventId(`${row.incarnation}/raw/${frame.key}`),
            sessionId,
            at: frame.at,
            type: 'raw',
            ...(frame.label === undefined ? {} : { label: frame.label }),
            frame: frame.frame
          }
          if (slotRow !== undefined)
            Object.assign(entry, {
              [rawSlot]: {
                row: slotRow,
                offset,
                incarnation: row.incarnation,
                bytes:
                  row.releaseBytes === undefined
                    ? Infinity
                    : row.releaseBytes.raw + row.releaseBytes.display
              }
            })
          const position = sourceKeyPosition(frame.key)
          let before = prefixes.length
          if (position !== null) {
            let low = 0
            let high = prefixes.length
            while (low < high) {
              const mid = (low + high) >>> 1
              const prefix = prefixes[mid]
              if (
                prefix !== null &&
                prefix !== undefined &&
                atLeast(prefix, position)
              )
                high = mid
              else low = mid + 1
            }
            before = low
          }
          rows.push({
            entry,
            cursor: row.cursor.entry,
            order:
              position === null || before === prefixes.length
                ? row.batch.display.length
                : before - 0.5
          })
        }
      }
    }
    const ordered = orderApprovals.drain(
      rows
        .sort((a, b) => a.cursor - b.cursor || a.order - b.order)
        .map(row => row.entry)
    )
    function* named() {
      for (const entry of ordered) {
        if (entry?.type !== 'usage') {
          yield entry
          continue
        }
        const provider = usageProviders.get(entry.id)
        usageProviders.delete(entry.id)
        if (provider !== undefined) observeUsage?.(entry.id, provider)
        yield provider === undefined || nameModel === undefined
          ? entry
          : nameUsage(entry, provider, nameModel)
      }
    }
    yield* states(named())
  }
  const project = (...args: Parameters<typeof iterate>): SharedEntry[] => {
    const entries: SharedEntry[] = []
    for (const entry of iterate(...args))
      if (entry !== undefined) entries.push(entry)
    return entries
  }
  return Object.assign(project, {
    iterate,
    sessionState: () => state.record,
    hasPending: orderApprovals.hasPending,
    hasPendingIssue: orderApprovals.hasPendingIssue,
    fitsRetainedBytes(extra: unknown, budget: number): boolean {
      return fitsProjectionBytes(
        [
          projection,
          order,
          state,
          quit,
          usageProviders,
          orderApprovals.retained(),
          extra
        ],
        budget
      )
    },
    checkpoint: (copy = true): SharedProjectionCheckpoint => {
      const snapshot = {
        projection,
        order: { ...order, pending: orderApprovals.pending() },
        state,
        quit,
        usageProviders
      }
      return copy ? structuredClone(snapshot) : snapshot
    },
    readerCheckpoint(
      anchor: SharedEntry
    ): SharedProjectionCheckpoint | undefined {
      if (orderApprovals.hasPending()) return undefined
      const snapshot = {
        projection,
        order: { ...order, pending: [] },
        state,
        quit,
        usageProviders
      }
      return fitsProjectionBytes([snapshot, anchor], 512 * 1024)
        ? structuredClone(snapshot)
        : undefined
    }
  })
}

export const sharedEntries = (
  sessionId: string,
  history: History,
  raw: boolean,
  nameModel?: (provider: string, model: string) => NamedModel,
  report?: (message: string, entryId: string) => void
): SharedEntry[] =>
  createSharedProjection(sessionId, nameModel, report)(history, raw)

export type Subscription = {
  readonly raw: boolean
  readonly push: (entries: readonly SharedEntry[]) => void
  readonly close: () => void
  readonly protocolError: () => void
  readonly drop?: (reason: SubscriberDrop['reason']) => void
  /** With `more`: the next entries of the replay, already after the anchor. */
  readonly appendInitial: (entries: readonly SharedEntry[]) => void
  /** With `more`: the replay is complete; live entries follow. */
  readonly finishInitial: () => void
  /**
   * With `more`: settles once the listener has taken most of the replay
   * handed over so far, or has taken nothing for a while, so a slow listener
   * paces the replay without ever holding it.
   */
  readonly caughtUp: () => Promise<void>
}

/** Replay entries a subscription may hold undelivered before the replay waits; fixed. */
const backlogEntries = 1_024
/** A second without the listener taking an entry ends that wait. */
const stalledMs = 1_000

export const subscribeEntries = ({
  raw,
  types,
  afterSequence,
  initial: source,
  after,
  listener,
  onDrop,
  onError,
  onIdle,
  remove,
  more = false
}: {
  raw: boolean
  /** Only these entry types are delivered, replay and live. */
  types?: readonly SharedEntry['type'][]
  afterSequence?: number
  initial: readonly SharedEntry[]
  after: string | null
  /** The replay arrives in parts through appendInitial, then finishInitial. */
  more?: boolean
  /** Calls `away` before waiting for whoever takes the entry. */
  listener: (
    entry: SharedEntry,
    away: ForegroundRead['away']
  ) => void | Promise<void>
  onDrop?: (drop: SubscriberDrop) => void
  onError?: (error: unknown) => void
  /** The live queue is empty and the replay is finished, so the watch is waiting. */
  onIdle?: () => void
  remove: () => void
}): Subscription => {
  let lastEventId = after
  let closed = false
  let draining = false
  const queue: SharedEntry[] = []
  let queueIndex = 0
  const anchor =
    after === null || more
      ? -1
      : source.findLastIndex(entry => entry.id === after)
  let initial = source.slice(anchor + 1)
  source = []
  let snapshotIndex = 0
  let opening = true
  let initialDone = !more
  /** Replay entries the listener has taken; compaction never lowers it. */
  let delivered = 0
  let stalledAt: number | undefined
  let seen = new Set(initial.map(entry => entry.id))
  const accept = (entry: SharedEntry): boolean =>
    (afterSequence === undefined ||
      entry.seq === undefined ||
      entry.seq > afterSequence) &&
    deliversEntry(entry, { raw, ...(types === undefined ? {} : { types }) })
  const close = (): void => {
    if (closed) return
    closed = true
    queue.length = 0
    queueIndex = 0
    initial = []
    remove()
  }
  const drop = (reason: SubscriberDrop['reason']): void => {
    close()
    try {
      onDrop?.({ reason, lastEventId })
    } catch (error) {
      try {
        onError?.(error)
      } catch {}
    }
  }
  const drain = async (): Promise<void> => {
    // A long replay or burst hands the event loop back between entries.
    const { slice, away } = foregroundRead()
    try {
      for (;;) {
        await slice()
        if (closed) return
        const snapshot = initial[snapshotIndex]
        if (snapshot !== undefined) {
          snapshotIndex += 1
          if (!accept(snapshot)) continue
          await listener(snapshot, away)
          delivered++
          lastEventId = snapshot.id
          // Release delivered replay entries while more keep arriving.
          if (snapshotIndex >= 1_024 && snapshotIndex * 2 >= initial.length) {
            initial.splice(0, snapshotIndex)
            snapshotIndex = 0
          }
          continue
        }
        if (!initialDone) return
        if (opening) {
          initial = []
          snapshotIndex = 0
          opening = false
          seen = new Set(queue.map(entry => entry.id))
        }
        const next = queue[queueIndex]
        if (next === undefined) {
          queue.length = 0
          queueIndex = 0
          onIdle?.()
          return
        }
        queueIndex++
        await listener(next, away)
        lastEventId = next.id
        seen.delete(next.id)
        // Release delivered entries even if new ones keep arriving. Compact
        // geometrically so a wide batch still takes linear work to drain.
        if (queueIndex >= 1_024 && queueIndex * 2 >= queue.length) {
          queue.splice(0, queueIndex)
          queueIndex = 0
        }
      }
    } catch (error) {
      if (!closed) {
        try {
          onError?.(error)
        } catch {}
        drop('listener-failed')
      }
    } finally {
      draining = false
    }
  }
  const push = (entries: readonly SharedEntry[]): void => {
    if (closed) return
    for (const entry of entries) {
      if (!accept(entry)) continue
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      queue.push(entry)
    }
    if (
      !draining &&
      (snapshotIndex < initial.length || queueIndex < queue.length)
    ) {
      draining = true
      void Promise.resolve().then(drain)
    }
  }
  const wake = (): void => {
    if (!draining && !closed) {
      draining = true
      void Promise.resolve().then(drain)
    }
  }
  const appendInitial = (entries: readonly SharedEntry[]): void => {
    if (closed || initialDone) return
    for (const entry of entries) {
      if (!accept(entry)) continue
      seen.add(entry.id)
      initial.push(entry)
    }
    wake()
  }
  const finishInitial = (): void => {
    initialDone = true
    wake()
  }
  const caughtUp = async (): Promise<void> => {
    // A listener found stalled stays so until it takes another entry: the
    // replay goes on without waiting again for every page.
    if (stalledAt !== undefined) {
      if (delivered === stalledAt) return
      stalledAt = undefined
    }
    // Measured in elapsed time, not in timer ticks: a 1 ms timer can take
    // many times that (about 15 ms on Windows).
    let progress = delivered
    let idleSince = performance.now()
    while (!closed && initial.length - snapshotIndex > backlogEntries) {
      await new Promise<void>(resolve => setTimeout(resolve, 1))
      if (delivered !== progress) {
        progress = delivered
        idleSince = performance.now()
      }
      if (performance.now() - idleSince >= stalledMs) {
        stalledAt = delivered
        return
      }
    }
  }
  if (after !== null && !more && anchor < 0) drop('protocol')
  else push([])
  return {
    raw,
    push,
    close,
    protocolError: () => drop('protocol'),
    drop,
    appendInitial,
    finishInitial,
    caughtUp
  }
}
