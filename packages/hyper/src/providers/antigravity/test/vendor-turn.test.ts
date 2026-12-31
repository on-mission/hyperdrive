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

const incarnation = 'test' as Incarnation
const connection = 'stdio#0' as ConnectionId

const bytesEntry = (
  dir: 'in' | 'out',
  frame: unknown,
  seq: number
): { entry: RecordEntry; ctx: FoldContext } => ({
  entry: {
    kind: 'bytes',
    dir,
    connection,
    opId: null,
    bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  },
  ctx: {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({ incarnation, connection, dir, seq, byteOffset })
  }
})

const noteEntry = (
  seq: number,
  record: unknown
): { entry: RecordEntry; ctx: FoldContext } => ({
  entry: {
    kind: 'note',
    opId: `note/${seq}`,
    bytes: Buffer.from(JSON.stringify(record)),
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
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
})

type Step = { dir: 'in' | 'out'; frame: unknown }

const toolsConnection = 'hyper-tools#1' as ConnectionId
/** A message from agy to the consumer's tool server, on its own connection. */
type Socket = { socket: unknown }
const socketEntry = (
  frame: unknown,
  seq: number
): { entry: RecordEntry; ctx: FoldContext } => ({
  entry: {
    kind: 'bytes',
    dir: 'in',
    connection: toolsConnection,
    opId: null,
    bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  },
  ctx: {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection: toolsConnection,
      dir: 'in',
      seq,
      byteOffset
    })
  }
})

/** Fires the timer armed last, as the manager does when it is due. */
const fire = { fire: true } as const
/** Fires a timer note that is no longer armed (a stale one). */
type Stale = { stale: unknown }

/** A ready session fed `steps` in order; every event the fold emitted. */
const fold = (
  steps: readonly (Step | { note: unknown } | typeof fire | Stale | Socket)[]
) => {
  const provider = antigravity({ clientName: 'Hyper test' })
  let { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    socketRoot: '/tmp/hyper-vendor-turn-test',
    settings: {},
    tools: {
      name: 'acme',
      hash: 'h',
      tools: [
        {
          name: 'slow',
          description: 'A consumer tool that takes a while.',
          schemaVersion: 1,
          inputSchema: { type: 'object', properties: {} }
        }
      ]
    }
  })
  const opening: Step[] = [
    { dir: 'in', frame: { jsonrpc: '2.0', id: 'initialize', result: {} } },
    {
      dir: 'in',
      frame: { jsonrpc: '2.0', id: 'session/new', result: { sessionId: 'v1' } }
    }
  ]
  const events: Record<string, unknown>[] = []
  const outputs: Record<string, unknown>[] = []
  let seq = 0
  let armed: Uint8Array | null = null
  for (const step of [...opening, ...steps]) {
    if ('fire' in step && armed === null) continue
    const { entry, ctx } =
      'fire' in step
        ? noteEntry(seq, JSON.parse(Buffer.from(armed!).toString()))
        : 'socket' in step
          ? socketEntry(step.socket, seq)
          : 'stale' in step
            ? noteEntry(seq, step.stale)
            : 'note' in step
              ? noteEntry(seq, step.note)
              : bytesEntry(step.dir, step.frame, seq)
    if ('fire' in step) armed = null
    seq += 1
    const result = provider.agent.fold.apply(state, entry, ctx)
    state = result.state
    for (const output of result.out as unknown as Record<string, unknown>[]) {
      if (output['type'] === 'arm-timer') armed = output['note'] as Uint8Array
      if (output['type'] === 'cancel-timer') armed = null
      outputs.push(output)
      if (output['type'] === 'event' || output['type'] === 'final')
        events.push(output['event'] as Record<string, unknown>)
    }
  }
  return { events, outputs }
}

const recorded = (name: string): Step[] =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
  ) as Step[]

const turnsOf = (events: readonly Record<string, unknown>[]) =>
  events.filter(
    event =>
      event['type'] === 'turn.started' || event['type'] === 'turn.completed'
  )

const update = (u: Record<string, unknown>): Step => ({
  dir: 'in',
  frame: {
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 'v1', update: u }
  }
})
const chunk = (text: string) =>
  update({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text }
  })
const usage = update({ sessionUpdate: 'usage_update', used: 10, size: 100 })

// Recorded live (agy 1.6.4): a daemon cron whose tick runs a command and replies,
// all after the prompt that set it had ended.
test('a cron tick agy runs with no prompt open is its own turn, with its tool and reply', () => {
  const { events } = fold([...recorded('cron-tool-wake.json'), fire])
  const turns = turnsOf(events)
  expect(turns.map(e => [e['type'], e['outcome'] ?? null])).toEqual([
    ['turn.started', null],
    ['turn.completed', 'completed'],
    ['turn.started', null],
    ['turn.completed', 'completed']
  ])
  expect(turns[0]).toEqual({ type: 'turn.started', turnId: 'c1' })
  const vendor = turns[2]!
  expect(vendor['startedBy']).toEqual({
    kind: 'vendor',
    cause: { what: 'other' }
  })
  const id = vendor['turnId']
  expect(String(id)).toMatch(/^vendor\//)
  expect(turns[3]!['turnId']).toBe(id)
  // The cron's own call ended after its turn: it stays that turn's.
  const scheduleEnd = events.find(
    e =>
      e['type'] === 'tool.completed' &&
      e['toolCallId'] === 'call_fixture_0000000017'
  )
  expect(scheduleEnd?.['turnId']).toBe('c1')
  // The tick's command, its approval and its reply belong to agy's turn.
  const command = events.filter(
    e => e['toolCallId'] === 'call_fixture_00000000018'
  )
  expect(command.map(e => e['type'])).toContain('tool.completed')
  for (const e of command) expect(e['turnId']).toBe(id)
  const reply = events.find(
    e => e['type'] === 'text.completed' && e['turnId'] === id
  )
  expect(reply?.['text']).toBe('\n\ntick')
})

// Recorded live: a daemon command finished after its turn, and agy answered on its own.
test('a background command that ends after its turn keeps that turn, and agy’s reply opens one', () => {
  const { events } = fold([...recorded('daemon-cmd-wake.json'), fire])
  const turns = turnsOf(events)
  expect(turns.length).toBe(4)
  const id = turns[2]!['turnId']
  expect(turns[2]!['startedBy']).toEqual({
    kind: 'vendor',
    cause: { what: 'other' }
  })
  const done = events.find(
    e =>
      e['type'] === 'tool.completed' &&
      e['toolCallId'] === 'call_fixture_00000000020'
  )
  expect(done?.['turnId']).toBe('c1')
  const reply = events.find(
    e => e['type'] === 'text.completed' && e['turnId'] === id
  )
  expect(reply?.['text']).toBe('\n\nfinished')
  expect(turns[3]).toMatchObject({ turnId: id, outcome: 'completed' })
})

test('a message sent into agy’s own turn is a steer, and agy’s answer to it ends the turn', () => {
  const { events, outputs } = fold([
    chunk('working'),
    {
      dir: 'out',
      frame: {
        jsonrpc: '2.0',
        id: 'command/s1/0',
        method: 'session/prompt',
        params: { sessionId: 'v1', prompt: [] }
      }
    },
    usage,
    chunk('steered'),
    {
      dir: 'in',
      frame: {
        jsonrpc: '2.0',
        id: 'command/s1/0',
        result: { stopReason: 'end_turn' }
      }
    }
  ])
  expect(outputs).toContainEqual({
    type: 'steer-result',
    commandId: 's1',
    outcome: 'accepted'
  })
  const turns = turnsOf(events)
  expect(turns.map(e => e['type'])).toEqual(['turn.started', 'turn.completed'])
  expect(turns[1]).toMatchObject({ outcome: 'completed' })
  expect(
    events.filter(e => e['type'] === 'text.delta').map(e => e['turnId'])
  ).toEqual([turns[0]!['turnId'], turns[0]!['turnId']])
})

test('Stop ends agy’s own turn stopped, with no prompt answer to wait for', () => {
  const { events } = fold([
    chunk('working'),
    { note: { type: 'interrupt-intent', commandId: 'x', reason: 'stop' } }
  ])
  expect(turnsOf(events).at(-1)).toMatchObject({
    type: 'turn.completed',
    outcome: 'stopped'
  })
})

test('a usage update alone opens no turn', () => {
  const { events } = fold([usage])
  expect(turnsOf(events)).toEqual([])
})

const toolCall = (id: string, status: string) =>
  update({
    sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update',
    toolCallId: id,
    name: 'run_command',
    kind: 'execute',
    title: 'echo hi',
    status,
    rawInput: { CommandLine: 'echo hi' }
  })

test('thinking, then a tool in the same step of a wake, is one turn: the tool call cancels the close', () => {
  const { events, outputs } = fold([
    update({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'thinking' }
    }),
    usage,
    toolCall('t1', 'in_progress'),
    toolCall('t1', 'completed'),
    chunk('done'),
    usage,
    fire
  ])
  expect(outputs.filter(o => o['type'] === 'arm-timer')).toHaveLength(2)
  expect(outputs.filter(o => o['type'] === 'cancel-timer')).toHaveLength(1)
  expect(outputs.find(o => o['type'] === 'arm-timer')).toMatchObject({
    afterMs: 2000
  })
  const turns = turnsOf(events)
  expect(turns.map(e => e['type'])).toEqual(['turn.started', 'turn.completed'])
  expect(turns[1]).toMatchObject({ outcome: 'completed' })
})

test('agy’s own turn stays open until its close fires', () => {
  const { events } = fold([chunk('tick'), usage])
  expect(turnsOf(events).map(e => e['type'])).toEqual(['turn.started'])
})

test('a timer note that is no longer armed closes nothing', () => {
  const { events } = fold([
    chunk('tick'),
    usage,
    chunk('more'),
    { stale: { type: 'antigravity-vendor-turn-end', turn: 'x', armed: '0:0' } }
  ])
  expect(turnsOf(events).map(e => e['type'])).toEqual(['turn.started'])
})

const hostCall: Socket = {
  socket: {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'slow', arguments: {} }
  }
}

test('a consumer’s tool still running in agy’s own turn is not closed by the timer', () => {
  const { events, outputs } = fold([
    chunk('calling'),
    usage,
    hostCall,
    // The close armed by that usage update would fire 2 s later.
    fire
  ])
  expect(outputs.filter(o => o['type'] === 'cancel-timer')).toHaveLength(1)
  expect(turnsOf(events).map(e => e['type'])).toEqual(['turn.started'])
  expect(events.some(e => e['type'] === 'tool.completed')).toBe(false)
})

test('no close is armed while a consumer’s tool of that turn is running', () => {
  const { outputs, events } = fold([chunk('calling'), hostCall, usage, fire])
  expect(outputs.filter(o => o['type'] === 'arm-timer')).toHaveLength(0)
  expect(turnsOf(events).map(e => e['type'])).toEqual(['turn.started'])
})

// agy's ask_question as a form, in the shape recorded live (agy 1.6.4).
const form: Step = {
  dir: 'in',
  frame: {
    jsonrpc: '2.0',
    id: '9',
    method: 'elicitation/create',
    params: {
      sessionId: 'v1',
      toolCallId: 'ask-1',
      mode: 'form',
      message: 'The agent has a question.',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: {
            type: 'string',
            title: 'Pick a fruit',
            oneOf: [
              { const: '1', title: 'Apple' },
              { const: '2', title: 'Pear' }
            ]
          }
        }
      }
    }
  }
}

// The call agy names before it sends the call's form.
const askCall = update({
  sessionUpdate: 'tool_call',
  toolCallId: 'ask-1',
  name: 'ask_question',
  status: 'in_progress',
  rawInput: {
    questions: [{ question: 'Pick a fruit', options: ['Apple', 'Pear'] }]
  }
})

test('a form of agy’s that opens in its own turn cancels the close, and the turn waits for the answer', () => {
  const { events, outputs } = fold([
    chunk('asking'),
    usage,
    askCall,
    form,
    fire
  ])
  expect(outputs.filter(o => o['type'] === 'cancel-timer')).toHaveLength(1)
  expect(outputs.some(o => o['type'] === 'request-opened')).toBe(true)
  expect(turnsOf(events).map(e => e['type'])).toEqual(['turn.started'])
})

test('no close is armed while a form of that turn waits for an answer', () => {
  const { outputs, events } = fold([
    chunk('asking'),
    askCall,
    form,
    usage,
    fire
  ])
  expect(outputs.filter(o => o['type'] === 'arm-timer')).toHaveLength(0)
  expect(turnsOf(events).map(e => e['type'])).toEqual(['turn.started'])
})
