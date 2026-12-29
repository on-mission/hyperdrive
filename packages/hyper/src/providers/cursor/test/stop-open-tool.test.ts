import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type { MessageAnchor } from '../../../keeper/record.js'
import { opId } from '../../../keeper/record.js'
import { incarnation, stdio } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'

const shellStart = {
  kind: 'delta',
  update: {
    type: 'tool-call-started',
    callId: 'shell-1',
    toolCall: { type: 'shell', args: { command: 'sleep 20' } }
  }
} as const

test('stop ends an open shell tool once with status stopped', () => {
  const { fold } = cursor({ clientName: 'Hyper' }).agent
  let { state } = fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  })
  const anchorAt = (
    entry: { stamp: { seq: number }; kind: string; dir?: string },
    byteOffset: number
  ): MessageAnchor => ({
    incarnation,
    connection: stdio,
    dir:
      entry.kind === 'bytes' ? ((entry.dir ?? 'in') as 'in' | 'out') : 'note',
    seq: entry.stamp.seq,
    byteOffset
  })
  const feed = (entry: Parameters<typeof fold.apply>[1]) =>
    fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: bo => anchorAt(entry, bo)
    })
  const promptBytes = Buffer.from(
    `${JSON.stringify({ kind: 'prompt', commandId: 'turn-1' })}\n`
  )
  state = feed({
    kind: 'bytes',
    dir: 'out',
    connection: stdio,
    opId: null,
    bytes: promptBytes,
    stamp: { seq: 1, formatVersion: 1, monoMs: 1, wallMs: 1 }
  }).state
  state = feed({
    kind: 'bytes',
    dir: 'in',
    connection: stdio,
    opId: null,
    bytes: Buffer.from(`${JSON.stringify(shellStart)}\n`),
    stamp: { seq: 2, formatVersion: 1, monoMs: 2, wallMs: 2 }
  }).state
  expect(state.activeTools['shell-1']).toBeDefined()
  const noteEntry = {
    kind: 'note' as const,
    stamp: { seq: 3, formatVersion: 1, monoMs: 3, wallMs: 3 },
    opId: opId.note(incarnation, 'command', 'stop-1'),
    bytes: Buffer.from(
      JSON.stringify({
        type: 'interrupt-intent',
        commandId: 'stop-1',
        reason: 'stop'
      })
    )
  }
  state = feed(noteEntry).state
  const finished = feed({
    kind: 'bytes',
    dir: 'in',
    connection: stdio,
    opId: null,
    bytes: Buffer.from(
      `${JSON.stringify({ kind: 'turn-finished', status: 'cancelled', error: null })}\n`
    ),
    stamp: { seq: 4, formatVersion: 1, monoMs: 4, wallMs: 4 }
  })
  const toolEnds = finished.out.filter(
    item => item.type === 'event' && item.event.type === 'tool.completed'
  )
  expect(toolEnds).toHaveLength(1)
  expect(toolEnds[0]).toMatchObject({
    event: {
      type: 'tool.completed',
      toolCallId: 'shell-1',
      status: 'stopped',
      output: ''
    }
  })
  expect(finished.out).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'turn.completed',
        outcome: 'stopped'
      })
    })
  )
})

test('a late vendor tool completion after stop does not duplicate tool.completed', () => {
  const { fold } = cursor({ clientName: 'Hyper' }).agent
  let { state } = fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId: 'session' as SessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  })
  let seq = 0
  const apply = (frame: object) => {
    const entry = {
      kind: 'bytes' as const,
      dir: 'in' as const,
      connection: stdio,
      opId: null,
      bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
      stamp: {
        seq: ++seq,
        formatVersion: 1,
        monoMs: seq,
        wallMs: seq
      }
    }
    const result = fold.apply(state, entry, {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection: stdio,
        dir: 'in',
        seq: entry.stamp.seq,
        byteOffset
      })
    })
    state = result.state
    return result.out
  }
  state.turn = 'turn-1'
  state.activeTools = { 'shell-1': { helperId: null } }
  apply(shellStart)
  state.interruptReason = 'stop'
  const stopped = apply({
    kind: 'turn-finished',
    status: 'cancelled',
    error: null
  })
  expect(
    stopped.filter(
      item => item.type === 'event' && item.event.type === 'tool.completed'
    )
  ).toHaveLength(1)
  const late = apply({
    kind: 'delta',
    update: {
      type: 'tool-call-completed',
      callId: 'shell-1',
      toolCall: {
        type: 'shell',
        args: { command: 'sleep 20' },
        result: { status: 'error', value: { exitCode: 130 } }
      }
    }
  })
  expect(
    late.filter(
      item => item.type === 'event' && item.event.type === 'tool.completed'
    )
  ).toHaveLength(0)
})
