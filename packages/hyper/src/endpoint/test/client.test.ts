import { randomBytes } from 'node:crypto'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { z } from 'zod'
import type { HistoryVersion } from '../../events/values.js'
import { failureFields, HyperFailure } from '../../failure.js'
import type * as Platform from '../../platform/index.js'
import { Catalogue } from '../../providers/catalogue.js'
import { connectSessionManager } from '../client.js'
import { serveSessionManager } from '../server.js'
import {
  serveRequestSchema,
  serveResponseSchemas,
  streamEndSchema
} from '../wire.js'

// The endpoint's token file and process checks go through platform helpers
// that only run on macOS. Stub just those three so this file runs on any
// OS; the rest of the module stays real. The served process is this one.
vi.mock('../../platform/index.js', async importOriginal => ({
  ...(await importOriginal<typeof Platform>()),
  createTokenFile: async (filePath: string) => {
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
    const token = randomBytes(32).toString('base64url')
    await writeFile(filePath, token, { encoding: 'utf8', mode: 0o600 })
    await chmod(filePath, 0o600)
    return { filePath, token }
  },
  readProcessStart: async (): Promise<Platform.ProcessStartRead> => ({
    status: 'running',
    start: { startedAt: 1 }
  }),
  identifyProcess: async (): Promise<Platform.ProcessIdentity> => 'alive'
}))

type Manager = Parameters<typeof serveSessionManager>[0]
type Client = Awaited<ReturnType<typeof connectSessionManager>>

const endpointTest = test

const unused = async (): Promise<never> => {
  throw new Error('Unused')
}

/** Serves a manager whose install surface the test scripts, then connects. */
const withEndpoint = async (
  install: Pick<Manager, 'install' | 'cancelInstall'>,
  body: (client: Client, dataDirectory: string) => Promise<void>,
  startSession: Manager['startSession'] = unused,
  send: Manager['send'] = unused,
  releaseQueue: Manager['releaseQueue'] = unused,
  overrides: Partial<Manager> = {}
): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), 'hyper-endpoint-client-'))
  const manager: Manager = {
    dataDirectory: join(root, 'data'),
    close: async () => undefined,
    detach: unused,
    install: install.install,
    cancelInstall: install.cancelInstall,
    setup: unused,
    status: unused,
    checkForUpdate: unused,
    startSignIn: unused,
    submitSignIn: unused,
    listCatalogue: unused,
    usageHistory: unused,
    planLimits: unused,
    listCommands: unused,
    readResource: unused,
    callTool: unused,
    listWork: unused,
    cancelWork: unused,
    cancelAllWork: unused,
    readWorkOutput: unused,
    reorderWork: unused,
    editWork: unused,
    startWork: unused,
    startSession,
    forkSession: unused,
    summarize: unused,
    summarizeRange: unused,
    restoreTo: unused,
    setHostTools: unused,
    planSwitch: unused,
    handoff: unused,
    readTurns: async function* () {
      yield* []
      return { historyVersion: 'v' as HistoryVersion }
    },
    readConversation: unused,
    ask: unused,
    switchSession: unused,
    deleteSession: unused,
    changeSelection: unused,
    send,
    stop: unused,
    releaseQueue,
    continueTurn: unused,
    setGoal: unused,
    pauseGoal: unused,
    resumeGoal: unused,
    clearGoal: unused,
    restartAgent: unused,
    getSession: unused,
    listSessions: unused,
    versionsInUse: unused,
    leftAtOpen: unused,
    read: unused,
    subscribe: unused,
    answerApproval: unused,
    answerQuestion: unused,
    declineQuestion: unused,
    compact: unused,
    stopEverything: unused,
    ...overrides
  }
  const served = await serveSessionManager(manager)
  try {
    await body(
      await connectSessionManager({ dataDirectory: manager.dataDirectory }),
      manager.dataDirectory
    )
  } finally {
    await served.close()
    await rm(root, { recursive: true, force: true })
  }
}

endpointTest(
  'a slow install subscriber receives more than 1 MiB of output',
  async () => {
    let release = () => {}
    const ready = new Promise<void>(resolve => {
      release = resolve
    })
    const text = 'x'.repeat(600_000)
    await withEndpoint(
      {
        install: async () => ({
          outcome: 'started',
          run: {
            runId: 'install-run',
            command: {
              platform: 'macos',
              method: {
                command: 'install',
                changes: [],
                rerunsUpgrade: false,
                source: 'test'
              }
            },
            events: async function* () {
              yield { type: 'snapshot', startedAt: 1, output: [] }
              await ready
              yield { type: 'output', stream: 'stdout', text }
              yield { type: 'output', stream: 'stdout', text }
            },
            result: Promise.resolve({ outcome: 'installed' }),
            cancel: async () => {}
          }
        }),
        cancelInstall: async () => {}
      },
      async client => {
        const started = await client.install({ provider: 'test' })
        if (started.outcome !== 'started')
          throw new Error('Install did not start')
        const iterator = started.run.events()[Symbol.asyncIterator]()
        expect((await iterator.next()).value).toEqual({
          type: 'snapshot',
          startedAt: 1,
          output: []
        })
        release()
        await started.run.result
        expect((await iterator.next()).value).toEqual({
          type: 'output',
          stream: 'stdout',
          text
        })
        expect((await iterator.next()).value).toEqual({
          type: 'output',
          stream: 'stdout',
          text
        })
        expect((await iterator.next()).done).toBe(true)
      }
    )
  }
)

endpointTest(
  'read and subscribe preserve an unreadable served entry and continue',
  async () => {
    const before = {
      type: 'notice',
      id: 'before',
      sessionId: 'session',
      formatVersion: 1,
      at: 1,
      message: 'Before'
    } as const
    const invalid = { ...before, id: 'unreadable', message: 2 }
    const after = { ...before, id: 'after', at: 3, message: 'After' }
    const frames = [before, invalid as unknown as typeof before, after]
    const sendFrames: Manager['read'] = async (_input, onEntry) => {
      for (const frame of frames) await onEntry(frame)
      return {
        older: false,
        newer: false,
        historyVersion: 'v' as HistoryVersion
      }
    }
    await withEndpoint(
      { install: unused, cancelInstall: unused },
      async client => {
        const read: unknown[] = []
        const result = await client.read({ sessionId: 'session' }, row => {
          read.push(row)
        })
        expect(result.historyVersion).toBe('v')
        expect(read).toEqual([
          before,
          expect.objectContaining({
            id: 'unreadable',
            type: 'raw',
            issue: expect.stringContaining('message'),
            frame: invalid
          }),
          after
        ])
        const heard: unknown[] = []
        const stop = await client.subscribe(
          { sessionId: 'session', after: null },
          row => {
            heard.push(row)
          }
        )
        try {
          await vi.waitFor(() => expect(heard).toEqual(read))
        } finally {
          stop()
        }
      },
      unused,
      unused,
      unused,
      {
        read: sendFrames,
        async subscribe(input, onEntry) {
          await sendFrames(input, onEntry)
          return () => undefined
        }
      }
    )
  }
)

endpointTest(
  'an unaddressable served entry does not become the reconnect cursor',
  async () => {
    const before = {
      type: 'notice',
      id: 'before',
      sessionId: 'session',
      formatVersion: 1,
      at: 1,
      message: 'Before'
    } as const
    const invalid = { ...before, id: '', message: 'Unaddressable' } as const
    const after = { ...before, id: 'after', at: 3, message: 'After' } as const
    const received: string[] = []
    const dropped = Promise.withResolvers<string | null>()
    await withEndpoint(
      { install: unused, cancelInstall: unused },
      async client => {
        const listener: Parameters<Client['subscribe']>[1] = row => {
          if (row.type === 'notice') received.push(row.id)
          else expect(row).toMatchObject({ type: 'raw', frame: invalid })
        }
        const first = await client.subscribe(
          {
            sessionId: 'session',
            after: null,
            onDrop: drop => dropped.resolve(drop.lastEventId)
          },
          listener
        )
        try {
          const afterDrop = await dropped.promise
          expect(afterDrop).toBe(before.id)
          const next = await client.subscribe(
            { sessionId: 'session', after: afterDrop },
            listener
          )
          try {
            await vi.waitFor(() =>
              expect(received).toEqual([before.id, after.id])
            )
          } finally {
            next()
          }
        } finally {
          first()
        }
      },
      unused,
      unused,
      unused,
      {
        async subscribe(input, listener) {
          if (input.after === null) {
            await listener(before)
            await listener(invalid)
            input.onDrop?.({ reason: 'protocol', lastEventId: null })
          } else {
            expect(input.after).toBe(before.id)
            await listener(invalid)
            await listener(after)
          }
          return () => undefined
        }
      }
    )
  }
)

endpointTest(
  'an older endpoint refuses a budgeted typed window before dispatching a read',
  async () => {
    // The older request parser accepts readEntries and strips unknown fields.
    const oldWindow = z.object({
      operation: z.literal('readEntries'),
      sessionId: z.string(),
      entries: z.number().int().positive(),
      types: z.tuple([z.string()]).rest(z.string())
    })
    const parse = vi
      .spyOn(serveRequestSchema, 'safeParse')
      .mockImplementation(input => oldWindow.safeParse(input))
    const read = vi.fn<Manager['read']>(async () => ({
      older: false,
      newer: false,
      ready: true
    }))
    try {
      await withEndpoint(
        { install: unused, cancelInstall: unused },
        async client => {
          const input = {
            sessionId: 'session-1',
            entries: 2,
            types: ['notice'] as const
          }
          const delivered = vi.fn()
          await expect(
            client.read({ ...input, maxDecodeBytes: 1024 }, delivered)
          ).rejects.toMatchObject({ kind: 'invalid-request' })
          expect(read).not.toHaveBeenCalled()
          expect(delivered).not.toHaveBeenCalled()
          await expect(client.read(input, delivered)).resolves.toMatchObject({
            ready: true
          })
          expect(read).toHaveBeenCalledTimes(1)
          expect(read.mock.calls[0]?.[0]).toEqual(input)
        },
        unused,
        unused,
        unused,
        { read }
      )
    } finally {
      parse.mockRestore()
    }
  }
)

endpointTest(
  'an older endpoint is never sent an approval whose content it would drop',
  async () => {
    // The older request parser strips `content` from an answer.
    const oldAnswer = z.object({
      operation: z.literal('answerApproval'),
      sessionId: z.string(),
      approvalId: z.string(),
      choiceId: z.string()
    })
    const parse = vi
      .spyOn(serveRequestSchema, 'safeParse')
      .mockImplementation(input => oldAnswer.safeParse(input))
    const answerApproval = vi.fn<Manager['answerApproval']>(async () => ({
      outcome: 'approved'
    }))
    try {
      await withEndpoint(
        { install: unused, cancelInstall: unused },
        async client => {
          const input = {
            sessionId: 'session-1',
            approvalId: 'approval-1',
            choiceId: 'accept'
          }
          await expect(
            client.answerApproval({ ...input, content: { name: 'Ada' } })
          ).rejects.toMatchObject({
            kind: 'invalid-request',
            message: expect.stringContaining('older Hyper')
          })
          expect(answerApproval).not.toHaveBeenCalled()
          await client.answerApproval(input)
          expect(answerApproval.mock.calls).toEqual([[input]])
        },
        unused,
        unused,
        unused,
        { answerApproval }
      )
    } finally {
      parse.mockRestore()
    }
  }
)

endpointTest(
  'served errors retain conflict, uncertain delivery and too-old kind',
  async () => {
    const failures = [
      new HyperFailure('invalid-request', 'conflict', {
        refusal: 'command-id-conflict'
      }),
      new HyperFailure('other', 'uncertain', { delivery: 'unknown' })
    ]
    let next = 0
    await withEndpoint(
      { install: unused, cancelInstall: unused },
      async client => {
        for (const failure of failures) {
          const error = await client
            .send({ sessionId: 'session-1', prompt: 'hello' })
            .catch(error => error)
          expect(failureFields(error)).toEqual(failureFields(failure))
        }
      },
      unused,
      async () => {
        throw failures[next++]
      }
    )
  }
)

endpointTest(
  'served summarizeRange preserves the range and original failure',
  async () => {
    const seen: unknown[] = []
    await withEndpoint(
      { install: unused, cancelInstall: unused },
      async client => {
        const result = await client.summarizeRange({
          sessionId: 'session-1',
          below: { messageId: 'message-2' },
          words: 17,
          prompt: 'custom request',
          fallback: false
        })
        expect(seen).toEqual([
          {
            sessionId: 'session-1',
            below: { messageId: 'message-2' },
            words: 17,
            prompt: 'custom request',
            fallback: false,
            signal: expect.any(AbortSignal)
          }
        ])
        expect(result).toEqual({
          text: null,
          reason: 'No quota.',
          failure: {
            kind: 'limit-reached',
            message: 'No quota.',
            raw: { code: 'quota' }
          }
        })
      },
      unused,
      unused,
      unused,
      {
        summarizeRange: async input => {
          seen.push(input)
          return {
            text: null,
            reason: 'No quota.',
            failure: {
              kind: 'limit-reached',
              message: 'No quota.',
              raw: { code: 'quota' }
            }
          }
        }
      }
    )
  }
)

endpointTest(
  'served switch passes the optional full handoff unchanged',
  async () => {
    const seen: unknown[] = []
    await withEndpoint(
      { install: unused, cancelInstall: unused },
      async client => {
        const request = {
          sessionId: 'session',
          commandId: 'switch',
          provider: 'target',
          model: 'model',
          handoff: 'delta',
          fullHandoff: '  exact full\n',
          throughEventId: 'entry'
        }
        await client.switchSession(request)
        // The daemon adds the signal that ends the wait for the agent's running work.
        expect(seen).toEqual([{ ...request, signal: expect.any(AbortSignal) }])
      },
      unused,
      unused,
      unused,
      {
        switchSession: async input => {
          seen.push(input)
          return {
            bindingId: 'binding',
            resumed: false,
            mode: 'full',
            selection: Catalogue.storedSelection({
              model: 'model',
              settings: {}
            }),
            delivery: { state: 'delivered' }
          }
        }
      }
    )
  }
)

endpointTest(
  'served start and send carry an image over one megabyte',
  async () => {
    const data = 'YQ=='.repeat(270_000)
    const images = [{ data, mediaType: 'image/png' }]
    let started: Parameters<Manager['startSession']>[0] | undefined
    let sent: Parameters<Manager['send']>[0] | undefined
    await withEndpoint(
      { install: unused, cancelInstall: unused },
      async client => {
        await client.startSession({
          sessionId: 's',
          provider: 'fixture',
          model: 'm',
          folder: '/tmp',
          prompt: '',
          images
        })
        expect(started?.images).toEqual(images)
        expect(
          await client.send({
            sessionId: 's',
            prompt: '',
            images,
            commandId: 'image'
          })
        ).toBe('handed-over')
        expect(sent?.images).toEqual(images)
      },
      async input => {
        started = input
        return { sessionId: 's' }
      },
      async input => {
        sent = input
        return 'handed-over'
      }
    )
  }
)

endpointTest(
  'served browser sign-in returns its initial result without promises',
  async () => {
    await withEndpoint(
      { install: unused, cancelInstall: unused },
      async client => {
        const started = await client.startSignIn({
          provider: 'test',
          signal: new AbortController().signal
        })
        expect(started).toEqual({
          next: 'in-browser',
          url: 'https://example.test/login'
        })
      },
      unused,
      unused,
      unused,
      {
        startSignIn: async () => ({
          next: 'in-browser',
          url: 'https://example.test/login',
          link: Promise.resolve('https://example.test/login'),
          finished: Promise.resolve('signed-in')
        })
      }
    )
  }
)

test('a read from a server that sends no history version has none: it is not cacheable', () => {
  const end = streamEndSchema.parse({
    stream: 'end',
    older: false,
    newer: true
  })
  expect(end).toEqual({ stream: 'end', older: false, newer: true })
  expect('historyVersion' in end).toBe(false)
  expect(
    serveResponseSchemas.readConversation.parse({ turns: [], items: [] })
  ).toEqual({ turns: [], items: [] })
})

endpointTest(
  'an older endpoint never receives a history-copying fallback for an unseeded fork',
  async () => {
    const oldFork = z.object({
      operation: z.literal('forkSession'),
      sessionId: z.string(),
      throughTurn: z.string().optional(),
      ephemeral: z.boolean().optional()
    })
    const parse = vi
      .spyOn(serveRequestSchema, 'safeParse')
      .mockImplementation(
        input =>
          oldFork.safeParse(input) as ReturnType<
            typeof serveRequestSchema.safeParse
          >
      )
    const forkSession = vi.fn<Manager['forkSession']>(async () => ({
      sessionId: 'child',
      ephemeral: false
    }))
    try {
      await withEndpoint(
        { install: unused, cancelInstall: unused },
        async client => {
          const input = { sessionId: 'session-1' }
          await expect(client.forkSession(input)).rejects.toMatchObject({
            kind: 'invalid-request',
            message: expect.stringContaining('older Hyper')
          })
          expect(forkSession).not.toHaveBeenCalled()
          expect(parse.mock.calls[0]?.[0]).toMatchObject({
            operation: 'forkSessionWithoutHistory'
          })
        },
        unused,
        unused,
        unused,
        { forkSession }
      )
    } finally {
      parse.mockRestore()
    }
  }
)

endpointTest(
  'a new server explicitly refuses the legacy copying fork operation',
  async () => {
    const parseRequest = serveRequestSchema.safeParse.bind(serveRequestSchema)
    const parse = vi
      .spyOn(serveRequestSchema, 'safeParse')
      .mockImplementation(input =>
        parseRequest({ ...(input as object), operation: 'forkSession' })
      )
    const forkSession = vi.fn<Manager['forkSession']>(async () => ({
      sessionId: 'child',
      ephemeral: false
    }))
    try {
      await withEndpoint(
        { install: unused, cancelInstall: unused },
        async client => {
          await expect(
            client.forkSession({ sessionId: 'session-1' })
          ).rejects.toMatchObject({
            kind: 'invalid-request',
            message: expect.stringContaining('no longer copies history')
          })
          expect(forkSession).not.toHaveBeenCalled()
        },
        unused,
        unused,
        unused,
        { forkSession }
      )
    } finally {
      parse.mockRestore()
    }
  }
)
