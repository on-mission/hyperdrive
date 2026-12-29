import { statSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import type { JsonValue, SessionId } from '../../events/values.js'
import { HyperFailure } from '../../failure.js'
import type { Incarnation } from '../../keeper/record.js'
import {
  DurableSessionStore,
  HistoryDecodeError,
  type HistorySummary,
  type ReplacementPlan
} from '../session-store.js'
import type { HistoryRepair } from '../store-migrations/deferred-repair.js'
import {
  migrateStoreFile,
  type StoreMigrationProgress,
  storeOpenFailure
} from '../store-migrations/stores.js'

type Store = DurableSessionStore<JsonValue>
type HistoryReaderStop = 'deleted' | 'released'
type PastView = {
  bindings: ReturnType<Store['savedViewBindings']> | undefined
  summary:
    | {
        start: HistorySummary['start']
        forkedFrom: HistorySummary['forkedFrom']
        since: number | undefined
      }
    | undefined
}
type PastSessionView = {
  rootStart: HistorySummary['start']
  rootForkedFrom: HistorySummary['forkedFrom']
  start: HistorySummary['start']
  forkedFrom: HistorySummary['forkedFrom']
  since: number | undefined
  vendorIds: string[]
  cacheable: boolean
  directories: ReadonlySet<string>
}
type CachedPastSessionView = {
  version: string
  incarnation: Incarnation
  value: PastSessionView
  currentVendorId: string | undefined
  vendorIds: string[]
}
type PastViewKey = {
  dev: number
  ino: number
  version: string | undefined
}
type BindingMode = 'full' | 'narrow'
type CachedPastView = PastViewKey & {
  viewsByMode: Partial<Record<BindingMode, PastView & { cacheable: true }>>
}

export const isSessionId = (id: string): boolean =>
  /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/.test(id)

export const createSessionFiles = (options: {
  sessionsRoot: string
  ownsFolder?: () => boolean
  releasing?: () => boolean
  trackPreparation?: <T>(work: Promise<T>) => Promise<T>
  report?: (message: string) => void
}) => {
  const root = (id: string): string => {
    if (!isSessionId(id)) throw new Error('Invalid Keeper session ID.')
    return join(options.sessionsRoot, id)
  }
  const incarnation = (id: string, value: Incarnation) =>
    join(root(id), 'incarnations', value)
  const removing = new Set<string>()
  const historyReaders = new Map<
    string,
    Set<(reason: HistoryReaderStop) => void>
  >()
  let historyReadersReleased = false
  const cancelled = (id: string, reason: HistoryReaderStop): HyperFailure =>
    new HyperFailure(
      'cancelled',
      reason === 'deleted'
        ? 'The session was deleted during the read.'
        : 'The session manager has released this folder.',
      { sessionId: id }
    )
  const releaseHistoryReaders = () => {
    historyReadersReleased = true
    for (const readers of historyReaders.values())
      for (const cancel of readers) cancel('released')
  }
  const assertAvailable = (id: string) => {
    if (removing.has(id)) throw cancelled(id, 'deleted')
  }
  const pinHistoryReader = (id: string, close?: () => void) => {
    if (historyReadersReleased) {
      close?.()
      throw cancelled(id, 'released')
    }
    assertAvailable(id)
    const readers =
      historyReaders.get(id) ?? new Set<(reason: HistoryReaderStop) => void>()
    let stopped: HistoryReaderStop | undefined
    let released = false
    const release = () => {
      if (released) return
      released = true
      readers.delete(cancel)
      if (readers.size === 0) historyReaders.delete(id)
      close?.()
    }
    const cancel = (reason: HistoryReaderStop) => {
      stopped = reason
      release()
    }
    readers.add(cancel)
    historyReaders.set(id, readers)
    return {
      assertOpen() {
        if (stopped !== undefined) throw cancelled(id, stopped)
      },
      close: release
    }
  }
  const discovered = new Map<string, readonly HistoryRepair[]>()
  let onMigration: ((progress: StoreMigrationProgress) => void) | undefined
  const reportMigration = (bytes: number, done: 0 | 1): void => {
    try {
      onMigration?.({
        done,
        total: 1,
        doneBytes: done === 0 ? 0 : bytes,
        totalBytes: bytes
      })
    } catch {
      // A progress observer cannot change the migration result.
    }
  }
  const openDirectory = (directory: string): Store => {
    const owner = relative(options.sessionsRoot, directory).split(sep)[0]!
    assertAvailable(owner)
    return DurableSessionStore.open<JsonValue>(directory)
  }
  const open = (id: string, value?: Incarnation): Store =>
    openDirectory(value === undefined ? root(id) : incarnation(id, value))
  const pastViews = new Map<SessionId, Map<string, CachedPastView>>()
  const pastSessions = new Map<SessionId, CachedPastSessionView>()
  const preparing = new Map<SessionId, Promise<void>>()
  const removeSessionFiles = async (id: SessionId) => {
    removing.add(id)
    try {
      // Windows cannot unlink an open SQLite database. Release idle read
      // handles before touching the folder and prevent another from opening.
      for (const cancel of historyReaders.get(id) ?? []) cancel('deleted')
      // A running repair is a writer and owns its store until it settles.
      await preparing.get(id)?.catch(() => {})
      await migrating.get(id)?.catch(() => {})
      await rm(root(id), { recursive: true, force: true })
    } finally {
      removing.delete(id)
    }
  }
  const historyInvalidations = new Map<SessionId, symbol>()
  const clearPastViews = (id: SessionId) => {
    historyInvalidations.set(id, Symbol())
    pastViews.delete(id)
    pastSessions.delete(id)
  }
  const readPastSession = (
    id: SessionId,
    index: Store,
    incarnation: Incarnation,
    currentVendorId: string | undefined,
    useCache: boolean,
    read: () => PastSessionView
  ) => {
    const version =
      useCache && !preparing.has(id) ? index.historyVersion() : undefined
    const cached = pastSessions.get(id)
    if (
      version !== undefined &&
      cached?.version === version &&
      cached.incarnation === incarnation
    ) {
      if (cached.currentVendorId !== currentVendorId) {
        cached.currentVendorId = currentVendorId
        cached.vendorIds = cached.value.vendorIds.filter(
          id => id !== currentVendorId
        )
      }
      return { value: cached.value, vendorIds: cached.vendorIds }
    }

    if (useCache) pastSessions.delete(id)
    const value = read()
    const vendorIds = value.vendorIds.filter(id => id !== currentVendorId)
    if (version !== undefined && value.cacheable)
      pastSessions.set(id, {
        version,
        incarnation,
        value,
        currentVendorId,
        vendorIds
      })
    return { value, vendorIds }
  }
  const readPastView = (
    id: SessionId,
    value: Incarnation | undefined,
    read: () => PastView | undefined,
    options: { mode?: BindingMode; historyVersion?: () => string } = {}
  ): (PastView & { cacheable: boolean }) | undefined => {
    const path = join(
      value === undefined ? root(id) : incarnation(id, value),
      'session.sqlite'
    )
    let key: PastViewKey | undefined
    try {
      const main = statSync(path, { throwIfNoEntry: false })
      // Archived stores are immutable while the host is open. Reopen the
      // host after any external archive change, including file replacement.
      // On a miss, check file identity and bypass caching if we observe a WAL.
      if (
        !preparing.has(id) &&
        main !== undefined &&
        statSync(`${path}-wal`, { throwIfNoEntry: false }) === undefined
      )
        key = {
          dev: main.dev,
          ino: main.ino,
          version: options.historyVersion?.()
        }
    } catch {
      // Let the normal read report an inaccessible store.
    }
    const entries = pastViews.get(id)
    const cached = entries?.get(path)
    const sameFile =
      key !== undefined &&
      cached?.dev === key.dev &&
      cached.ino === key.ino &&
      cached.version === key.version
    const mode = options.mode ?? 'full'
    // A resume-only read cannot validate an inactive binding definition.
    const cachedView = sameFile ? cached.viewsByMode[mode] : undefined
    if (cachedView !== undefined) return cachedView
    if (!sameFile) {
      entries?.delete(path)
      pastSessions.delete(id)
    }
    const result = read()
    // Retry failed or partial reads, which have their own diagnostics.
    if (
      key !== undefined &&
      result?.bindings !== undefined &&
      result.summary !== undefined
    ) {
      const session = entries ?? new Map<string, CachedPastView>()
      const value = { ...result, cacheable: true } as const
      const views = sameFile ? cached.viewsByMode : {}
      views[mode] = value
      session.set(path, { ...key, viewsByMode: views })
      pastViews.set(id, session)
      return value
    }
    return result === undefined ? undefined : { ...result, cacheable: false }
  }
  const reported = new Set<string>()
  const has = (id: string, value: Incarnation): boolean => {
    const directory = incarnation(id, value)
    try {
      statSync(join(directory, 'session.sqlite'))
      return true
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !('code' in error) ||
        error.code !== 'ENOENT'
      )
        throw error
    }
    if (!reported.has(directory)) {
      reported.add(directory)
      options.report?.(
        `${id}: A replaced session store is missing: ${directory}`
      )
    }
    return false
  }
  const folders = async (id: string): Promise<string[]> => {
    // Folder scans also see names that are not valid session IDs.
    const directory = join(options.sessionsRoot, id)
    const items = await readdir(join(directory, 'incarnations'), {
      withFileTypes: true
    }).catch(error => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return []
      throw error
    })
    return [
      directory,
      ...items
        .filter(item => item.isDirectory())
        .map(item => join(directory, 'incarnations', item.name))
    ]
  }
  const withIndex = <T>(id: string, use: (index: Store) => T): T => {
    const index = open(id)
    try {
      return use(index)
    } finally {
      index.close()
    }
  }
  const archivePaths = new Map<SessionId, readonly string[]>()
  const attachedPaths = new Map<SessionId, readonly string[]>()
  const migrating = new Map<SessionId, Promise<readonly string[]>>()
  const hasIncarnations = (id: SessionId): boolean =>
    statSync(join(root(id), 'incarnations'), { throwIfNoEntry: false }) !==
    undefined
  const prepareStores = (
    id: SessionId,
    signal?: AbortSignal,
    activeOnly = false,
    candidate?: Incarnation
  ): Promise<readonly string[]> => {
    const check = () => {
      signal?.throwIfAborted()
      assertAvailable(id)
      if (options.releasing?.()) throw cancelled(id, 'released')
    }
    check()
    const cache = activeOnly ? attachedPaths : archivePaths
    const candidatePath =
      candidate === undefined ? undefined : incarnation(id, candidate)
    const ready = cache.get(id)
    if (
      ready !== undefined &&
      (candidatePath === undefined || discovered.has(candidatePath))
    )
      return Promise.resolve(ready)
    const pending = migrating.get(id)
    if (pending !== undefined)
      return pending.then(() =>
        prepareStores(id, signal, activeOnly, candidate)
      )
    const authorize = () => {
      check()
      if (options.ownsFolder?.() !== true) throw cancelled(id, 'released')
    }
    const prepare = async (directory: string) => {
      check()
      if (discovered.has(directory)) return
      await setImmediate()
      check()
      try {
        await migrateStoreFile(directory, authorize, reportMigration)
        check()
        const store = openDirectory(directory)
        try {
          discovered.set(directory, store.pendingHistoryRepairs())
        } finally {
          store.close()
        }
      } catch (cause) {
        check()
        if (cause instanceof HyperFailure && cause.kind === 'cancelled')
          throw cause
        throw new HyperFailure(
          'store-migration-failed',
          storeOpenFailure(cause).failure.message,
          { sessionId: id, cause }
        )
      }
    }
    const scan = async (): Promise<readonly string[]> => {
      check()
      const token = historyInvalidations.get(id)
      const directory = root(id)
      const paths = [directory]
      await prepare(directory)
      check()
      const layout = withIndex(id, index => {
        const active = index.promotion()?.incarnation
        const committed =
          activeOnly || active === undefined
            ? []
            : index
                .replacements()
                .flatMap(plan =>
                  plan.step === 'committed' ? [plan.result.to] : []
                )
        return { active, committed }
      })
      if (layout.active !== undefined) {
        const directory = incarnation(id, layout.active)
        await prepare(directory)
        paths.push(directory)
      }
      if (token === historyInvalidations.get(id))
        attachedPaths.set(id, [...paths])
      for (const value of layout.committed) {
        if (value === layout.active || !has(id, value)) continue
        const directory = incarnation(id, value)
        await prepare(directory)
        paths.push(directory)
      }
      if (candidatePath !== undefined) await prepare(candidatePath)
      check()
      if (token !== historyInvalidations.get(id)) {
        await setImmediate()
        return scan()
      }
      if (!activeOnly || layout.active === undefined)
        archivePaths.set(id, paths)
      return paths
    }
    // Track the owner of the migration before any file work can start.
    // Release joins this promise even when its caller has been cancelled.
    const pendingWork = Promise.resolve()
      .then(scan)
      .finally(() => migrating.delete(id))
    const work = options.trackPreparation?.(pendingWork) ?? pendingWork
    migrating.set(id, work)
    return work
  }
  const prepareArchives = (id: SessionId, signal?: AbortSignal) =>
    prepareStores(id, signal)
  const prepareStoreUse = (id: SessionId, signal?: AbortSignal) =>
    archivePaths.has(id) ||
    statSync(join(root(id), 'session.sqlite'), { throwIfNoEntry: false }) ===
      undefined
      ? undefined
      : prepareArchives(id, signal)

  const prepareHistory = (
    id: SessionId,
    signal?: AbortSignal,
    activeOnly = false,
    candidate?: Incarnation
  ): Promise<void> => {
    assertAvailable(id)
    const pending = preparing.get(id)
    if (pending !== undefined)
      return pending.then(() =>
        prepareHistory(id, signal, activeOnly, candidate)
      )
    const ready = archivePaths.get(id)
    if (
      candidate === undefined &&
      !activeOnly &&
      ready?.every(path => discovered.get(path)?.length === 0)
    )
      return Promise.resolve()
    const check = () => {
      signal?.throwIfAborted()
      assertAvailable(id)
      if (options.releasing?.()) throw cancelled(id, 'released')
    }
    const run = (async () => {
      // Register the repair before any synchronous batch can mutate an archive.
      await Promise.resolve()
      check()
      const prepared = await prepareStores(id, signal, activeOnly, candidate)
      // A candidate is outside the published conversation until promotion.
      const paths =
        candidate === undefined ? prepared : [incarnation(id, candidate)]
      const seen: { directory: string; repairs: readonly HistoryRepair[] }[] =
        []
      let changed = false
      let grok = false
      for (const directory of paths) {
        check()
        const repairs = discovered.get(directory) ?? []
        if (repairs.length === 0) continue
        const store = openDirectory(directory)
        try {
          if (repairs.length > 0) {
            clearPastViews(id)
            seen.push({ directory, repairs })
          }
          for (const repair of repairs) {
            if (
              await store.repairSavedHistory(repair, signal, position => {
                try {
                  options.report?.(
                    `Grok tool repair skipped unreadable raw history at row ${position} for session ${id}.`
                  )
                } catch {
                  // Reporting cannot stop the repair or block a read.
                }
              })
            ) {
              changed = true
              if (repair === 'grok-finished-tools') grok = true
            }
          }
        } finally {
          store.close()
        }
      }
      // A root checkpoint covers the entire session. Clear it before retiring
      // any marker, so a crash cannot leave a stale index looking current.
      if (changed) {
        clearPastViews(id)
        const affected =
          candidate === undefined ? await prepareArchives(id, signal) : paths
        for (const directory of affected) {
          check()
          const store = openDirectory(directory)
          try {
            store.invalidateRepairedHistory(grok)
          } finally {
            store.close()
          }
        }
      }
      for (const { directory, repairs } of seen) {
        check()
        const store = openDirectory(directory)
        try {
          for (const repair of repairs) store.finishHistoryRepair(repair)
          discovered.set(directory, store.pendingHistoryRepairs())
        } finally {
          store.close()
        }
      }
    })().finally(() => preparing.delete(id))
    preparing.set(id, run)
    return run
  }
  const active = (id: string): string =>
    withIndex(id, index => {
      const promotion = index.promotion()
      return promotion === undefined
        ? root(id)
        : incarnation(id, promotion.incarnation)
    })
  const openActive = (id: string) => {
    const index = open(id)
    try {
      const promotion = index.promotion()
      const store =
        promotion === undefined ? index : open(id, promotion.incarnation)
      return {
        index,
        store,
        promotion,
        close() {
          if (store !== index) store.close()
          index.close()
        }
      }
    } catch (error) {
      index.close()
      throw error
    }
  }
  const withActive = <T>(
    id: string,
    use: (store: Store, index: Store) => T
  ): T => {
    const current = openActive(id)
    try {
      return use(current.store, current.index)
    } finally {
      current.close()
    }
  }
  const withEach = <T>(
    id: SessionId,
    read: (store: Store) => readonly T[]
  ): T[] => {
    const index = open(id)
    try {
      const matches = [...read(index)]
      const promotion = index.promotion()
      if (promotion === undefined) return matches
      for (const plan of index.replacements()) {
        if (plan.step !== 'committed') continue
        if (
          plan.result.to !== promotion.incarnation &&
          !has(id, plan.result.to)
        )
          continue
        const store = open(id, plan.result.to)
        try {
          matches.push(...read(store))
        } finally {
          store.close()
        }
      }
      return matches
    } catch (error) {
      if (!(error instanceof HistoryDecodeError)) throw error
      throw new HyperFailure(
        'other',
        `Saved history at position ${error.position} could not be read: ${error.message}`,
        { sessionId: id, raw: error.issue.raw, cause: error }
      )
    } finally {
      index.close()
    }
  }
  return {
    root,
    incarnation,
    open,
    pinHistoryReader,
    releaseHistoryReaders,
    allowHistoryReaders() {
      historyReadersReleased = false
    },
    removeSessionFiles,
    openDirectory,
    hasIncarnations,
    prepareArchives,
    prepareStores,
    prepareStoreUse,
    prepareHistory,
    rememberNewStore(id: SessionId, directory: string) {
      discovered.set(directory, [])
      const paths = [directory]
      attachedPaths.set(id, paths)
      archivePaths.set(id, paths)
    },
    setMigrationProgress(report: typeof onMigration) {
      onMigration = report
      discovered.clear()
      archivePaths.clear()
      attachedPaths.clear()
    },
    readPastView,
    readPastSession,
    invalidatePastDirectory(id: SessionId, directory: string) {
      pastViews.get(id)?.delete(join(directory, 'session.sqlite'))
      pastSessions.delete(id)
    },
    historyCacheToken(id: SessionId) {
      // Repairs may commit several batches before yielding back to readers.
      // Do not reuse an archive snapshot anywhere in that interval.
      return preparing.has(id)
        ? undefined
        : (historyInvalidations.get(id) ?? null)
    },
    invalidatePastViews(id: SessionId) {
      clearPastViews(id)
      archivePaths.delete(id)
      attachedPaths.delete(id)
      const directory = root(id)
      for (const path of discovered.keys())
        if (path === directory || path.startsWith(directory + sep))
          discovered.delete(path)
    },
    promoteReplacement(
      index: Store,
      plan: ReplacementPlan,
      historyBase: number,
      hasUserMessages: boolean
    ) {
      const candidate = open(plan.input.sessionId, plan.result.to)
      const prior = index.promotion()
      try {
        let source = index.definition.incarnation
        if (prior !== undefined) {
          const predecessor = open(plan.input.sessionId, prior.incarnation)
          try {
            source = predecessor.definition.incarnation
          } finally {
            predecessor.close()
          }
        }
        index.promoteReplacement(
          { ...plan, sequenceBaseline: candidate.historyGeneration() },
          historyBase,
          hasUserMessages,
          source
        )
      } finally {
        candidate.close()
      }
      clearPastViews(plan.input.sessionId)
      archivePaths.delete(plan.input.sessionId)
      attachedPaths.delete(plan.input.sessionId)
    },
    reportPreviousError(id: string, value: Incarnation, error: unknown) {
      options.report?.(
        `${id}: Replaced session store ${value} could not be read. ${String(error)}`
      )
    },
    has,
    folders,
    active,
    openActive,
    withActive,
    withIndex,
    withEach
  }
}
export type SessionFiles = ReturnType<typeof createSessionFiles>
