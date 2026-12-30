import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { JsonValue } from '../../../events/json.js'
import { dataFolder } from '../../../platform/data-folder.js'
import {
  createUsageHistory,
  type HistoryRecordCache
} from '../../../usage/history.js'
import { grokHistory } from '../history.js'
import { GrokModelId } from '../model-id.js'

const usageReads = vi.hoisted(() => ({ n: 0 }))
/** Per-path filesystem replies that do not depend on the host. */
const fsScript = vi.hoisted(() => ({
  statCode: new Map<string, string>(),
  readCode: new Map<string, string>(),
  ctimeMs: new Map<string, number>()
}))
vi.mock('node:fs/promises', async () => {
  const actual =
    await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  const errno = (code: string) => {
    const error = new Error(code) as NodeJS.ErrnoException
    error.code = code
    return error
  }
  return {
    ...actual,
    stat: async (path: unknown, options?: unknown) => {
      const code = fsScript.statCode.get(String(path))
      if (code !== undefined) throw errno(code)
      const info = await actual.stat(path as never, options as never)
      const ctimeMs = fsScript.ctimeMs.get(String(path))
      if (ctimeMs === undefined) return info
      return Object.create(Object.getPrototypeOf(info), {
        ...Object.getOwnPropertyDescriptors(info),
        ctimeMs: { value: ctimeMs, enumerable: true },
        ctime: { value: new Date(ctimeMs), enumerable: true }
      })
    },
    readFile: (path: unknown, options?: unknown) => {
      const code = fsScript.readCode.get(String(path))
      if (code !== undefined) return Promise.reject(errno(code))
      if (String(path).endsWith('usage.json')) usageReads.n += 1
      return actual.readFile(path as never, options as never)
    }
  }
})

let home: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'grok-history-'))
})
afterEach(async () => {
  fsScript.statCode.clear()
  fsScript.readCode.clear()
  fsScript.ctimeMs.clear()
  await rm(home, { recursive: true, force: true })
})

const turn = (endedAt: string, input: number, extra: object = {}) => ({
  turnNumber: 1,
  endedAt,
  inputTokens: input,
  outputTokens: 20,
  cachedReadTokens: 40,
  cacheCreationTokens: 5,
  reasoningTokens: 7,
  primaryModelId: 'grok-4.7-build',
  ...extra
})

const session = async (id: string, turns: unknown[], summary: object = {}) => {
  const folder = join(home, 'sessions', '%2Fwork%2Fdemo', id)
  await mkdir(folder, { recursive: true })
  await writeFile(
    join(folder, 'usage.json'),
    JSON.stringify({ sessionId: id, turns })
  )
  await writeFile(
    join(folder, 'summary.json'),
    JSON.stringify({ info: { id }, ...summary })
  )
}

const memoryCache = (): HistoryRecordCache => {
  const kept = new Map<string, { fingerprint: string; value: JsonValue }>()
  return {
    get: (path, fingerprint) => {
      const found = kept.get(path)
      return found?.fingerprint === fingerprint ? found.value : undefined
    },
    set: (path, fingerprint, value) => kept.set(path, { fingerprint, value }),
    delete: path => kept.delete(path),
    prune: remove => {
      for (const path of kept.keys()) if (remove(path)) kept.delete(path)
    }
  }
}

const read = (cache?: HistoryRecordCache) => {
  const { readRecords } = grokHistory({ home })
  if (readRecords === undefined) throw new Error('No record reader')
  return readRecords({
    signal: new AbortController().signal,
    ...(cache === undefined ? {} : { cache })
  })
}

const readCached = async () => {
  const reader = createUsageHistory({
    cacheFile: dataFolder.usageHistoryCache(home),
    writeEveryMs: 0
  })
  try {
    return await reader.read({
      timeZone: 'UTC',
      hyperSessions: [],
      sources: [
        {
          providerId: 'grok-cli',
          source: grokHistory({ home }),
          parseModelId: GrokModelId.parse
        }
      ]
    })
  } finally {
    await reader.close()
  }
}

test('reads a record per turn, keys fork copies alike and skips subagents', async () => {
  const first = turn('2026-12-20T10:00:00.000Z', 100, {
    costUsdTicks: 25_000_000
  })
  await session('parent', [first])
  await session(
    'fork',
    [
      first,
      turn('2026-12-20T11:00:00.000Z', 300, {
        primaryModelId: 'grok-4.7-build-fast'
      }),
      { endedAt: 'never' }
    ],
    { session_kind: 'fork', parent_session_id: 'parent' }
  )
  await session('helper', [turn('2026-12-20T10:30:00.000Z', 50)], {
    session_kind: 'subagent'
  })

  const cache = memoryCache()
  const { records, sources } = await read(cache)

  expect(records).toHaveLength(3)
  expect(new Set(records.map(record => record.dedupeKey)).size).toBe(2)
  expect(records.find(record => record.vendorSessionId === 'parent')).toEqual({
    timestampMs: Date.parse('2026-12-20T10:00:00.000Z'),
    model: 'grok-4.7-build',
    reportedCostUsd: 0.0025,
    vendorSessionId: 'parent',
    parentVendorSessionId: null,
    tokens: {
      input: 100,
      cachedRead: 40,
      cacheCreation: 5,
      cacheCreationExtended: null,
      output: 20,
      reasoning: 7
    },
    speed: 'standard',
    priced: true,
    dedupeKey: 'grok:2026-12-20T10:00:00.000Z:100:40:5:20:7'
  })
  const fast = records.find(record => record.tokens.input === 300)
  expect(fast).toMatchObject({ speed: 'fast', reportedCostUsd: null })
  expect(sources[0]).toMatchObject({
    provider: 'grok-cli',
    found: true,
    files: 3,
    malformed: 1,
    failedFiles: 0
  })

  const again = await read(cache)
  expect(again.records).toEqual(records)
  expect(again.sources[0]?.filesFromCache).toBe(3)
})

test('skips resumed and forked subagents: the parent turn holds their usage', async () => {
  const parentTurn = turn('2026-12-20T10:05:00.000Z', 500)
  const first = turn('2026-12-20T10:01:00.000Z', 100)
  const second = turn('2026-12-20T10:03:00.000Z', 200)
  await session('parent', [parentTurn])
  await session('helper', [first], { session_kind: 'subagent' })
  // A resumed subagent's file repeats its source's turns before its own.
  await session('resumed', [first, second], {
    session_kind: 'subagent_resume',
    parent_session_id: 'helper'
  })
  await session('forked', [turn('2026-12-20T10:04:00.000Z', 300)], {
    session_kind: 'subagent_fork',
    parent_session_id: 'parent'
  })

  const { records, sources } = await read()

  expect(records.map(record => record.vendorSessionId)).toEqual(['parent'])
  expect(records[0]?.tokens.input).toBe(500)
  expect(sources[0]).toMatchObject({ files: 4, malformed: 0 })
})

test('a missing home reads nothing', async () => {
  await rm(home, { recursive: true })
  const { records, sources } = await read()
  expect(records).toEqual([])
  expect(sources[0]).toMatchObject({ found: false, files: 0 })
})

test('an unchanged usage file is not read again', async () => {
  await session('parent', [
    turn('2026-12-20T10:00:00.000Z', 100, { costUsdTicks: 25_000_000 })
  ])
  usageReads.n = 0
  const first = await readCached()
  expect(first.sources[0]).toMatchObject({ files: 1, filesFromCache: 0 })
  expect(first.rows[0]).toMatchObject({ requests: 1, costUsd: 0.0025 })
  expect(usageReads.n).toBe(1)

  const again = await readCached()
  expect(again.rows).toEqual(first.rows)
  expect(again.sources[0]?.filesFromCache).toBe(1)
  expect(usageReads.n).toBe(1)

  // A summary change still applies, and still does not reread usage.json.
  await writeFile(
    join(home, 'sessions', '%2Fwork%2Fdemo', 'parent', 'summary.json'),
    JSON.stringify({ session_kind: 'subagent' })
  )
  const skipped = await readCached()
  expect(skipped.rows).toEqual([])
  expect(usageReads.n).toBe(1)
})

test('a summary stat error still counts a turn that names its model', async () => {
  const folder = join(home, 'sessions', '%2Fwork%2Fdemo', 'parent')
  await session('parent', [turn('2026-12-20T10:00:00.000Z', 100)])
  const summary = join(folder, 'summary.json')
  // A symlink loop fails stat with ELOOP. The mock stands in for that.
  fsScript.statCode.set(summary, 'ELOOP')
  fsScript.readCode.set(summary, 'ELOOP')
  usageReads.n = 0
  const first = await readCached()
  expect(first.sources[0]).toMatchObject({
    files: 1,
    filesFromCache: 0,
    unreadableFiles: 0,
    failedFiles: 0
  })
  expect(first.rows[0]).toMatchObject({ requests: 1 })
  expect(usageReads.n).toBe(1)
  const again = await readCached()
  expect(again.rows).toEqual(first.rows)
  expect(again.sources[0]?.filesFromCache).toBe(1)
  expect(usageReads.n).toBe(1)
})

test('a usage file whose ctime changed is read again', async () => {
  await session('parent', [turn('2026-12-20T10:00:00.000Z', 100)])
  const path = join(home, 'sessions', '%2Fwork%2Fdemo', 'parent', 'usage.json')
  usageReads.n = 0
  const first = await readCached()
  expect(usageReads.n).toBe(1)
  const before = await stat(path)
  // ctime moves. Size and mtime stay, which a mode change does not promise.
  fsScript.ctimeMs.set(path, before.ctimeMs + 5)
  const after = await stat(path)
  expect(after.ctimeMs).toBe(before.ctimeMs + 5)
  expect(after.mtimeMs).toBe(before.mtimeMs)
  expect(after.size).toBe(before.size)
  const reread = await readCached()
  expect(reread.rows).toEqual(first.rows)
  expect(reread.sources[0]?.filesFromCache).toBe(0)
  expect(usageReads.n).toBe(2)
  const cached = await readCached()
  expect(cached.sources[0]?.filesFromCache).toBe(1)
  expect(usageReads.n).toBe(2)
})
