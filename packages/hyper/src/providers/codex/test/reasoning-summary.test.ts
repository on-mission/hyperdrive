import { expect, test } from 'vitest'
import type { JsonValue } from '../../../events/json.js'
import type { SessionId } from '../../../events/values.js'
import type { ConnectionId, Incarnation } from '../../../keeper/record.js'
import { codex } from '../index.js'

const incarnation = 'fixture' as Incarnation
const connection = 'stdio#0' as ConnectionId

const start = {
  nodeBinary: process.execPath,
  folder: '/work',
  sessionId: 'session' as SessionId,
  incarnation,
  tools: { hash: '', tools: [] }
}

const settings = (consumer?: string) => ({
  folder: '/work',
  model: 'gpt-6-luna',
  settings: { permission: 'supervised' },
  ...(consumer === undefined
    ? {}
    : { harnessOptions: { codex: { model_reasoning_summary: consumer } } })
})

const withHostTools = {
  socketRoot: '/tmp/codex-test-sockets',
  tools: {
    hash: 'fixture',
    tools: [
      {
        name: 'fixture_ping',
        schemaVersion: 1,
        description: 'Returns pong.',
        inputSchema: { type: 'object', properties: {} }
      }
    ]
  }
}

/**
 * A stand-in app-server: the record of one start, then the `summary` of the
 * first turn the provider encodes.
 */
const turnSummary = (input: {
  /** The answer to the provider's `config/read`, or null for none yet. */
  configRead: JsonValue | null
  consumer?: string
  /** The record's `initialize` as an older Hyper wrote it: no mark. */
  olderRecord?: boolean
  /** The session has host tools, so a host-tools server is selected. */
  hostTools?: boolean
}) => {
  const provider = codex({ clientName: 'Hyper' })
  const { state, out: opening } = provider.agent.fold.initial({
    ...start,
    ...(input.hostTools === true ? withHostTools : {}),
    mode: 'new',
    settings: settings(input.consumer)
  })
  const entry = (dir: 'in' | 'out', frame: JsonValue) =>
    provider.agent.fold.apply(
      state,
      {
        kind: 'bytes',
        dir,
        connection,
        opId: null,
        stamp: { seq: 1, wallMs: 1, monoMs: 1, formatVersion: 1 },
        bytes: Buffer.from(`${JSON.stringify(frame)}\n`)
      },
      {
        incarnation,
        startByte: 0,
        anchorAt: (byteOffset: number) => ({
          incarnation,
          connection,
          dir,
          seq: 1,
          byteOffset
        })
      }
    ).out
  // The record holds the `initialize` Hyper wrote, before its answer.
  const initialize = opening.find(
    item => item.type === 'send' && item.actionId === 'initialize'
  )
  if (initialize?.type !== 'send') throw new Error('Missing initialize')
  const written = JSON.parse(Buffer.from(initialize.bytes).toString())
  if (input.olderRecord === true) delete written.params._meta
  entry('out', written)
  const sent = entry('in', { id: 'initialize', result: {} }).flatMap(item =>
    item.type === 'send' ? [item.actionId] : []
  )
  // Without host tools the thread is asked for at once, not after the
  // config answer.
  if (input.hostTools !== true) expect(sent).toContain('thread')
  const afterRead =
    input.configRead === null
      ? []
      : entry('in', {
          id: 'hyper/person-config',
          ...(input.configRead as Record<string, JsonValue>)
        })
  entry('in', { id: 'thread', result: { thread: { id: 'thr_1' } } })
  const prompt = provider.agent.driver.encode(
    state,
    { type: 'prompt', text: 'hi' },
    'prompt'
  )
  if (!Array.isArray(prompt) || !prompt[0] || !('bytes' in prompt[0]))
    throw new Error('Missing prompt request')
  return {
    summary: JSON.parse(Buffer.from(prompt[0].bytes).toString()).params.summary,
    afterRead,
    sent
  }
}

const read = (value: JsonValue) => ({
  result: { config: { model_reasoning_summary: value }, origins: {} }
})

test("the consumer's reasoning summary goes over the person's own", () => {
  expect(
    turnSummary({ consumer: 'concise', configRead: read('detailed') }).summary
  ).toBe('concise')
})

test("the person's own reasoning summary is the turn's, none included", () => {
  const detailed = turnSummary({ configRead: read('detailed') })
  expect(detailed.sent).toContain('hyper/person-config')
  expect(detailed.summary).toBe('detailed')
  expect(turnSummary({ configRead: read('none') }).summary).toBe('none')
})

test('with neither set, or no answer from Codex, the turn asks for auto', () => {
  // Codex gives null for an unset key.
  expect(turnSummary({ configRead: read(null) }).summary).toBe('auto')
  expect(turnSummary({ configRead: null }).summary).toBe('auto')
  const failed = turnSummary({
    configRead: { error: { code: -32600, message: 'unknown variant' } }
  })
  expect(failed.summary).toBe('auto')
  // A failed read is passed on as the raw frame it was and nothing else.
  expect(failed.afterRead.map(item => item.type)).toEqual(['raw'])
})

test('an agent an older Hyper started is never asked, and uses auto', () => {
  // The same start replayed from a record whose `initialize` has no mark.
  const older = turnSummary({ configRead: null, olderRecord: true })
  expect(older.sent).not.toContain('hyper/person-config')
  expect(older.summary).toBe('auto')

  // Rebuilt from a settled turn end that saved no value: nothing is sent.
  const continued = codex({ clientName: 'Hyper' }).agent.fold.initial({
    ...start,
    mode: 'continue',
    settings: settings(),
    body: {} as never
  })
  expect(continued.out.filter(item => item.type === 'send')).toEqual([])
  expect(continued.state.personSummary).toBeNull()
})

test('host tools: only an agent Hyper started is asked for its config', () => {
  // Started by this Hyper: the one config read that host tools already make.
  const started = turnSummary({ configRead: null, hostTools: true })
  expect(started.sent).toEqual([
    'initialized',
    'limits/read/0',
    'hyper/live-tools-config'
  ])

  // An older Hyper's record, replayed: no config read is declared. The
  // sends left are that Hyper's own start-up frames, already in its record.
  const older = turnSummary({
    configRead: null,
    hostTools: true,
    olderRecord: true
  })
  expect(older.sent).toEqual(['initialized', 'limits/read/0', 'thread'])
  expect(older.summary).toBe('auto')
})
