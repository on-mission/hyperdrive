import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import {
  appendDeletedBindings,
  readDeletedBindings
} from '../../../host/deleted-sessions.js'
import { savedHistoryRecordSchema } from '../../../usage/history.js'
import {
  assistant,
  claude,
  read,
  tempRoot,
  writeLines
} from '../../../usage/test/history-fixture.js'
import { readClaudeScratchHistory } from '../history.js'

describe('the Claude reader', () => {
  test('preserves the same scratch usage through an interrupted or completed deletion', async () => {
    const root = await tempRoot()
    const home = join(root, 'claude')
    const id = '00000000-0000-4000-8000-000000000001'
    const source = join(home, 'projects', 'p', 'source.jsonl')
    const scratch = join(home, 'projects', 'p', `${id}.jsonl`)
    const at = '2026-12-01T10:00:01Z'
    await writeLines(source, [
      assistant({
        session: 'source',
        at,
        messageId: 'original',
        input: 8,
        output: 3
      })
    ])
    await writeLines(scratch, [
      assistant({ session: id, at, messageId: 'summary', input: 25, output: 5 })
    ])
    const binding = { provider: 'claude', vendorIds: [id], settings: {} }
    const before = await read(root, [claude(home)], 'UTC', [binding])
    const usage = savedHistoryRecordSchema
      .array()
      .parse(await readClaudeScratchHistory({ home }, id))
    expect(usage).toHaveLength(1)
    await appendDeletedBindings(root, [{ ...binding, usage }])
    const overlap = await read(
      root,
      [claude(home)],
      'UTC',
      await readDeletedBindings(root)
    )
    expect(overlap.rows).toEqual(before.rows)
    await rm(scratch)
    const after = await read(
      root,
      [claude(home)],
      'UTC',
      await readDeletedBindings(root)
    )
    expect(after.rows).toEqual(before.rows)
  })

  test('counts a message once, at its highest counts, and splits advisor calls', async () => {
    const root = await tempRoot()
    const home = join(root, 'claude')
    await writeLines(join(home, 'projects', 'p', 's1.jsonl'), [
      {
        type: 'user',
        timestamp: '2026-12-01T10:00:00Z',
        message: { content: 'usage of the word "usage"' }
      },
      // The same message on two content blocks, the second with final counts.
      assistant({
        session: 's1',
        at: '2026-12-01T10:00:01Z',
        messageId: 'm1',
        input: 10,
        output: 1,
        cacheRead: 100
      }),
      assistant({
        session: 's1',
        at: '2026-12-01T10:00:02Z',
        messageId: 'm1',
        input: 10,
        output: 50,
        cacheRead: 100,
        cacheWrite: 40,
        cacheWrite1h: 30,
        iterations: [
          {
            type: 'advisor_message',
            model: 'claude-fable-5-2',
            input_tokens: 5,
            output_tokens: 7
          },
          {
            type: 'message',
            model: 'claude-opus-5-5',
            input_tokens: 999,
            output_tokens: 999
          }
        ]
      }),
      assistant({
        session: 's1',
        at: '2026-12-01T10:00:03Z',
        messageId: 'm2',
        model: '<synthetic>',
        input: 1,
        output: 1
      })
    ])
    const history = await read(join(root, 'data'), [claude(home)])
    expect(history.rows).toEqual([
      expect.objectContaining({
        day: '2026-12-01',
        provider: 'claude',
        model: 'claude-fable-5-2',
        inHyper: false,
        requests: 1,
        tokens: {
          input: 5,
          cachedRead: 0,
          cacheCreation: 0,
          output: 7,
          reasoning: null
        }
      }),
      expect.objectContaining({
        model: 'claude-opus-5-5',
        requests: 1,
        tokens: {
          input: 150,
          cachedRead: 100,
          cacheCreation: 40,
          output: 50,
          reasoning: null
        },
        unpricedRequests: 0
      })
    ])
    // 10 uncached at $4, 100 read at $0.2, 10 written at $5, 30 at the
    // 1-hour $8, 50 out at $20, per million.
    expect(history.rows[1]?.costUsd).toBeCloseTo(
      (10 * 4 + 100 * 0.2 + 10 * 5 + 30 * 8 + 50 * 20) / 1_000_000,
      12
    )
    expect(history.sources[0]).toMatchObject({
      found: true,
      files: 1,
      records: 2,
      duplicates: 1,
      malformed: 0
    })
  })
})
