import { readdir, stat } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { parallel, tryit } from 'radash'
import { z } from 'zod'
import { identifierSchema } from '../events/id.js'
import type { JsonValue } from '../events/json.js'
import { namedModelSchema } from '../events/model-name.js'
import { instantSchema } from '../events/schema.js'
import { HyperFailure, unreachable } from '../failure.js'
import { writeAtomic } from '../platform/file-io.js'
import { resolveModelName, type Settings } from '../providers/catalogue.js'
import type { ProviderEntry } from '../providers/registry.js'
import type { ReportLine } from '../providers/report.js'
import {
  type CachedFiles,
  cacheLoadSchema,
  HistoryCache
} from './history-cache.js'
import {
  type CacheCost,
  type HistorySpeed,
  historySpeedSchema,
  type PriceTable,
  requestCostUsd
} from './prices.js'

/**
 * The user's whole usage of a vendor, read from the vendor's own history
 * files on this computer, beside the part that ran through Hyper. Hyper
 * reads these files only when its caller asks: asking the user first is
 * the caller's job. The history covers only what the vendor still keeps
 * on disk: a vendor that deletes old files takes their usage with them.
 */

/** Token counts of one request, as the vendor reported them. */
export type HistoryTokens = {
  /** Includes cached reads and cache writes. */
  input: number
  cachedRead: number
  /** Total cache writes, both tiers. */
  cacheCreation: number
  /**
   * The part of `cacheCreation` written at the longer cache tier. Null when
   * the vendor reports only the total (Codex), so the split is unknown.
   */
  cacheCreationExtended: number | null
  /** Includes reasoning. */
  output: number
  /** A part of `output`. Null when the vendor does not report it. */
  reasoning: number | null
}

export type { HistorySpeed }

/** One request a reader found in a vendor history file. */
export type HistoryRecord = {
  timestampMs: number
  model: string
  /**
   * Optional pricing-table key when different from `model` (e.g. an effort
   * or routing variant). Displayed rows still group under `model`.
   */
  rateModel?: string | undefined
  /**
   * Optional vendor-reported USD cost for this request. When finite and
   * nonnegative, Hyper uses this directly instead of estimating from `prices`.
   */
  reportedCostUsd?: number | null | undefined
  /** The vendor's session or thread id; empty when the file names none. */
  vendorSessionId: string
  /** Every session id contributing a copy of this request, when merged. */
  vendorSessionIds?: readonly string[] | undefined
  /**
   * The session that spawned this one as a subagent, when the file says.
   * A fork is not a parent: it is a new thread of the user's own.
   */
  parentVendorSessionId: string | null
  tokens: HistoryTokens
  /**
   * The speed the vendor billed: fast mode costs more. Null when the file
   * does not record it for this request.
   */
  speed: HistorySpeed | null
  /**
   * False when the request ran where Hyper's prices do not apply, such as
   * a model provider other than the vendor's own.
   */
  priced: boolean
  /**
   * Records with the same key are one request copied more than once, and
   * count once. Null means the record has no copies to watch for.
   */
  dedupeKey: string | null
}

/** Reads one history file, line by line, in order. */
export type HistoryScanner<S> = {
  line: (text: string) => readonly HistoryRecord[]
  /** Lines or records the reader could not use, so far. */
  malformed: () => number
  /**
   * Requests read but held until a later line says how to count them,
   * so far. Absent means the reader holds none.
   */
  pending?: () => number
  /**
   * The scanner's state after the last line, as JSON with no message
   * text, so a file that grows is read on from where it stopped.
   */
  save: () => S
}

/** Read the finished JSONL for one owned scratch conversation with its normal scanner. */
export const readScratchHistory = async (
  path: string,
  source: HistoryFileReader,
  vendorSessionId: string
): Promise<readonly HistoryRecord[]> => {
  const before = await stat(path)
  const { file } = await HistoryCache.file(
    path,
    before,
    source,
    undefined,
    new AbortController().signal
  )
  const after = await stat(path)
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.mtimeMs !== after.mtimeMs ||
    file.read !== after.size ||
    file.malformed > 0 ||
    file.pending > 0 ||
    file.records.length === 0 ||
    file.records.some(
      record =>
        record.dedupeKey === null || record.vendorSessionId !== vendorSessionId
    )
  ) {
    throw new Error(
      'The scratch usage history is incomplete. Its transcript was kept.'
    )
  }
  return file.records
}

/** What a provider tells Hyper about its own history files. */
type UsageHistorySource<S extends JsonValue> = {
  /**
   * The folders searched, recursively, for `.jsonl` files. A request
   * found in more than one of them counts once, by its `dedupeKey`.
   */
  folders: readonly string[]
  /**
   * A line that contains none of these is skipped without parsing. Each
   * line the reader needs contains at least one.
   */
  markers: readonly string[]
  /**
   * The shape `save` returns. A kept state that fails it is not carried
   * on from: the file is read again from its start.
   */
  stateSchema: z.ZodType<S>
  /**
   * A scanner for one file: fresh, or carrying on from a state `save`
   * returned for the same file.
   */
  scanner: (saved?: S) => HistoryScanner<S>
  /**
   * The speed a session Hyper ran with these settings bills at, for its
   * requests whose file records none. Absent, or null, bills them as
   * standard.
   */
  sessionSpeed?: (settings: Settings) => HistorySpeed | null
  /** Absent: no request from this source is priced. */
  prices?: PriceTable
}

/**
 * Provider-owned derived records: values must be JSON, and get returns
 * undefined when the fingerprint does not match. A prune callback returning
 * true deletes that path. Without pruning, old paths remain in the cache file
 * but are not included in the history sum.
 */
/**
 * One whole file in the shared cache, keyed by size and mtime the way
 * `HistoryCache.file` keys a JSONL file. `state` is the reader's own JSON.
 * `head` is a second stamp when the records also depend on another file.
 */
export type HistoryFileCacheEntry = {
  size: number
  mtimeMs: number
  head: string
  state: JsonValue
}

export type HistoryRecordCache = {
  get: (path: string, fingerprint: string) => JsonValue | undefined
  set: (path: string, fingerprint: string, value: JsonValue) => void
  delete: (path: string) => void
  prune: (remove: (path: string) => boolean) => void
  /**
   * The size-and-mtime cache. Absent for a caller that only has
   * fingerprints. Entries live in the same file as the JSONL cache.
   */
  file?: {
    get: (path: string) => HistoryFileCacheEntry | undefined
    set: (path: string, entry: HistoryFileCacheEntry) => void
  }
}

/**
 * A source with its state type closed over, so sources with different
 * states sit in one list. The cache keeps each state as JSON; it is
 * parsed with the source's `stateSchema` before a scanner sees it.
 */
export type HistoryFileReader = {
  /** Provider-owned metadata reader, used for non-JSONL history. */
  readRecords?: (input: {
    since?: number
    signal: AbortSignal
    cache?: HistoryRecordCache
  }) => Promise<{
    records: HistoryRecord[]
    sources: RecordReaderSourceReport[]
  }>
  folders: readonly string[]
  markers: readonly string[]
  /** A scanner for a file read from its start. */
  fresh: () => HistoryScanner<JsonValue>
  /**
   * A scanner carrying on from a kept state, or null when the state fails
   * the source's schema and the file must be read from its start.
   */
  resume: (saved: JsonValue) => HistoryScanner<JsonValue> | null
  sessionSpeed: (settings: Settings) => HistorySpeed | null
  /** Absent: no request from this source is priced. */
  prices?: PriceTable
}

/** Close a provider-owned record reader over the existing provider hook. */
export const historyRecordReader = (
  readRecords: NonNullable<HistoryFileReader['readRecords']>,
  prices?: PriceTable
): HistoryFileReader => ({
  folders: [],
  markers: [],
  fresh: () => {
    throw new Error('Record readers do not scan JSONL files')
  },
  resume: () => null,
  sessionSpeed: () => null,
  readRecords,
  ...(prices === undefined ? {} : { prices })
})

/** Closes a source over its state type. */
export const historyFileReader = <S extends JsonValue>(
  source: UsageHistorySource<S>
): HistoryFileReader => ({
  folders: source.folders,
  markers: source.markers,
  fresh: () => source.scanner(),
  resume: saved => {
    const parsed = source.stateSchema.safeParse(saved)
    return parsed.success ? source.scanner(parsed.data) : null
  },
  sessionSpeed: settings => source.sessionSpeed?.(settings) ?? null,
  ...(source.prices === undefined ? {} : { prices: source.prices })
})

const count = z.number().int().nonnegative()

export const savedHistoryRecordSchema = z.object({
  timestampMs: z.number(),
  model: z.string().min(1),
  rateModel: z.string().optional(),
  reportedCostUsd: z.number().nonnegative().nullable().optional(),
  vendorSessionId: z.string().min(1),
  vendorSessionIds: z.array(z.string().min(1)).optional(),
  parentVendorSessionId: z.string().nullable(),
  tokens: z.object({
    input: count,
    cachedRead: count,
    cacheCreation: count,
    cacheCreationExtended: count.nullable(),
    output: count,
    reasoning: count.nullable()
  }),
  speed: historySpeedSchema.nullable(),
  priced: z.boolean(),
  dedupeKey: z.string().min(1)
}) satisfies z.ZodType<HistoryRecord>

export type SavedHistoryRecord = z.infer<typeof savedHistoryRecordSchema>

/** A calendar day, `YYYY-MM-DD`. */
const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u)

// What a row holds, whatever period it covers.
const rowFields = {
  provider: identifierSchema,
  model: z.string(),
  /** `model`'s name, from the provider's own mapping. */
  name: namedModelSchema,
  /** True when the request belongs to a session Hyper ran. */
  inHyper: z.boolean(),
  requests: count,
  tokens: z.object({
    /** Includes cached reads and cache writes. */
    input: count,
    cachedRead: count,
    cacheCreation: count,
    /** Includes reasoning. */
    output: count,
    /**
     * Null when the vendor does not report it for every request in the
     * row: a partial sum would read as the whole.
     */
    reasoning: count.nullable()
  }),
  /**
   * The estimated cost of the priced requests, from Hyper's price table.
   * Null when none of them is priced.
   */
  costUsd: z.number().nonnegative().nullable(),
  /** Requests whose model or counts Hyper has no price for. */
  unpricedRequests: count,
  /**
   * What caching cost and saved on this row's priced requests, in USD,
   * each request priced at its own rates. Caching is only on input; the
   * cached token counts are `tokens.cachedRead` and `tokens.cacheCreation`.
   */
  cache: z.object({
    /** What the cache reads cost. */
    readPaidUsd: z.number().nonnegative(),
    /** What the same read tokens would have cost as normal input. */
    readFullPriceUsd: z.number().nonnegative(),
    /** What writing to the cache cost, each tier at its own rate. */
    writePaidUsd: z.number().nonnegative(),
    /** What the written tokens would have cost as normal input. */
    writeFullPriceUsd: z.number().nonnegative(),
    /**
     * readFullPrice − readPaid − (writePaid − writeFullPrice): what caching
     * saved, net of what writing to the cache cost beyond normal input.
     */
    savingsUsd: z.number(),
    /** Requests none of this can be worked out for; never guessed. */
    unknownRequests: count
  })
}

const usageHistoryRowSchema = z.object({
  /** `YYYY-MM-DD` in the caller's time zone. */
  day: daySchema,
  ...rowFields
})

type UsageHistoryRow = z.infer<typeof usageHistoryRowSchema>

const usageHistoryHourRowSchema = z.object({
  /** The start of the clock hour, in the caller's time zone, as an instant. */
  hour: instantSchema,
  ...rowFields
})

type UsageHistoryHourRow = z.infer<typeof usageHistoryHourRowSchema>

type RowFields = Omit<UsageHistoryRow, 'day'>

/** How the read of one provider's history went. */
const usageHistorySourceReportSchema = z.object({
  provider: identifierSchema,
  folders: z.array(z.string()),
  /** False when none of the folders exists. */
  found: z.boolean(),
  /**
   * Folders that exist but could not be listed. Their files are left out
   * of this read, and Hyper's cache of them is kept.
   */
  unlistedFolders: count,
  files: count,
  /** Files skipped because they were last written before `since`. */
  filesSkipped: count,
  /** Files unchanged since the last read, taken from Hyper's cache. */
  filesFromCache: count,
  /** Files the system would not let Hyper read: an error with a code. */
  unreadableFiles: count,
  /** Files whose read failed with any other error. */
  failedFiles: count,
  records: count,
  /** Copies of a request already counted. */
  duplicates: count,
  malformed: count,
  /**
   * Requests read but still held, unbilled, at the end of their file,
   * waiting for a line that says how to count them.
   */
  pending: count,
  /**
   * The earliest request in the files read, before `since` is applied;
   * null when there is none. The vendor keeps only what is still on
   * disk, so its history starts here even when `since` is earlier.
   */
  earliestAt: instantSchema.nullable(),
  /**
   * Where this provider's costs come from: who keeps its price table and
   * the day its rows were read. Null when it has none, so nothing it read
   * is priced. A model without a price is never guessed.
   */
  pricing: z
    .object({
      source: z.string().min(1),
      asOf: daySchema
    })
    .nullable(),
  durationMs: count
})

export type UsageHistorySourceReport = z.infer<
  typeof usageHistorySourceReportSchema
>

/**
 * What a provider-owned record reader reports for a source. Hyper adds
 * `pricing` from the reader's own `prices`.
 */
export type RecordReaderSourceReport = Omit<UsageHistorySourceReport, 'pricing'>

/**
 * The user's usage as the vendors' own history files hold it. It
 * covers what each vendor still keeps on disk: see each source's
 * `earliestAt`.
 */
export const usageHistorySchema = z.object({
  /** Some available history could not be read or attributed. */
  incomplete: z.boolean().optional(),
  timeZone: z.string(),
  /** Requests before this instant are left out. Null reads everything. */
  since: instantSchema.nullable(),
  rows: z.array(usageHistoryRowSchema),
  /**
   * The last 24 hours by clock hour in `timeZone`: the same rows, keyed by
   * the hour's start. Nothing older is kept by the hour.
   */
  hourly: z.object({
    /**
     * Every hour covered, by its first instant, oldest first: the hour
     * that held this instant 24 hours ago through the current one, so 25.
     * Only requests of the last 24 hours count, so the first and last
     * hours are partial. Each is an hour of real time, except on a day a
     * zone's clocks move by half an hour; a clock label that repeats when
     * clocks go back is two hours. An hour with no requests has no rows.
     */
    hours: z.array(instantSchema),
    rows: z.array(usageHistoryHourRowSchema)
  }),
  sources: z.array(usageHistorySourceReportSchema),
  /** How Hyper's cache in use was loaded from its file. */
  cache: z.object({
    load: cacheLoadSchema,
    /** Entries in the file left out for not being an entry's shape. */
    droppedEntries: count
  }),
  /** Writes of the cache file that failed since the last one that worked. */
  cacheWriteFailures: count,
  durationMs: count
})

/**
 * The user's usage, as the vendors' own history files hold it.
 *
 * @useDeclaredType
 */
export type UsageHistory = z.infer<typeof usageHistorySchema>

// Files in flight at once. Most are a stat and a cache hit: the more there
// are in flight, the more of their answers one turn of a busy host's event
// loop collects. Files actually read stay at four at once, which a cold read
// of every file needs to keep the disk from thrashing.
const fileConcurrency = 64
const readConcurrency = 4

/** Runs at most `limit` of the work given to it at once. */
const limiter = (limit: number) => {
  let active = 0
  const waiting: (() => void)[] = []
  return async <T>(work: () => Promise<T>): Promise<T> => {
    while (active >= limit)
      await new Promise<void>(resolve => waiting.push(resolve))
    active += 1
    try {
      return await work()
    } finally {
      active -= 1
      waiting.shift()?.()
    }
  }
}

// en-CA formats as YYYY-MM-DD. Days are cached per quarter hour so most
// records skip Intl; a slot that crosses midnight is formatted exactly.
const dayFormatter = (timeZone: string): ((ms: number) => string) => {
  const [error, format] = tryit(
    () =>
      new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      })
  )()
  if (error !== undefined || format === undefined) {
    throw new HyperFailure('invalid-request', 'The time zone is not valid.', {
      cause: timeZone
    })
  }
  const slotMs = 15 * 60 * 1000
  const slots = new Map<number, string | null>()
  // The slot's day, or null when the slot crosses midnight.
  const slotDay = (slot: number): string | null => {
    const known = slots.get(slot)
    if (known !== undefined) return known
    const first = format.format(new Date(slot * slotMs))
    const last = format.format(new Date((slot + 1) * slotMs - 1))
    const day = first === last ? first : null
    slots.set(slot, day)
    return day
  }
  return ms => slotDay(Math.floor(ms / slotMs)) ?? format.format(new Date(ms))
}

const quarterMs = 15 * 60 * 1000
const dayMs = 24 * 60 * 60 * 1000

/**
 * The clock hours in `timeZone` from the one that held `now − 24h`
 * through the one holding `now`, each keyed by its first instant. Every
 * time zone's offset is a whole number of quarter hours, so a quarter
 * hour lies inside one clock hour: a run of quarter hours with the same
 * local date, hour and offset is one clock hour, so an hour repeated
 * when clocks go back is a second run.
 */
const hourClock = (timeZone: string, now: number) => {
  const label = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'longOffset'
  })
  const since = now - dayMs
  // Back far enough to see where the first hour starts.
  const first = Math.floor(since / quarterMs) - 8
  const last = Math.floor(now / quarterMs)
  const starts = Array.from(
    { length: last - first + 1 },
    (_, i) => first + i
  ).reduce<{ previous: string | null; start: number; list: number[] }>(
    (acc, quarter) => {
      const at = quarter * quarterMs
      const current = label.format(at)
      const start = current !== acc.previous ? at : acc.start
      acc.list.push(start)
      return { previous: current, start, list: acc.list }
    },
    { previous: null, start: first * quarterMs, list: [] }
  ).list
  const startOf = (ms: number): number =>
    starts[Math.floor(ms / quarterMs) - first] ?? ms
  const sinceQuarter = Math.floor(since / quarterMs)
  const hours = Array.from(
    { length: last - sinceQuarter + 1 },
    (_, i) => sinceQuarter + i
  ).reduce<number[]>((acc, quarter) => {
    const hour = startOf(quarter * quarterMs)
    if (acc.at(-1) !== hour) acc.push(hour)
    return acc
  }, [])
  return {
    hours,
    /** The hour's start, or null outside the last 24 hours. */
    hourOf: (ms: number): number | null =>
      ms < since || ms > now ? null : startOf(ms)
  }
}

/** What listing one history folder found. */
type FolderListing =
  | { kind: 'missing' }
  | { kind: 'unlisted' }
  | { kind: 'listed'; files: string[] }

const codeOf = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined

const pathOf = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'path' in error
    ? error.path
    : undefined

// Only the folder itself missing means it is not there. Any other error,
// a subfolder removed mid-walk included, leaves the folder unlisted. The
// walk lists a level's folders at once: a recursive readdir lists them one
// by one, and with thousands of folders each waited its own turn of a busy
// host's event loop.
const listHistoryFiles = async (folder: string): Promise<FolderListing> => {
  const files: string[] = []
  let level = [folder]
  let failure: unknown
  while (level.length > 0 && failure === undefined) {
    const listed = await parallel(fileConcurrency, level, async directory => {
      const [error, entries] = await tryit(() =>
        readdir(directory, { withFileTypes: true })
      )()
      failure ??= error
      return entries ?? []
    })
    level = []
    for (const entries of listed)
      for (const entry of entries) {
        const path = join(entry.parentPath, entry.name)
        if (entry.isDirectory()) level.push(path)
        else if (entry.isFile() && entry.name.endsWith('.jsonl'))
          files.push(path)
      }
  }
  if (failure !== undefined)
    return codeOf(failure) === 'ENOENT' && pathOf(failure) === folder
      ? { kind: 'missing' }
      : { kind: 'unlisted' }
  return { kind: 'listed', files: files.sort() }
}

/** A session Hyper ran: its provider, every vendor id, its settings. */
export type HyperVendorSession = {
  provider: string
  vendorIds: readonly string[]
  settings: Settings
  /** Usage preserved before Hyper deletes an owned summarizer conversation. */
  usage?: readonly SavedHistoryRecord[] | undefined
}

type Held = {
  provider: string
  record: HistoryRecord
  /** The Hyper session that ran the request, if one did. */
  owner: HyperVendorSession | null
}

// Copies of one request keep the highest count of each channel (Claude
// repeats a message's usage per content block, growing as it streams),
// the earliest time, a speed any copy records, and are Hyper's when any
// copy is.
const mergeCopy = (
  held: Held,
  next: HistoryRecord,
  owner: HyperVendorSession | null
) => {
  const a = held.record.tokens
  const b = next.tokens
  const aCost =
    typeof held.record.reportedCostUsd === 'number' &&
    Number.isFinite(held.record.reportedCostUsd) &&
    held.record.reportedCostUsd >= 0
      ? held.record.reportedCostUsd
      : null
  const bCost =
    typeof next.reportedCostUsd === 'number' &&
    Number.isFinite(next.reportedCostUsd) &&
    next.reportedCostUsd >= 0
      ? next.reportedCostUsd
      : null
  const rateModel = held.record.rateModel ?? next.rateModel
  const hasReportedCost =
    held.record.reportedCostUsd !== undefined ||
    next.reportedCostUsd !== undefined
  held.record = {
    ...held.record,
    ...(rateModel === undefined ? {} : { rateModel }),
    ...(hasReportedCost
      ? {
          reportedCostUsd:
            aCost === null && bCost === null
              ? null
              : Math.max(aCost ?? 0, bCost ?? 0)
        }
      : {}),
    ...(held.record.vendorSessionIds || next.vendorSessionIds
      ? {
          vendorSessionIds: [
            ...new Set([
              held.record.vendorSessionId,
              ...(held.record.vendorSessionIds ?? []),
              next.vendorSessionId,
              ...(next.vendorSessionIds ?? [])
            ])
          ]
        }
      : {}),
    timestampMs: Math.min(held.record.timestampMs, next.timestampMs),
    speed: held.record.speed ?? next.speed,
    priced: held.record.priced && next.priced,
    tokens: {
      input: Math.max(a.input, b.input),
      cachedRead: Math.max(a.cachedRead, b.cachedRead),
      cacheCreation: Math.max(a.cacheCreation, b.cacheCreation),
      cacheCreationExtended:
        a.cacheCreationExtended === null || b.cacheCreationExtended === null
          ? null
          : Math.max(a.cacheCreationExtended, b.cacheCreationExtended),
      output: Math.max(a.output, b.output),
      reasoning:
        a.reasoning === null && b.reasoning === null
          ? null
          : Math.max(a.reasoning ?? 0, b.reasoning ?? 0)
    }
  }
  held.owner ??= owner
}

type RequestPrice = { costUsd: number | null; cache: CacheCost | null }

// Priced per request: OpenAI's long-context rates and Haiku 5.5's prompt
// bands depend on one request's input, never a row's sum.
const priceOf = (
  held: Held,
  speed: HistorySpeed,
  prices: PriceTable | undefined
): RequestPrice => {
  const { record } = held
  const t = record.tokens
  if (
    typeof record.reportedCostUsd === 'number' &&
    Number.isFinite(record.reportedCostUsd) &&
    record.reportedCostUsd >= 0
  ) {
    return { costUsd: record.reportedCostUsd, cache: null }
  }
  if (!record.priced || prices === undefined) {
    return { costUsd: null, cache: null }
  }
  return requestCostUsd({
    prices: prices.rows,
    model: record.rateModel ?? record.model,
    tokens: {
      input: t.input,
      cachedRead: t.cachedRead,
      cacheCreation: t.cacheCreation,
      cacheCreationExtended: t.cacheCreationExtended,
      output: t.output,
      reasoning: t.reasoning,
      total: t.input + t.output
    },
    speed
  })
}

// A row's period, built only when the row is new.
const dayPeriod = (day: string) => ({ day })
const hourPeriod = (hour: number) => ({ hour })

const addRow = <Value extends string | number, Period>(
  rows: Map<string, RowFields & Period>,
  value: Value,
  periodOf: (value: Value) => Period,
  held: Held,
  price: RequestPrice,
  parseModelId: ProviderEntry['parseModelId'],
  report: ReportLine | undefined
) => {
  const { record, provider } = held
  const inHyper = held.owner !== null
  const t = record.tokens
  const key = JSON.stringify([value, provider, record.model, inHyper])
  const row = rows.get(key) ?? {
    ...periodOf(value),
    provider,
    model: record.model,
    name: resolveModelName(record.model, parseModelId, report),
    inHyper,
    requests: 0,
    tokens: {
      input: 0,
      cachedRead: 0,
      cacheCreation: 0,
      output: 0,
      // Unknown from the first request whose reasoning is unknown on.
      reasoning: t.reasoning === null ? null : 0
    },
    costUsd: null,
    unpricedRequests: 0,
    cache: {
      readPaidUsd: 0,
      readFullPriceUsd: 0,
      writePaidUsd: 0,
      writeFullPriceUsd: 0,
      savingsUsd: 0,
      unknownRequests: 0
    }
  }
  rows.set(key, row)
  row.requests += 1
  row.tokens.input += t.input
  row.tokens.cachedRead += t.cachedRead
  row.tokens.cacheCreation += t.cacheCreation
  row.tokens.output += t.output
  row.tokens.reasoning =
    t.reasoning === null || row.tokens.reasoning === null
      ? null
      : row.tokens.reasoning + t.reasoning
  const { costUsd: cost, cache } = price
  if (cost === null) row.unpricedRequests += 1
  else row.costUsd = (row.costUsd ?? 0) + cost
  if (cache === null) {
    row.cache.unknownRequests += 1
    return
  }
  row.cache.readPaidUsd += cache.readPaid
  row.cache.readFullPriceUsd += cache.readFullPrice
  row.cache.writePaidUsd += cache.writePaid
  row.cache.writeFullPriceUsd += cache.writeFullPrice
  row.cache.savingsUsd +=
    cache.readFullPrice -
    cache.readPaid -
    (cache.writePaid - cache.writeFullPrice)
}

export type UsageHistoryReadInput = {
  /** Each provider's history files, paired with the provider's id. */
  sources: readonly {
    providerId: string
    source: HistoryFileReader
    /** The provider's model id reader, from its entry. */
    parseModelId: ProviderEntry['parseModelId']
  }[]
  /**
   * The sessions Hyper ran. Their requests, and their subagents', are
   * marked `inHyper`.
   */
  hyperSessions: Iterable<HyperVendorSession>
  timeZone: string
  since?: number
  /** The end of the last 24 hours. Defaults to the time of the read. */
  now?: number
}

/** The `provider:id` key a vendor session is known by here. */
type VendorKey = `${string}:${string}`

const vendorKey = (provider: string, vendorId: string): VendorKey =>
  `${provider}:${vendorId}`

/**
 * Reads each source's history files and sums the requests by day (in
 * `timeZone`), provider, model and whether a Hyper session ran them.
 * Each request counts once: copies are merged by their key, and Hyper's
 * own session log is never added on top. `signal` stops the read between
 * files and between a file's chunks; a file stopped part-way keeps its
 * cached entry. `onChange` is told whenever the cache changes.
 */
const readWith = async (
  input: UsageHistoryReadInput,
  cache: CachedFiles,
  control: {
    signal: AbortSignal
    onChange: () => void
    report?: ReportLine | undefined
  }
): Promise<Omit<UsageHistory, 'cache' | 'cacheWriteFailures'>> => {
  const { signal, onChange } = control
  const yieldBatch = HistoryCache.batchYield(() =>
    HistoryCache.throwIfCancelled(signal)
  )
  const started = performance.now()
  const dayOf = dayFormatter(input.timeZone)
  const clock = hourClock(input.timeZone, input.now ?? Date.now())
  const since = input.since ?? null
  const ours = new Map<VendorKey, HyperVendorSession>()
  const preserved = new Map<string, SavedHistoryRecord[]>()
  for (const session of input.hyperSessions) {
    for (const id of session.vendorIds)
      ours.set(vendorKey(session.provider, id), session)
    if (session.usage === undefined) continue
    const records = preserved.get(session.provider) ?? []
    for (const record of session.usage) records.push(record)
    preserved.set(session.provider, records)
  }
  const kept = cache.files
  const reads = limiter(readConcurrency)
  const rows = new Map<string, UsageHistoryRow>()
  const hourRows = new Map<string, UsageHistoryHourRow>()
  const add = (
    held: Held,
    speed: HistorySpeed,
    parseModelId: ProviderEntry['parseModelId'],
    prices: PriceTable | undefined
  ) => {
    const price = priceOf(held, speed, prices)
    const ms = held.record.timestampMs
    addRow(
      rows,
      dayOf(ms),
      dayPeriod,
      held,
      price,
      parseModelId,
      control.report
    )
    const hour = clock.hourOf(ms)
    if (hour !== null)
      addRow(
        hourRows,
        hour,
        hourPeriod,
        held,
        price,
        parseModelId,
        control.report
      )
  }
  const sources: UsageHistorySourceReport[] = []
  for (const { providerId, source, parseModelId } of input.sources) {
    const sourceStarted = performance.now()
    const pricing =
      source.prices === undefined
        ? null
        : { source: source.prices.source, asOf: source.prices.asOf }
    const report: UsageHistorySourceReport = {
      provider: providerId,
      folders: [...source.folders],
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
      pricing,
      durationMs: 0
    }
    // A session's own requests, and its subagents', are Hyper's.
    const ownerOf = (record: HistoryRecord): HyperVendorSession | null => {
      for (const id of [
        record.vendorSessionId,
        ...(record.vendorSessionIds ?? [])
      ]) {
        const owner = ours.get(vendorKey(providerId, id))
        if (owner) return owner
      }
      return record.parentVendorSessionId === null
        ? null
        : (ours.get(vendorKey(providerId, record.parentVendorSessionId)) ??
            null)
    }
    const keyed = new Map<string, Held>()
    const unkeyed: Held[] = []
    const onRecord = (record: HistoryRecord) => {
      const owner = ownerOf(record)
      if (record.dedupeKey === null) {
        unkeyed.push({ provider: providerId, record, owner })
        return
      }
      const held = keyed.get(record.dedupeKey)
      if (held === undefined) {
        keyed.set(record.dedupeKey, { provider: providerId, record, owner })
        return
      }
      report.duplicates += 1
      mergeCopy(held, record, owner)
    }
    const evict = (folder: string, seen: ReadonlySet<string>) => {
      for (const path of Object.keys(kept)) {
        if (path.startsWith(`${folder}${sep}`) && !seen.has(path)) {
          delete kept[path]
          onChange()
        }
      }
    }
    const addPreserved = async () => {
      for (const record of preserved.get(providerId) ?? []) {
        const pause = yieldBatch()
        if (pause !== undefined) await pause
        if (since !== null && record.timestampMs < since) continue
        report.earliestAt = Math.min(
          report.earliestAt ?? record.timestampMs,
          record.timestampMs
        )
        onRecord(record)
      }
    }
    if (source.readRecords !== undefined) {
      HistoryCache.throwIfCancelled(signal)
      const prefix = `record:${providerId}:`
      const keyOf = (path: string) => `${prefix}${path}`
      const result = await source.readRecords({
        ...(since === null ? {} : { since }),
        signal,
        cache: {
          get: (path, fingerprint) => {
            const found = kept[keyOf(path)]
            return found?.head === fingerprint ? found.state : undefined
          },
          set: (path, fingerprint, value) => {
            kept[keyOf(path)] = {
              size: 0,
              mtimeMs: 0,
              head: fingerprint,
              tail: '',
              read: 0,
              state: value,
              malformed: 0,
              pending: 0,
              records: []
            }
            onChange()
          },
          delete: path => {
            if (keyOf(path) in kept) {
              delete kept[keyOf(path)]
              onChange()
            }
          },
          file: {
            get: path => {
              const found = kept[keyOf(path)]
              if (found === undefined) return undefined
              return {
                size: found.size,
                mtimeMs: found.mtimeMs,
                head: found.head,
                state: found.state
              }
            },
            set: (path, entry) => {
              // Records stay in `state`. The packed rows drop fields a
              // record reader needs, such as a vendor-reported cost.
              kept[keyOf(path)] = {
                size: entry.size,
                mtimeMs: entry.mtimeMs,
                head: entry.head,
                tail: '',
                read: entry.size,
                state: entry.state,
                malformed: 0,
                pending: 0,
                records: []
              }
              onChange()
            }
          },
          prune: remove => {
            for (const key of Object.keys(kept)) {
              if (key.startsWith(prefix) && remove(key.slice(prefix.length))) {
                delete kept[key]
                onChange()
              }
            }
          }
        }
      })
      HistoryCache.throwIfCancelled(signal)
      for (const record of result.records) {
        const pause = yieldBatch()
        if (pause !== undefined) await pause
        onRecord(record)
      }
      await addPreserved()
      for (const held of [...keyed.values(), ...unkeyed]) {
        const pause = yieldBatch()
        if (pause !== undefined) await pause
        report.records += 1
        add(held, held.record.speed ?? 'standard', parseModelId, source.prices)
      }
      const first = result.sources[0]
      if (first !== undefined) {
        first.records = report.records
        first.duplicates += report.duplicates
      }
      sources.push(...result.sources.map(read => ({ ...read, pricing })))
      continue
    }
    for (const folder of source.folders) {
      HistoryCache.throwIfCancelled(signal)
      const listing = await listHistoryFiles(folder)
      // A folder that is gone takes its files out of the cache. One that
      // could not be listed keeps them for the next read.
      switch (listing.kind) {
        case 'missing':
          evict(folder, new Set())
          break
        case 'unlisted':
          report.found = true
          report.unlistedFolders += 1
          break
        case 'listed': {
          report.found = true
          // Files read, and files kept although they could not be read now.
          const seen = new Set<string>()
          report.files += listing.files.length
          await parallel(fileConcurrency, listing.files, async path => {
            if (signal.aborted) return
            const cached = kept[path]
            const [statError, info] = await tryit(() => stat(path))()
            if (statError !== undefined || info === undefined) {
              report.unreadableFiles += 1
              seen.add(path)
              return
            }
            if (
              cached === undefined &&
              since !== null &&
              info.mtimeMs < since
            ) {
              report.filesSkipped += 1
              return
            }
            const [error, read] = await tryit(() =>
              reads(() => HistoryCache.file(path, info, source, cached, signal))
            )()
            if (signal.aborted) return
            seen.add(path)
            if (error !== undefined || read === undefined) {
              // A system error carries a code; anything else is Hyper's own.
              if (typeof codeOf(error) === 'string') report.unreadableFiles += 1
              else report.failedFiles += 1
              return
            }
            if (read.reused) report.filesFromCache += 1
            else {
              kept[path] = read.file
              onChange()
            }
            report.malformed += read.file.malformed
            report.pending += read.file.pending
            for (const record of read.file.records) {
              const pause = yieldBatch()
              if (pause !== undefined) await pause
              if (
                report.earliestAt === null ||
                record.timestampMs < report.earliestAt
              ) {
                report.earliestAt = record.timestampMs
              }
              if (since === null || record.timestampMs >= since)
                onRecord(record)
            }
          })
          // Nothing leaves the cache on a read that was stopped.
          HistoryCache.throwIfCancelled(signal)
          evict(folder, seen)
          break
        }
        default:
          unreachable(listing)
      }
    }
    await addPreserved()
    const speedOf = (held: Held): HistorySpeed =>
      held.record.speed ??
      (held.owner === null ? null : source.sessionSpeed(held.owner.settings)) ??
      'standard'
    for (const held of [...keyed.values(), ...unkeyed]) {
      const pause = yieldBatch()
      if (pause !== undefined) await pause
      report.records += 1
      add(held, speedOf(held), parseModelId, source.prices)
    }
    report.durationMs = Math.round(performance.now() - sourceStarted)
    sources.push(report)
  }
  return {
    timeZone: input.timeZone,
    incomplete: sources.some(
      source =>
        source.unlistedFolders > 0 ||
        source.unreadableFiles > 0 ||
        source.failedFiles > 0 ||
        source.malformed > 0
    ),
    since,
    rows: [...rows.values()].sort(
      (a, b) =>
        a.day.localeCompare(b.day) ||
        a.provider.localeCompare(b.provider) ||
        a.model.localeCompare(b.model) ||
        Number(a.inHyper) - Number(b.inHyper)
    ),
    hourly: {
      hours: clock.hours,
      rows: [...hourRows.values()].sort(
        (a, b) =>
          a.hour - b.hour ||
          a.provider.localeCompare(b.provider) ||
          a.model.localeCompare(b.model) ||
          Number(a.inHyper) - Number(b.inHyper)
      )
    },
    sources,
    durationMs: Math.round(performance.now() - started)
  }
}

type UsageHistoryReader = {
  /** Refused once `close` has been called. */
  read: (input: UsageHistoryReadInput) => Promise<UsageHistory>
  /**
   * Stops a running read, which rejects as cancelled, then writes what is
   * not yet on disk. Every later call returns the same promise.
   */
  close: () => Promise<void>
}

// With no read for this long, the cache is written and dropped from memory.
const idleMs = 10 * 60_000

/**
 * The usage history reader a long-lived process owns. The parsed cache
 * stays in memory between reads, one read runs at a time, the cache file
 * is written at most every `writeEveryMs`, and after ten minutes with no
 * read the cache is written and dropped from memory.
 */
export const createUsageHistory = (options: {
  /** The file the derived cache is kept in. */
  cacheFile: string
  writeEveryMs?: number
  report?: ReportLine
}): UsageHistoryReader => {
  const writeEveryMs = options.writeEveryMs ?? 3 * 60_000
  const closing = new AbortController()
  const held: {
    cache: CachedFiles | null
    load: UsageHistory['cache']
    writeFailures: number
    dirty: boolean
    lastWriteAt: number
    writeTimer: ReturnType<typeof setTimeout> | null
    idleTimer: ReturnType<typeof setTimeout> | null
    queue: Promise<unknown>
    closed: Promise<void> | null
  } = {
    cache: null,
    load: { load: 'missing', droppedEntries: 0 },
    writeFailures: 0,
    dirty: false,
    lastWriteAt: 0,
    writeTimer: null,
    idleTimer: null,
    queue: Promise.resolve(),
    closed: null
  }
  // One thing at a time: a read, a write, or dropping the cache.
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const next = held.queue.then(work, work)
    held.queue = next.catch(() => undefined)
    return next
  }
  const flush = async (): Promise<void> => {
    if (held.writeTimer !== null) clearTimeout(held.writeTimer)
    held.writeTimer = null
    const cache = held.cache
    if (!held.dirty || cache === null) return
    held.dirty = false
    held.lastWriteAt = Date.now()
    const [error] = await tryit(async () =>
      writeAtomic(options.cacheFile, await HistoryCache.text(cache))
    )()
    if (error === undefined) {
      held.writeFailures = 0
      return
    }
    // A failed write is tried again at the next chance. One line per run
    // of failures, the error's code only: never a path or a message.
    held.dirty = true
    held.writeFailures += 1
    if (held.writeFailures === 1) {
      const code = codeOf(error)
      options.report?.(
        `hyper usage: the history cache write failed (reason=write-failed, code=${typeof code === 'string' ? code : 'none'})`
      )
    }
  }
  // The write is queued after the read that asked for it, which returns
  // without waiting for it.
  const scheduleWrite = (): void => {
    if (!held.dirty || held.writeTimer !== null) return
    const wait = Math.max(0, held.lastWriteAt + writeEveryMs - Date.now())
    held.writeTimer = setTimeout(() => void enqueue(flush), wait)
    held.writeTimer.unref()
  }
  const resetIdle = () => {
    if (held.idleTimer !== null) clearTimeout(held.idleTimer)
    held.idleTimer = setTimeout(
      () =>
        void enqueue(async () => {
          await flush()
          held.cache = null
        }),
      idleMs
    )
    held.idleTimer.unref()
  }
  return {
    read: input => {
      if (closing.signal.aborted)
        return Promise.reject(HistoryCache.cancelled())
      return enqueue(async () => {
        HistoryCache.throwIfCancelled(closing.signal)
        if (held.cache === null) {
          const loaded = await HistoryCache.read(
            options.cacheFile,
            closing.signal
          )
          held.cache = { files: loaded.files }
          held.load = {
            load: loaded.load,
            droppedEntries: loaded.droppedEntries
          }
        }
        const history = await readWith(input, held.cache, {
          signal: closing.signal,
          onChange: () => {
            held.dirty = true
          },
          report: options.report
        })
        scheduleWrite()
        resetIdle()
        return {
          ...history,
          cache: held.load,
          cacheWriteFailures: held.writeFailures
        }
      })
    },
    close: () => {
      closing.abort()
      held.closed ??= enqueue(async () => {
        if (held.idleTimer !== null) clearTimeout(held.idleTimer)
        held.idleTimer = null
        await flush()
      })
      return held.closed
    }
  }
}
