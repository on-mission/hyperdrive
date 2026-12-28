import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext, FoldOutput, Provider } from '../../contract.js'
import { antigravity, type Body } from '../index.js'

/** The mode agy reports it is in: at start, and later in its config updates. */

const incarnation = 'mode-report' as Incarnation
const connection = 'stdio#0' as ConnectionId

const frame = (
  seq: number,
  value: unknown
): { entry: RecordEntry; ctx: FoldContext } => ({
  entry: {
    kind: 'bytes',
    dir: 'in',
    connection,
    opId: null,
    bytes: Buffer.from(`${JSON.stringify(value)}\n`),
    stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
  },
  ctx: {
    incarnation,
    startByte: 0,
    anchorAt: b => ({ incarnation, connection, dir: 'in', seq, byteOffset: b })
  }
})

/** agy's config update as recorded live (agy 1.6.4), with the values given. */
const configUpdate = (model: string, effort: string, mode: string) => ({
  jsonrpc: '2.0',
  method: 'session/update',
  params: {
    sessionId: 'v1',
    update: {
      sessionUpdate: 'config_option_update',
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: model,
          options: []
        },
        {
          id: 'thought_level',
          name: 'Thinking Level',
          category: 'thought_level',
          type: 'select',
          currentValue: effort,
          options: []
        },
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          currentValue: mode,
          options: []
        }
      ]
    }
  }
})

/** A session started with `settings` that agy says opened in `opened`; every output. */
const start = (settings: Record<string, unknown>, opened: string) => {
  const provider = antigravity({
    clientName: 'Hyper test'
  }) as unknown as Provider<unknown, Body>
  let state: unknown = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'new',
    folder: '/tmp/antigravity-test',
    sessionId: 'live' as SessionId,
    incarnation,
    settings,
    tools: { tools: [], hash: '' }
  }).state
  let seq = 1
  const outputs: FoldOutput<Body>[] = []
  const feed = (value: unknown) => {
    const next = frame(seq, value)
    seq += 1
    const step = provider.agent.fold.apply(
      state as never,
      next.entry,
      next.ctx
    ) as { state: unknown; out: FoldOutput<Body>[] }
    state = step.state
    outputs.push(...step.out)
    return step.out
  }
  feed({
    jsonrpc: '2.0',
    id: 'initialize',
    result: { agentInfo: { version: '1.6.4' } }
  })
  let pending = feed({
    jsonrpc: '2.0',
    id: 'session/new',
    result: {
      sessionId: 'v1',
      modes: {
        currentModeId: opened,
        availableModes: [
          { id: 'default' },
          { id: 'accept-edits' },
          { id: 'plan' }
        ]
      }
    }
  })
  while (pending.some(item => item.type === 'send')) {
    const send = pending.find(item => item.type === 'send') as {
      actionId: string
    }
    pending = feed({ jsonrpc: '2.0', id: send.actionId, result: {} })
  }
  return { feed, outputs }
}

const reports = (outputs: readonly FoldOutput<Body>[]) =>
  outputs.filter(item => item.type === 'settings-result')
const selections = (outputs: readonly FoldOutput<Body>[]) =>
  outputs.flatMap(item =>
    item.type === 'event' && item.event.type === 'session.selection'
      ? [item.event]
      : []
  )

test('under Full access, a session agy opens in plan mode is stated as Plan', () => {
  const { outputs } = start(
    {
      model: 'gemini-4-hydrogen',
      settings: { effort: 'low', permission: 'full' }
    },
    'plan'
  )
  expect(reports(outputs)).toEqual([
    {
      type: 'settings-result',
      result: {
        kind: 'applied',
        reported: {
          model: 'gemini-4-hydrogen',
          settings: { effort: 'low', permission: 'full', interaction: 'plan' }
        }
      }
    }
  ])
  expect(selections(outputs)).toMatchObject([
    { model: 'gemini-4-hydrogen', settings: { interaction: 'plan' } }
  ])
})

test('a session that opens in the mode its settings name reports nothing', () => {
  const { outputs } = start(
    {
      model: 'gemini-4-hydrogen',
      settings: { effort: 'low', permission: 'full' }
    },
    'default'
  )
  expect(reports(outputs)).toEqual([])
})

test('a mode agy reports later in its config update is stated, once', () => {
  const { feed, outputs } = start(
    {
      model: 'gemini-4-hydrogen',
      settings: { effort: 'low', permission: 'supervised' }
    },
    'default'
  )
  const before = reports(outputs).length
  const first = feed(configUpdate('gemini-4-hydrogen', 'low', 'accept-edits'))
  expect(reports(first)).toMatchObject([
    {
      result: {
        kind: 'applied',
        reported: { settings: { permission: 'accept-edits' } }
      }
    }
  ])
  const again = feed(configUpdate('gemini-4-hydrogen', 'low', 'accept-edits'))
  expect(reports(again)).toEqual([])
  expect(before).toBe(0)
})

test('a mode no setting names is left in the raw record', () => {
  const { feed } = start(
    {
      model: 'gemini-4-hydrogen',
      settings: { effort: 'low', permission: 'supervised' }
    },
    'default'
  )
  expect(
    reports(feed(configUpdate('gemini-4-hydrogen', 'low', 'auto')))
  ).toEqual([])
})

test('a model and effort agy reports after the session opened are stated', () => {
  const { feed } = start(
    {
      model: 'gemini-4-hydrogen',
      settings: { effort: 'low', permission: 'full' }
    },
    'default'
  )
  expect(
    reports(feed(configUpdate('gemini-4-carbon', 'medium', 'default')))
  ).toMatchObject([
    {
      result: {
        kind: 'applied',
        reported: { model: 'gemini-4-carbon', settings: { effort: 'medium' } }
      }
    }
  ])
})
