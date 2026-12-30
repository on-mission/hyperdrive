import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { z } from 'zod'
import {
  createSessionManager,
  type HostToolCall,
  type SessionManager,
  type SharedEntry
} from '../../../index.js'
import { builtCursor } from './live-host.js'
import { writeSdkStandIn } from './sdk-stand-in.js'

const keeperBinary = inject('hyperKeeperBinary')

const withCursor = async (
  mode: Parameters<typeof writeSdkStandIn>[1],
  run: (manager: SessionManager, folder: string) => Promise<void>,
  call?: (call: HostToolCall) => Promise<{ text: string }>,
  helpers: 'allow' | { refuse: string } = 'allow'
) => {
  const folder = await mkdtemp(join(tmpdir(), 'hyper-cursor-test-'))
  const dataDirectory = join(folder, 'data')
  try {
    await writeSdkStandIn(join(dataDirectory, 'providers', 'cursor'), mode)
    const manager = await createSessionManager({
      dataDirectory,
      ...(keeperBinary === null ? {} : { keeperBinary }),
      providers: [builtCursor({ clientName: 'test', dataDirectory })],
      ...(call === undefined
        ? {}
        : {
            hostTools: {
              name: 'test',
              helpers,
              tools: [
                {
                  name: 'lookup',
                  description: 'Find a ticket',
                  input: z.object({ id: z.string() }),
                  // The SDK's custom tools carry its call id and caller.
                  permission: 'allow'
                }
              ],
              call
            }
          })
    })
    try {
      await run(manager, folder)
    } finally {
      await manager.close()
    }
  } finally {
    vi.unstubAllEnvs()
    await rm(folder, { recursive: true, force: true })
  }
}

const start = (manager: SessionManager, folder: string, hostTools?: string[]) =>
  manager.startSession({
    sessionId: 'session',
    provider: 'cursor',
    folder,
    model: 'grok-4.7',
    prompt: 'Hello',
    ...(hostTools === undefined ? {} : { hostTools })
  })

const completed = async (manager: SessionManager) => {
  let entries: SharedEntry[] = []
  await vi.waitFor(async () => {
    entries = []
    await manager.read({ sessionId: 'session' }, entry => {
      entries.push(entry)
    })
    expect(entries.some(entry => entry.type === 'turn.completed')).toBe(true)
  })
  return entries
}

test.skipIf(keeperBinary === null).each(['host', 'helper'] as const)(
  'routes a %s tool call with the SDK call id',
  async mode => {
    const call = vi.fn(async (_call: HostToolCall) => ({ text: 'found 42' }))
    await withCursor(
      mode,
      async (manager, folder) => {
        await start(manager, folder, ['lookup'])
        const entries = await completed(manager)
        expect(call).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            sessionId: 'session',
            callId: 'host-call',
            tool: 'lookup',
            input: { id: '42' }
          })
        )
        expect(entries).toContainEqual(
          expect.objectContaining({ type: 'text.delta', text: 'found 42' })
        )
      },
      call
    )
  }
)

test.skipIf(keeperBinary === null).each([
  ['host', { kind: 'agent' }],
  ['helper', { kind: 'helper', helperId: 'task1' }]
] as const)('preserves the %s caller identity', async (mode, caller) => {
  const call = vi.fn(async (_call: HostToolCall) => ({ text: 'found 42' }))
  await withCursor(
    mode,
    async (manager, folder) => {
      await start(manager, folder, ['lookup'])
      await completed(manager)
      expect(call.mock.calls.map(([input]) => input.caller)).toEqual([caller])
    },
    call
  )
})

test.skipIf(keeperBinary === null)(
  'reattaching settles a pending SDK tool callback without calling the consumer again',
  async () => {
    const called = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<{ text: string }>()
    const call = vi.fn(async () => {
      called.resolve()
      return reply.promise
    })
    await withCursor(
      'host-pending',
      async (manager, folder) => {
        await start(manager, folder, ['lookup'])
        await called.promise
        await manager.detach()
        const dataDirectory = manager.dataDirectory
        const reattached = await createSessionManager({
          dataDirectory,
          ...(keeperBinary === null ? {} : { keeperBinary }),
          providers: [builtCursor({ clientName: 'test', dataDirectory })]
        })
        try {
          const entries = await completed(reattached)
          expect(call).toHaveBeenCalledTimes(1)
          expect(entries).toContainEqual(
            expect.objectContaining({
              type: 'tool.completed',
              toolCallId: 'host-call',
              status: 'failed'
            })
          )
        } finally {
          reply.resolve({ text: 'late reply' })
          await reattached.close()
        }
      },
      call
    )
  }
)
