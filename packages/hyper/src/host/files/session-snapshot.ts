import { tryit } from 'radash'
import type { JsonValue, SessionId } from '../../events/values.js'
import type { DurableSessionStore, HistorySummary } from '../session-store.js'
import { timeStartup } from '../startup-phases.js'
import type { SessionFiles } from './session-files.js'

export type SavedSnapshotTiming = {
  openActive: number
  state: number
  snapshotState: number
  historySummary: number
  /** Includes summary and bindings reads made during the walk. */
  pastIncarnations: number
  pastStoresOpened: number
  savedBindings: number
  heldDeferred: number
  close: number
}

const pastSummary = (summary: HistorySummary) => ({
  start: summary.start,
  forkedFrom: summary.forkedFrom,
  since: summary.projection?.since
})

type Store = DurableSessionStore<JsonValue>
type Timed = <T>(phase: keyof SavedSnapshotTiming, read: () => T) => T

const readSnapshot = <Extra extends object>(
  files: SessionFiles,
  id: SessionId,
  pastMode: 'none' | 'full' | 'cached' | 'list',
  timing: SavedSnapshotTiming | undefined,
  extra: (
    store: Store,
    current: HistorySummary,
    promotion: ReturnType<Store['promotion']>,
    timed: Timed
  ) => Extra
) => {
  const timed = <T>(phase: keyof SavedSnapshotTiming, read: () => T): T => {
    if (timing === undefined) return read()
    const started = performance.now()
    try {
      return read()
    } finally {
      timing[phase] += performance.now() - started
    }
  }
  const { index, store, promotion, close } = timed('openActive', () =>
    files.openActive(id)
  )
  try {
    const state = timed('snapshotState', () =>
      timeStartup('index-metadata', id, () => store.snapshotState())
    )
    const current = timed('historySummary', () =>
      timeStartup('index-metadata', id, () => store.historySummary())
    )
    const currentVendorId = state.resume?.vendorSessionId
    let start = current.start
    let forkedFrom = current.forkedFrom
    let since = current.projection?.since
    let pastVendorSessionIds: string[]
    const bindingMode =
      pastMode === 'cached' || pastMode === 'list' ? 'narrow' : 'full'
    let listBase:
      | {
          directory: string
          retired: ReadonlySet<string>
          vendorIds: readonly string[]
          rootStart?: HistorySummary['start']
          start?: HistorySummary['start']
          rootForkedFrom?: HistorySummary['forkedFrom']
          forkedFrom?: HistorySummary['forkedFrom']
          since?: number | undefined
        }
      | undefined
    const bindings = (
      from: Store,
      resume?: Parameters<Store['savedBindings']>[0]
    ) =>
      timed('savedBindings', () =>
        timeStartup('index-metadata', id, () =>
          bindingMode === 'narrow'
            ? from.savedViewBindings(resume)
            : from.savedBindings(resume)
        )
      )
    const bindingIds = (
      bindings: ReturnType<Store['savedViewBindings']> | undefined
    ) =>
      (bindings ?? []).flatMap(({ resume }) =>
        resume === undefined ? [] : [resume.vendorSessionId]
      )
    const seed = current.seedVendorIds ?? []
    if (pastMode !== 'none' && store !== index) {
      const walkStarted = timing === undefined ? 0 : performance.now()
      const readPast = () => {
        const root = files.readPastView(
          id,
          undefined,
          () => ({
            bindings: bindings(index),
            summary: pastSummary(
              timed('historySummary', () =>
                timeStartup('index-metadata', id, () => index.historySummary())
              )
            )
          }),
          { mode: bindingMode, historyVersion: () => index.historyVersion() }
        )
        const directories = new Set([index.directory])
        const vendorIds = new Set([...seed, ...bindingIds(root?.bindings)])
        let cacheable = root?.cacheable === true
        let previousStart: HistorySummary['start']
        let previousForkedFrom: HistorySummary['forkedFrom']
        let previousSince = root?.summary?.since
        for (const plan of index.replacements()) {
          if (plan.step !== 'committed') continue
          if (plan.result.to === promotion?.incarnation) {
            for (const id of bindingIds(bindings(store, { resume: undefined })))
              vendorIds.add(id)
            break
          }
          const to = plan.result.to
          directories.add(files.incarnation(id, to))
          const previousView = files.readPastView(
            id,
            to,
            () => {
              const [openError, previous] = tryit(() => files.open(id, to))()
              if (openError !== undefined || previous === undefined) {
                files.reportPreviousError(id, to, openError)
                return undefined
              }
              if (timing !== undefined) timing.pastStoresOpened++
              try {
                // Each read on its own: one failing never drops the other's result.
                const [bindingsError, saved] = tryit(() => bindings(previous))()
                if (bindingsError !== undefined)
                  files.reportPreviousError(id, to, bindingsError)
                const [summaryError, summary] = tryit(() =>
                  timed('historySummary', () =>
                    timeStartup('index-metadata', id, () =>
                      previous.historySummary()
                    )
                  )
                )()
                if (summaryError !== undefined)
                  files.reportPreviousError(id, to, summaryError)
                return {
                  bindings: saved,
                  summary:
                    summary === undefined ? undefined : pastSummary(summary)
                }
              } finally {
                previous.close()
              }
            },
            { mode: bindingMode }
          )
          for (const id of bindingIds(previousView?.bindings)) vendorIds.add(id)
          cacheable &&= previousView?.cacheable === true
          previousStart ??= previousView?.summary?.start
          previousForkedFrom =
            previousView?.summary?.forkedFrom ?? previousForkedFrom
          previousSince = previousView?.summary?.since ?? previousSince
        }
        return {
          rootStart: root?.summary?.start,
          rootForkedFrom: root?.summary?.forkedFrom,
          start: previousStart,
          forkedFrom: previousForkedFrom,
          since: previousSince,
          vendorIds: [...vendorIds],
          cacheable,
          directories
        }
      }
      const { value, vendorIds } = files.readPastSession(
        id,
        index,
        store.definition.incarnation,
        currentVendorId,
        pastMode === 'cached' || pastMode === 'list',
        readPast
      )
      start = value.rootStart ?? start ?? value.start
      forkedFrom = value.forkedFrom ?? forkedFrom ?? value.rootForkedFrom
      since ??= value.since
      pastVendorSessionIds = vendorIds
      if (pastMode === 'list')
        listBase = {
          directory: store.directory,
          vendorIds: value.vendorIds,
          retired: value.directories,
          rootStart: value.rootStart,
          start: value.start,
          forkedFrom: value.forkedFrom,
          rootForkedFrom: value.rootForkedFrom,
          since: value.since
        }
      if (timing !== undefined)
        timing.pastIncarnations += performance.now() - walkStarted
    } else {
      const ids =
        pastMode === 'none'
          ? seed
          : [...seed, ...bindingIds(bindings(store, state))]
      if (pastMode === 'list')
        listBase = {
          directory: store.directory,
          retired: new Set<string>(),
          vendorIds: [
            ...new Set([
              ...seed,
              ...bindingIds(bindings(store, { resume: undefined }))
            ])
          ]
        }
      pastVendorSessionIds = [...new Set(ids)].filter(
        id => id !== currentVendorId
      )
    }
    return {
      definition: {
        ...store.definition,
        settings: current.settings ?? store.definition.settings
      },
      start,
      summary: current,
      forkedFrom,
      since,
      pastVendorSessionIds,
      listBase,
      ...state,
      ...extra(store, current, promotion, timed)
    }
  } finally {
    timed('close', close)
  }
}

export const savedSnapshot = (
  files: SessionFiles,
  id: SessionId,
  view?: boolean,
  timing?: SavedSnapshotTiming
) => {
  const { listBase: _listBase, ...saved } = readSnapshot(
    files,
    id,
    view === true ? 'full' : 'none',
    timing,
    (store, current, promotion, timed) => {
      const state = timed('state', () =>
        timeStartup('index-metadata', id, () => store.state())
      )
      const position = store.historyRevision()
      const historyRevision = (promotion?.historyBase ?? 0) + position
      const incarnation = store.definition.incarnation
      return {
        ...(view === true ? { pendingHandoff: state.pendingHandoff } : {}),
        hasUserMessages:
          current.hasUserMessages === true ||
          promotion?.hasUserMessages === true,
        expected: { incarnation, historyRevision },
        historyTail: { incarnation, position, entry: historyRevision },
        ...(state.savedSeq == null ? {} : { savedSeq: state.savedSeq })
      }
    }
  )
  return saved
}

export const savedViewSnapshot = (
  files: SessionFiles,
  id: SessionId,
  held: boolean,
  requests: Parameters<Store['hasHeldDeferredCommands']>[0],
  timing?: SavedSnapshotTiming
) =>
  readSnapshot(
    files,
    id,
    'cached',
    timing,
    (store, current, _promotion, timed) => {
      const queue = current.observedQueue?.queue
      const stopped = queue?.stopped === true
      const parked = queue?.parked === true || held
      const hasQueuedWork =
        (stopped || parked) &&
        ((queue?.queued.length ?? 0) > 0 ||
          timed('heldDeferred', () => store.hasHeldDeferredCommands(requests)))
      return {
        savedQuestionId: current.projection?.state.record.pendingQuestionId,
        queueHold: hasQueuedWork
          ? stopped
            ? ('stopped' as const)
            : ('opened' as const)
          : null
      }
    }
  )

/** The saved portion of the list view. Refresh only at attach or changes to
 * the active binding, not when the active store commits ordinary history. */
export const savedListSnapshot = (files: SessionFiles, id: SessionId) => {
  const { listBase, ...saved } = readSnapshot(
    files,
    id,
    'list',
    undefined,
    store =>
      timeStartup('index-metadata', id, () => ({
        definition: store.definition,
        deferred: store.deferredViewFacts(),
        scratch: store.scratchOwnership() !== undefined
      }))
  )
  if (listBase === undefined) throw new Error('Missing list snapshot metadata.')
  return { ...saved, base: listBase }
}
