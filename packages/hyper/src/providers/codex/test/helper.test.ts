import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { writeEventSchema } from '../../../events/schema.js'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext } from '../../contract.js'
import { codex } from '../index.js'

test('a real Codex helper turn starts and ends without settling the root turn', () => {
  const frames = JSON.parse(
    readFileSync(
      new URL('./fixtures/helper-0.177.4.json', import.meta.url),
      'utf8'
    )
  ) as Array<{
    method: string
    params: { item?: { type?: string }; threadId?: string; turnId?: string }
  }>
  const collab = frames.find(
    frame => frame.params['item']?.type === 'collabAgentToolCall'
  )
  if (collab === undefined)
    throw new Error('fixture lacks the parent collab item')
  const root = collab.params['threadId'] as string
  const rootTurn = collab.params['turnId'] as string
  const incarnation = 'helper-fixture' as Incarnation
  const connection = 'stdio#0' as ConnectionId
  const provider = codex({ clientName: 'Hyper' })
  let { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'helper-session' as SessionId,
    incarnation,
    body: { thread: root, settings: {} }
  })
  const apply = (frame: unknown, seq: number) => {
    const entry: RecordEntry = {
      kind: 'bytes',
      dir: 'in',
      connection,
      opId: null,
      bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
      stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
    }
    const context: FoldContext = {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection,
        dir: 'in',
        seq,
        byteOffset
      })
    }
    return provider.agent.fold.apply(state, entry, context).out
  }
  apply(
    {
      method: 'turn/started',
      params: { threadId: root, turn: { id: rootTurn } }
    },
    0
  )
  const outputs = frames.flatMap((frame, i) => apply(frame, i + 1))
  const helperStart = outputs.find(
    output => output.type === 'turn-started' && output.helper === true
  )
  if (helperStart?.type !== 'turn-started')
    throw new Error('helper turn not started')
  expect(outputs).toContainEqual({
    type: 'turn-ended',
    turnId: helperStart.turnId,
    settled: false
  })
  const helperId = frames.find(
    frame => frame.method === 'thread/tokenUsage/updated'
  )?.params['threadId']
  if (typeof helperId !== 'string') throw new Error('fixture lacks helper id')
  expect(outputs).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'text.delta',
        turnId: helperStart.turnId,
        helperId
      })
    })
  )
  expect(outputs).toContainEqual(
    expect.objectContaining({
      type: 'final',
      event: expect.objectContaining({
        type: 'text.completed',
        turnId: helperStart.turnId,
        helperId,
        text: 'Hi!'
      })
    })
  )
  expect(
    outputs.some(
      output => output.type === 'turn-ended' && output.turnId === rootTurn
    )
  ).toBe(false)
  expect(outputs).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'tool.started',
        name: 'wait',
        kind: 'other'
      })
    })
  )
  const collabStart = {
    method: 'item/started',
    params: {
      threadId: root,
      turnId: rootTurn,
      item: {
        type: 'collabAgentToolCall',
        id: 'spawn',
        tool: 'spawnAgent',
        status: 'inProgress',
        receiverThreadIds: [helperId],
        prompt: 'Say hi'
      }
    }
  }
  const started = apply(collabStart, frames.length + 2)
  expect(started).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'helper.started',
        helperId,
        name: 'spawnAgent'
      })
    })
  )
  expect(started).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'usage',
        turnId: rootTurn,
        tokens: expect.objectContaining({ total: 15082 })
      })
    })
  )
  // These delayed command frames use the recorded helper and turn IDs.
  const command = {
    type: 'commandExecution',
    id: 'helper-command',
    command: 'printf hi',
    cwd: '/work',
    status: 'inProgress',
    exitCode: null,
    processId: null,
    aggregatedOutput: ''
  }
  const params = { threadId: helperId, turnId: helperStart.turnId }
  const commandEvents = [
    ...apply(
      { method: 'item/started', params: { ...params, item: command } },
      100
    ),
    ...apply(
      {
        method: 'item/commandExecution/outputDelta',
        params: { ...params, itemId: command.id, delta: 'hi' }
      },
      101
    ),
    ...apply(
      {
        method: 'item/completed',
        params: {
          ...params,
          item: {
            ...command,
            status: 'completed',
            exitCode: 0,
            aggregatedOutput: 'hi'
          }
        }
      },
      102
    )
  ].filter(output => output.type === 'event')
  expect(
    commandEvents.map(output =>
      output.type === 'event' ? output.event.type : ''
    )
  ).toEqual(['tool.started', 'tool.output', 'tool.completed'])
  for (const output of commandEvents) {
    if (output.type !== 'event') continue
    expect(output.event).toMatchObject({ helperId, turnId: helperStart.turnId })
    expect(
      writeEventSchema.safeParse({
        formatVersion: 1,
        id: 'event',
        sessionId: 'session',
        at: 1,
        ...output.event
      }).success
    ).toBe(true)
  }
  const close = apply(
    {
      method: 'item/completed',
      params: {
        threadId: root,
        turnId: rootTurn,
        item: {
          type: 'collabAgentToolCall',
          id: 'close',
          tool: 'closeAgent',
          status: 'completed',
          receiverThreadIds: [helperId]
        }
      }
    },
    frames.length + 3
  )
  expect(close).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'helper.completed',
        helperId,
        outcome: 'completed'
      })
    })
  )
  const completed = apply(
    {
      method: 'turn/completed',
      params: { threadId: root, turn: { id: rootTurn, status: 'completed' } }
    },
    frames.length + 4
  ).find(output => output.type === 'turn-ended' && output.settled)
  if (completed?.type !== 'turn-ended' || !completed.settled)
    throw new Error('root did not settle')
  state = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'helper-session' as SessionId,
    incarnation,
    body: completed.body
  }).state
  const lateCounts = {
    inputTokens: 15076,
    cachedInputTokens: 12484,
    cacheWriteInputTokens: 0,
    outputTokens: 6,
    reasoningOutputTokens: 0,
    totalTokens: 15082
  }
  const late = apply(
    {
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: helperId,
        turnId: helperStart.turnId,
        tokenUsage: {
          last: lateCounts,
          total: { ...lateCounts, totalTokens: 30164 },
          modelContextWindow: 475000
        }
      }
    },
    frames.length + 5
  )
  expect(late).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'usage',
        turnId: rootTurn,
        tokens: expect.objectContaining({ total: 30164 })
      })
    })
  )
  apply(
    {
      method: 'turn/started',
      params: { threadId: root, turn: { id: 'next' } }
    },
    frames.length + 5
  )
  apply(
    { ...collabStart, params: { ...collabStart.params, turnId: 'next' } },
    frames.length + 6
  )
  const repeated = frames.find(
    frame => frame.method === 'thread/tokenUsage/updated'
  )
  expect(
    apply(repeated, frames.length + 7).some(
      output => output.type === 'event' && output.event.type === 'usage'
    )
  ).toBe(false)
  expect(outputs).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'tool.completed',
        status: 'completed'
      })
    })
  )
})
