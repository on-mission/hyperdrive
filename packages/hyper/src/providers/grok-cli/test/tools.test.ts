import { expect, test } from 'vitest'
import type { JsonValue } from '../../../events/json.js'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext, FoldOutput } from '../../contract.js'
import { grok } from '../index.js'
import type { Body } from '../state.js'

const incarnation = 'test' as Incarnation
const connection = 'stdio#0' as ConnectionId
const provider = grok({ clientName: 'Hyper test' })

const entry = (
  seq: number,
  dir: 'in' | 'out',
  value: unknown
): RecordEntry => ({
  kind: 'bytes',
  dir,
  connection,
  opId: null,
  bytes: Buffer.from(`${JSON.stringify(value)}\n`),
  stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
})

const context = (item: RecordEntry): FoldContext => ({
  incarnation,
  startByte: 0,
  anchorAt: byteOffset => ({
    incarnation,
    connection,
    dir: item.kind === 'bytes' ? item.dir : 'note',
    seq: item.stamp.seq,
    byteOffset
  })
})

type GrokFold = typeof provider.agent.fold
type GrokState = ReturnType<GrokFold['initial']>['state']

const applyFold = (fold: GrokFold, state: GrokState, item: RecordEntry) =>
  fold.apply(state, item, context(item))

const apply = (state: GrokState, item: RecordEntry) =>
  applyFold(provider.agent.fold, state, item)

/**
 * What a Hyper from before c95519bf saves when a turn ends before the
 * command is in the body. The command stays in the journal after these events.
 */
const savedByOlderHyper: {
  body: Body
  events: Array<{ type: string; turnId: string; outcome: string }>
} = {
  body: {
    sessionId: 'vendor-1',
    endedTurnId: 'c1',
    socket: { decoders: {}, calls: {} }
  },
  events: [{ type: 'turn.completed', turnId: 'c1', outcome: 'completed' }]
}

/**
 * Tool-memory fields that Hyper copies on restore. It reads tools
 * and roles. stopped and continues are not part of that shape.
 */
const open = () => {
  let { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    sessionId: 'live' as SessionId,
    incarnation,
    folder: '/work',
    settings: {},
    tools: { tools: [], hash: '' }
  })
  state = apply(
    state,
    entry(1, 'out', {
      jsonrpc: '2.0',
      id: 'initialize',
      method: 'initialize',
      params: { _meta: { hyperOwnTurns: true } }
    })
  ).state
  state = apply(
    state,
    entry(1, 'in', { jsonrpc: '2.0', id: 'initialize', result: {} })
  ).state
  state = apply(
    state,
    entry(2, 'out', {
      jsonrpc: '2.0',
      id: 'session',
      method: 'session/new',
      params: { cwd: '/work', mcpServers: [] }
    })
  ).state
  state = apply(
    state,
    entry(2, 'in', {
      jsonrpc: '2.0',
      id: 'session',
      result: { sessionId: 'vendor-1' }
    })
  ).state
  state = apply(
    state,
    entry(3, 'out', {
      jsonrpc: '2.0',
      id: 'command/c1/0',
      method: 'session/prompt',
      params: {}
    })
  ).state
  return state
}

const update = (body: unknown) =>
  entry(4, 'in', {
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 'vendor-1', update: body }
  })

const events = (
  out: readonly FoldOutput<{
    sessionId: string | null
    endedTurnId: string | null
  }>[]
) =>
  out.flatMap(output =>
    output.type === 'event' || output.type === 'final' ? [output] : []
  )

test('a finished command keeps Grok output, and an edit keeps the file text', () => {
  let state = open()
  state = apply(
    state,
    update({
      sessionUpdate: 'tool_call',
      toolCallId: 'edit',
      title: 'search_replace',
      rawInput: { path: 'note.txt', old_string: '', new_string: 'JUNIPER' }
    })
  ).state
  const done = apply(
    state,
    entry(5, 'in', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'vendor-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'edit',
          status: 'completed',
          rawOutput: { output_for_prompt: '' }
        }
      }
    })
  ).out
  expect(events(done)[0]).toMatchObject({
    event: {
      type: 'tool.completed',
      status: 'completed',
      changes: [{ path: 'note.txt', kind: 'add', after: 'JUNIPER' }]
    }
  })
  const command = apply(
    open(),
    entry(5, 'in', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'vendor-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 't1',
          kind: 'execute',
          status: 'completed',
          rawOutput: { output_for_prompt: 'JUNIPER\n', exit_code: 0 }
        }
      }
    })
  ).out
  expect(events(command)[0]).toMatchObject({
    event: {
      type: 'tool.completed',
      output: 'JUNIPER\n',
      exitCode: 0,
      status: 'completed'
    }
  })
})

test('an exit finishes the open answer once, and a replay finishes it the same way', () => {
  const chunk = update({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Partial' }
  })
  const exited = (seq: number): RecordEntry => ({
    kind: 'exit',
    code: null,
    signal: null,
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  })
  const started = apply(open(), chunk).state
  const live = apply(started, exited(5))
  const completed = live.out.filter(item => item.type === 'final')
  expect(completed).toMatchObject([
    {
      type: 'final',
      event: { type: 'text.completed', text: 'Partial', turnId: 'c1' }
    }
  ])
  expect(
    apply(live.state, exited(6)).out.filter(item => item.type === 'final')
  ).toEqual([])
  const replay = apply(apply(open(), chunk).state, exited(5))
  expect(replay.out.filter(item => item.type === 'final')).toEqual(completed)
})

test('stop and a follow-up settle differently from a finished turn', () => {
  const finish = (reason: 'stop' | 'follow-up' | null, stopReason: string) => {
    let state = open()
    if (reason !== null) {
      const note: RecordEntry = {
        kind: 'note',
        opId: 'note',
        bytes: Buffer.from(
          JSON.stringify({ type: 'interrupt-intent', reason })
        ),
        stamp: { seq: 4, wallMs: 4, monoMs: 4, formatVersion: 1 }
      }
      state = apply(state, note).state
    }
    return apply(
      state,
      entry(5, 'in', {
        jsonrpc: '2.0',
        id: 'command/c1/0',
        result: { stopReason }
      })
    ).out
  }
  const outcome = (
    out: readonly FoldOutput<{
      sessionId: string | null
      endedTurnId: string | null
    }>[]
  ) =>
    out.find(
      item => item.type === 'event' && item.event['type'] === 'turn.completed'
    )
  expect(outcome(finish('stop', 'cancelled'))).toMatchObject({
    event: { outcome: 'stopped' }
  })
  expect(outcome(finish('follow-up', 'cancelled'))).toMatchObject({
    event: { outcome: 'interrupted' }
  })
  expect(outcome(finish('stop', 'end_turn'))).toMatchObject({
    event: { outcome: 'completed' }
  })
})

test('a cancelled turn stops an open foreground command once', () => {
  const command = {
    sessionUpdate: 'tool_call',
    title: 'run_terminal_command',
    rawInput: { command: 'sleep 5' },
    _meta: { 'x.ai/tool': { name: 'run_terminal_command', kind: 'execute' } }
  }
  let state = apply(open(), update({ ...command, toolCallId: 'shell' })).state
  state = apply(state, update({ ...command, toolCallId: 'bg' })).state
  state = apply(
    state,
    entry(5, 'in', {
      jsonrpc: '2.0',
      method: '_x.ai/task_backgrounded',
      params: { update: { toolCallId: 'bg' } }
    })
  ).state
  const note: RecordEntry = {
    kind: 'note',
    opId: 'note',
    bytes: Buffer.from(
      JSON.stringify({ type: 'interrupt-intent', reason: 'stop' })
    ),
    stamp: { seq: 6, wallMs: 6, monoMs: 6, formatVersion: 1 }
  }
  state = apply(state, note).state
  const ended = apply(
    state,
    entry(7, 'in', {
      jsonrpc: '2.0',
      id: 'command/c1/0',
      result: { stopReason: 'cancelled' }
    })
  )
  const completed = events(ended.out)
    .map(item => item.event)
    .filter(event => event['type'] === 'tool.completed')
  expect(completed).toEqual([
    expect.objectContaining({
      type: 'tool.completed',
      toolCallId: 'shell',
      status: 'stopped',
      turnId: 'c1'
    })
  ])
  const late = apply(
    ended.state,
    entry(8, 'in', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'vendor-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'shell',
          status: 'completed',
          rawOutput: { output: 'late' }
        }
      }
    })
  )
  expect(
    events(late.out)
      .map(item => item.event)
      .filter(event => event['type'] === 'tool.completed')
  ).toEqual([])
})

const ofType = (
  out: readonly FoldOutput<{
    sessionId: string | null
    endedTurnId: string | null
  }>[],
  type: string
) =>
  events(out)
    .map(item => item.event)
    .filter(event => event['type'] === type)

const stopNote = (seq: number): RecordEntry => ({
  kind: 'note',
  opId: 'note',
  bytes: Buffer.from(
    JSON.stringify({ type: 'interrupt-intent', reason: 'stop' })
  ),
  stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
})

const shellCall = {
  sessionUpdate: 'tool_call',
  toolCallId: 'shell',
  title: 'run_terminal_command',
  rawInput: { command: 'sleep 5' },
  _meta: { 'x.ai/tool': { name: 'run_terminal_command', kind: 'execute' } }
}

const continued = (fold: GrokFold, body: Body): GrokState =>
  fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    sessionId: 'live' as SessionId,
    incarnation,
    folder: '/work',
    settings: {},
    tools: { tools: [], hash: '' },
    body
  }).state

test('a command opened after the turn an older Hyper saved stops once', () => {
  expect(savedByOlderHyper.events).toEqual([
    {
      type: 'turn.completed',
      turnId: savedByOlderHyper.body.endedTurnId,
      outcome: 'completed'
    }
  ])
  // The open command is in the journal after this body, not in the body.
  expect(savedByOlderHyper.body.tools).toBeUndefined()
  const prompt = entry(5, 'out', {
    jsonrpc: '2.0',
    id: 'command/c2/0',
    method: 'session/prompt',
    params: {}
  })
  const command = entry(6, 'in', {
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 'vendor-1', update: shellCall }
  })
  const taken = continued(provider.agent.fold, savedByOlderHyper.body)
  const replayedPrompt = applyFold(provider.agent.fold, taken, prompt)
  const replayedCommand = applyFold(
    provider.agent.fold,
    replayedPrompt.state,
    command
  )
  const noted = applyFold(
    provider.agent.fold,
    replayedCommand.state,
    stopNote(7)
  )
  const ended = applyFold(
    provider.agent.fold,
    noted.state,
    entry(8, 'in', {
      jsonrpc: '2.0',
      id: 'command/c2/0',
      result: { stopReason: 'cancelled' }
    })
  )
  const late = applyFold(
    provider.agent.fold,
    ended.state,
    entry(9, 'in', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'vendor-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'shell',
          status: 'completed',
          rawOutput: { output: 'late' }
        }
      }
    })
  )
  const seen = [
    ...replayedPrompt.out,
    ...replayedCommand.out,
    ...noted.out,
    ...ended.out,
    ...late.out
  ]
  expect(ofType(seen, 'tool.completed')).toEqual([
    expect.objectContaining({
      type: 'tool.completed',
      toolCallId: 'shell',
      status: 'stopped',
      turnId: 'c2'
    })
  ])
  expect(ofType(seen, 'turn.completed')).toEqual([
    expect.objectContaining({
      type: 'turn.completed',
      turnId: 'c2',
      outcome: 'stopped'
    })
  ])
})

test.each([
  {
    body: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Late first answer' }
    },
    expected: { type: 'notice', message: 'Late first answer' }
  },
  {
    body: {
      sessionUpdate: 'tool_call',
      toolCallId: 'late-command',
      title: 'run_terminal_command',
      rawInput: { command: 'pwd' }
    },
    expected: { type: 'tool.started', toolCallId: 'late-command' }
  }
])('a late $expected.type stays with its prompt across replay', ({
  body,
  expected
}) => {
  const settled = apply(
    open(),
    entry(4, 'in', {
      jsonrpc: '2.0',
      id: 'command/c1/0',
      result: { stopReason: 'end_turn', _meta: { promptId: 'first' } }
    })
  )
  const turnEnd = settled.out.find(item => item.type === 'turn-ended')
  if (turnEnd?.type !== 'turn-ended' || !turnEnd.settled)
    throw new Error('missing settled turn')
  const replay = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    sessionId: 'live' as SessionId,
    incarnation,
    folder: '/work',
    settings: {},
    tools: { tools: [], hash: '' },
    body: turnEnd.body
  }).state
  const sendNext = entry(5, 'out', {
    jsonrpc: '2.0',
    id: 'command/c2/0',
    method: 'session/prompt',
    params: {}
  })
  const late = entry(6, 'in', {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'vendor-1',
      _meta: { promptId: 'first' },
      update: body
    }
  })
  const live = apply(apply(settled.state, sendNext).state, late)
  const rebuilt = apply(apply(replay, sendNext).state, late)
  expect(rebuilt.out).toEqual(live.out)
  expect(events(live.out).map(item => item.event)).toMatchObject([
    { ...expected, turnId: 'c1' }
  ])
  const untagged = apply(
    live.state,
    update({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Current answer' }
    })
  )
  expect(events(untagged.out).map(item => item.event)).toMatchObject([
    { type: 'text.delta', turnId: 'c2', text: 'Current answer' }
  ])
})

const compactionUpdate = (
  seq: number,
  kind: string,
  extra: Record<string, unknown> = {}
) =>
  entry(seq, 'in', {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'vendor-1',
      update: { sessionUpdate: kind, ...extra }
    }
  })

const compactionEvents = (
  out: readonly FoldOutput<{
    sessionId: string | null
    endedTurnId: string | null
  }>[]
) =>
  events(out)
    .map(item => item.event)
    .filter(event => String(event['type']).startsWith('compaction.'))

test('a replaced host finishes compaction with the attempt id from the start', () => {
  const started = apply(open(), compactionUpdate(4, 'auto_compact_started'))
  const attemptId = `compaction-${incarnation}-4-0`
  const ended = apply(
    started.state,
    entry(5, 'in', {
      jsonrpc: '2.0',
      id: 'command/c1/0',
      result: { stopReason: 'end_turn' }
    })
  )
  const turnEnd = ended.out.find(item => item.type === 'turn-ended')
  if (turnEnd?.type !== 'turn-ended' || !turnEnd.settled)
    throw new Error('missing settled turn')
  const replay = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    sessionId: 'live' as SessionId,
    incarnation,
    folder: '/work',
    settings: {},
    tools: { tools: [], hash: '' },
    body: turnEnd.body
  }).state
  const finish = compactionUpdate(6, 'auto_compact_failed', {
    error: 'vendor failed compaction'
  })
  const live = apply(ended.state, finish)
  const rebuilt = apply(replay, finish)
  expect(compactionEvents(rebuilt.out)).toEqual(compactionEvents(live.out))
  expect(compactionEvents(live.out)).toEqual([
    {
      type: 'compaction.finished',
      attemptId,
      turnId: 'c1',
      outcome: 'failed',
      message: 'vendor failed compaction'
    }
  ])
})

test('a real Grok compaction outcome survives a turn end and replay once', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { DurableSessionStore } = await import('../../../host/session-store.js')
  const { createSharedProjection, makeEntry, sharedEntries } = await import(
    '../../../events/projection.js'
  )
  const { fixtureDefinition } = await import('../../../test/fake-provider.js')
  const started = apply(open(), compactionUpdate(4, 'auto_compact_started'))
  const ended = apply(
    started.state,
    entry(5, 'in', {
      jsonrpc: '2.0',
      id: 'command/c1/0',
      result: { stopReason: 'end_turn' }
    })
  )
  const finished = apply(
    ended.state,
    compactionUpdate(6, 'auto_compact_completed')
  )
  const start = events(started.out).find(
    item => item.event.type === 'compaction.started'
  )
  const end = events(ended.out).find(
    item => item.event.type === 'turn.completed'
  )
  const finish = events(finished.out).find(
    item => item.event.type === 'compaction.finished'
  )
  if (start === undefined || end === undefined || finish === undefined)
    throw new Error('Missing Grok compaction or turn event')
  const sessionId = 'live' as SessionId
  const definition = fixtureDefinition(
    sessionId,
    incarnation,
    {},
    { hash: '', tools: [] }
  )
  const directory = mkdtempSync(join(tmpdir(), 'hyper-grok-compaction-'))
  const store = DurableSessionStore.create(directory, definition)
  try {
    const saved = [start.event, end.event, finish.event, finish.event].map(
      (value, index) =>
        JSON.parse(
          JSON.stringify(
            makeEntry(sessionId, value, `entry-${index}`, index + 1)
          )
        ) as JsonValue
    )
    store.appendHistory('start', [saved[0]!])
    expect(store.historySummary().openCompactions?.size).toBe(1)
    store.appendHistory('turn-end', [saved[1]!])
    expect(store.historySummary().openCompactions?.size).toBe(0)
    store.appendHistory('finish', [saved[2]!, saved[3]!])
    expect(store.historySummary().openCompactions?.size).toBe(0)
    const history = {
      definition,
      resume: undefined,
      historyRevision: store.historyRevision(),
      entries: [...store.history(true)]
    }
    const full = sharedEntries(sessionId, history, true)
    expect(
      full
        .filter(item => item.type === 'compaction.finished')
        .map(item => item.outcome)
    ).toEqual(['interrupted', 'completed'])
    for (let split = 0; split <= history.entries.length; split++) {
      const project = createSharedProjection(sessionId)
      const before = project(
        { ...history, entries: history.entries.slice(0, split) },
        true
      )
      const restored = createSharedProjection(
        sessionId,
        undefined,
        undefined,
        undefined,
        project.checkpoint()
      )
      const after = restored(
        { ...history, entries: history.entries.slice(split) },
        true
      )
      expect([...before, ...after]).toEqual(full)
    }
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a requested Grok compaction, which sends only its completion, shows as started and finished', () => {
  const attemptId = `compaction-${incarnation}-4-0`
  const done = apply(
    open(),
    compactionUpdate(4, 'auto_compact_completed', {
      tokens_before: 23933,
      tokens_after: 23933,
      summary_preview: null
    })
  )
  expect(compactionEvents(done.out)).toEqual([
    { type: 'compaction.started', attemptId, turnId: 'c1' },
    {
      type: 'compaction.finished',
      attemptId,
      turnId: 'c1',
      outcome: 'completed',
      message: null,
      tokensBefore: 23933,
      tokensAfter: 23933
    }
  ])
  // A failure with no attempt open still stays raw.
  expect(
    compactionEvents(
      apply(done.state, compactionUpdate(5, 'auto_compact_failed')).out
    )
  ).toEqual([])
})
