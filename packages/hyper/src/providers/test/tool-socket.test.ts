import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect, inject, test, vi } from 'vitest'
import { z } from 'zod'
import type { SessionEventInput } from '../../events/values.js'
import { createKeeperHost } from '../../host/host.js'
import type {
  ConnectionId,
  Incarnation,
  RecordEntry
} from '../../keeper/record.js'
import { opId } from '../../keeper/record.js'
import {
  createSessionManager,
  type HostToolCall
} from '../../manager/public.js'
import { prepareSocketRoot } from '../../platform/host.js'
import {
  type DeclaredToolSet,
  type DecoderState,
  decodeJsonLines,
  type FoldOutput,
  type Provider,
  sourceKey,
  stdio,
  ToolSocket,
  type ToolSocketState
} from '../../provider.js'
import { fakeProvider } from '../../test/fake-provider.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../test/temp-root.js'
import type { FoldContext } from '../contract.js'

const keeper = inject('hyperKeeperBinary')
const fixture = fileURLToPath(
  new URL('./tool-socket-agent.mjs', import.meta.url)
)
const tools: DeclaredToolSet = {
  name: 'my_app_tools',
  hash: 'echo',
  tools: [
    {
      name: 'echo',
      description: 'Echo a word',
      schemaVersion: 5,
      inputSchema: {
        type: 'object',
        properties: { word: { type: 'string' } },
        required: ['word']
      }
    }
  ]
}

type Body = { socket: ToolSocketState }
type State = {
  socket: ToolSocketState
  decoder: DecoderState
  outgoing: DecoderState
  turnId: string | null
  tools: DeclaredToolSet
}
// Whether anything still listens at a tool address: a socket file on Unix; on
// Windows nothing lists pipes, so the old address is tried and a connection
// refused for want of a pipe server means it is gone.
const listening = (address: string): Promise<boolean> =>
  process.platform === 'win32'
    ? new Promise(resolve => {
        const socket = connect(address)
        socket.once('connect', () => {
          socket.destroy()
          resolve(true)
        })
        socket.once('error', () => resolve(false))
      })
    : Promise.resolve(existsSync(address))
const bytes = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`)
// Each launch's tool listen address is recorded in `addresses`.
const provider = (addresses: string[] = []): Provider<State, Body> => ({
  ...fakeProvider(),
  agent: {
    launchSpec: input => {
      const spec = ToolSocket.launch(
        {
          command: process.execPath,
          args: [fixture],
          cwd: input.folder,
          env: {
            ...testAgentEnvironment(),
            PATH: process.env['PATH'] ?? '/usr/bin:/bin'
          },
          channels: [{ type: 'stdio', id: 'stdio' }]
        },
        input
      )
      for (const channel of spec.channels)
        if (channel.type === 'unix-listen') addresses.push(channel.path)
      return spec
    },
    takeoverVersion: 1,
    turnEnd: { bodyVersion: 1, migrate: ({ body }) => body as Body },
    driver: {
      encode(state, command, id) {
        return (
          ToolSocket.encode(state.socket, command) ??
          (command.type === 'prompt'
            ? [{ connection: stdio, bytes: bytes({ id, text: command.text }) }]
            : [])
        )
      }
    },
    fold: {
      initial(input) {
        return {
          state: {
            socket:
              input.mode === 'continue'
                ? input.body.socket
                : ToolSocket.initial(),
            decoder: { anchor: null, bytes: [] },
            outgoing: { anchor: null, bytes: [] },
            turnId: null,
            tools: input.tools
          },
          out:
            input.mode === 'continue'
              ? []
              : [
                  {
                    type: 'send',
                    actionId: 'setup',
                    connection: stdio,
                    bytes: bytes({ server: ToolSocket.server(input)[0] })
                  }
                ]
        }
      },
      apply(state, entry, context) {
        const out: FoldOutput<Body>[] = [
          ...ToolSocket.apply(
            state.socket,
            state.tools,
            {
              turnId: state.turnId,
              helperId: null,
              caller: { kind: 'fixture' }
            },
            entry,
            context
          )
        ]
        for (const { value, anchor } of decodeJsonLines(
          state.outgoing,
          entry,
          context,
          'out'
        )) {
          const { id } = value as { id?: string }
          if (id === undefined) continue
          state.turnId = id
          out.push(
            { type: 'turn-started', turnId: id, commandId: id },
            {
              type: 'event',
              key: sourceKey({ anchor, kind: 'turn.started' }),
              event: { type: 'turn.started', turnId: id }
            }
          )
        }
        for (const { value, anchor, replayFrom } of decodeJsonLines(
          state.decoder,
          entry,
          context
        )) {
          const { ready, id, text, tool, word } = value as {
            ready?: true
            id: string
            text: string
            tool?: string
            word?: string
          }
          if (typeof tool === 'string') {
            out.push({
              type: 'raw',
              key: sourceKey({ anchor, kind: 'raw' }),
              frame: { tool, word: word ?? '' }
            })
            if (!ToolSocket.ownsTool(state.tools, tool))
              throw new Error(`Unmatched duplicate tool: ${tool}`)
            continue
          }
          if (ready) {
            out.push(
              {
                type: 'vendor-session',
                resume: { vendorSessionId: 'fixture' }
              },
              { type: 'resume-status', status: 'confirmed' }
            )
            continue
          }
          out.push(
            {
              type: 'event',
              key: sourceKey({ anchor, kind: 'text.completed' }),
              event: { type: 'text.completed', turnId: id, text }
            },
            {
              type: 'event',
              key: sourceKey({ anchor, kind: 'turn.completed' }),
              event: {
                type: 'turn.completed',
                turnId: id,
                outcome: 'completed'
              }
            },
            ...ToolSocket.endTurn(state.socket, id),
            {
              type: 'turn-ended',
              turnId: id,
              settled: true,
              body: { socket: structuredClone(state.socket) },
              replayFrom
            }
          )
          state.turnId = null
        }
        return { state, out }
      }
    }
  }
})

test.skipIf(keeper === null)(
  'relays concurrent consumer calls, recovers a pending call once, and reconnects a restarted agent',
  async () => {
    if (keeper === null) throw new Error('Keeper is unavailable.')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-mcp-'))
    const directory = join(root, 'data')
    const socketRoot = testSocketRoot(root, 'sock')
    await prepareSocketRoot(socketRoot)
    const events: SessionEventInput[] = []
    const addresses: string[] = []
    const calls: string[] = []
    const raw: unknown[] = []
    const pending = Promise.withResolvers<void>()
    const releaseOldResult = Promise.withResolvers<void>()
    const parallel = Promise.withResolvers<void>()
    let parallelCount = 0
    let completed = Promise.withResolvers<void>()
    const open = () =>
      createKeeperHost({
        nodeBinary: process.execPath,
        directory,
        socketRoot,
        keeperBinary: keeper,
        providers: [provider(addresses)],
        async runTool(_session, _request, call) {
          expect(call.origin.caller).toEqual({ kind: 'fixture' })
          expect(call.schemaVersion).toBe(5)
          const { word } = call.input as { word: string }
          calls.push(word)
          if (word === 'pending') {
            pending.resolve()
            await releaseOldResult.promise
          }
          if (word === 'one' || word === 'two') {
            parallelCount++
            if (parallelCount === 2) parallel.resolve()
            await parallel.promise
          }
          return { text: `echo:${word}`, failed: false }
        },
        onCommit(_session, batch) {
          raw.push(...batch.raw)
          for (const { event } of batch.display) {
            events.push(event)
            if (event.type === 'turn.completed') completed.resolve()
          }
        },
        onFailure(_session, failure) {
          completed.reject(new Error(failure.message))
          pending.reject(new Error(failure.message))
        }
      })
    let host = open()
    try {
      await host.attach({ lockTimeoutMs: 0 })
      const sessionId = await host.createSession({
        providerId: 'fake' as Parameters<
          typeof host.createSession
        >[0]['providerId'],
        settings: { folder: root },
        declaredTools: tools
      })
      const send = (id: string, text: string) =>
        host.send({ sessionId, id, command: { type: 'prompt', text } })
      const wait = async (text: string) => {
        await completed.promise
        expect(
          events.findLast(event => event.type === 'text.completed')
        ).toMatchObject({ text })
        completed = Promise.withResolvers<void>()
      }
      await send('single', 'first')
      await wait('echo:first')
      await send('parallel', 'one,two')
      await wait('echo:one|echo:two')
      expect(addresses).toHaveLength(1)
      expect(await listening(addresses.at(0) ?? '')).toBe(true)
      const pid = host.sessionSnapshot({ sessionId }).child?.pid
      expect(pid).toBeDefined()

      await send('replacement', 'pending')
      await pending.promise
      await host.release()
      releaseOldResult.resolve()
      host = open()
      await host.attach({ lockTimeoutMs: 0 })
      expect(host.sessionSnapshot({ sessionId }).child?.pid).toEqual(pid)
      await wait('No answer came from the consumer tool.')

      // The turn commit can precede publication of the recovered request's closure.
      await vi.waitFor(() =>
        expect(host.sessionSnapshot({ sessionId })).toMatchObject({
          activeTurnId: null,
          openRequests: 0
        })
      )
      expect(await host.restartAgent({ sessionId })).not.toHaveProperty(
        'refused'
      )
      expect(host.sessionSnapshot({ sessionId }).child?.pid).not.toEqual(pid)
      // A restart gets a fresh tool address and the old one is gone.
      expect(addresses).toHaveLength(2)
      expect(addresses.at(1)).not.toEqual(addresses.at(0))
      expect(await listening(addresses.at(1) ?? '')).toBe(true)
      expect(await listening(addresses.at(0) ?? '')).toBe(false)
      await send('restart', 'resumed')
      await wait('echo:resumed')

      expect(calls.sort()).toEqual([
        'first',
        'one',
        'pending',
        'resumed',
        'two'
      ])
      const started = events.filter(event => event.type === 'tool.started')
      const finished = events.filter(event => event.type === 'tool.completed')
      expect(started).toHaveLength(5)
      expect(finished).toHaveLength(5)
      expect(new Set(started.map(event => event['toolCallId']))).toEqual(
        new Set(finished.map(event => event['toolCallId']))
      )
      expect(
        started.every(
          event =>
            event['kind'] === 'host' &&
            event['nativeName'] === 'my_app_tools__echo'
        )
      ).toBe(true)
      expect(raw).toHaveLength(5)
      expect(
        finished.filter(event => event['turnId'] === 'replacement')
      ).toEqual([
        expect.objectContaining({
          status: 'failed',
          output: 'No answer came from the consumer tool.'
        })
      ])
    } finally {
      releaseOldResult.resolve()
      parallel.resolve()
      await host.stopAll()
      await host.release()
      await rm(root, { recursive: true, force: true })
    }
  },
  20_000
)

test.skipIf(keeper === null)(
  'keeps each session’s selected variant through host replacement',
  async () => {
    if (keeper === null) throw new Error('Keeper is unavailable.')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-variants-'))
    const calls: Array<{
      sessionId: string
      tool: string
      input: Record<string, unknown>
    }> = []
    const runtime = provider()
    const options = {
      dataDirectory: join(root, 'data'),
      keeperBinary: keeper,
      providers: [
        {
          ...runtime,
          support: { ...runtime.support, hostTools: 'changeable' as const }
        }
      ],
      hostTools: {
        name: 'my_app_tools',
        helpers: 'allow' as const,
        tools: [
          {
            id: 'alpha',
            name: 'echo',
            description: 'alpha',
            input: z.object({ word: z.literal('alpha') })
          },
          {
            id: 'beta',
            name: 'echo',
            description: 'beta',
            input: z.object({ word: z.literal('beta') })
          }
        ],
        call: async (call: HostToolCall) => {
          calls.push(call)
          return { text: call.tool }
        }
      }
    }
    let manager = await createSessionManager(options)
    try {
      const alpha = await manager.startSession({
        sessionId: 'alpha',
        provider: 'fake',
        model: 'm',
        folder: root,
        hostTools: ['alpha'],
        prompt: 'alpha'
      })
      const beta = await manager.startSession({
        sessionId: 'beta',
        provider: 'fake',
        model: 'm',
        folder: root,
        hostTools: ['beta'],
        prompt: 'beta'
      })
      await vi.waitFor(() => expect(calls).toHaveLength(2), { timeout: 15000 })
      expect(
        calls.map(call => [call.sessionId, call.tool, call.input])
      ).toEqual(
        expect.arrayContaining([
          ['alpha', 'alpha', { word: 'alpha' }],
          ['beta', 'beta', { word: 'beta' }]
        ])
      )
      expect((await manager.getSession(alpha)).hostTools).toEqual(['alpha'])
      expect((await manager.getSession(beta)).hostTools).toEqual(['beta'])
      await manager.detach()
      const oldBuild = process.env['HYPER_VARIANTS_OLD_BUILD']
      if (oldBuild !== undefined) {
        const old = await import(
          pathToFileURL(join(oldBuild, 'packages/hyper/dist/manager/public.js'))
            .href
        )
        const oldFixture = await import(
          pathToFileURL(
            join(oldBuild, 'packages/hyper/dist/test/fake-provider.js')
          ).href
        )
        const previous = await old.createSessionManager({
          ...options,
          providers: [oldFixture.fakeProvider()],
          hostTools: {
            name: 'my_app_tools',
            helpers: 'allow',
            tools: [
              {
                name: 'echo',
                description: 'legacy',
                input: z.object({ word: z.string() })
              }
            ],
            call: async () => ({ text: 'legacy' })
          }
        })
        try {
          expect((await previous.getSession(beta)).hostTools).toEqual(['echo'])
        } finally {
          await previous.detach()
        }
      }
      manager = await createSessionManager(options)
      expect((await manager.getSession(beta)).hostTools).toEqual(['beta'])
      await manager.send({
        queue: false,
        ...beta,
        prompt: 'beta',
        commandId: 'again'
      })
      await vi.waitFor(
        () =>
          expect(calls.filter(call => call.tool === 'beta')).toHaveLength(2),
        { timeout: 15000 }
      )
      await vi.waitFor(
        async () => expect((await manager.getSession(beta)).state).toBe('idle'),
        { timeout: 15000 }
      )
      const before = (await manager.getSession(beta)).process?.pid
      expect(
        await manager.setHostTools({ ...beta, hostTools: ['alpha'] })
      ).toEqual({ changed: true, applies: 'now' })
      expect((await manager.getSession(beta)).process?.pid).not.toBe(before)
      await manager.send({
        queue: false,
        ...beta,
        prompt: 'alpha',
        commandId: 'after-relaunch'
      })
      await vi.waitFor(
        () =>
          expect(
            calls.filter(
              call => call.sessionId === 'beta' && call.tool === 'alpha'
            )
          ).toHaveLength(1),
        { timeout: 15000 }
      )
    } finally {
      await manager.close().catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  },
  60000
)

test("a turn that ends before its recorded answer's write outcome reports that answer", () => {
  const incarnation = 'order' as Incarnation
  const connection = 'hyper-tools#1' as ConnectionId
  const context: FoldContext = {
    incarnation,
    startByte: 0,
    anchorAt: byteOffset => ({
      incarnation,
      connection,
      dir: 'in',
      seq: 1,
      byteOffset
    })
  }
  const origin = { turnId: 'turn', helperId: null, caller: null }
  const state = ToolSocket.initial()
  const opened = ToolSocket.apply(
    state,
    tools,
    origin,
    {
      kind: 'bytes',
      dir: 'in',
      connection,
      opId: null,
      bytes: bytes({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'echo', arguments: { word: 'late' } }
      }),
      stamp: { seq: 1, wallMs: 1, monoMs: 1, formatVersion: 1 }
    },
    context
  ).find(item => item.type === 'request-opened')
  if (opened?.type !== 'request-opened') throw new Error('missing request')
  const [reply] =
    ToolSocket.encode(state, {
      type: 'tool-result',
      request: opened.request,
      result: { text: 'No answer came from the consumer tool.', failed: true }
    }) ?? []
  if (reply === undefined) throw new Error('missing reply')
  const written: RecordEntry = {
    kind: 'bytes',
    dir: 'out',
    connection,
    opId: opId.command(incarnation, opened.request, 0),
    bytes: reply.bytes,
    stamp: { seq: 2, wallMs: 2, monoMs: 2, formatVersion: 1 }
  }
  ToolSocket.apply(state, tools, origin, written, context)
  // The agent's turn end is recorded before the reply's write outcome.
  expect(ToolSocket.endTurn(state, 'turn')).toEqual([
    expect.objectContaining({
      event: expect.objectContaining({
        type: 'tool.completed',
        status: 'failed',
        output: 'No answer came from the consumer tool.'
      })
    }),
    { type: 'reply-disposition', request: opened.request, status: 'accepted' }
  ])
  expect(
    ToolSocket.apply(
      state,
      tools,
      origin,
      {
        kind: 'write-outcome',
        opId: written.opId ?? '',
        attemptSeq: 2,
        outcome: 'written',
        stamp: { seq: 3, wallMs: 3, monoMs: 3, formatVersion: 1 }
      },
      context
    )
  ).toEqual([])
})
