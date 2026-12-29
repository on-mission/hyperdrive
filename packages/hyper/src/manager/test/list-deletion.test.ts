import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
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

test.each([
  'ENOENT',
  'EACCES',
  'removed-during-stat',
  'directory'
])('initial list enumeration preserves diagnostics for %s', async scenario => {
  const base = await mkdtemp(join(tmpdir(), 'hyper-list-delete-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const sessions = join(base, 'data', 'sessions')
  const reports: import('../public.js').Diagnostic[] = []
  const validateId = vi.spyOn(identifierSchema, 'safeParse')
  try {
    if (scenario === 'directory') {
      for (const id of ['valid-id', 'invalid id'])
        await mkdir(join(sessions, id, 'session.sqlite'), { recursive: true })
    } else {
      await mkdir(join(sessions, 'removed'), { recursive: true })
      fault.code = scenario === 'ENOENT' ? 'ENOENT' : 'EACCES'
      fault.removeParent = scenario === 'removed-during-stat'
    }
    const manager = await createTestSessionManager({
      dataDirectory: join(base, 'data'),
      socketRoot: join(base, 'sockets'),
      keeperBinary: 'unused',
      providers: [],
      report: message => reports.push(message)
    })
    try {
      const listed = await manager.listSessions()
      if (scenario === 'ENOENT' || scenario === 'removed-during-stat')
        expect(listed).toEqual([])
      else
        expect(listed).toMatchObject([
          {
            sessionId: scenario === 'EACCES' ? 'removed' : 'valid-id',
            state: 'failed',
            failure: { code: 'store-migration-failed', options: [] }
          }
        ])
      if (scenario === 'ENOENT') {
        expect(reports.filter(report => report.error === fault.error)).toEqual(
          []
        )
        expect(validateId).not.toHaveBeenCalledWith('removed')
      } else if (scenario === 'directory') {
        expect(reports).toContainEqual({
          message: 'invalid id: The session store is not a file.'
        })
      } else if (scenario === 'removed-during-stat') {
        expect(reports).toContainEqual({
          message: expect.stringContaining('simulated stat failure'),
          sessionId: 'removed',
          error: fault.error
        })
      }
      const reported = reports.length
      await manager.listSessions()
      expect(reports).toHaveLength(reported)
    } finally {
      await manager.close()
    }
  } finally {
    validateId.mockRestore()
    fault.code = ''
    fault.removeParent = false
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
