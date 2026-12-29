import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import {
  type HistoryFileReader,
  type HistoryRecord,
  historyRecordReader
} from '../../usage/history.js'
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

/**
 * One session's `usage.json`: a record per turn. Subagent sessions are
 * skipped: a subagent that ends within its parent's turn is already in it.
 */
export const readGrokUsageFile = async (path: string): Promise<FileRecords> => {
  const folder = dirname(path)
  const summary = await readSummary(folder)
  if (subagentKinds.has(summary.session_kind ?? ''))
    return { records: [], malformed: 0 }
  const usage = usageSchema.safeParse(JSON.parse(await readFile(path, 'utf8')))
  if (!usage.success) return { records: [], malformed: 1 }
  const sessionId = usage.data.sessionId ?? basename(folder)
  const records: HistoryRecord[] = []
  let malformed = 0
  for (const entry of usage.data.turns) {
    const turn = turnSchema.safeParse(entry)
    const model = turn.data?.primaryModelId ?? summary.current_model_id
    const timestampMs = turn.success ? Date.parse(turn.data.endedAt) : NaN
    if (!turn.success || model === undefined || Number.isNaN(timestampMs)) {
      malformed += 1
      continue
    }
    const t = turn.data
    const tokens = {
      input: t.inputTokens,
      cachedRead: t.cachedReadTokens ?? 0,
      cacheCreation: t.cacheCreationTokens ?? 0,
      cacheCreationExtended: null,
      output: t.outputTokens,
      reasoning: t.reasoningTokens ?? null
    }
    records.push({
      timestampMs,
      model,
      reportedCostUsd:
        t.costUsdTicks === undefined ? null : t.costUsdTicks / ticksPerUsd,
      vendorSessionId: sessionId,
      parentVendorSessionId: null,
      tokens,
      speed:
        GrokModelId.parse(model).variant?.choice === GrokModelId.speed.fast
          ? 'fast'
          : 'standard',
      priced: true,
      // A fork repeats its parent's earlier turns, time and counts alike.
      dedupeKey: `grok:${t.endedAt}:${tokens.input}:${tokens.cachedRead}:${tokens.cacheCreation}:${tokens.output}:${tokens.reasoning ?? '-'}`
    })
  }
  return { records, malformed }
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
    return readRecordFiles({
      ...read,
      provider: grokProviderId,
      folder,
      list: () => listNested(folder, [null, null], 'usage.json'),
      fingerprint,
      read: readGrokUsageFile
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
      return { files, unlisted }
    },
    fingerprint,
    read: readGrokUsageFile,
    signal
  })
  return scratchRecords('Grok', { ...read, found: sessions.length > 0 })
}
