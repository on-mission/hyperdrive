import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import type { JsonValue } from '../../events/json.js'
import {
  type HistoryFileReader,
  type HistoryRecord,
  type HistoryRecordCache,
  historyRecordReader,
  savedHistoryRecordSchema
} from '../../usage/history.js'
import { HistoryCache } from '../../usage/history-cache.js'
import {
  type FileRecords,
  listNested,
  missing,
  readRecordFiles,
  scratchRecords
} from '../../usage/history-record-files.js'
import { GrokModelId } from './model-id.js'
import { grokProviderId } from './provider-id.js'

const count = z.number().int().nonnegative()

const turnSchema = z.object({
  endedAt: z.string(),
  primaryModelId: z.string().min(1).optional(),
  inputTokens: count,
  outputTokens: count,
  cachedReadTokens: count.optional(),
  cacheCreationTokens: count.optional(),
  reasoningTokens: count.optional(),
  costUsdTicks: z.number().nonnegative().optional()
})

const usageSchema = z.object({
  sessionId: z.string().min(1).optional(),
  turns: z.array(z.unknown())
})

const summarySchema = z.object({
  session_kind: z.string().optional(),
  current_model_id: z.string().min(1).optional()
})

/** A subagent's own session, whether started new, resumed or forked. */
const subagentKinds = new Set(['subagent', 'subagent_resume', 'subagent_fork'])

/** Grok's cost unit: 1e10 ticks per USD. */
const ticksPerUsd = 1e10

const fingerprint = async (path: string): Promise<string> => {
  const usage = await stat(path)
  const summary = await stat(join(dirname(path), 'summary.json')).catch(
    () => null
  )
  // Raise the leading number whenever a file's records are derived differently.
  return `2:${usage.size}:${usage.mtimeMs}:${usage.ctimeMs}/${
    summary === null ? '-' : `${summary.size}:${summary.mtimeMs}`
  }`
}

const readSummary = async (folder: string) => {
  try {
    const parsed = summarySchema.safeParse(
      JSON.parse(await readFile(join(folder, 'summary.json'), 'utf8'))
    )
    return parsed.success ? parsed.data : {}
  } catch {
    return {}
  }
}

type Summary = z.infer<typeof summarySchema>

/** One turn, kept so a later `summary.json` does not reread `usage.json`. */
const cachedTurnSchema = z.object({
  endedAt: z.string(),
  model: z.string().min(1).nullable(),
  timestampMs: z.number(),
  input: count,
  cachedRead: count,
  cacheCreation: count,
  output: count,
  reasoning: count.nullable(),
  costUsdTicks: z.number().nonnegative().nullable()
})

/**
 * `records` is what the summary stamp produced. `turns` is the usage file
 * without that summary, so a summary-only change is applied without
 * reading `usage.json` again. `skipped` is a subagent file whose body was
 * not read.
 */
const cachedUsageSchema = z.object({
  v: z.literal(1),
  sessionId: z.string().min(1),
  malformed: count,
  skipped: z.boolean(),
  summary: z.string(),
  /** The malformed count of the records below, summary applied. */
  fileMalformed: count,
  turns: z.array(cachedTurnSchema),
  records: z.array(savedHistoryRecordSchema)
})

type CachedUsage = z.infer<typeof cachedUsageSchema>
type CachedTurn = z.infer<typeof cachedTurnSchema>

const summaryStamp = (
  info: { size: number; mtimeMs: number } | null
): string => (info === null ? '-' : `${info.size}:${info.mtimeMs}`)

/**
 * Both files' stamps. A `summary.json` that cannot be stated, including a
 * symlink loop, counts as absent: the fresh read does the same.
 */
const stampGrok = async (path: string) => {
  const usage = await stat(path)
  const summary = await stat(join(dirname(path), 'summary.json')).catch(
    () => null
  )
  return {
    size: usage.size,
    mtimeMs: usage.mtimeMs,
    ctimeMs: usage.ctimeMs,
    summary:
      summary === null ? null : { size: summary.size, mtimeMs: summary.mtimeMs }
  }
}

const grokStampSchema = z.object({
  size: z.number(),
  mtimeMs: z.number(),
  ctimeMs: z.number(),
  summary: z.object({ size: z.number(), mtimeMs: z.number() }).nullable()
})

type GrokStamp = z.infer<typeof grokStampSchema>

/** Size and mtime live on the entry. The head holds ctime and the summary. */
const cacheHead = (stamp: GrokStamp) =>
  `${stamp.ctimeMs}/${summaryStamp(stamp.summary)}`

const recordsFrom = (
  sessionId: string,
  turns: readonly CachedTurn[],
  summary: Summary,
  malformed: number
): FileRecords => {
  if (subagentKinds.has(summary.session_kind ?? ''))
    return { records: [], malformed: 0 }
  const records: HistoryRecord[] = []
  let dropped = malformed
  for (const turn of turns) {
    const model = turn.model ?? summary.current_model_id
    if (model === undefined) {
      dropped += 1
      continue
    }
    const tokens = {
      input: turn.input,
      cachedRead: turn.cachedRead,
      cacheCreation: turn.cacheCreation,
      cacheCreationExtended: null,
      output: turn.output,
      reasoning: turn.reasoning
    }
    records.push({
      timestampMs: turn.timestampMs,
      model,
      reportedCostUsd:
        turn.costUsdTicks === null ? null : turn.costUsdTicks / ticksPerUsd,
      vendorSessionId: sessionId,
      parentVendorSessionId: null,
      tokens,
      speed:
        GrokModelId.parse(model).variant?.choice === GrokModelId.speed.fast
          ? 'fast'
          : 'standard',
      priced: true,
      // A fork repeats its parent's earlier turns, time and counts alike.
      dedupeKey: `grok:${turn.endedAt}:${tokens.input}:${tokens.cachedRead}:${tokens.cacheCreation}:${tokens.output}:${tokens.reasoning ?? '-'}`
    })
  }
  return { records, malformed: dropped }
}

const turnsFrom = (
  folder: string,
  summary: Summary,
  text: string
): { usage: CachedUsage; records: FileRecords } | FileRecords => {
  if (subagentKinds.has(summary.session_kind ?? ''))
    return { records: [], malformed: 0 }
  const usage = usageSchema.safeParse(JSON.parse(text))
  if (!usage.success) return { records: [], malformed: 1 }
  const sessionId = usage.data.sessionId ?? basename(folder)
  const turns: CachedTurn[] = []
  let malformed = 0
  for (const entry of usage.data.turns) {
    const turn = turnSchema.safeParse(entry)
    const timestampMs = turn.success ? Date.parse(turn.data.endedAt) : NaN
    if (!turn.success || Number.isNaN(timestampMs)) {
      malformed += 1
      continue
    }
    const t = turn.data
    turns.push({
      endedAt: t.endedAt,
      model: t.primaryModelId ?? null,
      timestampMs,
      input: t.inputTokens,
      cachedRead: t.cachedReadTokens ?? 0,
      cacheCreation: t.cacheCreationTokens ?? 0,
      output: t.outputTokens,
      reasoning: t.reasoningTokens ?? null,
      costUsdTicks: t.costUsdTicks ?? null
    })
  }
  const records = recordsFrom(sessionId, turns, summary, malformed)
  return {
    usage: {
      v: 1,
      sessionId,
      malformed,
      skipped: false,
      summary: '',
      fileMalformed: records.malformed,
      turns,
      records: storedRecords(records.records)
    },
    records
  }
}

/**
 * One session's `usage.json`: a record per turn. Subagent sessions are
 * skipped: a subagent that ends within its parent's turn is already in it.
 */
export const readGrokUsageFile = async (path: string): Promise<FileRecords> => {
  const folder = dirname(path)
  const summary = await readSummary(folder)
  if (subagentKinds.has(summary.session_kind ?? ''))
    return { records: [], malformed: 0 }
  const parsed = turnsFrom(folder, summary, await readFile(path, 'utf8'))
  return 'usage' in parsed ? parsed.records : parsed
}

const storedRecords = (records: readonly HistoryRecord[]) =>
  savedHistoryRecordSchema.array().parse(records)

const asState = (usage: CachedUsage): JsonValue => usage as unknown as JsonValue

/**
 * `usage.json` is reused when its size, mtime and ctime match. A changed
 * `summary.json` applies the cached turns again, so the usage file stays
 * unread. A ctime change reads the body.
 */
const readGrokCached = async (
  path: string,
  signal: AbortSignal,
  files: NonNullable<HistoryRecordCache['file']>,
  stamp: unknown
): Promise<FileRecords & { fromCache?: boolean }> => {
  HistoryCache.throwIfCancelled(signal)
  const usage = grokStampSchema.parse(stamp)
  const head = cacheHead(usage)
  const summary = summaryStamp(usage.summary)
  const kept = files.get(path)
  let hit: CachedUsage | null = null
  if (
    kept !== undefined &&
    HistoryCache.matches(kept, usage) &&
    kept.head.startsWith(`${usage.ctimeMs}/`)
  ) {
    const parsed = cachedUsageSchema.safeParse(kept.state)
    if (parsed.success) {
      if (kept.head === head)
        return {
          records: parsed.data.records,
          malformed: parsed.data.fileMalformed,
          fromCache: true
        }
      hit = parsed.data
    }
  }
  const current = await readSummary(dirname(path))
  // Cache only when both files are still the stamps this result used.
  const unchanged = async () => {
    const after = await stampGrok(path).catch(() => null)
    return (
      after !== null &&
      HistoryCache.matches(usage, after) &&
      after.ctimeMs === usage.ctimeMs &&
      summaryStamp(after.summary) === summary
    )
  }
  const save = (state: CachedUsage) => {
    files.set(path, {
      size: usage.size,
      mtimeMs: usage.mtimeMs,
      head,
      state: asState({ ...state, summary })
    })
  }
  if (hit !== null && !hit.skipped) {
    const records = recordsFrom(
      hit.sessionId,
      hit.turns,
      current,
      hit.malformed
    )
    if (await unchanged()) {
      save({
        ...hit,
        records: storedRecords(records.records),
        fileMalformed: records.malformed
      })
      return { ...records, fromCache: true }
    }
  }
  if (subagentKinds.has(current.session_kind ?? '')) {
    if (await unchanged())
      save({
        v: 1,
        sessionId: basename(dirname(path)),
        malformed: 0,
        skipped: true,
        summary,
        fileMalformed: 0,
        turns: [],
        records: []
      })
    return { records: [], malformed: 0 }
  }
  const text = await readFile(path, 'utf8')
  const read = turnsFrom(dirname(path), current, text)
  const records = 'usage' in read ? read.records : read
  if (await unchanged()) {
    save(
      'usage' in read
        ? read.usage
        : {
            v: 1,
            sessionId: basename(dirname(path)),
            malformed: records.malformed,
            skipped: false,
            summary,
            fileMalformed: records.malformed,
            turns: [],
            records: storedRecords(records.records)
          }
    )
  }
  return records
}

/** Grok's home: the one Hyper was given, else `GROK_HOME`, else `~/.grok`. */
export const grokHome = (input: {
  home?: string
  env?: Readonly<Record<string, string | undefined>>
}): string =>
  input.home ??
  ((input.env ?? process.env)['GROK_HOME'] || join(homedir(), '.grok'))

/** Grok's per-turn usage: `<home>/sessions/<cwd>/<sessionId>/usage.json`. */
export const grokHistory = (input: {
  home?: string
  env?: Readonly<Record<string, string | undefined>>
}): HistoryFileReader =>
  historyRecordReader(read => {
    const folder = join(grokHome(input), 'sessions')
    const files = read.cache?.file
    return readRecordFiles({
      ...read,
      provider: grokProviderId,
      folder,
      list: () => listNested(folder, [null, null], 'usage.json'),
      fingerprint,
      direct: files !== undefined,
      stamp: stampGrok,
      read:
        files === undefined
          ? readGrokUsageFile
          : (path, signal, stamp) => readGrokCached(path, signal, files, stamp)
    })
  })

/** One scratch session's turns, read whole and uncached before it is deleted. */
export const readGrokScratchHistory = async (
  input: { home?: string },
  vendorSessionId: string,
  signal: AbortSignal
): Promise<HistoryRecord[]> => {
  const folder = join(grokHome(input), 'sessions')
  // The session's own folder, under any workspace folder.
  const sessions: string[] = []
  let unlisted = 0
  try {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const session = join(folder, entry.name, vendorSessionId)
      try {
        if ((await stat(session)).isDirectory()) sessions.push(session)
      } catch (cause) {
        if (!missing(cause)) unlisted += 1
      }
    }
  } catch (cause) {
    if (!missing(cause)) unlisted += 1
  }
  const read = await readRecordFiles({
    provider: grokProviderId,
    folder,
    list: async () => {
      const files: string[] = []
      for (const session of sessions) {
        const path = join(session, 'usage.json')
        try {
          if ((await stat(path)).isFile()) files.push(path)
        } catch (cause) {
          if (!missing(cause)) unlisted += 1
        }
      }
      return { files, unlisted, retain: [] }
    },
    fingerprint,
    read: readGrokUsageFile,
    signal
  })
  return scratchRecords('Grok', { ...read, found: sessions.length > 0 })
}
