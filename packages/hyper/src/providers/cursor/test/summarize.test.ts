import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import {
  type MessageAnchor,
  opId,
  type RecordEntry
} from '../../../keeper/record.js'
import { incarnation, stdio } from '../../../test/fake-keeper.js'
import { cursor } from '../index.js'

const sessionId = 'session' as SessionId

const frame = (seq: number, value: unknown): RecordEntry => ({
  kind: 'bytes',
  dir: 'in',
  connection: stdio,
  opId: null,
  bytes: Buffer.from(`${JSON.stringify(value)}\n`),
  stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
})

/** The note the compact command records before its request is written. */
const pendingNote = (seq: number, commandId: string): RecordEntry => ({
  kind: 'note',
  opId: `note-${seq}`,
  bytes: Buffer.from(
    JSON.stringify({
      type: 'command-note',
      commandId,
      note: { type: 'cursor-summarize' }
    })
  ),
  stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
})

const session = () => {
  const { fold, driver } = cursor({ clientName: 'Hyper' }).agent
  let state = fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/work',
    sessionId,
    incarnation,
    settings: {},
    tools: { hash: '', tools: [] }
  }).state
  const apply = (item: RecordEntry) => {
    const applied = fold.apply(state, item, {
      incarnation,
      startByte: 0,
      anchorAt: (byteOffset): MessageAnchor => ({
        incarnation,
        connection: stdio,
        dir: 'in',
        seq: item.stamp.seq,
        byteOffset
      })
    })
    state = applied.state
    return applied.out.flatMap(output =>
      output.type === 'event' ? [output.event] : []
    )
  }
  /** What the driver answers to a command sent now. */
  apply.encode = (command: Parameters<typeof driver.encode>[1]) =>
    driver.encode(state, command, 'next')
  return apply
}

test('a summarize the SDK refused as busy is one closed attempt with the refusal and no turn', () => {
  const apply = session()
  const events = apply(
    frame(1, {
      kind: 'summarize-refused',
      commandId: 'compact-1',
      busy: true,
      message: 'The agent already has an active run.'
    })
  )
  expect(events).toMatchObject([
    {
      type: 'compaction.started',
      turnId: null,
      commandId: 'compact-1',
      trigger: 'manual'
    },
    {
      type: 'compaction.finished',
      turnId: null,
      outcome: 'failed',
      message: 'The agent already has an active run.',
      commandId: 'compact-1',
      refusal: 'turn-running'
    }
  ])
  expect(events[0]?.['attemptId']).toBe(events[1]?.['attemptId'])
})

test('a summarize the SDK took is the command’s turn, and a stopped run finishes as cancelled', () => {
  const apply = session()
  expect(
    apply(frame(1, { kind: 'summarize-started', commandId: 'compact-1' }))
  ).toMatchObject([{ type: 'turn.started', turnId: 'compact-1' }])
  // Every delta of a turn also confirms it; only the compaction is read here.
  const compaction = (update: Record<string, unknown>, seq: number) =>
    apply(
      frame(seq, {
        kind: 'delta',
        commandId: 'compact-1',
        onDelta: { update: { ...update, requested: true } }
      })
    ).filter(event => event.type !== 'turn.confirmed')
  expect(compaction({ type: 'summary-started' }, 2)).toMatchObject([
    {
      type: 'compaction.started',
      turnId: 'compact-1',
      commandId: 'compact-1',
      trigger: 'manual'
    }
  ])
  expect(
    compaction({ type: 'summary-completed', cancelled: true }, 3)
  ).toMatchObject([
    {
      type: 'compaction.finished',
      turnId: 'compact-1',
      outcome: 'cancelled',
      commandId: 'compact-1'
    }
  ])
})

test('between a summarize’s note and the SDK’s answer, a prompt and a continue are refused', () => {
  const apply = session()
  const refused = { refused: { code: 'turn-running' } }
  const prompt = { type: 'prompt', text: 'hello' } as const
  const carryOn = {
    type: 'continue',
    turn: { turnId: 'earlier', outcome: 'interrupted' }
  } as const
  apply(pendingNote(1, 'compact-1'))
  const pending = {
    refused: { code: 'turn-running', message: 'A compaction is pending.' }
  }
  expect(apply.encode(prompt)).toMatchObject(pending)
  expect(apply.encode(carryOn)).toMatchObject(pending)
  // A second compact would take the first's place.
  expect(apply.encode({ type: 'compact' })).toMatchObject(refused)
  // The SDK took it: the run is the compaction's own turn, still closed
  // to a prompt.
  expect(
    apply(frame(2, { kind: 'summarize-started', commandId: 'compact-1' }))
  ).toMatchObject([{ type: 'turn.started', turnId: 'compact-1' }])
  expect(apply.encode(prompt)).toMatchObject(refused)

  // The SDK refused it: nothing is pending and no turn runs, so the next
  // prompt is not refused as a running turn.
  const other = session()
  other(pendingNote(1, 'compact-2'))
  expect(other.encode(prompt)).toMatchObject(refused)
  other(
    frame(2, {
      kind: 'summarize-refused',
      commandId: 'compact-2',
      busy: false,
      message: 'no'
    })
  )
  expect(other.encode(prompt)).not.toMatchObject(refused)

  // The request never reached the worker: nothing stays pending either.
  const lost = session()
  lost(pendingNote(1, 'compact-3'))
  lost({
    kind: 'write-outcome',
    opId: opId.command(incarnation, 'compact-3', 1),
    attemptSeq: 2,
    outcome: 'not-written',
    stamp: { seq: 3, wallMs: 3, monoMs: 3, formatVersion: 1 }
  })
  expect(lost.encode(prompt)).not.toMatchObject(refused)

  // And when Keeper refused the request's write outright.
  const refusedWrite = session()
  refusedWrite(pendingNote(1, 'compact-4'))
  refusedWrite({
    kind: 'note',
    opId: 'note-2',
    bytes: Buffer.from(
      JSON.stringify({
        type: 'command-write-refused',
        commandId: 'compact-4',
        action: 1,
        code: 'no-such-connection'
      })
    ),
    stamp: { seq: 2, wallMs: 2, monoMs: 2, formatVersion: 1 }
  })
  expect(refusedWrite.encode(prompt)).not.toMatchObject(refused)
})
