import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import type { PublicEntry } from '../../../events/schema.js'
import type { SessionId } from '../../../events/values.js'
import { createSessionManagerForKeeper } from '../../../manager/index.js'
import { incarnation, stdio } from '../../../test/fake-keeper.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../../test/temp-root.js'
import { catalogueSchema } from '../../catalogue.js'
import { codex } from '../index.js'

const keeperBinary = inject('hyperKeeperBinary')

const activity = [
  {
    type: 'hookPrompt',
    id: 'hook',
    fragments: [{ hookRunId: 'run', text: 'hook output' }]
  },
  {
    type: 'functionCallOutput',
    id: 'call',
    name: 'automation_run',
    namespace: 'agent',
    output: 'tool output'
  },
  { type: 'enteredReviewMode', id: 'enter', review: 'review target' },
  { type: 'exitedReviewMode', id: 'exit', review: 'review output' }
]

const fixture = (reportSleepEnd: boolean) => `
const reader = require('node:readline').createInterface({input: process.stdin});
const say = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
const reply = (id, result = {}) => say({id, result});
const notify = (method, params) => say({method, params: {threadId: 'thread', ...params}});
const turn = {id: 'turn'};
const item = {type: 'sleep', id: 'wait', durationMs: 60000};
reader.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.method === 'initialize') reply(frame.id);
  if (frame.method === 'account/rateLimits/read') reply(frame.id, {rateLimits: null});
  if (frame.method === 'thread/start') reply(frame.id, {thread: {id: 'thread'}});
  if (frame.method === 'turn/start') {
    reply(frame.id, {turn});
    notify('turn/started', {turn});
    for (const item of ${JSON.stringify(activity)})
      notify('item/completed', {turnId: turn.id, item});
    notify('item/started', {turnId: turn.id, item: {...item, startedAtMs: 1, completedAtMs: null}});
  }
  if (frame.method === 'turn/interrupt') {
    reply(frame.id);
    if (${reportSleepEnd})
      notify('item/completed', {turnId: turn.id, item: {...item, startedAtMs: 1, completedAtMs: 2}});
    notify('turn/completed', {turn: {...turn, status: 'interrupted', items: []}});
  }
});`

test.skipIf(keeperBinary === null).each([true, false])(
  'replays an open Codex sleep after detach and closes it on stop (item completion: %s)',
  async reportSleepEnd => {
    if (keeperBinary === null) throw new Error('Keeper unavailable')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-native-activity-'))
    const base = codex({
      clientName: 'native-activity-test',
      dataDirectory: root
    })
    const provider = {
      ...base,
      agent: {
        ...base.agent,
        launchSpec: () => ({
          command: process.execPath,
          args: ['-e', fixture(reportSleepEnd)],
          cwd: root,
          env: testAgentEnvironment(),
          channels: [{ id: 'stdio' as const, type: 'stdio' as const }]
        })
      },
      models: {
        ...base.models,
        catalogue: async () =>
          catalogueSchema.parse({
            provider: 'codex',
            plan: null,
            fetchedAt: 1,
            models: [
              {
                id: 'fixture',
                maker: 'Test',
                family: null,
                version: null,
                displayName: 'Fixture',
                contextWindow: null,
                options: []
              }
            ]
          })
      }
    }
    const options = {
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary,
      providers: [provider],
      nodeBinary: process.execPath
    }
    let manager = await createSessionManagerForKeeper(options)
    try {
      const session = { sessionId: 'session' }
      const entries = async () => {
        const events: PublicEntry[] = []
        await manager.read(session, entry => {
          events.push(entry)
        })
        return events
      }
      const sleepEvents = async () =>
        (await entries()).filter(
          entry =>
            (entry.type === 'tool.started' ||
              entry.type === 'tool.completed') &&
            entry.toolCallId === 'wait'
        )
      const started = expect.objectContaining({
        type: 'tool.started',
        name: 'sleep',
        itemId: 'wait',
        toolCallId: 'wait',
        turnId: 'turn',
        durationMs: 60000
      })
      await manager.startSession({
        ...session,
        provider: 'codex',
        model: 'fixture',
        folder: root,
        prompt: 'Wait',
        commandId: 'prompt'
      })
      await vi.waitFor(async () =>
        expect(await sleepEvents()).toEqual([started])
      )
      await manager.detach()
      manager = await createSessionManagerForKeeper(options)
      expect((await manager.getSession(session)).activeTurnId).toBe('turn')
      expect(await sleepEvents()).toEqual([started])

      expect(await manager.stop({ ...session, commandId: 'stop' })).toBe(
        'stopped'
      )

      expect(await sleepEvents()).toEqual([
        started,
        expect.objectContaining({
          type: 'tool.completed',
          itemId: 'wait',
          toolCallId: 'wait',
          turnId: 'turn',
          status: 'stopped',
          durationMs: 60000
        })
      ])
      const events = await entries()
      expect(
        events.filter(event => event.type === 'turn.started')
      ).toHaveLength(1)
      expect(events.filter(event => event.type === 'turn.completed')).toEqual([
        expect.objectContaining({ turnId: 'turn', outcome: 'stopped' })
      ])
      for (const item of activity)
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'tool.completed',
            toolCallId: item.id,
            turnId: 'turn',
            structured: item
          })
        )
    } finally {
      await manager.close().catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  },
  10000
)

test.each([
  'live',
  'reattached'
] as const)('a late sleep completion stays raw after the turn closed it (%s)', mode => {
  const { fold } = codex({ clientName: 'native-activity-test' }).agent
  const start = {
    mode: 'continue' as const,
    nodeBinary: process.execPath,
    sessionId: 'session' as SessionId,
    incarnation,
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    body: { thread: 'thread', settings: {} }
  }
  let { state } = fold.initial(start)
  let seq = 0
  const feed = (frame: object) => {
    const stamp = { seq: ++seq, wallMs: seq, monoMs: seq, formatVersion: 1 }
    const result = fold.apply(
      state,
      {
        kind: 'bytes',
        dir: 'in',
        connection: stdio,
        opId: null,
        bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
        stamp
      },
      {
        incarnation,
        startByte: 0,
        anchorAt: byteOffset => ({
          incarnation,
          connection: stdio,
          dir: 'in',
          seq: stamp.seq,
          byteOffset
        })
      }
    )
    state = result.state
    return result.out
  }
  const turn = { id: 'turn' }
  const item = { type: 'sleep', id: 'wait', durationMs: 60000 }
  feed({
    method: 'turn/started',
    params: { threadId: 'thread', turn }
  })
  expect(
    feed({
      method: 'item/started',
      params: { threadId: 'thread', turnId: turn.id, item }
    })
  ).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'tool.started',
        toolCallId: item.id
      })
    })
  )
  const end = feed({
    method: 'turn/completed',
    params: {
      threadId: 'thread',
      turn: { ...turn, status: 'completed', items: [] }
    }
  })
  expect(end).toContainEqual(
    expect.objectContaining({
      type: 'event',
      event: expect.objectContaining({
        type: 'tool.completed',
        toolCallId: item.id
      })
    })
  )
  const boundary = end.find(output => output.type === 'turn-ended')
  if (!boundary?.settled) throw new Error('Missing settled turn checkpoint')
  if (mode === 'reattached')
    state = fold.initial({ ...start, body: boundary.body }).state

  const late = {
    method: 'item/completed',
    params: {
      threadId: 'thread',
      turnId: turn.id,
      item: { ...item, startedAtMs: 1, completedAtMs: 2 }
    }
  }
  expect(feed(late)).toEqual([
    expect.objectContaining({ type: 'raw', frame: late })
  ])
})
