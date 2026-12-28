import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { antigravity } from '../index.js'

/** agy's held work, from frames recorded live on agy 1.6.4. */

const incarnation = 'work' as Incarnation
const connection = 'stdio#0' as ConnectionId

type Step =
  | { dir: 'in' | 'out'; frame: unknown }
  | { note: unknown }
  | { exit: { code: number | null; signal: string | null } }

const entryOf = (
  step: Step,
  seq: number
): { entry: RecordEntry; ctx: FoldContext } => {
  const stamp = { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  if ('exit' in step)
    return {
      entry: { kind: 'exit', stamp, ...step.exit } as RecordEntry,
      ctx: {
        incarnation,
        startByte: 0,
        anchorAt: byteOffset => ({
          incarnation,
          connection: 'note',
          dir: 'note',
          seq,
          byteOffset
        })
      }
    }
  if ('note' in step)
    return {
      entry: {
        kind: 'note',
        opId: `note/${seq}`,
        bytes: Buffer.from(JSON.stringify(step.note)),
        stamp
      } as RecordEntry,
      ctx: {
        incarnation,
        startByte: 0,
        anchorAt: byteOffset => ({
          incarnation,
          connection: 'note',
          dir: 'note',
          seq,
          byteOffset
        })
      }
    }
  const dir = step.dir
  return {
    entry: {
      kind: 'bytes',
      dir,
      connection,
      opId: null,
      bytes: Buffer.from(`${JSON.stringify(step.frame)}\n`),
      stamp
    },
    ctx: {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection,
        dir,
        seq,
        byteOffset
      })
    }
  }
}

const run = (steps: readonly Step[]) => {
  const provider = antigravity({ clientName: 'Hyper test' })
  let { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    settings: {},
    tools: { tools: [], hash: '' }
  })
  const outputs: Record<string, unknown>[] = []
  const opening: Step[] = [
    { dir: 'in', frame: { jsonrpc: '2.0', id: 'initialize', result: {} } },
    {
      dir: 'in',
      frame: { jsonrpc: '2.0', id: 'session/new', result: { sessionId: 'v1' } }
    }
  ]
  let seq = 0
  for (const step of [...opening, ...steps]) {
    const { entry, ctx } = entryOf(step, seq)
    seq += 1
    const result = provider.agent.fold.apply(state, entry, ctx)
    state = result.state
    outputs.push(...(result.out as unknown as Record<string, unknown>[]))
  }
  const events = outputs.flatMap(o =>
    o['type'] === 'event' ? [o['event'] as Record<string, unknown>] : []
  )
  return { provider, state, outputs, events }
}

const recorded = (name: string): Step[] =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
  ) as Step[]

const work = (events: readonly Record<string, unknown>[]) =>
  events.filter(e => e['type'] === 'work.changed' || e['type'] === 'work.ended')

test('a daemon cron is held past its turn, and the cancel agy reports ends it cancelled', () => {
  const { events } = run(recorded('cron-daemon-cancel.json'))
  const [changed, ended, ...rest] = work(events)
  expect(rest).toEqual([])
  expect(changed).toMatchObject({
    type: 'work.changed',
    work: {
      workId: 'call_fixture_00000000014',
      kind: 'schedule',
      state: 'pending',
      createdInTurn: 'c1',
      toolCallId: 'call_fixture_00000000014',
      title: 'Run schedule',
      prompt: 'cron tick',
      when: { kind: 'cron', expression: '* * * * *' }
    }
  })
  expect(ended).toMatchObject({
    type: 'work.ended',
    workId: 'call_fixture_00000000014',
    state: 'cancelled',
    raw: { status: 'failed' }
  })
  // Each tick is a turn agy started, with no reason it names.
  const starts = events.filter(
    e =>
      e['type'] === 'turn.started' &&
      (e['startedBy'] as { kind?: string } | undefined)?.kind === 'vendor'
  )
  expect(starts.length).toBeGreaterThanOrEqual(1)
  for (const start of starts)
    expect(start['startedBy']).toEqual({
      kind: 'vendor',
      cause: { what: 'other' }
    })
})

test('a daemon command is a held task until it ends, with its exit in the end', () => {
  const { events } = run(recorded('daemon-cmd-wake.json'))
  expect(work(events)).toMatchObject([
    {
      type: 'work.changed',
      work: {
        workId: 'call_fixture_00000000020',
        kind: 'task',
        what: 'command',
        state: 'running',
        command: 'sleep 20; echo done',
        title: 'Daemon sleep command',
        createdInTurn: 'c1'
      }
    },
    {
      type: 'work.ended',
      workId: 'call_fixture_00000000020',
      state: 'done',
      raw: { status: 'completed', rawOutput: { exit_code: 0 } }
    }
  ])
})

test('a timer agy waits for inside its turn is a tool of that turn, not held work', () => {
  const { events } = run(recorded('timer-once.json'))
  expect(work(events)).toEqual([])
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'tool.completed',
      toolCallId: 'call_fixture_00000000024'
    })
  )
})

test('held work ends failed when the agy process ends, with the exit as the reason', () => {
  const steps = recorded('daemon-cmd-wake.json')
  // Up to the prompt's answer: the daemon command is still running.
  const answered = steps.findIndex(
    step =>
      'frame' in step &&
      (step.frame as { id?: unknown }).id === 'command/c1/0' &&
      step.dir === 'in'
  )
  const { events, state } = run([
    ...steps.slice(0, answered + 1),
    { exit: { code: 0, signal: null } }
  ])
  expect(work(events)).toMatchObject([
    { type: 'work.changed', work: { kind: 'task' } },
    {
      type: 'work.ended',
      workId: 'call_fixture_00000000020',
      state: 'failed',
      raw: { exit: { code: 0, signal: null } }
    }
  ])
  expect((state as { held: object }).held).toEqual({})
})

test('the settled body keeps the held work, so a replaced host still ends it', () => {
  const steps = recorded('daemon-cmd-wake.json')
  const answered = steps.findIndex(
    step =>
      'frame' in step &&
      (step.frame as { id?: unknown }).id === 'command/c1/0' &&
      step.dir === 'in'
  )
  const { outputs } = run(steps.slice(0, answered + 1))
  const settled = outputs.find(
    o => o['type'] === 'turn-ended' && o['settled'] === true
  ) as { body: { held?: Record<string, unknown> } } | undefined
  expect(Object.keys(settled?.body.held ?? {})).toEqual([
    'call_fixture_00000000020'
  ])
})

test('cancel everything is session/cancel; its write is the answer, and agy’s own turn ends', () => {
  const steps = recorded('cron-daemon-cancel.json')
  // Up to the first tick's text: agy's own turn is open, the cron is held.
  const tick = steps.findIndex(
    step =>
      'frame' in step &&
      JSON.stringify(step.frame).includes('"text":"\\n\\ntick"')
  )
  const opened = run(steps.slice(0, tick + 1))
  const encoded = opened.provider.agent.driver.encode(
    opened.state as never,
    { type: 'work', request: { op: 'cancel-all' } },
    'w1'
  ) as readonly ({ note?: unknown } | { bytes: Uint8Array })[]
  expect(encoded[0]).toEqual({ note: { type: 'antigravity-cancel-all' } })
  const frame = JSON.parse(
    Buffer.from((encoded[1] as { bytes: Uint8Array }).bytes).toString()
  )
  expect(frame).toEqual({
    jsonrpc: '2.0',
    method: 'session/cancel',
    params: { sessionId: 'v1' }
  })
  const { outputs, events } = run([
    ...steps.slice(0, tick + 1),
    {
      note: {
        type: 'command-note',
        commandId: 'w1',
        note: { type: 'antigravity-cancel-all' }
      }
    },
    { dir: 'out', frame },
    {
      dir: 'in',
      frame: {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'v1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call_fixture_00000000014',
            name: 'schedule',
            status: 'failed',
            title: 'Run schedule'
          }
        }
      }
    }
  ])
  expect(outputs).toContainEqual({
    type: 'work-result',
    commandId: 'w1',
    result: { op: 'cancel-all', raw: null }
  })
  expect(
    events.filter(e => e['type'] === 'turn.completed').at(-1)
  ).toMatchObject({ outcome: 'interrupted' })
  expect(work(events).at(-1)).toMatchObject({
    type: 'work.ended',
    state: 'cancelled'
  })
})

test('one item cannot be cancelled, listed or read: agy has only cancel everything', () => {
  const { provider, state } = run([])
  for (const request of [
    { op: 'cancel', workId: 'x' },
    { op: 'list' },
    { op: 'read-output', workId: 'x' }
  ])
    expect(
      provider.agent.driver.encode(
        state as never,
        { type: 'work', request } as never,
        'w'
      )
    ).toMatchObject({ refused: { code: 'antigravity-work-unsupported' } })
})

test('cancel everything during a turn the consumer started ends it interrupted, as agy cancels it', () => {
  const { outputs, events } = run([
    {
      dir: 'out',
      frame: {
        jsonrpc: '2.0',
        id: 'command/p1/0',
        method: 'session/prompt',
        params: { sessionId: 'v1', prompt: [] }
      }
    },
    {
      note: {
        type: 'command-note',
        commandId: 'w2',
        note: { type: 'antigravity-cancel-all' }
      }
    },
    {
      dir: 'out',
      frame: {
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId: 'v1' }
      }
    },
    {
      dir: 'in',
      frame: {
        jsonrpc: '2.0',
        id: 'command/p1/0',
        result: { stopReason: 'cancelled' }
      }
    }
  ])
  expect(outputs).toContainEqual({
    type: 'work-result',
    commandId: 'w2',
    result: { op: 'cancel-all', raw: null }
  })
  expect(events.filter(e => e['type'] === 'turn.completed')).toMatchObject([
    { turnId: 'p1', outcome: 'interrupted' }
  ])
})
