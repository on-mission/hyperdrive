import { expect, test } from 'vitest'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import type { FoldContext, FoldOutput } from '../../contract.js'
import { codex } from '../index.js'
import type { Body } from '../state.js'

const incarnation = 'work-fixture' as Incarnation
const connection = 'stdio#0' as ConnectionId

const open = () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'session' as SessionId,
    incarnation,
    body: { thread: 'thread', settings: { model: 'm', sandbox: 'read-only' } }
  })
  let seq = 0
  const feed = (frame: unknown, dir: 'in' | 'out' = 'in') => {
    seq++
    const at = seq
    const entry: RecordEntry = {
      kind: 'bytes',
      dir,
      connection,
      opId: null,
      bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
      stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
    }
    const ctx: FoldContext = {
      incarnation,
      startByte: 0,
      anchorAt: byteOffset => ({
        incarnation,
        connection,
        dir,
        seq: at,
        byteOffset
      })
    }
    return provider.agent.fold.apply(state, entry, ctx).out
  }
  const exit = () => {
    seq++
    const at = seq
    return provider.agent.fold.apply(
      state,
      {
        kind: 'exit',
        code: 0,
        signal: null,
        stamp: { seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
      },
      {
        incarnation,
        startByte: 0,
        anchorAt: byteOffset => ({
          incarnation,
          connection,
          dir: 'in',
          seq: at,
          byteOffset
        })
      }
    ).out
  }
  return { provider, state, feed, exit }
}

const events = (out: readonly FoldOutput<Body>[]) =>
  out.flatMap(item => (item.type === 'event' ? [item.event] : []))
const sent = (out: readonly FoldOutput<Body>[]) =>
  out.flatMap(item =>
    item.type === 'send' ? [JSON.parse(Buffer.from(item.bytes).toString())] : []
  )

// Codex 0.177.4, gpt-6-luna (thread id shortened): a command the model left
// running when its turn ended, and an item it queued with thread/queue/add.
const command = {
  type: 'commandExecution',
  id: 'exec-1ee2267b-83e4-4f07-a774-c381a400aecb',
  command: "/bin/zsh -lc 'sleep 37.334 && echo BG_DONE'",
  cwd: '/private/tmp/hyper-feat-sched-cx24227/work',
  processId: '13805',
  source: 'unifiedExecStartup',
  status: 'inProgress',
  commandActions: [],
  aggregatedOutput: null,
  exitCode: null,
  durationMs: null
}
const queued = {
  id: '01a2b426-9f0e-78f0-bca7-c72732085f83',
  input: [
    {
      type: 'text',
      text: "We're testing our tooling. Reply with the single word QUEUED.",
      text_elements: []
    }
  ],
  clientUserMessageId: 'ed858f11-5ac3-4b2e-8dfd-64e35c52af01',
  responsesapiClientMetadata: null
}
const turn = (method: 'turn/started' | 'turn/completed', id: string) => ({
  method,
  params: { threadId: 'thread', turn: { id, status: 'completed', items: [] } }
})

test('a command still running when its turn ends is held work until Codex reports its end', () => {
  const { feed } = open()
  feed(turn('turn/started', 'T1'))
  feed({
    method: 'item/started',
    params: { threadId: 'thread', turnId: 'T1', item: command }
  })
  const held = events(feed(turn('turn/completed', 'T1')))
  expect(held).toContainEqual({
    type: 'work.changed',
    work: {
      workId: '13805',
      kind: 'task',
      what: 'command',
      state: 'running',
      toolCallId: command.id,
      createdInTurn: 'T1',
      command: command.command,
      raw: command
    }
  })
  const done = { ...command, status: 'completed', exitCode: 0 }
  const ended = events(
    feed({
      method: 'item/completed',
      params: { threadId: 'thread', turnId: 'T1', item: done }
    })
  )
  expect(ended).toContainEqual({
    type: 'work.ended',
    workId: '13805',
    state: 'done',
    raw: done
  })
})

test('a queued item is held work; its message starting a turn ends it as done and names the cause', () => {
  const { feed } = open()
  const [list] = sent(
    feed({ method: 'thread/queue/changed', params: { threadId: 'thread' } })
  )
  expect(list).toMatchObject({
    method: 'thread/queue/list',
    params: { threadId: 'thread' }
  })
  expect(
    events(feed({ id: list.id, result: { data: [queued], nextCursor: null } }))
  ).toEqual([
    {
      type: 'work.changed',
      work: {
        workId: queued.id,
        kind: 'queued',
        state: 'pending',
        text: queued.input[0]?.text,
        position: 0,
        raw: queued
      }
    }
  ])
  // Codex starts it: a turn of its own, then the item leaves its list.
  feed(turn('turn/started', 'T2'))
  const [relist] = sent(
    feed({ method: 'thread/queue/changed', params: { threadId: 'thread' } })
  )
  expect(
    events(feed({ id: relist.id, result: { data: [], nextCursor: null } }))
  ).toEqual([])
  const message = {
    type: 'userMessage',
    id: 'user-1',
    clientId: queued.clientUserMessageId,
    content: queued.input
  }
  expect(
    events(
      feed({
        method: 'item/completed',
        params: { threadId: 'thread', turnId: 'T2', item: message }
      })
    ).filter(event => event.type === 'work.ended')
  ).toEqual([
    { type: 'work.ended', workId: queued.id, state: 'done', raw: message }
  ])
  expect(
    events(feed(turn('turn/completed', 'T2'))).find(
      event => event.type === 'turn.completed'
    )
  ).toMatchObject({ cause: { what: 'queued', workId: queued.id } })
})

test('a queued item that leaves the list is cancelled when the next turn ends without its message', () => {
  const { feed } = open()
  const [list] = sent(
    feed({ method: 'thread/queue/changed', params: { threadId: 'thread' } })
  )
  feed({ id: list.id, result: { data: [queued], nextCursor: null } })
  const [relist] = sent(
    feed({ method: 'thread/queue/changed', params: { threadId: 'thread' } })
  )
  // Codex drops an item it starts just before that turn's start arrives, so
  // a removal alone says nothing yet.
  expect(
    events(feed({ id: relist.id, result: { data: [], nextCursor: null } }))
  ).toEqual([])
  feed(turn('turn/started', 'T9'))
  expect(
    events(feed(turn('turn/completed', 'T9'))).filter(
      event => event.type === 'work.ended'
    )
  ).toEqual([
    {
      type: 'work.ended',
      workId: queued.id,
      state: 'cancelled',
      raw: { removedFromQueue: queued.id }
    }
  ])
})

test("a list asks for Codex's terminals and queue and answers once both are in", () => {
  const { provider, state, feed } = open()
  const frames = provider.agent.driver.encode(
    state,
    { type: 'work', request: { op: 'list' } },
    'work/1'
  )
  if (!Array.isArray(frames)) throw new Error('list refused')
  const requests = frames.map(frame =>
    'bytes' in frame ? JSON.parse(Buffer.from(frame.bytes).toString()) : null
  )
  expect(requests.map(request => [request.id, request.method])).toEqual([
    ['work/1/terminals', 'thread/backgroundTerminals/list'],
    ['work/1/queue', 'thread/queue/list']
  ])
  for (const request of requests) feed(request, 'out')
  const terminal = {
    itemId: command.id,
    processId: '13805',
    command: 'sleep 37.334 && echo BG_DONE',
    cwd: '/tmp',
    osPid: null,
    cpuPercent: null,
    rssKb: null
  }
  expect(
    feed({
      id: 'work/1/terminals',
      result: { data: [terminal], nextCursor: null }
    }).filter(item => item.type === 'work-result')
  ).toEqual([])
  expect(
    feed({
      id: 'work/1/queue',
      result: { data: [queued], nextCursor: null }
    }).filter(item => item.type === 'work-result')
  ).toEqual([
    {
      type: 'work-result',
      commandId: 'work/1',
      result: {
        op: 'list',
        work: [
          expect.objectContaining({
            workId: '13805',
            kind: 'task',
            command: terminal.command,
            raw: terminal
          }),
          expect.objectContaining({
            workId: queued.id,
            kind: 'queued',
            position: 0,
            raw: queued
          })
        ]
      }
    }
  ])
})

test("a running command Codex didn't name a process for is held under the processId its terminal list gives", () => {
  const { feed } = open()
  // After an approval, Codex starts the item with no processId.
  const unnamed = { ...command, processId: null }
  feed(turn('turn/started', 'T1'))
  feed({
    method: 'item/started',
    params: { threadId: 'thread', turnId: 'T1', item: unnamed }
  })
  const ended = feed(turn('turn/completed', 'T1'))
  expect(events(ended).some(event => event.type === 'work.changed')).toBe(false)
  const [list] = sent(ended)
  expect(list).toMatchObject({ method: 'thread/backgroundTerminals/list' })
  const terminal = {
    itemId: command.id,
    processId: '49290',
    command: 'sleep 20 && echo BG_DONE',
    cwd: '/tmp',
    osPid: null,
    cpuPercent: null,
    rssKb: null
  }
  expect(
    events(
      feed({ id: list.id, result: { data: [terminal], nextCursor: null } })
    )
  ).toEqual([
    {
      type: 'work.changed',
      work: expect.objectContaining({
        workId: '49290',
        kind: 'task',
        toolCallId: command.id,
        createdInTurn: 'T1',
        raw: unnamed
      })
    }
  ])
  const done = { ...unnamed, status: 'completed', exitCode: 0 }
  expect(
    events(
      feed({
        method: 'item/completed',
        params: { threadId: 'thread', turnId: 'T1', item: done }
      })
    )
  ).toContainEqual({
    type: 'work.ended',
    workId: '49290',
    state: 'done',
    raw: done
  })
})

test("a cancel asks Codex to end the id both ways and answers with both of Codex's replies", () => {
  const { provider, state, feed } = open()
  const frames = provider.agent.driver.encode(
    state,
    { type: 'work', request: { op: 'cancel', workId: '13805' } },
    'work/2'
  )
  if (!Array.isArray(frames)) throw new Error('cancel refused')
  const requests = frames.map(frame =>
    'bytes' in frame ? JSON.parse(Buffer.from(frame.bytes).toString()) : null
  )
  expect(requests.map(request => [request.method, request.params])).toEqual([
    [
      'thread/backgroundTerminals/terminate',
      { threadId: 'thread', processId: '13805' }
    ],
    ['thread/queue/delete', { threadId: 'thread', queuedSubmissionId: '13805' }]
  ])
  for (const request of requests) feed(request, 'out')
  feed({ id: 'work/2/cancel-terminal', result: { terminated: true } })
  expect(
    feed({ id: 'work/2/cancel-queued', result: { deleted: false } }).filter(
      item => item.type === 'work-result'
    )
  ).toEqual([
    {
      type: 'work-result',
      commandId: 'work/2',
      result: {
        op: 'cancel',
        raw: { terminate: { terminated: true }, delete: { deleted: false } }
      }
    }
  ])
})

test("the app-server's exit ends its held terminals as failed and leaves queued items, which Codex keeps", () => {
  const { state, feed, exit } = open()
  feed(turn('turn/started', 'T1'))
  feed({
    method: 'item/started',
    params: { threadId: 'thread', turnId: 'T1', item: command }
  })
  feed(turn('turn/completed', 'T1'))
  const [list] = sent(
    feed({ method: 'thread/queue/changed', params: { threadId: 'thread' } })
  )
  feed({ id: list.id, result: { data: [queued], nextCursor: null } })
  expect(events(exit())).toEqual([
    {
      type: 'work.ended',
      workId: '13805',
      state: 'failed',
      raw: { exit: { code: 0, signal: null } }
    }
  ])
  expect(Object.keys(state.heldQueue)).toEqual([queued.id])
})

test("a cancel is marked only from Codex's answer: both answers negative is refused, a confirmed terminate ends the task as cancelled", () => {
  const { provider, state, feed } = open()
  feed(turn('turn/started', 'T1'))
  feed({
    method: 'item/started',
    params: { threadId: 'thread', turnId: 'T1', item: command }
  })
  feed(turn('turn/completed', 'T1'))
  const cancel = (commandId: string) => {
    const frames = provider.agent.driver.encode(
      state,
      { type: 'work', request: { op: 'cancel', workId: '13805' } },
      commandId
    )
    if (!Array.isArray(frames)) throw new Error('cancel refused')
    for (const frame of frames)
      if ('bytes' in frame)
        feed(JSON.parse(Buffer.from(frame.bytes).toString()), 'out')
  }
  cancel('work/3')
  feed({ id: 'work/3/cancel-terminal', result: { terminated: false } })
  expect(
    feed({ id: 'work/3/cancel-queued', result: { deleted: false } }).filter(
      item => item.type === 'work-result'
    )
  ).toEqual([
    {
      type: 'work-result',
      commandId: 'work/3',
      result: {
        refused: expect.objectContaining({ code: 'codex-work-not-held' })
      }
    }
  ])
  expect(state.cancelledWork).toEqual([])
  cancel('work/4')
  feed({ id: 'work/4/cancel-terminal', result: { terminated: true } })
  feed({ id: 'work/4/cancel-queued', result: { deleted: false } })
  const failed = { ...command, status: 'failed', exitCode: -1 }
  expect(
    events(
      feed({
        method: 'item/completed',
        params: { threadId: 'thread', turnId: 'T1', item: failed }
      })
    )
  ).toContainEqual({
    type: 'work.ended',
    workId: '13805',
    state: 'cancelled',
    raw: failed
  })
})
