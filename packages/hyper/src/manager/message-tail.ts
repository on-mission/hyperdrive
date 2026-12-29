import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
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
import { deliversEntry } from '../events/typed-read.js'
import type { SessionId } from '../events/values.js'
import { HyperFailure } from '../failure.js'
import {
  type HistorySnapshot,
  pageRows
} from '../host/files/session-history.js'
import type { createKeeperHost } from '../host/host.js'
import {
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
import { UnreadableMessageTail } from '../host/message-tail-store.js'
import { encodeSavedValue } from '../host/saved-value.js'
import type { StoreWork } from '../host/store-work.js'

type Host = Pick<
  ReturnType<typeof createKeeperHost>,
  | 'historySnapshot'
  | 'extendHistorySnapshot'
  | 'guardHistoryEpoch'
  | 'messageTailPages'
  | 'messageTailSourcePath'
  | 'readHistory'
  | 'withRecent'
  | 'withRecentReader'
>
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
const idlePublishMs = 250
const retryStartMs = 50
const retryMaxMs = 2000
export const maxEntrySeekRows = 2 * checkpointRows + pageRows
const entryChunk = 128
const inlineReleaseBytes = 4 * 1024
const releaseWriteBytes = 128 * 1024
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
  readCheckpointBefore: (number, check) =>
    store.readCheckpointBefore(number, check)
})

const locate = async (
  store: MessagePositions,
  headMessages: number,
  tail: MessageTailPositions,
  count: number,
  input: Direction,
  assertOpen: () => void,
  loadHead: () => Promise<MessageTailHead>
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
        : await store.readCheckpointBefore(first.number, assertOpen)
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
  ) => StoreWork
) => {
  let closed = false
  let activeSaver: ReturnType<typeof createMessageTailSaver> | undefined
  const assertOpen = () => {
    if (closed) throw new Error('The message tail is closed.')
    assertReadable()
  }
  const pending = new Map<SessionId, Promise<void>>()
  const busy = new Map<string, number>()
  const idle = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  const priority = new Set<SessionId>()
  const seen = new Set<SessionId>()
  const releaseRequests = new Set<SessionId>()
  let scheduled = false
  let running = false
  const stale = Symbol('stale message tail')
  const parked = Symbol('foreground history work')
  const quietAt = new Map<SessionId, number>()
  const quietTimers = new Map<SessionId, ReturnType<typeof setTimeout>>()
  const retryTimers = new Map<SessionId, ReturnType<typeof setTimeout>>()
  const retryDelay = new Map<SessionId, number>()

  const foreground = (id: string) => {
    busy.set(id, (busy.get(id) ?? 0) + 1)
    return () => {
      const remaining = (busy.get(id) ?? 1) - 1
      if (remaining > 0) busy.set(id, remaining)
      else {
        busy.delete(id)
        idle.get(id)?.resolve()
        idle.delete(id)
        schedule()
      }
    }
  }

  const waitUntilIdle = async (id: string) => {
    while (busy.has(id)) {
      assertOpen()
      const signal = idle.get(id) ?? Promise.withResolvers<void>()
      idle.set(id, signal)
      await signal.promise
    }
    assertOpen()
  }
  const views = new Map<SessionId, HistorySnapshot>()
  const dirty = new Set<SessionId>()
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
    raw: boolean | 'slots' | 'prepare-slots' = false
  ) => host.messageTailPages(view, from, through, raw)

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
      return await store.readHead(assertOpen, beforeChunk)
    } catch (error) {
      if (!(error instanceof UnreadableMessageTail)) throw error
      return undefined
    }
  }

  const clearRows = async (
    id: SessionId,
    slot: MessageTailSlot,
    pause = () => waitUntilIdle(id)
  ) => {
    await pause()
    while (index(id, store => store.at(slot).clearRows())) {
      await setImmediate()
      await pause()
    }
  }

  const cleanRetired = async (
    id: SessionId,
    pause = () => waitUntilIdle(id)
  ) => {
    await pause()
    const retired = index(id, store => store.retired())
    if (retired === undefined) return
    await clearRows(id, retired, pause)
    await pause()
    index(id, store => store.at(retired).finishRetirement())
  }

  const jobPause = (id: SessionId) => async () => {
    assertOpen()
    if (busy.has(id)) throw parked
  }

  const build = async (
    view: HistorySnapshot,
    background = false,
    onIdle = true
  ): Promise<boolean> => {
    const id = view.sessionId
    const timing = timedStoreWork?.('message-tail', id, view.tail.incarnation)
    const publishOpen = () =>
      onIdle && (!background || Date.now() >= (quietAt.get(id) ?? 0))
    const wait = background ? jobPause(id) : () => waitUntilIdle(id)
    await wait()
    const epoch = host.guardHistoryEpoch(id, view.epoch)
    const check = () => {
      assertOpen()
      if (!epoch.check()) throw stale
    }
    const pause = async () => {
      await wait()
      check()
    }
    const yieldPage = async () => {
      await setImmediate()
      await pause()
    }
    let slice: ReturnType<NonNullable<typeof timing>['start']> | undefined
    let saver: ReturnType<typeof createMessageTailSaver> | undefined
    const through = stableThrough(view)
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
      index(id, store => {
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
      const selection = await host.withRecentReader(id, async store => {
        const indexReleases =
          releaseRequests.has(id) ||
          store.releases().through(view.epoch) !== undefined
        const compatible = (
          slot: MessageTailStore,
          point: MessageTailHead | undefined
        ) =>
          validHead(view, point) &&
          (!indexReleases ||
            (slot.releases().through(view.epoch) ?? -1) >=
              (rowEndSequence(point.cursor) ?? Infinity))
        const active = await readableHead(store, pause)
        if (compatible(store, active))
          return { slot: store.slot, saved: active, indexReleases }
        if (!store.hasHead())
          return { slot: store.slot, saved: undefined, indexReleases }
        const staged = store.other()
        const saved = await readableHead(staged, pause)
        return {
          slot: staged.slot,
          retire: store.slot,
          saved: compatible(staged, saved) ? saved : undefined,
          indexReleases
        }
      })
      await pause()
      slice = timing?.start()
      const { slot, retire, indexReleases } = selection
      const write = <T>(use: (store: MessageTailStore) => T) => {
        check()
        if (background && busy.has(id)) throw parked
        return index(id, store => use(store.at(slot)))
      }
      if (indexReleases) write(store => store.releases().ensure())
      const covered =
        indexReleases && selection.saved !== undefined
          ? (write(store => store.releases().through(view.epoch)) ?? 0)
          : 0
      const releases: TailRelease[] = []
      let releaseBytes = 0
      const publication = (cursor: number): ReleasePublication | undefined => {
        if (!indexReleases) return undefined
        const through = rowEndSequence(cursor)
        if (through === undefined) return undefined
        return {
          epoch: view.epoch,
          through: Math.max(covered, through),
          entries: releases
        }
      }
      slice?.phase('loadHead')
      const observed = observedSlots.get(id)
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
        if (tail !== undefined && retire === undefined) {
          if (heldLayouts.length === 0) return false
          if (!publishOpen()) return true
          write(store =>
            store.saveOpen(view.version, tail, [], undefined, heldLayouts)
          )
          finishLayouts()
          return false
        }
        const previous = views.get(id)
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
        write(store => store.invalidate())
        slice?.end('resetIndex')
        slice = undefined
        await clearRows(id, slot, pause)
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
        if (staged.length > 0 || releases.length > 0)
          write(store => store.stage(staged, releases))
        releases.length = 0
        releaseBytes = 0
      }
      slice?.phase('restoreProjection')
      for (const page of pages(
        view,
        head.cursor,
        foldThrough,
        'prepare-slots'
      )) {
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
          const message = addEntry(tail, entry)
          if (message !== undefined) messages.push(message)
          if (indexReleases && entry.seq !== undefined && entry.seq > covered) {
            const release: TailRelease = {
              seq: entry.seq,
              type: entry.type,
              visible: deliversEntry(entry, {}),
              mode: 'replay',
              value: null,
              provider: providers?.get(entry.id) ?? null
            }
            if (isRawSlot(entry)) {
              const {
                [rawSlot]: { row, offset },
                ...frame
              } = entry
              release.mode = 'raw'
              release.value = serialize({
                frame,
                position: row.position,
                offset
              })
            } else if (fitsProjectionBytes(entry, inlineReleaseBytes)) {
              const value = serialize(entry)
              if (value.byteLength <= inlineReleaseBytes) {
                release.mode = 'inline'
                release.value = value
              }
            }
            if (
              release.mode === 'replay' &&
              Math.floor(entry.seq / sequenceStride) - head.savedCheckpoint >
                releaseReplayRows
            ) {
              slice?.end('spillRelease')
              slice = undefined
              saver ??= createMessageTailSaver()
              activeSaver = saver
              const bytes = await saver.encode(entry, pause)
              await pause()
              for (
                let offset = 0;
                offset < bytes.byteLength;
                offset += releasePayloadChunk
              ) {
                const stage = timing?.start()
                write(store =>
                  store
                    .releases()
                    .stagePayload(
                      release.seq,
                      offset,
                      bytes.subarray(offset, offset + releasePayloadChunk)
                    )
                )
                stage?.end('stageRelease')
                await yieldPage()
              }
              release.mode = 'payload'
              release.value = serialize(bytes.byteLength)
              slice = timing?.start()
            }
            releases.push(release)
            releaseBytes += 64 + (release.value?.byteLength ?? 0)
          }
          providers?.delete(entry.id)
          if (++work === entryChunk || releaseBytes >= releaseWriteBytes) {
            slice?.phase('fold')
            if (
              messages.length >= stageLimit ||
              releases.length >= stageLimit ||
              releaseBytes >= releaseWriteBytes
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
          saver ??= createMessageTailSaver()
          activeSaver = saver
          const bytes = await saver.encode(saved, pause)
          await pause()
          const chunk = 128 * 1024
          let value: Uint8Array | { messageTailPayload: string } = bytes
          if (bytes.byteLength > chunk) {
            const payload = randomUUID()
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
          slice?.end('publishCheckpoint')
          slice = undefined
          if (retired !== undefined) {
            for (;;) {
              assertOpen()
              const cleanup = timing?.start()
              const more = write(store => store.discardPayload(retired))
              cleanup?.end('retireCheckpoint')
              if (!more) break
              await yieldPage()
            }
          }
          slice = timing?.start()
          head = saved
          messages.length = 0
          releases.length = 0
          releaseBytes = 0
        } else if (
          messages.length >= stageLimit ||
          releases.length >= stageLimit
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
      while (write(store => store.trimMessages(tail.messages))) {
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
      finishLayouts()
      slice?.phase('saveTail')
      return false
    } finally {
      slice?.end('tailBookkeeping')
      timing?.finish()
      epoch.close()
      await saver?.close()
      if (activeSaver === saver) activeSaver = undefined
    }
  }

  // At most one rebuild is encoding a checkpoint in this manager.
  let building: Promise<unknown> = Promise.resolve()
  const prepare = (
    view: HistorySnapshot,
    background = false,
    onIdle = true
  ) => {
    const run = building.then(() => build(view, background, onIdle))
    building = run.catch(() => {})
    return run
  }

  const serial = <T>(id: SessionId, work: () => Promise<T>): Promise<T> => {
    const previous = pending.get(id)
    const result = previous === undefined ? work() : previous.then(work)
    const done = result.then(
      () => {},
      () => {}
    )
    pending.set(id, done)
    void done.then(() => {
      if (pending.get(id) !== done) return
      pending.delete(id)
      schedule()
    })
    return result
  }

  function schedule(): void {
    if (closed || scheduled || running || dirty.size === 0) return
    scheduled = true
    void setImmediate().then(() => {
      scheduled = false
      if (closed) return
      const available = (id: SessionId) =>
        !busy.has(id) && !pending.has(id) && !retryTimers.has(id)
      const id = [...priority, ...dirty].find(available)
      if (id === undefined) return
      running = true
      dirty.delete(id)
      const cold = priority.delete(id)
      void serial(id, async () => {
        assertOpen()
        const previous = views.get(id)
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
              : host.extendHistorySnapshot(previous)) ??
            host.historySnapshot(id)
        } finally {
          slice?.end('snapshot')
          timing?.finish()
        }
        if (
          (view.version === previous?.version &&
            !observedSlots.has(id) &&
            !releaseRequests.has(id)) ||
          view.historyRevision === 0
        )
          return
        const pause = jobPause(id)
        const deadline = quietAt.get(id) ?? 0
        await cleanRetired(id, pause)
        const needsIdle = await prepare(
          view,
          true,
          cold || Date.now() >= deadline
        )
        retryDelay.delete(id)
        if (needsIdle) {
          if (!quietTimers.has(id)) {
            const timer = setTimeout(
              () => {
                quietTimers.delete(id)
                dirty.add(id)
                schedule()
              },
              Math.max(0, (quietAt.get(id) ?? 0) - Date.now())
            )
            quietTimers.set(id, timer)
          }
          return
        }
        views.set(id, view)
        await cleanRetired(id, pause)
      })
        .catch(error => {
          if (closed) return
          if (error === parked) dirty.add(id)
          else if (error === stale) {
            const delay = retryDelay.get(id) ?? retryStartMs
            retryDelay.set(id, Math.min(delay * 2, retryMaxMs))
            const timer = setTimeout(() => {
              retryTimers.delete(id)
              dirty.add(id)
              schedule()
            }, delay)
            retryTimers.set(id, timer)
          } else report(`Could not update message tail: ${String(error)}`, id)
        })
        .finally(() => {
          running = false
          schedule()
        })
    })
  }

  const request = (id: SessionId): void => {
    if (closed) return
    dirty.add(id)
    schedule()
  }

  const committed = (id: SessionId): void => {
    if (closed) return
    quietAt.set(id, Date.now() + idlePublishMs)
    request(id)
  }

  const firstUse = (id: SessionId): void => {
    if (closed || seen.has(id)) return
    seen.add(id)
    priority.add(id)
    request(id)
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
      legacyWindow: for (const page of pages(view, start, last.page, raw)) {
        if (raw !== true) rememberRawSlots(view, page)
        for (const entry of project.iterate({ ...view, entries: page }, true)) {
          if (number === last.entry) break legacyWindow
          if (
            entry !== undefined &&
            ++number > from &&
            deliversEntry(entry, direction)
          )
            entries.push(entry)
          if (++work === entryChunk) {
            work = 0
            await setImmediate()
          }
        }
        await setImmediate()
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
      window: for (const page of pages(
        view,
        point?.cursor ?? 0,
        last.page,
        raw
      )) {
        if (raw !== true) rememberRawSlots(view, page)
        for (const entry of projectPage(project, view, page)) {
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
          if (++work === entryChunk) {
            work = 0
            await setImmediate()
          }
        }
        if (number < last.entry) await setImmediate()
      }
      if (covered === 0)
        throw new UnreadableMessageTail(
          'The message boundary is missing from the sequence index.'
        )
      covered = Math.max(covered, Math.min(rowEnd, project.position().through))
    }
    return { entries, older: from > 0, newer, through: covered }
  }

  const requestReleases = (id: SessionId): void => {
    // An index poll is demand, not a commit. It must not extend the quiet
    // deadline or a consumer polling for readiness can prevent publication.
    const alreadyRequested = releaseRequests.has(id)
    releaseRequests.add(id)
    priority.add(id)
    if (!alreadyRequested || !pending.has(id)) request(id)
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

  const readEntries = (
    view: HistorySnapshot,
    count: number,
    types: readonly SharedEntry['type'][],
    before: number | undefined,
    raw: boolean
  ) => {
    const through = rowEndSequence(view.historyRevision)
    if (through === undefined) throw sequenceCapacity(view.sessionId)
    let slot: MessageTailSlot | undefined
    const reading = host.withRecentReader(view.sessionId, async store => {
      slot = store.slot
      const index = store.releases()
      if ((index.through(view.epoch) ?? -1) < through) return undefined

      const bound = before ?? through + 1
      const batch = 64
      const streams = [...new Set(types)].map(type => ({
        type,
        bound,
        entries: [] as TailRelease[],
        more: true
      }))
      const selected: TailRelease[] = []
      for (;;) {
        for (const source of streams) {
          if (source.more && source.entries.length === 0) {
            source.entries = index.before(source.type, raw, source.bound, batch)
            source.more = source.entries.length === batch
            source.bound = source.entries.at(-1)?.seq ?? source.bound
            await setImmediate()
            assertOpen()
          }
        }
        let latest: (typeof streams)[number] | undefined
        for (const stream of streams)
          if ((stream.entries[0]?.seq ?? -1) > (latest?.entries[0]?.seq ?? -1))
            latest = stream
        if (latest === undefined) break
        selected.push(latest.entries.shift()!)
        if (selected.length > count) break
      }
      const older = selected.length > count
      if (older) selected.pop()
      const newer =
        before !== undefined &&
        streams.some(source =>
          index.hasNewer(source.type, raw, before, through)
        )

      const entries: SharedEntry[] = []
      const replayed = new Map<number, SharedEntry>()
      const needed = new Set(
        selected.filter(item => item.mode === 'replay').map(item => item.seq)
      )
      const restoreReplay = async (seq: number) => {
        const row = Math.floor(seq / sequenceStride)
        const point = await store.checkpointAtOrBefore(
          row - 1,
          view.epoch,
          Math.max(0, row - releaseReplayRows - 1),
          assertOpen
        )
        if (point === undefined && row > releaseReplayRows)
          throw new UnreadableMessageTail(
            'A typed entry has no compatible replay checkpoint.'
          )
        const project = projection(view.sessionId, point)
        let work = 0
        for (const page of pages(
          view,
          point?.cursor ?? 0,
          row,
          raw ? true : 'slots'
        )) {
          for (const entry of projectPage(project, view, page)) {
            if (entry.seq !== undefined && needed.has(entry.seq))
              replayed.set(entry.seq, entry)
            if (++work === entryChunk) {
              work = 0
              await setImmediate()
              assertOpen()
            }
          }
          await setImmediate()
          assertOpen()
        }
      }
      const rawByRow = new Map<
        number,
        { frame: Extract<SharedEntry, { type: 'raw' }>; offset: number }[]
      >()
      for (const release of selected) {
        if (release.mode !== 'raw' || release.value === null) continue
        const { frame, position, offset } = decodeRelease<{
          frame: Extract<SharedEntry, { type: 'raw' }>
          position: number
          offset: number
        }>(release.value)
        const group = rawByRow.get(position)
        if (group === undefined) rawByRow.set(position, [{ frame, offset }])
        else group.push({ frame, offset })
      }
      const rawEntries = new Map<number, SharedEntry>()
      for (const [position, references] of rawByRow) {
        await setImmediate()
        assertOpen()
        // Keep just the selected frames. Each source row can be large, and
        // its frames may be interleaved with releases from other rows.
        const source = [...pages(view, position - 1, position, true)]
          .flat()
          .find(row => row.cursor.entry === position && row.type === 'batch')
        for (const { frame, offset } of references) {
          const saved =
            source?.type === 'batch' ? source.batch.raw[offset] : undefined
          if (
            source === undefined ||
            saved === undefined ||
            frame.seq === undefined ||
            eventId(`${source.incarnation}/raw/${saved.key}`) !== frame.id
          )
            throw new HyperFailure(
              'other',
              'An indexed raw entry could not be read.',
              { sessionId: view.sessionId }
            )
          rawEntries.set(frame.seq, {
            ...frame,
            at: saved.at,
            ...(saved.label === undefined ? {} : { label: saved.label }),
            frame: saved.frame
          })
        }
      }
      for (const release of selected.reverse()) {
        let entry: SharedEntry | undefined
        if (release.mode === 'replay') {
          if (!replayed.has(release.seq)) await restoreReplay(release.seq)
          entry = replayed.get(release.seq)
        } else if (release.value !== null) {
          switch (release.mode) {
            case 'inline':
              entry = decodeRelease<SharedEntry>(release.value)
              break
            case 'raw':
              entry = rawEntries.get(release.seq)
              break
            case 'payload': {
              const size = decodeRelease<number>(release.value)
              const bytes = await index.payload(release.seq, size, assertOpen)
              if (bytes !== undefined) entry = decodeRelease<SharedEntry>(bytes)
              break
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
      }
      return { entries, older, newer }
    })
    return reading.catch(error => {
      if (!(error instanceof UnreadableMessageTail) || slot === undefined)
        throw error
      invalid.set(view.sessionId, { slot, version: view.version })
      views.delete(view.sessionId)
      requestReleases(view.sessionId)
      committed(view.sessionId)
      return undefined
    })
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
    for (const page of pages(view, head.cursor, through, raw)) {
      assertOpen()
      if (raw !== true) rememberRawSlots(view, page)
      tail.cursor = page.at(-1)?.cursor.entry ?? tail.cursor
      let work = 0
      for (const entry of projectPage(project, view, page)) {
        if (entry.seq === undefined) throw sequenceCapacity(view.sessionId)
        const message = addEntry(tail, entry)
        if (message !== undefined) messages.push(message)
        if (++work === entryChunk) {
          work = 0
          await setImmediate()
          assertOpen()
        }
      }
      if (tail.cursor < through) await setImmediate()
    }
    return { tail, messages }
  }

  const readWindow = async (
    view: HistorySnapshot,
    count: number,
    direction: Direction
  ) => {
    assertOpen()
    const id = view.sessionId
    let slot: MessageTailSlot | undefined
    async function capture(store: MessageTailStore) {
      slot = store.slot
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
      let captured: MessageTailHead | undefined
      const loadHead = async (): Promise<MessageTailHead> => {
        if (captured !== undefined) return captured
        const head = await store.readHead(assertOpen)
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
          : loadHead
      )
      if (store.open(view.version) === undefined) return null
      return { legacy, range }
    }
    try {
      const prepared = await host.withRecentReader(id, capture)
      if (prepared === null) return null
      const { legacy } = prepared
      let { range } = prepared
      if ('head' in prepared && prepared.head !== undefined) {
        const { head, generation } = prepared
        const { tail, messages } = await extendForRead(view, head, direction)
        assertOpen()
        range = await host.withRecentReader(id, async store => {
          const stillPublished = () =>
            store.isActive() &&
            store.hasHead() &&
            store.generation() === generation
          if (store.slot !== slot || !stillPublished()) return null
          const located = await locate(
            withSuffix(store, head, messages),
            head.messages,
            tail,
            count,
            direction,
            assertOpen,
            async () => head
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
      return await replayWindow(view, direction, legacy, range)
    } catch (error) {
      if (error instanceof UnreadableMessageTail && slot !== undefined)
        invalid.set(id, { slot, version: view.version })
      throw error
    }
  }

  const read = (view: HistorySnapshot, count: number, direction: Direction) =>
    serial(view.sessionId, async () => {
      await cleanRetired(view.sessionId)
      await prepare(view)
      const part = await readWindow(view, count, direction)
      views.set(view.sessionId, view)
      await cleanRetired(view.sessionId)
      return part
    })

  const seekCheckpoint = (
    view: HistorySnapshot,
    after: string,
    newerThan?: number
  ) =>
    host.withRecentReader(view.sessionId, async store => {
      if (!store.hasHead()) return undefined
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
        ? await store.readHead(assertOpen)
        : await store.readSeekCheckpoint(cursor, assertOpen)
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

  return {
    read,
    readEntries,
    requestReleases,
    seekCheckpoint,
    async close() {
      closed = true
      dirty.clear()
      priority.clear()
      observedSlots.clear()
      releaseRequests.clear()
      for (const timers of [quietTimers, retryTimers]) {
        for (const timer of timers.values()) clearTimeout(timer)
        timers.clear()
      }
      for (const signal of idle.values()) signal.resolve()
      idle.clear()
      await activeSaver?.close()
      await Promise.all(pending.values())
    },
    async readPrepared(
      view: HistorySnapshot,
      count: number,
      direction: Direction
    ) {
      const id = view.sessionId
      try {
        return await readWindow(view, count, direction)
      } catch (error) {
        if (error instanceof UnreadableMessageTail) {
          views.delete(id)
          request(id)
        }
        throw error
      }
    },
    committed,
    foreground,
    firstUse,
    forget(id: SessionId) {
      seen.delete(id)
      observedSlots.delete(id)
      quietAt.delete(id)
      retryDelay.delete(id)
      for (const timers of [quietTimers, retryTimers]) {
        clearTimeout(timers.get(id))
        timers.delete(id)
      }
      releaseRequests.delete(id)
      priority.delete(id)
      views.delete(id)
      dirty.delete(id)
      invalid.delete(id)
    }
  }
}
