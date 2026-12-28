import { appendFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import {
  appendDeletedBindings,
  readDeletedBindings
} from '../../host/deleted-sessions.js'
import { historyRecordReader, savedHistoryRecordSchema } from '../history.js'
import { hyperPriceTable, type PriceTable, rates } from '../prices.js'
import {
  assistant,
  claude,
  codex,
  read,
  rolloutStart,
  tempRoot,
  tokenCount,
  usage,
  writeLines
} from './history-fixture.js'

describe('the usage history', () => {
  test('preserves exact scratch requests before and after removing the vendor file', async () => {
    const root = await tempRoot()
    const home = join(root, 'codex')
    const path = join(home, 'sessions', 'scratch.jsonl')
    const at = '2026-12-04T03:00:00Z'
    const tokens = usage(200, 50)
    const lines = [
      ...rolloutStart('scratch', at),
      tokenCount(at, tokens, tokens)
    ]
    await writeLines(path, lines)
    const source = codex(home)
    const scanner = source.source.fresh()
    const rows = savedHistoryRecordSchema
      .array()
      .parse(lines.flatMap(line => scanner.line(JSON.stringify(line))))
    expect(rows).toHaveLength(1)
    const binding = { provider: 'codex', vendorIds: ['scratch'], settings: {} }
    const before = await read(root, [source], 'UTC', [binding])
    expect(before.rows).toHaveLength(1)
    expect(before.rows[0]?.requests).toBe(1)
    await appendDeletedBindings(root, [{ ...binding, usage: rows }])

    // Simulate restarting after the durable append but before the deletion.
    const overlap = await read(
      root,
      [source],
      'UTC',
      await readDeletedBindings(root)
    )
    expect(overlap.rows).toEqual(before.rows)
    expect(overlap.sources[0]?.duplicates).toBe(1)

    await rm(path)
    const deleted = await read(
      root,
      [source],
      'UTC',
      await readDeletedBindings(root)
    )
    expect(deleted.rows).toEqual(before.rows)
    expect(deleted.sources[0]?.duplicates).toBe(0)
  })

  test('skips and reports a malformed line, and keeps an unknown model unpriced', async () => {
    const root = await tempRoot()
    const home = join(root, 'claude')
    await writeLines(join(home, 'projects', 'p.jsonl'), [
      '{"type":"assistant","usage": truncated',
      assistant({
        session: 's',
        at: '2026-12-03T10:00:00Z',
        messageId: 'x',
        model: 'claude-unknown-9',
        input: 5,
        output: 5
      })
    ])
    const history = await read(join(root, 'data'), [claude(home)])
    expect(history.incomplete).toBe(true)
    expect(history.sources[0]?.malformed).toBe(1)
    expect(history.rows).toEqual([
      expect.objectContaining({
        model: 'claude-unknown-9',
        requests: 1,
        costUsd: null,
        unpricedRequests: 1
      })
    ])
  })
})

describe('the cache', () => {
  const opus = (session: string, id: string, at: string, n: number) =>
    assistant({ session, at, messageId: id, input: n, output: n })

  test('reuses unchanged files, reads a grown file on, and waits for a half-written line', async () => {
    const root = await tempRoot()
    const data = join(root, 'data')
    const home = join(root, 'claude')
    const path = join(home, 'projects', 'p.jsonl')
    // Over a kilobyte, so growth is told apart from a rewrite.
    const lines = Array.from({ length: 6 }, (_, i) =>
      opus('s', `m${i}`, '2026-12-05T10:00:00Z', 1)
    )
    await writeLines(path, lines)
    const first = await read(data, [claude(home)])
    expect(first.rows[0]?.requests).toBe(6)
    expect(first.sources[0]).toMatchObject({ filesFromCache: 0 })
    const again = await read(data, [claude(home)])
    expect(again.rows).toEqual(first.rows)
    expect(again.sources[0]).toMatchObject({ filesFromCache: 1 })

    const sixth = JSON.stringify(opus('s', 'm6', '2026-12-05T10:00:00Z', 1))
    const seventh = JSON.stringify(opus('s', 'm7', '2026-12-05T10:00:00Z', 1))
    // A complete line, then half of the next one, still being written.
    await appendFile(path, `${sixth}\n${seventh.slice(0, 40)}`)
    const grown = await read(data, [claude(home)])
    expect(grown.rows[0]?.requests).toBe(7)
    expect(grown.sources[0]).toMatchObject({ malformed: 0, filesFromCache: 0 })

    await appendFile(path, `${seventh.slice(40)}\n`)
    const finished = await read(data, [claude(home)])
    expect(finished.rows[0]?.requests).toBe(8)
    expect(finished.sources[0]?.malformed).toBe(0)
  })

  test('reads a rewritten file again and drops a removed one', async () => {
    const root = await tempRoot()
    const data = join(root, 'data')
    const home = join(root, 'codex')
    const path = join(home, 'sessions', 'r.jsonl')
    const rollout = (model: string) => [
      {
        type: 'session_meta',
        timestamp: '2026-12-06T09:00:00Z',
        payload: { type: 'session_meta', id: 't', padding: 'x'.repeat(1100) }
      },
      {
        type: 'turn_context',
        timestamp: '2026-12-06T09:00:01Z',
        payload: { type: 'turn_context', model }
      },
      tokenCount('2026-12-06T09:00:02Z', usage(10, 1), usage(10, 1))
    ]
    await writeLines(path, rollout('gpt-6-sol'))
    expect((await read(data, [codex(home)])).rows[0]?.model).toBe('gpt-6-sol')
    await writeLines(
      path,
      rollout('gpt-6-luna').map(line => ({
        ...line,
        timestamp: '2026-12-06T09:00:03Z'
      }))
    )
    const rewritten = await read(data, [codex(home)])
    expect(rewritten.rows.map(row => [row.model, row.requests])).toEqual([
      ['gpt-6-luna', 1]
    ])
    await rm(path)
    expect((await read(data, [codex(home)])).rows).toEqual([])
    const cache = JSON.parse(
      await readFile(join(data, 'usage', 'history-cache.json'), 'utf8')
    )
    expect(cache.files).toEqual({})
  })
})

describe('cached cost on each row', () => {
  test("Ray's worked example, and an unpriced model counted as unknown", async () => {
    const root = await tempRoot()
    const home = join(root, 'claude')
    await writeLines(join(home, 'projects', 'p', 'cached.jsonl'), [
      // Opus 5.5: a million tokens read from the cache, 100,000 written
      // for 5 minutes, nothing else.
      assistant({
        session: 's',
        at: '2026-12-10T10:00:00Z',
        messageId: 'm1',
        input: 0,
        output: 0,
        cacheRead: 1_000_000,
        cacheWrite: 100_000
      }),
      assistant({
        session: 's',
        at: '2026-12-10T10:01:00Z',
        messageId: 'm2',
        model: 'claude-not-priced-1-0',
        input: 10,
        output: 1,
        cacheRead: 5
      })
    ])
    const history = await read(join(root, 'data'), [claude(home)])
    const opus = history.rows.find(row => row.model === 'claude-opus-5-5')
    expect(opus?.cache).toEqual({
      readPaidUsd: 0.2,
      readFullPriceUsd: 4,
      writePaidUsd: 0.5,
      writeFullPriceUsd: 0.4,
      savingsUsd: expect.closeTo(3.7, 9),
      unknownRequests: 0
    })
    const unpriced = history.rows.find(
      row => row.model === 'claude-not-priced-1-0'
    )
    expect(unpriced?.cache).toEqual({
      readPaidUsd: 0,
      readFullPriceUsd: 0,
      writePaidUsd: 0,
      writeFullPriceUsd: 0,
      savingsUsd: 0,
      unknownRequests: 1
    })
  })
})

test('re-reads a grown file when its already-read tail was rewritten', async () => {
  const opus = (session: string, id: string, at: string, n: number) =>
    assistant({ session, at, messageId: id, input: n, output: n })
  const root = await tempRoot()
  const data = join(root, 'data')
  const home = join(root, 'claude')
  const path = join(home, 'projects', 'p.jsonl')
  const lines = Array.from({ length: 7 }, (_, i) =>
    opus('s', `m${i}`, '2026-12-05T10:00:00Z', 1)
  )
  await writeLines(path, lines)
  expect((await read(data, [claude(home)])).rows[0]?.requests).toBe(7)
  lines[6] = opus('s', 'n6', '2026-12-05T10:00:00Z', 10)
  await writeLines(path, [...lines, opus('s', 'm7', '2026-12-05T10:00:00Z', 1)])
  const history = await read(data, [claude(home)])
  expect(history.rows[0]).toMatchObject({
    requests: 8,
    tokens: { input: 17, output: 17 }
  })
})

test('record reader prefers reportedCostUsd over table estimate and supports rateModel', async () => {
  const root = await tempRoot()
  const at = Date.parse('2026-12-10T10:00:00Z')
  const prices: PriceTable = {
    source: hyperPriceTable,
    asOf: '2026-12-14',
    rows: {
      'model-base': {
        ...rates(2, 0.2, 2, null, 10),
        source: 'https://example.invalid'
      }
    }
  }
  const source = historyRecordReader(
    async () => ({
      records: [
        {
          timestampMs: at,
          model: 'vendor-model',
          rateModel: 'model-base',
          reportedCostUsd: 0.75,
          vendorSessionId: 's1',
          parentVendorSessionId: null,
          tokens: {
            input: 1_000_000,
            cachedRead: 0,
            cacheCreation: 0,
            cacheCreationExtended: 0,
            output: 0,
            reasoning: null
          },
          speed: 'standard',
          priced: true,
          dedupeKey: 'dup-1'
        },
        {
          timestampMs: at + 1000,
          model: 'model-base-high',
          rateModel: 'model-base',
          reportedCostUsd: null,
          vendorSessionId: 's1',
          parentVendorSessionId: null,
          tokens: {
            input: 1_000_000,
            cachedRead: 0,
            cacheCreation: 0,
            cacheCreationExtended: 0,
            output: 0,
            reasoning: null
          },
          speed: 'standard',
          priced: true,
          dedupeKey: 'r-2'
        }
      ],
      sources: [
        {
          provider: 'synthetic',
          found: true,
          files: 1,
          filesFromCache: 0,
          unreadableFiles: 0,
          failedFiles: 0,
          malformed: 0,
          pending: 0,
          unlistedFolders: 0,
          filesSkipped: 0,
          folders: [],
          records: 2,
          duplicates: 0,
          earliestAt: at,
          durationMs: 1
        }
      ]
    }),
    prices
  )
  const history = await read(join(root, 'data'), [
    {
      providerId: 'synthetic',
      source,
      parseModelId: model => ({
        model,
        maker: 'Synthetic',
        family: null,
        version: null,
        variant: null
      })
    }
  ])
  expect(
    history.rows.find(row => row.model === 'vendor-model')?.costUsd
  ).toBeCloseTo(0.75, 6)
  expect(
    history.rows.find(row => row.model === 'model-base-high')?.costUsd
  ).toBeCloseTo(2, 6)
})
