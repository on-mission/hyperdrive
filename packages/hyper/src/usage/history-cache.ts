import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import {
  setImmediate as nextTurn,
  setImmediate as yieldToHost
} from 'node:timers/promises'
import { objectify, tryit } from 'radash'
import { z } from 'zod'
import { type JsonValue, jsonValueSchema } from '../events/json.js'
import { HyperFailure } from '../failure.js'
import type {
  HistoryFileReader,
  HistoryRecord,
  HistoryScanner,
  HistorySpeed
} from './history.js'

/**
 * Hyper's incremental cache of vendor history files: the records derived
 * from each file and where reading stopped, so an unchanged file is not
 * read again and a grown one is read on. Never message text.
 *
 * The cache is derived: a file or an entry that fails its schema is
 * treated as absent, and the history files are read again.
 *
 * In memory each entry holds its records, unpacked once when the cache
 * file is read. On disk the records are packed into rows. Reading yields
 * after about 10 ms of unpacking work, while packing yields periodically.
 * Parsing the whole file with `JSON.parse` is synchronous.
 */

// A row stores a speed as its index here. The order is the file format:
// change it only with `cacheVersion`.
const speeds = [
  'standard',
  'fast',
  'ultrafast'
] as const satisfies readonly HistorySpeed[]

const speedIndex = objectify(
  speeds,
  speed => speed,
  speed => speeds.indexOf(speed)
)

/**
 * One record, compact. Model, session and parent are indexes into the
 * entry's `names`; parent, reasoning and speed are -1 when absent; speed
 * is an index into `speeds`.
 */
type CachedRow = [
  timestampMs: number,
  model: number,
  vendorSessionId: number,
  parentVendorSessionId: number,
  input: number,
  cachedRead: number,
  cacheCreation: number,
  cacheCreationExtended: number,
  output: number,
  reasoning: number,
  dedupeKey: string | null,
  speed: number,
  priced: boolean
]

const count = z.number().int().nonnegative()

// An entry's fields besides its records, the same in memory and on disk.
const entryFieldsSchema = z.object({
  size: count,
  mtimeMs: z.number(),
  /** A hash of the file's first bytes, to tell a rewrite from growth. */
  head: z.string(),
  /** A hash of the last consumed bytes, to detect a changed prefix. */
  tail: z.string(),
  /** Bytes read, up to the end of the last complete line. */
  read: count,
  /** The scanner's saved state, parsed by its source before it is used. */
  state: jsonValueSchema,
  malformed: count,
  /** Requests the scanner still held, unbilled, where reading stopped. */
  pending: count
})

// An entry as the cache file holds it. Each row is checked once, as it
// is unpacked.
const storedFileSchema = entryFieldsSchema.extend({
  /** Model and session names the rows point into. */
  names: z.array(z.string()),
  rows: z.array(z.unknown())
})

type StoredFile = z.infer<typeof storedFileSchema>

/** What Hyper keeps of one history file, its records unpacked. */
type CachedFile = z.infer<typeof entryFieldsSchema> & {
  records: readonly HistoryRecord[]
}

/** Each history file's entry, by path. */
export type CachedFiles = { files: Record<string, CachedFile> }

// Raised whenever an entry's stored shape changes, a scanner state's
// included: an older file is then read as empty.
const cacheVersion = 10

const cacheFileSchema = z.object({
  version: z.literal(cacheVersion),
  files: z.record(z.string(), z.unknown())
})

const packRecords = (
  records: readonly HistoryRecord[]
): { names: string[]; rows: CachedRow[] } => {
  const names: string[] = []
  const index = new Map<string, number>()
  const indexOf = (name: string) => {
    const known = index.get(name)
    if (known !== undefined) return known
    index.set(name, names.length)
    return names.push(name) - 1
  }
  const rows = records.map(
    (record): CachedRow => [
      record.timestampMs,
      indexOf(record.model),
      indexOf(record.vendorSessionId),
      record.parentVendorSessionId === null
        ? -1
        : indexOf(record.parentVendorSessionId),
      record.tokens.input,
      record.tokens.cachedRead,
      record.tokens.cacheCreation,
      record.tokens.cacheCreationExtended ?? -1,
      record.tokens.output,
      record.tokens.reasoning ?? -1,
      record.dedupeKey,
      record.speed === null ? -1 : speedIndex[record.speed],
      record.priced
    ]
  )
  return { names, rows }
}

// Safe integers, as zod's int() accepts.
const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0
const isCountOrAbsent = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= -1

/**
 * Whether a value is a `CachedRow`, checked by hand: a cache holds hundreds
 * of thousands of rows, and a schema parse of each took most of a load.
 */
const isCachedRow = (value: unknown): value is CachedRow =>
  Array.isArray(value) &&
  value.length === 13 &&
  typeof value[0] === 'number' &&
  Number.isFinite(value[0]) &&
  isCount(value[1]) &&
  isCount(value[2]) &&
  isCountOrAbsent(value[3]) &&
  isCount(value[4]) &&
  isCount(value[5]) &&
  isCount(value[6]) &&
  isCountOrAbsent(value[7]) &&
  isCount(value[8]) &&
  isCountOrAbsent(value[9]) &&
  (value[10] === null || typeof value[10] === 'string') &&
  isCountOrAbsent(value[11]) &&
  typeof value[12] === 'boolean'

/**
 * The row's record, or null when it is not a row's shape or an index
 * points outside the entry.
 */
const unpackRow = (
  value: unknown,
  names: readonly string[]
): HistoryRecord | null => {
  if (!isCachedRow(value)) return null
  const [
    timestampMs,
    model,
    vendorSessionId,
    parent,
    input,
    cachedRead,
    cacheCreation,
    cacheCreationExtended,
    output,
    reasoning,
    dedupeKey,
    speed,
    priced
  ] = value
  const modelName = names[model]
  const sessionName = names[vendorSessionId]
  const parentName = parent === -1 ? null : names[parent]
  const speedName = speed === -1 ? null : speeds[speed]
  if (
    modelName === undefined ||
    sessionName === undefined ||
    parentName === undefined ||
    speedName === undefined
  ) {
    return null
  }
  return {
    timestampMs,
    model: modelName,
    vendorSessionId: sessionName,
    parentVendorSessionId: parentName,
    tokens: {
      input,
      cachedRead,
      cacheCreation,
      cacheCreationExtended:
        cacheCreationExtended === -1 ? null : cacheCreationExtended,
      output,
      reasoning: reasoning === -1 ? null : reasoning
    },
    dedupeKey,
    speed: speedName,
    priced
  }
}

// The entry with every row unpacked, or null when any row does not
// unpack: a corrupt entry is dropped whole, and that file is read again.
const entryOf = (value: unknown): CachedFile | null => {
  const parsed = storedFileSchema.safeParse(value)
  if (!parsed.success) return null
  const { names, rows, ...fields } = parsed.data
  const records: HistoryRecord[] = []
  for (const row of rows) {
    const record = unpackRow(row, names)
    if (record === null) return null
    records.push(record)
  }
  return { ...fields, records }
}

const storedOf = ({ records, ...fields }: CachedFile): StoredFile => ({
  ...fields,
  ...packRecords(records)
})

const cancelled = (): HyperFailure =>
  new HyperFailure('cancelled', 'The usage history read was cancelled.')

const throwIfCancelled = (signal: AbortSignal): void => {
  if (signal.aborted) throw cancelled()
}

const headBytes = 1024

/** How a read of the cache file went. */
export const cacheLoadSchema = z.enum([
  'missing',
  'unreadable',
  'corrupt',
  'old-version',
  'loaded'
])

type CacheLoad = CachedFiles & {
  load: z.infer<typeof cacheLoadSchema>
  /** Entries left out for not being an entry's shape. */
  droppedEntries: number
}

const emptyLoad = (load: CacheLoad['load']): CacheLoad => ({
  files: {},
  load,
  droppedEntries: 0
})

const versionOf = (json: unknown): unknown =>
  typeof json === 'object' && json !== null && 'version' in json
    ? json.version
    : undefined

/**
 * The cache file at `path`. Missing, unreadable, old or not the cache's
 * shape is empty, and says which; an entry that is not an entry's shape
 * is left out, and counted. Unpacking yields after about 10 ms of work;
 * `signal` stops the read between entries.
 */
const readCache = async (
  path: string,
  signal: AbortSignal
): Promise<CacheLoad> => {
  const [error, text] = await tryit(() => readFile(path, 'utf8'))()
  if (error !== undefined || text === undefined) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? error.code
        : undefined
    return emptyLoad(code === 'ENOENT' ? 'missing' : 'unreadable')
  }
  const [parseError, json] = tryit((): unknown => JSON.parse(text))()
  if (parseError !== undefined) return emptyLoad('corrupt')
  const cache = cacheFileSchema.safeParse(json)
  if (!cache.success) {
    const version = versionOf(json)
    return emptyLoad(
      typeof version === 'number' && version !== cacheVersion
        ? 'old-version'
        : 'corrupt'
    )
  }
  const files: Record<string, CachedFile> = {}
  const stored = Object.entries(cache.data.files)
  let sliceStart = performance.now()
  for (const [filePath, value] of stored) {
    throwIfCancelled(signal)
    const file = entryOf(value)
    if (file !== null) files[filePath] = file
    if (performance.now() - sliceStart >= 10) {
      await nextTurn()
      sliceStart = performance.now()
    }
  }
  return {
    files,
    load: 'loaded',
    droppedEntries: stored.length - Object.keys(files).length
  }
}

/**
 * The cache as the text its file holds. Packing yields after about 10 ms of
 * work: a turn per entry, tens of thousands of them, took most of a minute
 * on a busy host.
 */
const cacheText = async (cache: CachedFiles): Promise<string> => {
  const parts: string[] = []
  let sliceStart = performance.now()
  for (const [filePath, file] of Object.entries(cache.files)) {
    if (performance.now() - sliceStart >= 10) {
      await nextTurn()
      sliceStart = performance.now()
    }
    parts.push(`${JSON.stringify(filePath)}:${JSON.stringify(storedOf(file))}`)
  }
  return `{"version":${cacheVersion},"files":{${parts.join(',')}}}`
}

const headOf = async (path: string, size: number): Promise<string> => {
  const handle = await open(path, 'r')
  try {
    const length = Math.min(size, headBytes)
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, 0)
    return createHash('sha1').update(buffer).digest('hex')
  } finally {
    await handle.close()
  }
}

const tailOf = async (path: string, end: number): Promise<string> => {
  const handle = await open(path, 'r')
  try {
    const length = Math.min(end, headBytes)
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, end - length)
    return createHash('sha1').update(buffer).digest('hex')
  } finally {
    await handle.close()
  }
}

const newline = 0x0a

/**
 * Reads complete lines from `start`. A line's pieces are joined once,
 * when its newline arrives. A line with none of the source's markers is
 * skipped before it is decoded. A last line with no newline is still
 * being written: it is left for the next read. `signal` stops the read
 * between chunks.
 */
const readLines = async (
  path: string,
  start: number,
  source: HistoryFileReader,
  scanner: HistoryScanner<JsonValue>,
  onRecord: (record: HistoryRecord) => void,
  signal: AbortSignal
): Promise<number> => {
  const markers = source.markers.map(marker => Buffer.from(marker))
  const onLine = (line: Buffer) => {
    if (!markers.some(marker => line.includes(marker))) return
    for (const record of scanner.line(line.toString('utf8'))) onRecord(record)
  }
  const at: {
    /** The open line's pieces, and its length so far. */
    pieces: Buffer[]
    pending: number
    /** Where in the current chunk the open line starts. */
    from: number
    read: number
  } = {
    pieces: [],
    pending: 0,
    from: 0,
    read: start
  }
  for await (const chunk of createReadStream(path, { start })) {
    throwIfCancelled(signal)
    if (!Buffer.isBuffer(chunk)) {
      throw new HyperFailure(
        'other',
        'A usage history file was read as text, not bytes.'
      )
    }
    at.from = 0
    for (;;) {
      const end = chunk.indexOf(newline, at.from)
      if (end === -1) break
      const tail = chunk.subarray(at.from, end)
      onLine(
        at.pieces.length === 0 ? tail : Buffer.concat([...at.pieces, tail])
      )
      at.read += at.pending + tail.length + 1
      at.pieces = []
      at.pending = 0
      at.from = end + 1
    }
    const rest = chunk.subarray(at.from)
    at.pending += rest.length
    if (rest.length > 0) at.pieces.push(rest)
  }
  return at.read
}

/**
 * True when `cached` is the same file bytes as `info`: size and mtime,
 * the check Claude and Codex use before they skip a read.
 */
const matches = (
  cached: { size: number; mtimeMs: number } | undefined,
  info: { size: number; mtimeMs: number }
): boolean =>
  cached !== undefined &&
  cached.size === info.size &&
  cached.mtimeMs === info.mtimeMs

/**
 * One file's entry: from the cache, read on from it, or read whole. A
 * read `signal` stops throws, and the kept entry stays as it was.
 */
const fileRecords = async (
  path: string,
  info: { size: number; mtimeMs: number },
  source: HistoryFileReader,
  cached: CachedFile | undefined,
  signal: AbortSignal
): Promise<{ file: CachedFile; reused: boolean }> => {
  if (cached !== undefined && matches(cached, info)) {
    return { file: cached, reused: true }
  }
  const head = await headOf(path, info.size)
  const grown =
    cached !== undefined &&
    info.size > cached.size &&
    cached.head === head &&
    cached.read >= headBytes &&
    cached.tail === (await tailOf(path, cached.read))
  // A kept state the source no longer accepts reads the file whole.
  const resumed = grown ? source.resume(cached.state) : null
  const from = resumed === null ? undefined : cached
  const scanner = resumed ?? source.fresh()
  const records: HistoryRecord[] = []
  const read = await readLines(
    path,
    from === undefined ? 0 : from.read,
    source,
    scanner,
    record => records.push(record),
    signal
  )
  return {
    // A new entry: the kept one stays as it was if anything here throws.
    file: {
      size: info.size,
      mtimeMs: info.mtimeMs,
      head,
      read,
      tail: await tailOf(path, read),
      state: scanner.save(),
      malformed: scanner.malformed(),
      pending: scanner.pending?.() ?? 0,
      records: from === undefined ? records : [...from.records, ...records]
    },
    reused: false
  }
}

/** Let session I/O run between batches of synchronous history work. */
const batchYield = (
  checkCancelled: () => void
): (() => Promise<void> | undefined) => {
  let count = 0
  return () => {
    count += 1
    if (count % 1024 === 0) return yieldToHost().then(checkCancelled)
    return undefined
  }
}

export const HistoryCache = {
  read: readCache,
  text: cacheText,
  file: fileRecords,
  /** Size and mtime, shared with readers that are not line-oriented. */
  matches,
  cancelled,
  throwIfCancelled,
  batchYield
}
