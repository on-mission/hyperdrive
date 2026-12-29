import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { identifierSchema } from '../../events/id.js'
import { createTestSessionManager } from '../../test/session-manager.js'

const fault = vi.hoisted(() => ({
  code: '',
  removeParent: false,
  error: new Error('simulated stat failure')
}))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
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
