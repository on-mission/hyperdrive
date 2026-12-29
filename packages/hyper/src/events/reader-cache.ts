import type { HistoryTail } from '../host/session-store.js'
import {
  createSharedProjection,
  projectionVersion,
  type SharedProjectionCheckpoint
} from './projection.js'
import type { SharedEntry } from './schema.js'

// The old numeric version could save a catch-up projection ahead of its
// cursor. Keep a separate revision for fixes that only affect this cache.
export const readerCacheVersion = `${projectionVersion}:1` as const

export type ReaderCache = {
  version: typeof readerCacheVersion
  sessionId: string
  tail: HistoryTail & { entry: number }
  anchor: SharedEntry
  epoch?: string
  projection: SharedProjectionCheckpoint
}

export const validReaderCache = (
  value: unknown,
  sessionId: string
): value is ReaderCache => {
  if (value === null || typeof value !== 'object') return false
  const cache = value as ReaderCache
  return (
    cache.version === readerCacheVersion &&
    cache.sessionId === sessionId &&
    typeof cache.tail?.incarnation === 'string' &&
    Number.isSafeInteger(cache.tail.position) &&
    cache.tail.position >= 0 &&
    Number.isSafeInteger(cache.tail.entry) &&
    cache.tail.entry >= 0 &&
    typeof cache.anchor?.id === 'string' &&
    cache.projection != null
  )
}

/** Project a suffix only when its saved anchor or a later entry is present. */
export const projectReaderCache = (input: {
  cache: ReaderCache
  sessionId: string
  after: string
  history: Parameters<ReturnType<typeof createSharedProjection>>[0]
  nameModel?: Parameters<typeof createSharedProjection>[1]
  report?: Parameters<typeof createSharedProjection>[2]
}) => {
  const project = createSharedProjection(
    input.sessionId,
    input.nameModel,
    input.report,
    undefined,
    input.cache.projection
  )
  const entries = [input.cache.anchor, ...project(input.history, true)]
  return entries.some(entry => entry.id === input.after)
    ? { project, entries }
    : undefined
}
