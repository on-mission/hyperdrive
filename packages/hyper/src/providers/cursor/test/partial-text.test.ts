import { expect, test } from 'vitest'
import type { RecordEntry } from '../../../keeper/record.js'
import { incarnation, sessionId, stdio } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'

test.each([
  'stop',
  'fail',
  'exit'
] as const)('a Cursor %s keeps the partial answer', terminal => {
  const { fold } = cursor({ clientName: 'Hyper' }).agent
  let { state } = fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  })
  let seq = 0
  const feed = (kind: 'in' | 'out' | 'note' | 'exit', frame?: object) => {
    const stamp = { seq: ++seq, formatVersion: 1, monoMs: seq, wallMs: seq }
    const bytes = Buffer.from(`${JSON.stringify(frame)}\n`)
    const entry: RecordEntry =
      kind === 'exit'
        ? { kind, stamp, code: 1, signal: null }
        : kind === 'note'
          ? { kind, stamp, opId: 'stop', bytes }
          : {
              kind: 'bytes',
              dir: kind,
              connection: stdio,
              opId: null,
              bytes,
              stamp
            }
    const result = fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection: entry.kind === 'bytes' ? stdio : 'note',
        dir: entry.kind === 'bytes' ? entry.dir : 'note',
        seq,
        byteOffset
      })
    })
    state = result.state
    return result.out
  }
  feed('out', { kind: 'prompt', commandId: 'c1' })
  expect(
    feed('in', {
      kind: 'delta',
      update: { type: 'text-delta', text: 'partial' }
    })
  ).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'text.delta',
        turnId: 'c1',
        text: 'partial'
      })
    })
  )
  if (terminal === 'stop')
    feed('note', { type: 'interrupt-intent', reason: 'stop' })
  const out =
    terminal === 'exit'
      ? feed('exit')
      : feed('in', {
          kind: 'turn-finished',
          status: terminal === 'stop' ? 'cancelled' : 'failed',
          error: 'fixture refused'
        })
  expect(out.filter(output => output.type === 'final')).toEqual([
    expect.objectContaining({
      event: expect.objectContaining({
        type: 'text.completed',
        turnId: 'c1',
        text: 'partial'
      })
    })
  ])
  if (terminal !== 'exit')
    expect(out).toContainEqual(
      expect.objectContaining({
        type: 'event',
        event: expect.objectContaining({
          type: 'turn.completed',
          outcome: terminal === 'stop' ? 'stopped' : 'failed'
        })
      })
    )
})
