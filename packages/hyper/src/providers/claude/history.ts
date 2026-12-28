import { lstat, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tryit } from 'radash'
import { z } from 'zod'
import { isErrno } from '../../platform/index.js'
import {
  type HistoryFileReader,
  type HistoryRecord,
  type HistoryScanner,
  type HistoryTokens,
  historyFileReader,
  readScratchHistory
} from '../../usage/history.js'
import { ClaudeEnvironment } from './environment.js'
import { claudePrices } from './prices.js'
import { ClaudeUsage } from './usage.js'

// Claude Code's model for local placeholders that never reached the API.
const syntheticModel = '<synthetic>'

type Fields = Readonly<Record<string, unknown>>

const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const text = (value: unknown): string =>
  typeof value === 'string' ? value : ''

const timestampOf = (value: unknown): number | null => {
  if (typeof value !== 'string') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/** The copy key of a transcript message: `message.id:requestId`. */
type ClaudeMessageKey = `${string}:${string}`

/** The copy key of the advisor call at `index` in a message's iterations. */
type ClaudeAdvisorKey = `${ClaudeMessageKey}:advisor:${number}`

/**
 * The one place a Claude history record's copy key is written. Claude
 * repeats a message's usage on each content block, so every block of one
 * message carries the same key and counts once.
 */
const ClaudeRequestKey = {
  /** Null when the line names neither a message id nor a request id. */
  message: (messageId: string, requestId: string): ClaudeMessageKey | null =>
    messageId === '' && requestId === '' ? null : `${messageId}:${requestId}`,
  advisor: (message: ClaudeMessageKey, index: number): ClaudeAdvisorKey =>
    `${message}:advisor:${index}`
}

type ClaudeRequestKey = ClaudeMessageKey | ClaudeAdvisorKey

type ClaudeRequestTokens = { tokens: HistoryTokens; malformed: boolean }

/**
 * One request's tokens and whether it is malformed, by the same step and
 * the same identity policy the live Claude path uses (claude/usage.ts
 * `ClaudeUsage.ofRequest`, the step behind `ClaudeUsage.ofTurn`), so a
 * request Hyper counted live counts the same here. An absent count is 0:
 * Claude Code leaves out a count it has none of.
 *
 * A count present but null or not a whole non-negative number leaves the
 * request out (null), counted as malformed: a history row sums numbers
 * and has no unknown count to carry. A broken identity clause keeps the
 * request, as the live path keeps the turn, and counts it as malformed,
 * as the Codex reader does. Per clause: `reasoning > output` keeps the
 * request with reasoning unknown; `cachedRead + cacheCreation > input`
 * and `cacheCreationExtended > cacheCreation` keep its numbers (the
 * price table then leaves that request unpriced); `total != input +
 * output` cannot break, since the total is input plus output.
 */
const requestOf = (usage: Fields): ClaudeRequestTokens | null => {
  const identity = ClaudeUsage.ofRequest(usage, 'zero')
  const { input, cachedRead, cacheCreation, output } = identity.tokens
  if (
    input === null ||
    cachedRead === null ||
    cacheCreation === null ||
    output === null
  ) {
    return null
  }
  return {
    tokens: {
      input,
      cachedRead,
      cacheCreation,
      // Omitted when Claude did not report the 1-hour tier: none written.
      cacheCreationExtended: identity.tokens.cacheCreationExtended ?? 0,
      output,
      reasoning: identity.tokens.reasoning
    },
    malformed: identity.clauses.length > 0
  }
}

type ClaudeRequest = {
  model: string
  request: ClaudeRequestTokens | null
  dedupeKey: ClaudeRequestKey | null
}

/**
 * The requests in one Claude Code transcript line, and how many of its
 * requests were malformed (see `requestOf`). Only assistant lines with
 * usage count; each read field is a timestamp, an id, a model or a token
 * count, never message text. Every record carries its
 * `ClaudeRequestKey`. Advisor calls in `usage.iterations` are their own
 * records, under their own model.
 */
const claudeRecords = (
  line: Fields
): { records: HistoryRecord[]; malformed: number } => {
  const none = { records: [], malformed: 0 }
  if (line['type'] !== 'assistant' || !isFields(line['message'])) return none
  const message = line['message']
  if (!isFields(message['usage'])) return none
  const usage = message['usage']
  const timestampMs = timestampOf(line['timestamp'])
  const model = text(message['model'])
  // A synthetic placeholder never reached the API: skipped, not malformed.
  if (model === syntheticModel) return none
  // Usage with no time or model to put it under is a request left out.
  if (timestampMs === null || model === '') return { records: [], malformed: 1 }
  const dedupeKey = ClaudeRequestKey.message(
    text(message['id']),
    text(line['requestId'])
  )
  const vendorSessionId = text(line['sessionId'])
  const speed = usage['speed'] === 'fast' ? 'fast' : 'standard'
  const iterations = Array.isArray(usage['iterations'])
    ? usage['iterations']
    : []
  const advisors = iterations.flatMap(
    (iteration: unknown, index): ClaudeRequest[] => {
      if (!isFields(iteration) || iteration['type'] !== 'advisor_message') {
        return []
      }
      const advisorModel = text(iteration['model'])
      if (advisorModel === '' || advisorModel === syntheticModel) return []
      return [
        {
          model: advisorModel,
          request: requestOf(iteration),
          dedupeKey:
            dedupeKey === null
              ? null
              : ClaudeRequestKey.advisor(dedupeKey, index)
        }
      ]
    }
  )
  const requests: ClaudeRequest[] = [
    { model, request: requestOf(usage), dedupeKey },
    ...advisors
  ]
  return {
    records: requests.flatMap(
      ({ model, request, dedupeKey }): HistoryRecord[] =>
        request === null
          ? []
          : [
              {
                timestampMs,
                model,
                vendorSessionId,
                parentVendorSessionId: null,
                tokens: request.tokens,
                speed,
                priced: true,
                dedupeKey
              }
            ]
    ),
    malformed: requests.filter(
      ({ request }) => request === null || request.malformed
    ).length
  }
}

// Lines are independent; only the malformed count carries on.
const claudeStateSchema = z.object({
  malformed: z.number().int().nonnegative()
})

type ClaudeState = z.infer<typeof claudeStateSchema>

const claudeScanner = (saved?: ClaudeState): HistoryScanner<ClaudeState> => {
  const state: ClaudeState = { malformed: saved?.malformed ?? 0 }
  return {
    line: raw => {
      const [error, parsed] = tryit((): unknown => JSON.parse(raw))()
      if (error !== undefined) {
        state.malformed += 1
        return []
      }
      if (!isFields(parsed)) return []
      const read = claudeRecords(parsed)
      state.malformed += read.malformed
      return read.records
    },
    malformed: () => state.malformed,
    save: () => ({ malformed: state.malformed })
  }
}

/**
 * Claude Code's transcripts: `<home>/projects/**\/*.jsonl`, where home is
 * the one `ClaudeEnvironment.home` resolves.
 */
export const claudeHistory = (input: { home?: string }): HistoryFileReader =>
  historyFileReader({
    folders: [resolve(ClaudeEnvironment.home(input), 'projects')],
    markers: ['"usage"'],
    stateSchema: claudeStateSchema,
    scanner: claudeScanner,
    prices: claudePrices
  })

/** Read only the files that deleteSession can remove for this scratch ID. */
export const readClaudeScratchHistory = async (
  input: { home?: string },
  vendorSessionId: string
): Promise<readonly HistoryRecord[]> => {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(vendorSessionId))
    throw new Error('Claude did not identify the scratch transcript.')
  const source = claudeHistory(input)
  const projects = resolve(ClaudeEnvironment.home(input), 'projects')
  const entries = await readdir(projects, { withFileTypes: true })
  const paths = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const path = join(projects, entry.name, `${vendorSessionId}.jsonl`)
    const info = await lstat(path).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return null
      throw error
    })
    if (info === null) continue
    if (!info.isFile())
      throw new Error('The Claude scratch transcript is not a regular file.')
    paths.push(path)
  }
  const [main] = paths
  if (main === undefined || paths.length !== 1)
    throw new Error('Claude did not identify one scratch transcript.')
  const agentFolder = join(main, '..', vendorSessionId)
  const agents = await lstat(agentFolder).catch((error: unknown) => {
    if (isErrno(error, 'ENOENT')) return null
    throw error
  })
  if (agents !== null) {
    if (!agents.isDirectory())
      throw new Error('The Claude scratch storage is not a regular folder.')
    for (const entry of await readdir(agentFolder, {
      recursive: true,
      withFileTypes: true
    })) {
      if (entry.isSymbolicLink())
        throw new Error('The Claude scratch storage contains a link.')
      if (entry.isFile() && entry.name.endsWith('.jsonl'))
        paths.push(join(entry.parentPath, entry.name))
    }
  }
  const records: HistoryRecord[] = []
  for (const path of paths) {
    for (const record of await readScratchHistory(
      path,
      source,
      vendorSessionId
    ))
      records.push(record)
  }
  return records
}
