import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { identifierSchema } from '../../events/id.js'
import { makeEntry } from '../../events/projection.js'
import type { JsonValue } from '../../events/values.js'
import { DurableSessionStore } from '../../host/session-store.js'
import { incarnation, sessionId } from '../../test/fake-keeper.js'
import { fixtureDefinition } from '../../test/fake-provider.js'
import { createTestSessionManager } from '../../test/session-manager.js'

const fault = vi.hoisted(() => ({
  code: '',
  removeParent: false,
  error: new Error('simulated stat failure'),
  beforeRemove: undefined as ((path: string) => void) | undefined
}))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rm: (...args: Parameters<typeof actual.rm>) => {
      fault.beforeRemove?.(String(args[0]))
      return actual.rm(...args)
    },
    stat: async (...args: Parameters<typeof actual.stat>) => {
      if (fault.code && String(args[0]).endsWith('session.sqlite')) {
        if (fault.removeParent)
          await actual.rm(join(String(args[0]), '..'), {
            recursive: true,
            force: true
          })
        throw Object.assign(fault.error, { code: fault.code })
      }
      return actual.stat(...args)
    }
  }
})

test('listing ignores deleted session files but reports other stat errors', async () => {
  const base = await mkdtemp(join(tmpdir(), 'hyper-list-delete-'))
  const reports: import('../public.js').Diagnostic[] = []
  const manager = await createTestSessionManager({
    dataDirectory: join(base, 'data'),
    socketRoot: join(base, 'sockets'),
    keeperBinary: 'unused',
    providers: [],
    report: message => reports.push(message)
  })
  const validateId = vi.spyOn(identifierSchema, 'safeParse')
  try {
    await mkdir(join(base, 'data', 'sessions', 'removed'))
    fault.code = 'ENOENT'
    expect(await manager.listSessions()).toEqual([])
    expect(reports).toEqual([])
    expect(validateId).not.toHaveBeenCalledWith('removed')
    fault.code = 'EACCES'
    expect(await manager.listSessions()).toEqual([])
    expect(reports).toEqual([
      {
        message: expect.stringContaining('simulated stat failure'),
        sessionId: 'removed',
        error: fault.error
      }
    ])
    expect(reports[0]?.error).toBe(fault.error)
    reports.length = 0
    fault.removeParent = true
    expect(await manager.listSessions()).toEqual([])
    expect(reports).toEqual([
      {
        message: expect.stringContaining('simulated stat failure'),
        sessionId: 'removed',
        error: fault.error
      }
    ])
    expect(reports[0]?.error).toBe(fault.error)
    fault.code = ''
    fault.removeParent = false
    reports.length = 0
    await mkdir(join(base, 'data', 'sessions', 'valid-id', 'session.sqlite'), {
      recursive: true
    })
    await mkdir(
      join(base, 'data', 'sessions', 'invalid id', 'session.sqlite'),
      { recursive: true }
    )
    expect(await manager.listSessions()).toEqual([])
    expect(reports).toContainEqual({
      message: 'valid-id: The session store is not a file.',
      sessionId: 'valid-id'
    })
    expect(reports).toContainEqual({
      message: 'invalid id: The session store is not a file.'
    })
  } finally {
    validateId.mockRestore()
    fault.code = ''
    fault.removeParent = false
    await manager.close()
    await rm(base, { recursive: true, force: true })
  }
})

test.each([
  { mode: 'full', input: {}, heldStores: 2, shutdown: undefined },
  {
    mode: 'typed raw',
    input: { types: ['notice', 'raw'] as const, raw: true },
    heldStores: 1,
    shutdown: undefined
  },
  {
    mode: 'message window',
    input: { messages: 1 },
    heldStores: 0,
    shutdown: undefined
  },
  {
    mode: 'detach and successor deletion',
    input: {},
    heldStores: 2,
    shutdown: 'detach' as const
  },
  {
    mode: 'close and successor deletion',
    input: {},
    heldStores: 2,
    shutdown: 'close' as const
  }
])('deleting during a $mode callback closes stores and stops delivery', async ({
  input,
  heldStores,
  shutdown
}) => {
  const root = await mkdtemp(join(tmpdir(), 'hyper-delete-reader-'))
  const directory = join(root, 'sessions', sessionId)
  const sqlite = join(directory, 'session.sqlite')
  const store = DurableSessionStore.create(
    directory,
    fixtureDefinition(sessionId, incarnation, {}, { hash: '', tools: [] })
  )
  try {
    store.appendHistory(
      'notices',
      Array.from(
        { length: 100 },
        (_, i) =>
          makeEntry(
            sessionId,
            i === 0
              ? { type: 'message.user', text: 'saved', steer: false }
              : { type: 'notice', message: 'saved' },
            `entry-${i}`,
            1
          ) as JsonValue
      )
    )
  } finally {
    store.close()
  }
  const openManager = () =>
    createTestSessionManager({
      dataDirectory: root,
      socketRoot: root,
      keeperBinary: 'unused',
      providers: []
    })
  const manager = await openManager()
  let successor: Awaited<ReturnType<typeof openManager>> | undefined
  const open = DurableSessionStore.open
  const handles = new Set<DurableSessionStore<JsonValue>>()
  const watchOpen = vi
    .spyOn(DurableSessionStore, 'open')
    .mockImplementation((...args) => {
      const opened = open(...args)
      if (args[0] === directory) {
        const close = opened.close.bind(opened)
        handles.add(opened)
        opened.close = () => {
          close()
          handles.delete(opened)
        }
      }
      return opened
    })
  let removals = 0
  fault.beforeRemove = path => {
    if (path !== directory) return
    expect(existsSync(sqlite)).toBe(true)
    expect(handles.size).toBe(0)
    removals++
  }
  let delivered = 0
  try {
    await expect(
      manager.read({ sessionId, ...input }, async () => {
        delivered++
        if (delivered !== 1) return
        expect(handles.size).toBeGreaterThanOrEqual(heldStores)
        if (shutdown !== undefined) {
          await manager[shutdown]()
          expect(handles.size).toBe(0)
          successor = await openManager()
        }
        await (successor ?? manager).deleteSession({ sessionId })
        expect(existsSync(sqlite)).toBe(false)
      })
    ).rejects.toMatchObject({ kind: 'cancelled' })
    expect(delivered).toBe(1)
    expect(removals).toBe(1)
    expect(handles.size).toBe(0)
  } finally {
    fault.beforeRemove = undefined
    watchOpen.mockRestore()
    await successor?.close()
    await manager.close()
    await rm(root, { recursive: true, force: true })
  }
})
