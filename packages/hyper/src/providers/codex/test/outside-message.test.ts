import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import type { SharedEntry } from '../../../events/schema.js'
import type { SessionId } from '../../../events/values.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../../keeper/record.js'
import { createSessionManagerForKeeper } from '../../../manager/index.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../../test/temp-root.js'
import { catalogueSchema } from '../../catalogue.js'
import type { FoldContext } from '../../contract.js'
import { codex } from '../index.js'

const incarnation = 'outside-message-fixture' as Incarnation
const connection = 'stdio#0' as ConnectionId
const entry = (frame: unknown, seq: number): [RecordEntry, FoldContext] => [
  {
    kind: 'bytes',
    dir: 'in',
    connection,
    opId: null,
    bytes: Buffer.from(`${JSON.stringify(frame)}\n`),
    stamp: { seq, formatVersion: 1, wallMs: seq, monoMs: seq }
  },
  {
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
]

// Captured from Codex 0.177.4: another app-server process queued a message
// (`thread/queue/add`) for this thread, and Codex started a turn for it.
// Thread, turn and item ids are synthetic; the clientId and text are as captured.
const text = "We're testing our tooling. Reply with the single word OUTSIDE."
const clientId = '00000000-0000-4000-8000-000000000076'
const userMessage = (turnId: string, id: string, client: string | null) => {
  const item = {
    type: 'userMessage',
    id,
    clientId: client,
    content: [
      { type: 'text', text, text_elements: [] },
      { type: 'localImage', path: '/tmp/shot.png' }
    ],
    startedAtMs: 1798319350890,
    completedAtMs: null
  }
  return [
    {
      method: 'item/started',
      params: { item, threadId: 'thread', turnId, startedAtMs: 1798319350890 }
    },
    {
      method: 'item/completed',
      params: {
        item: { ...item, completedAtMs: 1798319350890 },
        threadId: 'thread',
        turnId,
        contentTokenCount: null,
        completedAtMs: 1798319350890
      }
    }
  ]
}
const turnStarted = (id: string) => ({
  method: 'turn/started',
  params: {
    threadId: 'thread',
    turn: {
      id,
      clientTurnId: null,
      rootTurnId: id,
      items: [],
      itemsView: 'notLoaded',
      status: 'inProgress',
      error: null,
      startedAt: 1798319350,
      completedAt: null,
      durationMs: null
    }
  }
})

test("a user message Codex took from another client is the turn's message.user, marked as the harness's", () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'session' as SessionId,
    incarnation,
    body: { thread: 'thread', settings: {} }
  })
  const frames = [
    { method: 'thread/queue/changed', params: { threadId: 'thread' } },
    turnStarted('turn-queued'),
    ...userMessage('turn-queued', 'item-queued', clientId)
  ]
  const events = frames
    .flatMap((frame, seq) => {
      const [e, c] = entry(frame, seq)
      return provider.agent.fold.apply(state, e, c).out
    })
    .flatMap(out => (out.type === 'event' ? [out.event] : []))
  expect(events).toEqual([
    {
      type: 'turn.started',
      turnId: 'turn-queued',
      startedBy: { kind: 'vendor' }
    },
    {
      type: 'message.user',
      turnId: 'turn-queued',
      text,
      steer: false,
      images: [{ path: '/tmp/shot.png' }],
      sentBy: { kind: 'vendor', clientId }
    }
  ])
})

test('the user message of a turn our own prompt started stays ours: no second message.user', () => {
  const provider = codex({ clientName: 'Hyper' })
  const { state } = provider.agent.fold.initial({
    nodeBinary: process.execPath,
    mode: 'continue',
    folder: '/',
    settings: {},
    tools: { hash: '', tools: [] },
    sessionId: 'session' as SessionId,
    incarnation,
    // How a prompt's reply links its turn to the prompt's command.
    body: { thread: 'thread', settings: {}, promptTurns: { 'turn-own': 'cmd' } }
  })
  const frames = [
    turnStarted('turn-own'),
    ...userMessage('turn-own', 'item-own', null)
  ]
  const events = frames
    .flatMap((frame, seq) => {
      const [e, c] = entry(frame, seq)
      return provider.agent.fold.apply(state, e, c).out
    })
    .flatMap(out => (out.type === 'event' ? [out.event] : []))
  expect(events.map(event => event.type)).toEqual([
    'turn.confirmed',
    'turn.started'
  ])
})

const binary = inject('hyperKeeperBinary')
test.skipIf(binary === null)(
  'through the manager, the outside message is recorded and read back with sentBy',
  async () => {
    if (binary === null) throw new Error('Keeper unavailable')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-outside-message-'))
    const frames = [
      turnStarted('turn-queued'),
      ...userMessage('turn-queued', 'item-queued', clientId),
      {
        method: 'item/completed',
        params: {
          item: {
            type: 'agentMessage',
            id: 'msg-1',
            text: 'OUTSIDE',
            phase: 'final_answer'
          },
          threadId: 'thread',
          turnId: 'turn-queued'
        }
      },
      {
        method: 'turn/completed',
        params: {
          threadId: 'thread',
          turn: { id: 'turn-queued', status: 'completed' }
        }
      }
    ]
    const script = `
const fs=require('node:fs');const rl=require('node:readline').createInterface({input:process.stdin});const frames=${JSON.stringify(frames)};const say=x=>process.stdout.write(JSON.stringify(x)+'\\n');let ready=false,sent=false;setInterval(()=>{if(ready&&!sent&&fs.existsSync('queue')){sent=true;for(const f of frames)say(f)}},5);rl.on('line',line=>{const x=JSON.parse(line);if(x.method==='initialize')say({id:x.id,result:{}});if(x.method==='account/rateLimits/read')say({id:x.id,result:{rateLimits:null}});if(x.method==='thread/start'){say({id:x.id,result:{thread:{id:'thread'}}});ready=true}});`
    const base = codex({ clientName: 'fixture', dataDirectory: root })
    const provider = {
      ...base,
      agent: {
        ...base.agent,
        launchSpec: () => ({
          command: process.execPath,
          args: ['-e', script],
          cwd: root,
          env: testAgentEnvironment(),
          channels: [{ type: 'stdio' as const, id: 'stdio' as const }]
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
                maker: 'test',
                family: null,
                version: null,
                displayName: 'Fixture',
                recommended: true,
                contextWindow: null,
                options: []
              }
            ]
          })
      }
    }
    const manager = await createSessionManagerForKeeper({
      nodeBinary: process.execPath,
      dataDirectory: join(root, 'data'),
      socketRoot: testSocketRoot(root),
      keeperBinary: binary,
      providers: [provider]
    })
    const session = { sessionId: 'outside' }
    const read = async () => {
      const rows: SharedEntry[] = []
      await manager.read(session, row => {
        rows.push(row)
      })
      return rows
    }
    try {
      await manager.startSession({
        ...session,
        provider: 'codex',
        model: 'fixture',
        folder: root,
        prompt: ''
      })
      await writeFile(join(root, 'queue'), '')
      await vi.waitFor(async () =>
        expect((await read()).some(row => row.type === 'turn.completed')).toBe(
          true
        )
      )
      const sentBy = { kind: 'vendor', clientId }
      expect((await read()).filter(row => row.type === 'message.user')).toEqual(
        [
          expect.objectContaining({
            turnId: 'turn-queued',
            text,
            steer: false,
            sentBy
          })
        ]
      )
      const { items } = await manager.readConversation(session)
      expect(items.filter(item => item.kind === 'message')).toEqual([
        expect.objectContaining({ text, sentBy })
      ])
    } finally {
      await manager.close().catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
  15000
)
