import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { backgroundTurn } from '../../host/time-slice.js'
import {
  type HistoryFileReader,
  type HistoryRecord,
  type HistorySpeed,
  historyRecordReader
} from '../../usage/history.js'
import { HistoryCache } from '../../usage/history-cache.js'
import {
  type FileRecords,
  listNested,
  readRecordFiles,
  scratchRecords
} from '../../usage/history-record-files.js'
import { cursorProviderId } from './provider-id.js'

/** Rows read before other work gets a turn. */
const rowBatch = 256

const count = z.number().int().nonnegative()

/** The SDK's `TokenUsage`: input includes cache reads. */
const usageSchema = z.object({
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count.optional(),
  cacheWriteTokens: count.optional(),
  reasoningTokens: count.optional()
})

const paramsSchema = z.array(
  z.object({ id: z.string(), value: z.union([z.string(), z.boolean()]) })
)

const rowSchema = z.object({
  run_id: z.string().min(1),
  agent_id: z.string().min(1),
  model: z.string().min(1),
  model_params_json: z.string().nullable(),
  usage_json: z.string(),
  finished_at: z.string().nullable(),
  updated_at: z.string().nullable(),
  created_at: z.string().nullable()
})

const stamp = async (path: string) => {
  try {
    const info = await stat(path)
    return `${info.size}:${info.mtimeMs}:${info.ctimeMs}`
  } catch (cause) {
    if (
      typeof cause === 'object' &&
      cause !== null &&
      'code' in cause &&
      cause.code === 'ENOENT'
    )
      return '-'
    throw cause
  }
}

// Committed rows may sit only in the write-ahead log.
const fingerprint = async (path: string): Promise<string> =>
  `1:${await stamp(path)}/${await stamp(`${path}-wal`)}`

const json = (text: string | null): unknown => {
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const speedOf = (text: string | null): HistorySpeed | null => {
  const params = paramsSchema.safeParse(json(text))
  if (!params.success) return null
  const fast = params.data.find(param => param.id === 'fast')?.value
  return fast === true || fast === 'true' ? 'fast' : 'standard'
}

const recordOf = (row: unknown): HistoryRecord | null => {
  const parsed = rowSchema.safeParse(row)
  if (!parsed.success) return null
  const run = parsed.data
  const usage = usageSchema.safeParse(json(run.usage_json))
  const at = run.finished_at ?? run.updated_at ?? run.created_at
  const timestampMs = at === null ? NaN : Date.parse(at)
  if (!usage.success || Number.isNaN(timestampMs)) return null
  const u = usage.data
  return {
    timestampMs,
    model: run.model,
    vendorSessionId: run.agent_id,
    parentVendorSessionId: null,
    tokens: {
      input: u.inputTokens,
      cachedRead: u.cacheReadTokens ?? 0,
      cacheCreation: u.cacheWriteTokens ?? 0,
      cacheCreationExtended: null,
      output: u.outputTokens,
      reasoning: u.reasoningTokens ?? null
    },
    speed: speedOf(run.model_params_json),
    priced: false,
    dedupeKey: `cursor:${run.run_id}`
  }
}

/**
 * One SDK agent store's `runs`, read-only and in pages: a record per run
 * with usage.
 */
export const readCursorStore = async (
  path: string,
  signal: AbortSignal,
  agentId?: string
): Promise<FileRecords> => {
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false })
  try {
    db.exec('PRAGMA busy_timeout = 100')
    const hasRuns = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'runs'"
      )
      .get()
    if (hasRuns === undefined) {
      // A scratch read must not take a changed layout for no usage.
      if (agentId !== undefined) throw new Error('The store has no runs table')
      return { records: [], malformed: 0 }
    }
    const page = db.prepare(
      `SELECT rowid AS row_id, run_id, agent_id, model, model_params_json, usage_json, finished_at, updated_at, created_at FROM runs WHERE usage_json IS NOT NULL AND rowid > ?${
        agentId === undefined ? '' : ' AND agent_id = ?'
      } ORDER BY rowid LIMIT ${rowBatch}`
    )
    const records: HistoryRecord[] = []
    let malformed = 0
    let after = 0
    for (;;) {
      const rows =
        agentId === undefined ? page.all(after) : page.all(after, agentId)
      for (const row of rows) {
        const record = recordOf(row)
        if (record === null) malformed += 1
        else records.push(record)
      }
      const last = rows.at(-1)?.['row_id']
      if (rows.length < rowBatch || typeof last !== 'number') break
      after = last
      // No statement is open here, so the SDK's writer is never held up.
      await backgroundTurn()
      HistoryCache.throwIfCancelled(signal)
    }
    return { records, malformed }
  } finally {
    db.close()
  }
}

/**
 * Local `@cursor/sdk` runs: `<home>/.cursor/projects/<project>/
 * sdk-agent-store/<store>/index.db`. Cursor reports no cost in it, and the
 * IDE, CLI and cloud agents keep their usage elsewhere.
 */
export const cursorHistory = (input: { home?: string }): HistoryFileReader =>
  historyRecordReader(read => {
    const folder = join(input.home ?? homedir(), '.cursor', 'projects')
    return readRecordFiles({
      ...read,
      provider: cursorProviderId,
      folder,
      list: () =>
        listNested(folder, [null, 'sdk-agent-store', null], 'index.db'),
      fingerprint,
      read: (path, stop) => readCursorStore(path, stop)
    })
  })

/** The SDK's project folder name for a workspace: `@cursor/sdk` 1.6.1. */
const projectSlug = (cwd: string) =>
  cwd
    .replace(/[^a-zA-Z0-9]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')

const holdsAgent = (path: string, agentId: string): boolean => {
  try {
    const db = new DatabaseSync(path, {
      readOnly: true,
      allowExtension: false
    })
    try {
      db.exec('PRAGMA busy_timeout = 100')
      return (
        db.prepare('SELECT 1 FROM agents WHERE agent_id = ?').get(agentId) !==
        undefined
      )
    } finally {
      db.close()
    }
  } catch {
    // A store that cannot be asked does not block the delete.
    return false
  }
}

/**
 * One local scratch agent's runs, read before `Agent.delete` removes them
 * with the agent: from the one store under the workspace's SDK project
 * folder whose `agents` table holds it.
 */
export const readCursorScratchHistory = async (
  input: { home?: string },
  scratch: { agentId: string; cwd: string },
  signal: AbortSignal
): Promise<HistoryRecord[]> => {
  const folder = join(
    input.home ?? homedir(),
    '.cursor',
    'projects',
    projectSlug(scratch.cwd)
  )
  const listing = await listNested(
    folder,
    ['sdk-agent-store', null],
    'index.db'
  ).catch(() => null)
  const stores = (listing?.files ?? []).filter(path =>
    holdsAgent(path, scratch.agentId)
  )
  const read = await readRecordFiles({
    provider: cursorProviderId,
    folder,
    list: async () => ({
      files: stores.length === 1 ? stores : [],
      unlisted: 0
    }),
    fingerprint,
    read: (path, stop) => readCursorStore(path, stop, scratch.agentId),
    signal
  })
  return scratchRecords('Cursor', { ...read, found: stores.length === 1 })
}
