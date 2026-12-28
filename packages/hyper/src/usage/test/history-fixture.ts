import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, vi } from 'vitest'
import { dataFolder } from '../../platform/data-folder.js'
import { claudeHistory } from '../../providers/claude/history.js'
import { ClaudeModelId } from '../../providers/claude/model-id.js'
import { codexHistory } from '../../providers/codex/history.js'
import { CodexModelId } from '../../providers/codex/model-id.js'
import {
  createUsageHistory,
  type HyperVendorSession,
  type UsageHistoryReadInput
} from '../history.js'

// Shared by the usage history tests and the Claude and Codex reader tests.

// The environment the vendors run with. Each home folder in these tests
// is a temporary one or a made-up path: no real home folder is read.
const environment = vi.hoisted(() => ({
  current: {} as Record<string, string>
}))

vi.mock('../../platform/index.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../platform/index.js')>()),
  processEnvironment: () => ({ ...environment.current })
}))

export { environment }

// Every history line here is hand-made from the formats T3 Code reads.
// No real vendor file is opened.

const roots: string[] = []

afterEach(async () => {
  environment.current = {}
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
})

export const tempRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'hyper-usage-history-'))
  roots.push(root)
  return root
}

export const writeLines = async (path: string, lines: readonly unknown[]) => {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(
    path,
    `${lines.map(line => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n')}\n`
  )
}

export const assistant = (input: {
  session: string
  at: string
  messageId: string
  requestId?: string
  model?: string
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
  cacheWrite1h?: number
  iterations?: unknown[]
}) => ({
  type: 'assistant',
  timestamp: input.at,
  sessionId: input.session,
  requestId: input.requestId ?? `req-${input.messageId}`,
  message: {
    id: input.messageId,
    model: input.model ?? 'claude-opus-5-5',
    role: 'assistant',
    content: [{ type: 'text', text: 'never read' }],
    usage: {
      input_tokens: input.input,
      output_tokens: input.output,
      cache_read_input_tokens: input.cacheRead ?? 0,
      cache_creation_input_tokens: input.cacheWrite ?? 0,
      ...(input.cacheWrite1h === undefined
        ? {}
        : {
            cache_creation: { ephemeral_1h_input_tokens: input.cacheWrite1h }
          }),
      ...(input.iterations === undefined
        ? {}
        : { iterations: input.iterations })
    }
  }
})

export const usage = (
  input: number,
  output: number,
  cached = 0,
  reasoning = 0
) => ({
  input_tokens: input,
  cached_input_tokens: cached,
  output_tokens: output,
  reasoning_output_tokens: reasoning,
  total_tokens: input + output
})

export const tokenCount = (
  at: string,
  last: ReturnType<typeof usage>,
  total: ReturnType<typeof usage>
) => ({
  type: 'event_msg',
  timestamp: at,
  payload: {
    type: 'token_count',
    info: { last_token_usage: last, total_token_usage: total }
  }
})

// Each source paired with its provider's id and model id reader, as the
// manager pairs them.
export const claude = (home: string) => ({
  providerId: 'claude',
  source: claudeHistory({ home }),
  parseModelId: ClaudeModelId.parse
})

export const codex = (home: string) => ({
  providerId: 'codex',
  source: codexHistory({ home }),
  parseModelId: CodexModelId.parse
})

export const read = async (
  data: string,
  sources: UsageHistoryReadInput['sources'],
  timeZone = 'UTC',
  hyperSessions: readonly HyperVendorSession[] = [],
  since?: number,
  now?: number
) => {
  const reader = createUsageHistory({
    cacheFile: dataFolder.usageHistoryCache(data),
    writeEveryMs: 0
  })
  try {
    return await reader.read({
      sources,
      hyperSessions,
      timeZone,
      ...(since === undefined ? {} : { since }),
      ...(now === undefined ? {} : { now })
    })
  } finally {
    await reader.close()
  }
}

// A Codex rollout's opening lines: its thread and its model.
export const rolloutStart = (
  id: string,
  at: string,
  model = 'gpt-6-sol',
  meta: Record<string, unknown> = {}
) => [
  {
    type: 'session_meta',
    timestamp: at,
    payload: { type: 'session_meta', id, ...meta }
  },
  {
    type: 'turn_context',
    timestamp: at,
    payload: { type: 'turn_context', model }
  }
]
