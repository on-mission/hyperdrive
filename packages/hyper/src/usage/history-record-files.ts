import { readdir, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { parallel } from 'radash'
import { z } from 'zod'
import type { JsonValue } from '../events/json.js'
import {
  type HistoryRecord,
  type HistoryRecordCache,
  type RecordReaderSourceReport,
  savedHistoryRecordSchema
} from './history.js'
import { HistoryCache } from './history-cache.js'

/** What one vendor file holds: its records and the entries it could not use. */
export type FileRecords = { records: HistoryRecord[]; malformed: number }

const fileRecordsSchema = z.object({
  records: z.array(savedHistoryRecordSchema),
  malformed: z.number().int().nonnegative()
})

/** The files under a folder, or null when the folder does not exist. */
export type FileListing = {
  files: string[]
  /** Subfolders that exist but could not be listed. */
  unlisted: number
  /**
   * A folder whose listing failed, or a file that could not be stated.
   * Cache entries at or under these paths stay. Other paths are pruned.
   */
  retain?: readonly string[]
} | null

/** Vendor folders listed and files stated at once. */
const concurrency = 64

const within = (folder: string, path: string) => {
  const offset = relative(folder, path)
  return offset !== '' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)
}

export const missing = (cause: unknown) =>
  typeof cause === 'object' &&
  cause !== null &&
  'code' in cause &&
  (cause.code === 'ENOENT' || cause.code === 'ENOTDIR')

/**
 * The files named `file` at `root/<level>/.../<level>/`, where a null level
 * is any folder and a string is that folder's name.
 */
export const listNested = async (
  root: string,
  levels: readonly (string | null)[],
  file: string
): Promise<FileListing> => {
  let unlisted = 0
  const retain: string[] = []
  let folders = [root]
  try {
    await readdir(root)
  } catch (cause) {
    if (missing(cause)) return null
    throw cause
  }
  // Every folder of a level is listed at once, and every file stated at
  // once: one by one, each waits its own turn of a busy host's event loop.
  for (const level of levels) {
    const lists = await parallel(concurrency, folders, async folder => {
      if (level !== null) return [join(folder, level)]
      try {
        return (await readdir(folder, { withFileTypes: true }))
          .filter(entry => entry.isDirectory())
          .map(entry => join(folder, entry.name))
      } catch (cause) {
        if (!missing(cause)) {
          unlisted += 1
          retain.push(folder)
        }
        return []
      }
    })
    folders = lists.flat()
  }
  const found = await parallel(concurrency, folders, async folder => {
    const path = join(folder, file)
    try {
      return (await stat(path)).isFile() ? [path] : []
    } catch (cause) {
      if (!missing(cause)) {
        unlisted += 1
        retain.push(path)
      }
      return []
    }
  })
  const files = found.flat()
  return { files, unlisted, retain }
}

/**
 * Reads whole vendor files that are rewritten in place (JSON, SQLite), one
 * cache entry per file keyed by its fingerprint. Copies are left to Hyper's
 * `dedupeKey` merge.
 */
export const readRecordFiles = async (input: {
  provider: string
  folder: string
  list: () => Promise<FileListing>
  /** Changes whenever the file's records could. */
  fingerprint: (path: string) => Promise<string>
  /**
   * The reader applies the shared size-and-mtime check itself and says
   * when the body was not read. `stamp` runs in the parallel pass; the
   * fingerprint cache is not used on this path.
   */
  direct?: boolean
  /** Both stats for one file. A throw is an unreadable file. */
  stamp?: (path: string) => Promise<unknown>
  read: (
    path: string,
    signal: AbortSignal,
    stamp?: unknown
  ) => Promise<FileRecords & { fromCache?: boolean }>
  since?: number
  signal: AbortSignal
  cache?: HistoryRecordCache
}): Promise<{
  records: HistoryRecord[]
  sources: RecordReaderSourceReport[]
}> => {
  const started = performance.now()
  const report: RecordReaderSourceReport = {
    provider: input.provider,
    folders: [input.folder],
    found: false,
    unlistedFolders: 0,
    files: 0,
    filesSkipped: 0,
    filesFromCache: 0,
    unreadableFiles: 0,
    failedFiles: 0,
    records: 0,
    duplicates: 0,
    malformed: 0,
    pending: 0,
    earliestAt: null,
    durationMs: 0
  }
  HistoryCache.throwIfCancelled(input.signal)
  let listing: FileListing
  try {
    listing = await input.list()
  } catch {
    report.unlistedFolders = 1
    report.durationMs = Math.round(performance.now() - started)
    return { records: [], sources: [report] }
  }
  const records: HistoryRecord[] = []
  if (listing === null) input.cache?.prune(path => within(input.folder, path))
  else {
    report.found = true
    report.unlistedFolders = listing.unlisted
    const seen = new Set<string>()
    // Every file's stats at once, before any file is read. One by one,
    // each waits its own turn of a busy host's event loop.
    const warm = input.direct ? input.stamp : input.fingerprint
    const stamps = await parallel(concurrency, listing.files, async path =>
      warm === undefined ? null : warm(path).catch(() => null)
    )
    // A cached file is checked without a wait, so the loop lets the host's
    // other work run after about 10 ms.
    let sliceStart = performance.now()
    for (const [index, path] of listing.files.entries()) {
      if (performance.now() - sliceStart >= 10) {
        await nextTurn()
        sliceStart = performance.now()
      }
      HistoryCache.throwIfCancelled(input.signal)
      seen.add(path)
      report.files += 1
      let found: FileRecords | undefined
      if (input.direct) {
        const stamp = stamps[index]
        if (stamp === null || stamp === undefined) {
          report.unreadableFiles += 1
          input.cache?.delete(path)
          continue
        }
        try {
          const read = await input.read(path, input.signal, stamp)
          if (read.fromCache) report.filesFromCache += 1
          found = read
        } catch (cause) {
          HistoryCache.throwIfCancelled(input.signal)
          // A system error carries a code. Anything else is our own.
          if (
            typeof cause === 'object' &&
            cause !== null &&
            'code' in cause &&
            typeof cause.code === 'string'
          )
            report.unreadableFiles += 1
          else report.failedFiles += 1
          input.cache?.delete(path)
          continue
        }
      } else {
        const fingerprint = stamps[index]
        if (typeof fingerprint !== 'string') {
          report.unreadableFiles += 1
          input.cache?.delete(path)
          continue
        }
        const saved = fileRecordsSchema.safeParse(
          input.cache?.get(path, fingerprint)
        )
        if (saved.success) {
          report.filesFromCache += 1
          found = saved.data
        } else {
          try {
            found = await input.read(path, input.signal)
          } catch {
            HistoryCache.throwIfCancelled(input.signal)
            report.failedFiles += 1
            input.cache?.delete(path)
            continue
          }
          // A file rewritten during the read is read again next time.
          const after = await input.fingerprint(path).catch(() => null)
          if (after === fingerprint)
            input.cache?.set(path, fingerprint, found as unknown as JsonValue)
          else input.cache?.delete(path)
        }
      }
      report.malformed += found.malformed
      for (const record of found.records) {
        report.earliestAt = Math.min(
          report.earliestAt ?? record.timestampMs,
          record.timestampMs
        )
        if (input.since === undefined || record.timestampMs >= input.since)
          records.push(record)
      }
    }
    // An unreadable workspace keeps its own entries. Every other deleted
    // file leaves the cache, including when a sibling workspace failed.
    const retain = listing.retain ?? []
    input.cache?.prune(
      path =>
        within(input.folder, path) &&
        !seen.has(path) &&
        !retain.some(kept => path === kept || within(kept, path))
    )
  }
  report.records = records.length
  report.durationMs = Math.round(performance.now() - started)
  return { records, sources: [report] }
}

/**
 * A scratch conversation's records, for `preserveUsage` before its vendor
 * files are deleted. Throws, so the conversation is kept, when the vendor's
 * record of it was not found or a file could not be read whole. A found
 * record with no usage has nothing to lose.
 */
export const scratchRecords = (
  displayName: string,
  read: {
    found: boolean
    records: HistoryRecord[]
    sources: RecordReaderSourceReport[]
  }
): HistoryRecord[] => {
  if (!read.found)
    throw new Error(
      `${displayName} could not find the scratch conversation's usage record. Its conversation was kept.`
    )
  if (
    read.sources.some(
      report =>
        report.unlistedFolders > 0 ||
        report.malformed > 0 ||
        report.unreadableFiles > 0 ||
        report.failedFiles > 0
    )
  )
    throw new Error(
      `The ${displayName} scratch usage history is incomplete. Its conversation was kept.`
    )
  return read.records
}
