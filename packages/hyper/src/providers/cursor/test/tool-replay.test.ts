import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import { incarnation, stdio } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'

test('replayed worker deltas emit the tool turn in order', () => {
  const fold = cursor({ clientName: 'Hyper' }).agent.fold
  const start = {
    nodeBinary: process.execPath,
    mode: 'new' as const,
    folder: '/tmp/cursor-replay',
    sessionId: 'session-replay' as SessionId,
    incarnation,
    settings: {},
    tools: {
      hash: '',
      tools: [
        {
          name: 'echo',
          description: 'Echo',
          inputSchema: { type: 'object' },
          schemaVersion: 1
        }
      ]
    }
  }
  let state = fold.initial(start).state
  const foldEvents: Array<Record<string, unknown>> = []
  const entries = readFileSync(
    new URL('./fixtures/real-tool-turn.jsonl', import.meta.url),
    'utf8'
  )
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
  for (const entry of entries) {
    if (entry.kind !== 'bytes') continue
    const result = fold.apply(
      state,
      {
        kind: 'bytes',
        dir: entry.dir,
        connection: stdio,
        opId: null,
        bytes: Buffer.from(entry.bytes, 'base64'),
        stamp: { seq: 1, wallMs: 1, monoMs: 1, formatVersion: 1 }
      },
      {
        incarnation,
        startByte: 0,
        anchorAt: byteOffset => ({
          incarnation,
          connection: stdio,
          dir: entry.dir,
          seq: 1,
          byteOffset
        })
      }
    )
    state = result.state
    for (const output of result.out) {
      if (output.type !== 'event' && output.type !== 'final') continue
      foldEvents.push(output.event as Record<string, unknown>)
    }
  }
  const deltaTypes = (events: Array<Record<string, unknown>>) =>
    events
      .map(event => event['type'])
      .filter(
        type =>
          type !== 'turn.started' &&
          type !== 'turn.completed' &&
          type !== 'usage'
      )
  expect(deltaTypes(foldEvents)).toEqual([
    'reasoning.delta',
    'reasoning.delta',
    'reasoning.delta',
    'reasoning.delta',
    'reasoning.delta',
    'reasoning.delta',
    'reasoning.completed',
    'reasoning.delta',
    'reasoning.delta',
    'reasoning.delta',
    'reasoning.completed',
    'tool.started',
    'tool.completed',
    'reasoning.delta',
    'reasoning.delta',
    'reasoning.delta',
    'reasoning.completed',
    'text.delta',
    'text.delta',
    'text.delta',
    'text.delta',
    'text.completed'
  ])
})
