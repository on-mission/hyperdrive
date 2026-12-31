import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parallel } from 'radash'
import { z } from 'zod'
import type { JsonValue } from '../../events/json.js'
import { backgroundTurn } from '../../host/time-slice.js'
import {
  type HistoryRecord,
  type HistoryRecordCache,
  type RecordReaderSourceReport,
  savedHistoryRecordSchema
} from '../../usage/history.js'
import { HistoryCache } from '../../usage/history-cache.js'
import {
  type Candidate,
  candidatesOf,
  decodeMetadata,
  type Metadata,
  trajectoryTimestamp
} from './history-protobuf.js'
import { antigravityRateModel } from './prices.js'

// The metadata-only DB scan follows T3 Code's MIT-licensed
// antigravityUsageReader.ts (apps/server/src/provider/Drivers).
const fingerprintVersion = 3

// The same width as the JSONL history listing. A cache hit used to wait
// its own turn for every file.
const listConcurrency = 64

type DerivedDatabase = {
  candidates: Candidate[]
  malformed: number
  incomplete?: boolean
}
const derivedSchema = z
  .object({
    candidates: z.array(
      z.object({
        record: savedHistoryRecordSchema,
        modelId: z.number(),
        modelQuality: z.number(),
        timestampQuality: z.number(),
        keys: z.array(z.string())
      })
    ),
    malformed: z.number().int().nonnegative()
  })
  .nullable()

type Discovered = {
  root: string
  path: string
  canonical: string
  /** Fingerprint from the listing. A cache hit uses this and does not stat again. */
  key: string
  mtimeMs: number
}

const withinRoot = (root: string, path: string) => {
  const offset = relative(root, path)
  return (
    offset === '' ||
    (offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset))
  )
}

const expandHome = (path: string, home: string) =>
  path === '~'
    ? home
    : path.startsWith(`~${sep}`)
      ? join(home, path.slice(2))
      : path

/** T3's five vendor roots; an override replaces them when nonempty. */
export const antigravityHistoryRoots = async (
  input: {
    home?: string
    env?: Readonly<Record<string, string | undefined>>
    profileFolder?: string
  } = {}
): Promise<string[]> => {
  const home = input.home ?? homedir()
  const configured = (input.env ?? process.env)['ANTIGRAVITY_DATA_DIR']
    ?.split(',')
    .map(value => value.trim())
    .filter(Boolean)
  const defaults = [
    'antigravity',
    'antigravity-cli',
    'antigravity-ide',
    'antigravity-backup'
  ].map(name => join(home, '.gemini', name))
  defaults.push(join(home, '.config', 'antigravity'))
  const roots = configured?.length ? configured : defaults
  if (input.profileFolder) {
    try {
      if ((await stat(input.profileFolder)).isDirectory())
        roots.push(input.profileFolder)
    } catch {
      /* The optional Hyper profile does not exist. */
    }
  }
  const found = new Set<string>()
  // The home folder can be reached through a link, or spelled another way
  // than the disk does (a Windows short name, another letter case).
  const realHome = await realpath(home).catch(() => resolve(home))
  for (const root of roots) {
    const absolute = resolve(expandHome(root, home))
    let canonical = absolute
    try {
      canonical = await realpath(absolute)
      // Default roots are fixed locations in the home folder, not invitations
      // to follow a link elsewhere.
      if (
        !configured?.length &&
        defaults.includes(root) &&
        canonical !== join(realHome, relative(home, root))
      )
        continue
    } catch {
      /* Missing root. */
    }
    let selected = canonical
    try {
      const conversations = join(canonical, 'conversations')
      if ((await stat(conversations)).isDirectory()) {
        const destination = await realpath(conversations)
        if (withinRoot(canonical, destination)) selected = destination
      }
    } catch {
      /* Scan the root itself. */
    }
    found.add(selected)
  }
  return [...found]
}

const isFsError = (cause: unknown): cause is { code: string } =>
  typeof cause === 'object' &&
  cause !== null &&
  'code' in cause &&
  typeof cause.code === 'string'

const isEnoent = (cause: unknown) => isFsError(cause) && cause.code === 'ENOENT'

/** A scratch read that must not be treated as a finished look at that file. */
class ScratchObservation extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ScratchObservation'
  }
}

/**
 * `statWal` is false when the directory listing showed no wal beside this
 * file, so a missing wal is not stat-ed. The read that can cache a file
 * stats the wal anyway: a wal that appears while the file is read must
 * change the key.
 */
const fingerprint = async (
  path: string,
  statWal: boolean
): Promise<{ key: string; mtimeMs: number }> => {
  const main = await stat(path)
  let wal = '-'
  let fallbackMs = main.mtimeMs
  if (statWal) {
    try {
      const info = await stat(`${path}-wal`)
      if (info.size > 0) {
        wal = `${info.size}:${info.mtimeMs}:${info.ctimeMs}`
        fallbackMs = Math.max(fallbackMs, info.mtimeMs)
      }
    } catch (cause) {
      if (!isEnoent(cause)) throw cause
    }
  }
  return {
    key: `${fingerprintVersion}:${main.size}:${main.mtimeMs}:${main.ctimeMs}/${wal}`,
    mtimeMs: fallbackMs
  }
}

const asBlob = (value: unknown): Uint8Array => {
  if (!(value instanceof Uint8Array)) throw new Error('Invalid metadata blob')
  return value
}

// One synchronous page. The next page waits a turn only after this query
// has finished, so a rollback-journal read lock is not held across the wait.
const rowBatch = 1024

const dataVersion = (db: DatabaseSync): number => {
  const version = db.prepare('PRAGMA data_version').get()?.['data_version']
  if (typeof version === 'bigint') return Number(version)
  if (typeof version !== 'number') throw new Error('Invalid data version')
  return version
}

type IndexedRow = { idx: number; rowId: number; entry: Metadata }
type SqlRow = Record<string, unknown>

const readDatabase = async (
  path: string,
  fallbackMs: number,
  stopIfCancelled: () => void
): Promise<DerivedDatabase | null> => {
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false })
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    db.close()
  }
  try {
    db.exec('PRAGMA busy_timeout = 100')
    // A writer between pages makes those pages disagree. Read the file
    // again. A file that keeps changing is an incomplete view, not a mix.
    for (let attempt = 0; attempt < 4; attempt++) {
      const version = dataVersion(db)
      let malformed = 0
      let incomplete = false
      let changed = false
      const tables = new Set(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('gen_metadata', 'steps') LIMIT 2"
          )
          .all()
          .map(row => row['name'])
      )
      if (dataVersion(db) !== version) continue
      if (!tables.has('gen_metadata') && !tables.has('steps')) {
        close()
        return null
      }
      const page = (sql: string, before: number | null): SqlRow[] =>
        (before === null
          ? db.prepare(`${sql} ORDER BY rowid DESC LIMIT ?`).all(rowBatch)
          : db
              .prepare(`${sql} WHERE rowid < ? ORDER BY rowid DESC LIMIT ?`)
              .all(before, rowBatch)) as SqlRow[]
      const stale = () => {
        if (dataVersion(db) === version) return false
        changed = true
        return true
      }
      const nextPage = async (last: SqlRow): Promise<number | null> => {
        const rowId = last['row_id']
        if (typeof rowId !== 'number') throw new Error('Invalid row ID')
        if (stale()) return null
        await backgroundTurn()
        stopIfCancelled()
        if (stale()) return null
        return rowId
      }
      const readIndexed = async (
        table: 'gen_metadata' | 'steps',
        column: 'data' | 'metadata'
      ) => {
        const entries: IndexedRow[] = []
        const sql = `SELECT rowid AS row_id, idx, ${column} AS data FROM ${table}`
        let before: number | null = null
        for (;;) {
          const batch = page(sql, before)
          for (const row of batch) {
            const rowId = row['row_id']
            if (typeof rowId !== 'number') throw new Error('Invalid row ID')
            if (row['data'] === null && table === 'steps') continue
            try {
              const idx = row['idx']
              if (typeof idx !== 'number' || !Number.isSafeInteger(idx))
                throw new Error('Invalid metadata idx')
              const entry = decodeMetadata(
                asBlob(row['data']),
                table === 'steps'
              )
              malformed += entry.malformedRetries
              if (entry.incomplete) incomplete = true
              entries.push({ idx, rowId, entry })
            } catch {
              malformed += 1
            }
          }
          if (batch.length < rowBatch) {
            stale()
            return entries
          }
          const last = batch[batch.length - 1]
          if (last === undefined) return entries
          const cursor = await nextPage(last)
          if (cursor === null) return entries
          before = cursor
        }
      }
      const generations = tables.has('gen_metadata')
        ? await readIndexed('gen_metadata', 'data')
        : []
      if (changed) continue
      let trajectoryMs: number | null = null
      if (
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trajectory_metadata_blob' LIMIT 1"
          )
          .get()
      ) {
        if (stale()) continue
        const sql = 'SELECT rowid AS row_id, data FROM trajectory_metadata_blob'
        let before: number | null = null
        let found = false
        while (!found) {
          const batch = page(sql, before)
          for (const row of batch) {
            try {
              trajectoryMs = trajectoryTimestamp(asBlob(row['data']))
              if (trajectoryMs !== null) {
                found = true
                break
              }
            } catch {
              malformed += 1
            }
          }
          if (found || batch.length < rowBatch) {
            stale()
            break
          }
          const last = batch[batch.length - 1]
          if (last === undefined) break
          const cursor = await nextPage(last)
          if (cursor === null) break
          before = cursor
        }
      }
      if (changed) continue
      const steps = tables.has('steps')
        ? await readIndexed('steps', 'metadata')
        : []
      if (changed) continue
      generations.sort((a, b) => a.idx - b.idx || a.rowId - b.rowId)
      steps.sort((a, b) => a.idx - b.idx || a.rowId - b.rowId)
      close()
      const built = await candidatesOf(
        basename(path, '.db'),
        generations,
        steps,
        trajectoryMs,
        fallbackMs,
        stopIfCancelled
      )
      return {
        candidates: built.candidates,
        malformed: malformed + built.malformed,
        incomplete
      }
    }
    close()
    return { candidates: [], malformed: 0, incomplete: true }
  } finally {
    close()
  }
}

const resolveCandidates = async (
  sources: readonly DerivedDatabase[],
  since: number | undefined,
  stopIfCancelled: () => void
): Promise<{
  records: HistoryRecord[]
  duplicates: number
}> => {
  const yieldBatch = HistoryCache.batchYield(stopIfCancelled)
  // Resolution enriches model names; leave reusable cache entries untouched.
  const all: Candidate[] = []
  for (const source of sources) {
    for (const candidate of source.candidates) {
      const pause = yieldBatch()
      if (pause !== undefined) await pause
      all.push({ ...candidate, record: { ...candidate.record } })
    }
  }
  const learned = new Map<number, string | null>()
  for (const candidate of all) {
    const pause = yieldBatch()
    if (pause !== undefined) await pause
    if (candidate.modelId === 0 || candidate.modelQuality !== 4) continue
    const prior = learned.get(candidate.modelId)
    if (prior === undefined && !learned.has(candidate.modelId))
      learned.set(candidate.modelId, candidate.record.model)
    else if (prior !== candidate.record.model)
      learned.set(candidate.modelId, null)
  }
  for (const candidate of all) {
    const pause = yieldBatch()
    if (pause !== undefined) await pause
    if (candidate.modelQuality >= 4) continue
    const name = learned.get(candidate.modelId)
    if (name) {
      const rateModel = antigravityRateModel(name)
      const { rateModel: _staleRateModel, ...baseRecord } = candidate.record
      candidate.record = {
        ...baseRecord,
        model: name,
        ...(rateModel === name ? {} : { rateModel }),
        priced: name.startsWith('gemini-')
      }
      candidate.modelQuality = 3
    }
  }
  const parents = all.map((_, index) => index)
  const owner = all.map((_, index) => index)
  const identities = new Map<string, number>()
  const find = (index: number): number => {
    let root = index
    while (parents[root] !== root) root = parents[root] ?? root
    while (parents[index] !== root) {
      const next = parents[index] ?? root
      parents[index] = root
      index = next
    }
    return root
  }
  for (const [index, candidate] of all.entries()) {
    const pause = yieldBatch()
    if (pause !== undefined) await pause
    for (const key of candidate.keys) {
      const previous = identities.get(key)
      if (previous !== undefined) {
        const left = find(index)
        const right = find(previous)
        if (left !== right) {
          parents[right] = left
          owner[left] = Math.min(owner[left] ?? left, owner[right] ?? right)
        }
      }
      identities.set(key, index)
    }
  }
  const groups = new Map<number, Candidate[]>()
  for (const [index, candidate] of all.entries()) {
    const pause = yieldBatch()
    if (pause !== undefined) await pause
    const root = find(index)
    const group = groups.get(root)
    if (group) group.push(candidate)
    else groups.set(root, [candidate])
  }
  const records: HistoryRecord[] = []
  let duplicates = 0
  for (const [root, group] of groups) {
    const pause = yieldBatch()
    if (pause !== undefined) await pause
    const first = all[owner[root] ?? root]
    const bestModel = [...group].sort(
      (a, b) => b.modelQuality - a.modelQuality
    )[0]
    const bestTime = [...group].sort(
      (a, b) =>
        b.timestampQuality - a.timestampQuality ||
        a.record.timestampMs - b.record.timestampMs
    )[0]
    if (!first || !bestModel || !bestTime) continue
    const maxima = (pick: (candidate: Candidate) => number) =>
      group.reduce(
        (maximum, candidate) => Math.max(maximum, pick(candidate)),
        -Infinity
      )
    const input = maxima(
      c =>
        c.record.tokens.input -
        c.record.tokens.cachedRead -
        c.record.tokens.cacheCreation
    )
    const cachedRead = maxima(c => c.record.tokens.cachedRead)
    const cacheCreation = maxima(c => c.record.tokens.cacheCreation)
    const output = maxima(c => c.record.tokens.output)
    const { rateModel: _staleRateModel, ...baseRecord } = first.record
    const resolvedModel = bestModel.record.model
    const rateModel = antigravityRateModel(resolvedModel)
    records.push({
      ...baseRecord,
      vendorSessionIds: [
        ...new Set(
          group.flatMap(candidate => [
            candidate.record.vendorSessionId,
            ...(candidate.record.vendorSessionIds ?? [])
          ])
        )
      ],
      model: resolvedModel,
      ...(rateModel === resolvedModel ? {} : { rateModel }),
      priced: resolvedModel.startsWith('gemini-'),
      timestampMs: bestTime.record.timestampMs,
      tokens: {
        input: input + cachedRead + cacheCreation,
        cachedRead,
        cacheCreation,
        cacheCreationExtended: 0,
        output,
        reasoning: Math.min(
          output,
          maxima(c => c.record.tokens.reasoning ?? 0)
        )
      }
    })
    if (since === undefined || bestTime.record.timestampMs >= since)
      duplicates += group.length - 1
  }
  return { records, duplicates }
}

/**
 * Reads only derived usage metadata. A count-only scratch sample found exact
 * matches between Hyper ACP IDs and DB basenames; this is not a universal
 * guarantee. Hyper uses that exact string match for classification.
 */
export const readAntigravityHistory = async (input: {
  home?: string
  env?: Readonly<Record<string, string | undefined>>
  profileFolder?: string
  since?: number
  scratchId?: string
  signal?: AbortSignal
  cache?: HistoryRecordCache
}): Promise<{
  records: HistoryRecord[]
  sources: RecordReaderSourceReport[]
}> => {
  const stopIfCancelled = () => {
    if (input.signal !== undefined) HistoryCache.throwIfCancelled(input.signal)
  }
  stopIfCancelled()
  const roots = await antigravityHistoryRoots(input)
  const started = performance.now()
  const discovered: Discovered[] = []
  // Resolution crosses roots, so health and record counts share one source.
  const report: RecordReaderSourceReport = {
    provider: 'antigravity',
    folders: ['Antigravity local history'],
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
  const seen = new Set<string>()
  const completedRoots: string[] = []
  // Wal paths from the listing. A name that is not here is not stat-ed.
  const walPaths = new Set<string>()
  // A throw inside radash `parallel` comes back as its AggregateError and
  // hides a cancelled HyperFailure. Callbacks return that, and each await
  // below throws the failure itself. A rejection from readdir or stat is
  // unreadable, so the rest of the read continues.
  for (const root of roots) {
    let fullyRead = input.scratchId === undefined
    // Set once this root's listing returns. A later ENOENT is a directory
    // that vanished, not a root that was never there.
    let listedRoot = false
    const files: { path: string }[] = []
    // A probe names one conversation. Its file is `<root>/<id>.db` (the
    // root is already the conversations directory when that folder exists).
    // Listing every filename here reads the whole history on every probe.
    if (input.scratchId !== undefined) {
      const path = join(root, `${input.scratchId}.db`)
      try {
        const info = await lstat(path)
        if (info.isSymbolicLink() || !info.isFile()) report.unreadableFiles += 1
        else {
          files.push({ path })
          report.found = true
        }
      } catch (cause) {
        if (!isEnoent(cause)) report.unreadableFiles += 1
      }
    }
    let level = input.scratchId === undefined ? [root] : []
    while (level.length > 0) {
      stopIfCancelled()
      const listed = await parallel(listConcurrency, level, async directory => {
        try {
          if (input.signal?.aborted)
            return { directory, status: 'cancelled' as const }
          return {
            directory,
            status: 'listed' as const,
            entries: await readdir(directory, { withFileTypes: true })
          }
        } catch (cause) {
          if (input.signal?.aborted)
            return { directory, status: 'cancelled' as const }
          return { directory, status: 'missing' as const, cause }
        }
      })
      stopIfCancelled()
      const next: string[] = []
      for (const item of listed) {
        if (item.status === 'cancelled') {
          stopIfCancelled()
          continue
        }
        if (item.status === 'missing') {
          fullyRead = false
          const quietMiss =
            item.directory === root && !listedRoot && isEnoent(item.cause)
          if (quietMiss) continue
          report.unreadableFiles += 1
          continue
        }
        if (item.directory === root) {
          listedRoot = true
          report.found = true
        }
        for (const entry of item.entries) {
          const path = join(item.directory, entry.name)
          if (entry.name.endsWith('.db-wal') && !entry.isDirectory())
            walPaths.add(path)
          if (entry.isSymbolicLink()) continue
          if (entry.isDirectory()) {
            next.push(path)
            continue
          }
          if (!entry.isFile()) continue
          const selected =
            input.scratchId === undefined
              ? entry.name.endsWith('.db')
              : entry.name === `${input.scratchId}.db`
          if (selected) files.push({ path })
        }
      }
      level = next
    }
    const resolved = await parallel(listConcurrency, files, async file => {
      const cancelled = () => ({
        path: file.path,
        canonical: file.path,
        kind: 'cancelled' as const
      })
      try {
        if (input.signal?.aborted) return cancelled()
        const canonical = await realpath(file.path).catch(() => file.path)
        if (!withinRoot(root, canonical))
          return { path: file.path, canonical, kind: 'outside' as const }
        try {
          const current = await fingerprint(
            canonical,
            walPaths.has(`${canonical}-wal`)
          )
          return {
            path: file.path,
            canonical,
            kind: 'ready' as const,
            key: current.key,
            mtimeMs: current.mtimeMs
          }
        } catch {
          if (input.signal?.aborted)
            return { path: file.path, canonical, kind: 'cancelled' as const }
          return { path: file.path, canonical, kind: 'unreadable' as const }
        }
      } catch (cause) {
        if (input.signal?.aborted) return cancelled()
        return {
          path: file.path,
          canonical: file.path,
          kind: 'error' as const,
          cause
        }
      }
    })
    stopIfCancelled()
    for (const file of resolved) {
      if (file.kind === 'cancelled') {
        stopIfCancelled()
        continue
      }
      if (file.kind === 'error') throw file.cause
      if (file.kind === 'outside') {
        fullyRead = false
        report.unreadableFiles += 1
        continue
      }
      if (seen.has(file.canonical)) continue
      seen.add(file.canonical)
      if (file.kind === 'unreadable') {
        fullyRead = false
        report.unreadableFiles += 1
        continue
      }
      discovered.push({
        root,
        path: file.path,
        canonical: file.canonical,
        key: file.key,
        mtimeMs: file.mtimeMs
      })
      report.files += 1
    }
    if (fullyRead) completedRoots.push(root)
  }
  stopIfCancelled()
  if (input.scratchId !== undefined && discovered.length > 1)
    throw new ScratchObservation(
      'Antigravity found more than one file for the scratch conversation. Its conversation was kept.'
    )
  discovered.sort(
    (a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path)
  )
  const derived: DerivedDatabase[] = []
  const include = (data: DerivedDatabase) => {
    report.malformed += data.malformed
    if (data.incomplete) report.unreadableFiles += 1
    derived.push(data)
  }
  for (const item of discovered) {
    stopIfCancelled()
    let readingDatabase = false
    try {
      const saved = input.cache?.get(item.canonical, item.key)
      if (saved !== undefined) {
        const parsed = derivedSchema.safeParse(saved)
        if (parsed.success) {
          report.filesFromCache += 1
          if (parsed.data) include(parsed.data)
          continue
        }
      }
      // Re-stat only when the file will be read. A change while that
      // read runs fails the comparison below, so it is not cached.
      if ((await realpath(item.path)) !== item.canonical)
        throw new Error('Database changed during discovery')
      stopIfCancelled()
      const current = await fingerprint(item.canonical, true)
      stopIfCancelled()
      readingDatabase = true
      const data = await readDatabase(
        item.canonical,
        current.mtimeMs,
        stopIfCancelled
      )
      // A scratch database without usage tables is a layout Hyper cannot
      // read, never a conversation without usage.
      if (data === null && input.scratchId !== undefined)
        throw new Error('The scratch database has no usage tables')
      const after = await fingerprint(item.canonical, true)
      const stable = !data?.incomplete && after.key === current.key
      // A scratch delete may run only on a read that still describes this
      // file. A writer during the read used to return that partial view
      // and only skip the cache, which an empty view treats as no usage.
      if (input.scratchId !== undefined && !stable)
        throw new ScratchObservation(
          after.key === current.key
            ? 'The Antigravity scratch usage history is incomplete. Its conversation was kept.'
            : 'The Antigravity scratch usage history changed while it was read. Its conversation was kept.'
        )
      if (stable)
        input.cache?.set(
          item.canonical,
          current.key,
          data as unknown as JsonValue
        )
      else input.cache?.delete(item.canonical)
      if (data) include(data)
    } catch (cause) {
      stopIfCancelled()
      if (cause instanceof ScratchObservation) throw cause
      if (readingDatabase) report.failedFiles += 1
      else report.unreadableFiles += 1
      input.cache?.delete(item.canonical)
    }
  }
  stopIfCancelled()
  input.cache?.prune(
    path =>
      completedRoots.some(root => withinRoot(root, path)) && !seen.has(path)
  )
  const resolved = await resolveCandidates(
    derived,
    input.since,
    stopIfCancelled
  )
  stopIfCancelled()
  const since = input.since
  const records =
    since === undefined
      ? resolved.records
      : resolved.records.filter(record => record.timestampMs >= since)
  report.records = records.length
  report.duplicates = resolved.duplicates
  report.earliestAt = resolved.records.reduce<number | null>(
    (earliest, record) =>
      earliest === null
        ? record.timestampMs
        : Math.min(earliest, record.timestampMs),
    null
  )
  const elapsed = Math.round(performance.now() - started)
  report.durationMs = elapsed
  return { records, sources: [report] }
}
