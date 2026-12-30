import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { writeEventSchema } from '../../../events/schema.js'
import type { SessionId } from '../../../events/values.js'
import type { ConnectionId, Incarnation } from '../../../keeper/record.js'
import type { StartInput } from '../../contract.js'
import { codex } from '../index.js'
import type { Body } from '../state.js'

const method = 'mcpServer/startupStatus/updated'
// Codex 0.177.4, with two local stdio servers and a missing executable.
const frames = readFileSync(
  new URL('./captured-mcp-startup.fixture', import.meta.url),
  'utf8'
)
  .trimEnd()
  .split('\n')
  .map(line => JSON.parse(line))
const threadId = frames[0].params.threadId as string

const incarnation = 'capture' as Incarnation
const base = {
  nodeBinary: process.execPath,
  folder: '/',
  settings: {},
  tools: { hash: '', tools: [] },
  sessionId: 'session' as SessionId,
  incarnation
}
const fold = codex({ clientName: 'Hyper' }).agent.fold
const stream = (start: StartInput<Body>) => {
  const { state } = fold.initial(start)
  let seq = 0
  return (frame: unknown) => {
    const connection = 'stdio#0' as ConnectionId
    seq++
    return fold.apply(
      state,
      {
        kind: 'bytes',
        dir: 'in',
        connection,
        opId: null,
        bytes: Buffer.from(JSON.stringify(frame) + '\n'),
        stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
      },
      {
        incarnation: start.incarnation,
        startByte: 0,
        anchorAt: byteOffset => ({
          incarnation: start.incarnation,
          connection,
          dir: 'in',
          seq,
          byteOffset
        })
      }
    ).out
  }
}

test('MCP startup reports include the latest wire fields for every known server', () => {
  const feed = stream({
    ...base,
    mode: 'continue',
    body: { thread: threadId, settings: {} }
  })
  const events = frames.map(frame =>
    feed(frame).flatMap(item =>
      item.type === 'event'
        ? [
            writeEventSchema.parse({
              id: 'event',
              sessionId: base.sessionId,
              at: 1,
              formatVersion: 1,
              ...item.event
            })
          ]
        : []
    )
  )
  const notices = events.map(items =>
    items.filter(event => event.type === 'notice')
  )
  const expected = [[0], [0, 1], [0, 1, 2], [0, 1, 3], [0, 4, 3], [5, 4, 3]]
  for (const [index, servers] of expected.entries()) {
    expect(notices[index]).toHaveLength(1)
    const notice = notices[index]?.[0]
    expect(notice?.kind).toBeUndefined()
    expect(notice).toMatchObject({
      message: method,
      vendorKind: method
    })
    expect(notice?.mcpServers).toEqual(servers.map(i => frames[i].params))
  }

  const [failure] = events.flat().filter(event => event.type === 'error')
  expect(failure).toMatchObject({
    message: `An MCP server, "missing", failed to start: ${frames[3].params.error}`,
    retrying: false
  })
  expect(
    feed(frames[3]).flatMap(item =>
      item.type === 'event' ? [item.event.type] : []
    )
  ).toEqual(['notice'])
})

test('MCP status survives a checkpoint in the same process and resets on a new process', () => {
  const feed = stream({
    ...base,
    mode: 'continue',
    body: { thread: threadId, settings: {} }
  })
  for (const frame of frames.slice(0, 4)) feed(frame)
  const turn = { id: 'turn', items: [], error: null }
  feed({
    method: 'turn/started',
    params: { threadId, turn: { ...turn, status: 'inProgress' } }
  })
  const checkpoint = feed({
    method: 'turn/completed',
    params: { threadId, turn: { ...turn, status: 'completed' } }
  }).find(item => item.type === 'turn-ended')
  if (!checkpoint?.settled) throw Error('missing turn checkpoint')

  const otherThreadUpdate = {
    ...frames[4],
    params: { ...frames[4].params, threadId: 'another-thread' }
  }
  const reattached = stream({
    ...base,
    mode: 'continue',
    body: checkpoint.body
  })
  expect(reattached(otherThreadUpdate)).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: {
        type: 'notice',
        message: method,
        vendorKind: method,
        mcpServers: [
          frames[0].params,
          otherThreadUpdate.params,
          frames[3].params
        ]
      }
    })
  )

  const restarted = stream({
    ...base,
    incarnation: 'new-process' as Incarnation,
    mode: 'resume',
    resume: { vendorSessionId: threadId },
    body: checkpoint.body
  })
  expect(restarted(frames[4])).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: {
        type: 'notice',
        message: method,
        vendorKind: method,
        mcpServers: [frames[4].params]
      }
    })
  )
})
