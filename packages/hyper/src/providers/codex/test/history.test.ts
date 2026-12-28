import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import {
  codex,
  read,
  tempRoot,
  tokenCount,
  usage,
  writeLines
} from '../../../usage/test/history-fixture.js'

describe('the Codex reader', () => {
  test('bills each request once from its snapshots and skips re-emitted ones', async () => {
    const root = await tempRoot()
    const home = join(root, 'codex')
    await writeLines(
      join(home, 'sessions', '2026', '12', '01', 'rollout-t1.jsonl'),
      [
        {
          type: 'session_meta',
          timestamp: '2026-12-01T09:00:00Z',
          payload: { type: 'session_meta', id: 't1' }
        },
        {
          type: 'turn_context',
          timestamp: '2026-12-01T09:00:01Z',
          payload: { type: 'turn_context', model: 'gpt-6-sol' }
        },
        tokenCount(
          '2026-12-01T09:00:02Z',
          usage(100, 20, 40, 5),
          usage(100, 20, 40, 5)
        ),
        // The same snapshot again: not a new request.
        tokenCount(
          '2026-12-01T09:00:03Z',
          usage(100, 20, 40, 5),
          usage(100, 20, 40, 5)
        ),
        tokenCount(
          '2026-12-01T09:00:04Z',
          usage(50, 10),
          usage(150, 30, 40, 5)
        ),
        {
          type: 'response_item',
          timestamp: '2026-12-01T09:00:05Z',
          payload: { type: 'message', content: 'never read' }
        }
      ]
    )
    const history = await read(join(root, 'data'), [codex(home)])
    expect(history.rows).toEqual([
      expect.objectContaining({
        provider: 'codex',
        model: 'gpt-6-sol',
        name: {
          id: 'gpt-6-sol',
          maker: 'GPT',
          family: 'Sol',
          version: '6'
        },
        requests: 2,
        tokens: {
          input: 150,
          cachedRead: 40,
          cacheCreation: 0,
          output: 30,
          reasoning: 5
        }
      })
    ])
    expect(history.rows[0]?.costUsd).toBeCloseTo(
      (60 * 2 + 40 * 0.2 + 20 * 10 + 50 * 2 + 10 * 10) / 1_000_000,
      12
    )
  })

  test('counts identified request records and leaves out a fork’s copied history', async () => {
    const root = await tempRoot()
    const home = join(root, 'codex')
    await writeLines(join(home, 'sessions', 'child.jsonl'), [
      {
        type: 'session_meta',
        timestamp: '2026-12-01T09:00:00.000Z',
        payload: { type: 'session_meta', id: 'child', forked_from_id: 'parent' }
      },
      {
        type: 'turn_context',
        timestamp: '2026-12-01T09:00:00.010Z',
        payload: { type: 'turn_context', model: 'gpt-6-luna' }
      },
      // Copied from the parent within the burst: billed there, not here.
      tokenCount('2026-12-01T09:00:00.020Z', usage(500, 50), usage(500, 50)),
      // The child's own request, seconds later, by response id.
      {
        type: 'token_usage_record',
        timestamp: '2026-12-01T09:00:09Z',
        payload: { response_id: 'resp-1', usage: usage(30, 3) }
      }
    ])
    const history = await read(join(root, 'data'), [codex(home)])
    expect(history.rows).toEqual([
      expect.objectContaining({
        model: 'gpt-6-luna',
        requests: 1,
        tokens: expect.objectContaining({ input: 30, output: 3 })
      })
    ])
  })
})

describe('cached cost from Codex history', () => {
  test('a request that wrote to the cache at an unknown tier is unknown, never guessed', async () => {
    const root = await tempRoot()
    const home = join(root, 'codex')
    await writeLines(join(home, 'sessions', 'writes.jsonl'), [
      {
        type: 'session_meta',
        timestamp: '2026-12-01T09:00:00Z',
        payload: { type: 'session_meta', id: 't-writes' }
      },
      {
        type: 'turn_context',
        timestamp: '2026-12-01T09:00:01Z',
        payload: { type: 'turn_context', model: 'gpt-6-sol' }
      },
      // Reads only: priced.
      {
        type: 'token_usage_record',
        timestamp: '2026-12-01T09:00:02Z',
        payload: { response_id: 'resp-read', usage: usage(1000, 10, 800) }
      },
      // A write Codex reports only as a total: the tier is unknown.
      {
        type: 'token_usage_record',
        timestamp: '2026-12-01T09:00:03Z',
        payload: {
          response_id: 'resp-write',
          usage: { ...usage(1000, 10, 0), cache_write_input_tokens: 500 }
        }
      }
    ])
    const history = await read(join(root, 'data'), [codex(home)])
    expect(history.rows).toHaveLength(1)
    const row = history.rows[0]
    expect(row?.tokens.cacheCreation).toBe(500)
    expect(row?.cache.unknownRequests).toBe(1)
    expect(row?.cache.writePaidUsd).toBe(0)
    expect(row?.cache.readPaidUsd).toBeGreaterThan(0)
    expect(row?.cache.readFullPriceUsd).toBeGreaterThan(
      row?.cache.readPaidUsd ?? 0
    )
  })
})
