import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { sessionEventSchema } from '../../../events/schema.js'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext, FoldOutput } from '../../contract.js'
import { grok } from '../index.js'
import type { Body } from '../state.js'

const incarnation = 'helpers' as Incarnation
const connection = 'stdio#0' as ConnectionId
const provider = grok({ clientName: 'helpers' })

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

const initial = (folder = '/work') =>
  provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    sessionId: 'live' as SessionId,
    incarnation,
    folder,
    settings: { model: 'grok-4.7', permission: 'full' },
    tools: { tools: [], hash: '' }
  })

type State = ReturnType<typeof initial>['state']

const apply = (state: State, item: RecordEntry) =>
  provider.agent.fold.apply(state, item, context(item))

const eventsOf = (
  out: readonly FoldOutput<Body>[]
): Record<string, unknown>[] =>
  out.flatMap(output =>
    output.type === 'event' || output.type === 'final'
      ? [output.event as Record<string, unknown>]
      : []
  )

const notification = (sessionId: string, update: Record<string, unknown>) =>
  entry(1, 'in', {
    jsonrpc: '2.0',
    method: '_x.ai/session_notification',
    params: { sessionId, update }
  })

const openParent = (): State => {
  let { state } = initial()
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
      result: { sessionId: 'parent' }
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

const spawn = (sessionId: string, child: string, description: string) =>
  notification(sessionId, {
    sessionUpdate: 'subagent_spawned',
    child_session_id: child,
    description
  })

test('a helper approval keeps its helper id after the turn ends', () => {
  let state = openParent()
  state = apply(state, spawn('parent', 'child', 'Ask')).state
  const asked = apply(
    state,
    entry(6, 'in', {
      jsonrpc: '2.0',
      id: 'ask-1',
      method: 'session/request_permission',
      params: {
        sessionId: 'child',
        toolCall: {
          toolCallId: 't',
          title: 'run',
          kind: 'execute',
          rawInput: { command: 'true' }
        },
        options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow once' }]
      }
    })
  )
  expect(asked.out).toContainEqual(
    expect.objectContaining({
      type: 'request-opened',
      what: expect.objectContaining({
        kind: 'approval',
        origin: { turnId: null, helperId: 'child', caller: null }
      })
    })
  )
  const ended = apply(
    asked.state,
    entry(7, 'in', {
      jsonrpc: '2.0',
      id: 'command/c1/0',
      result: { stopReason: 'end_turn' }
    })
  )
  expect(ended.out.filter(item => item.type === 'request-closed')).toEqual([])
  expect(ended.out).toContainEqual(
    expect.objectContaining({ type: 'turn-ended', settled: false })
  )
})

test('an open tool completes on its recorded turn after a reattach', () => {
  let state = openParent()
  state = apply(
    state,
    entry(4, 'in', {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'parent',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'late-tool',
          title: 'read_file',
          rawInput: {}
        }
      }
    })
  ).state
  const ended = apply(
    state,
    entry(5, 'in', {
      jsonrpc: '2.0',
      id: 'command/c1/0',
      result: { stopReason: 'end_turn' }
    })
  )
  const boundary = ended.out.find(
    item => item.type === 'turn-ended' && item.settled
  )
  if (boundary?.type !== 'turn-ended' || !boundary.settled)
    throw new Error('missing settled turn')
  const body = JSON.parse(JSON.stringify(boundary.body)) as Body
  let replaced = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    sessionId: 'live' as SessionId,
    incarnation,
    folder: '/work',
    settings: {},
    tools: { tools: [], hash: '' },
    body
  }).state
  replaced = apply(
    replaced,
    entry(6, 'out', {
      jsonrpc: '2.0',
      id: 'command/c2/0',
      method: 'session/prompt',
      params: {}
    })
  ).state
  const done = eventsOf(
    apply(
      replaced,
      entry(7, 'in', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'parent',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'late-tool',
            status: 'completed',
            rawOutput: {}
          }
        }
      })
    ).out
  )
  expect(done.map(event => event['type'])).not.toContain('tool.started')
  expect(done).toContainEqual(
    expect.objectContaining({
      type: 'tool.completed',
      toolCallId: 'late-tool',
      turnId: 'c1'
    })
  )
})

type Row = { dir: 'in' | 'out'; value: Record<string, unknown> }

const load = (name: string) => {
  const path = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', name)
  const [header, ...lines] = readFileSync(path, 'utf8').trim().split('\n')
  const { sessionId: parent } = JSON.parse(header!) as { sessionId: string }
  const rows = lines.map(line => {
    const row = JSON.parse(line) as { dir: 'in' | 'out'; line: string }
    const value = JSON.parse(row.line) as Record<string, unknown>
    if (row.dir === 'out' && value['method'] === 'session/prompt')
      return { dir: row.dir, value: { ...value, id: 'command/turn/0' } }
    if (row.dir === 'in' && value['id'] === 'prompt')
      return { dir: row.dir, value: { ...value, id: 'command/turn/0' } }
    return { dir: row.dir, value }
  })
  return { parent, rows }
}

const view = (event: Record<string, unknown>) => ({
  type: event['type'] ?? null,
  turnId: event['turnId'] ?? null,
  helperId: event['helperId'] ?? null,
  text: event['text'] ?? event['message'] ?? null,
  itemId: event['itemId'] ?? null,
  toolCallId: event['toolCallId'] ?? null,
  name: event['name'] ?? null,
  outcome: event['outcome'] ?? null,
  status: event['status'] ?? null
})

const fold = (rows: readonly Row[]) => {
  let { state, out } = initial()
  const outputs: (readonly FoldOutput<Body>[])[] = [out]
  rows.forEach((row, index) => {
    const next = apply(state, entry(index + 1, row.dir, row.value))
    state = next.state
    outputs.push(next.out)
  })
  return { state, outputs }
}

const publicEvents = (outputs: readonly (readonly FoldOutput<Body>[])[]) =>
  outputs.flatMap(eventsOf)

const assertPublic = (events: readonly Record<string, unknown>[]): void => {
  events.forEach((event, index) => {
    const parsed = sessionEventSchema.safeParse({
      formatVersion: 1,
      id: `e${index}`,
      sessionId: 'session',
      at: 1_700_000_000_000,
      ...event
    })
    if (!parsed.success)
      throw new Error(
        `${String(event['type'])}: ${parsed.error.issues
          .map(issue => issue.message)
          .join('; ')}`
      )
  })
}

const textOf = (
  events: readonly Record<string, unknown>[],
  type: string,
  helperId: string | null
): string =>
  events
    .filter(
      event =>
        event['type'] === type && (event['helperId'] ?? null) === helperId
    )
    .map(event => String(event['text'] ?? ''))
    .join('')

/**
 * Parent turn usage plus helper turn_completed totals that arrived after
 * it. A helper that finished first is already inside the parent total.
 * A reaction wake is not part of either.
 */
const countedUsage = (parent: string, rows: readonly Row[]) => {
  let parentAt = -1
  let total = 0
  let late = 0
  let lateTotal = 0
  rows.forEach((row, index) => {
    if (row.dir !== 'in') return
    const params = row.value['params']
    if (params === null || typeof params !== 'object') return
    const update = (params as Record<string, unknown>)['update']
    if (update === null || typeof update !== 'object') return
    const body = update as Record<string, unknown>
    if (body['sessionUpdate'] !== 'turn_completed') return
    const prompt =
      typeof body['prompt_id'] === 'string' ? body['prompt_id'] : ''
    if (prompt.startsWith('subagent-completed-')) return
    const usage = body['usage']
    const tokens =
      usage !== null && typeof usage === 'object'
        ? (usage as { totalTokens?: unknown }).totalTokens
        : null
    if (typeof tokens !== 'number') return
    if ((params as { sessionId?: unknown }).sessionId === parent) {
      parentAt = index
      total = tokens
      return
    }
    if (parentAt !== -1 && index > parentAt) {
      total += tokens
      late += 1
      lateTotal += tokens
    }
  })
  return { total, late, lateTotal }
}

const recording = (
  name: string,
  parentWord: string,
  helpers: { word: string; command: string }[],
  stillRunning = true
) => {
  const { parent, rows } = load(name)
  const childPrompt = 'FIXTURE-CHILD-PROMPT'
  expect(
    rows.some(({ dir, value }) => {
      const params = value['params'] as
        | {
            sessionId?: string
            update?: { sessionUpdate?: string; content?: { text?: string } }
          }
        | undefined
      return (
        dir === 'in' &&
        value['method'] === 'session/update' &&
        typeof params?.sessionId === 'string' &&
        params.sessionId !== parent &&
        params.update?.sessionUpdate === 'user_message_chunk' &&
        params.update.content?.text === childPrompt
      )
    })
  ).toBe(true)
  const whole = fold(rows)
  const events = publicEvents(whole.outputs)
  assertPublic(events)
  const started = events.filter(event => event['type'] === 'turn.started')
  const completed = events.filter(event => event['type'] === 'turn.completed')
  expect(started).toHaveLength(1)
  expect(completed).toEqual([
    expect.objectContaining({
      turnId: started[0]?.['turnId'],
      outcome: 'completed'
    })
  ])
  const turnId = started[0]?.['turnId']
  const helperStarts = events.filter(
    event => event['type'] === 'helper.started'
  )
  const helperEnds = events.filter(
    event => event['type'] === 'helper.completed'
  )
  expect(helperStarts).toHaveLength(helpers.length)
  expect(helperEnds).toHaveLength(helpers.length)
  const main = textOf(events, 'text.completed', null)
  expect(main).toContain(parentWord)
  expect(events.filter(event => event['type'] === 'error')).toEqual([])
  for (const [index, helper] of helpers.entries()) {
    const helperId = helperStarts[index]?.['helperId']
    expect(typeof helperId).toBe('string')
    expect(helperEnds[index]).toMatchObject({
      helperId,
      outcome: 'completed',
      turnId
    })
    expect(textOf(events, 'text.completed', String(helperId))).toContain(
      helper.word
    )
    expect(textOf(events, 'text.delta', null)).not.toContain(helper.word)
    expect(main).not.toContain(helper.word)
    const commands = events.filter(
      event =>
        event['type'] === 'tool.started' &&
        event['kind'] === 'command' &&
        JSON.stringify(event).includes(helper.command)
    )
    expect(commands).toEqual([expect.objectContaining({ helperId, turnId })])
  }
  expect(
    events.filter(
      event =>
        event['type'] === 'tool.started' &&
        event['name'] === 'spawn_subagent' &&
        event['helperId'] !== undefined
    )
  ).toEqual([])
  const usage = events.filter(event => event['type'] === 'usage')
  const counted = countedUsage(parent, rows)
  // One usage, the parent turn's. A helper that ended after that turn
  // never replaces it: its usage waits for Grok's wake-up turn for it.
  expect(usage).toHaveLength(1)
  expect(usage[0]?.['turnId']).toBe(turnId)
  const waiting = Object.values(whole.state.helpers).filter(
    helper => helper.lateUsage !== null
  )
  expect(waiting).toHaveLength(counted.late)
  expect(
    waiting.reduce(
      (sum, helper) => sum + (helper.lateUsage?.tokens.total ?? 0),
      0
    )
  ).toBe(counted.lateTotal)
  const emitted = usage.reduce((sum, event) => {
    const tokens = event['tokens']
    const total =
      tokens !== null &&
      typeof tokens === 'object' &&
      typeof (tokens as { total?: unknown }).total === 'number'
        ? (tokens as { total: number }).total
        : 0
    return sum + total
  }, 0)
  expect(emitted).toBe(counted.total - counted.lateTotal)
  const shownText = events
    .filter(event =>
      [
        'text.delta',
        'text.completed',
        'reasoning.delta',
        'reasoning.completed',
        'notice',
        'message.user'
      ].includes(String(event['type']))
    )
    .map(event => String(event['text'] ?? event['message'] ?? ''))
    .join('\n')
  expect(shownText).not.toContain(childPrompt)
  const views = whole.outputs.map(out => eventsOf(out).map(view))
  for (let cut = 0; cut <= rows.length; cut += 1) {
    const prefix = fold(rows.slice(0, cut))
    expect(prefix.outputs.map(out => eventsOf(out).map(view))).toEqual(
      views.slice(0, cut + 1)
    )
  }
  let body: Body | null = null
  let settle = -1
  for (let index = 0; index < rows.length; index += 1) {
    const out = whole.outputs[index + 1] ?? []
    const ended = out.find(item => item.type === 'turn-ended' && item.settled)
    if (ended?.type === 'turn-ended' && ended.settled) {
      body = JSON.parse(JSON.stringify(ended.body)) as Body
      settle = index
      break
    }
  }
  if (body === null) throw new Error('the parent turn did not settle')
  if (stillRunning)
    expect(body.helpers?.some(helper => helper.settled === false)).toBe(true)
  let { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    sessionId: 'live' as SessionId,
    incarnation,
    folder: '/work',
    settings: { model: 'grok-4.7', permission: 'full' },
    tools: { tools: [], hash: '' },
    body
  })
  const suffix: Record<string, unknown>[] = []
  rows.slice(settle + 1).forEach((row, index) => {
    const next = apply(state, entry(settle + index + 2, row.dir, row.value))
    state = next.state
    suffix.push(...eventsOf(next.out))
  })
  const before = publicEvents(whole.outputs.slice(0, settle + 2))
  expect([...before, ...suffix].map(view)).toEqual(events.map(view))
  return { rows, events, turnId }
}

test('one helper stays on the helper through a reattach', () => {
  recording('helper-one.jsonl', 'PARENT-OAK', [
    { word: 'HELPER-PINE', command: 'HELPER-CMD-PINE' }
  ])
})

test('two overlapping helpers stay distinct through a reattach', () => {
  recording('helper-two.jsonl', 'PARENT-MAPLE', [
    { word: 'HELPER-BIRCH', command: 'HELPER-CMD-BIRCH' },
    { word: 'HELPER-CEDAR', command: 'HELPER-CMD-CEDAR' }
  ])
})

test('foreground helpers can finish before the parent settles', () => {
  recording(
    'helper-waited.jsonl',
    'PARENT-ASH',
    [
      { word: 'HELPER-WILLOW', command: 'HELPER-CMD-WILLOW' },
      { word: 'HELPER-ALDER', command: 'HELPER-CMD-ALDER' }
    ],
    false
  )
})
