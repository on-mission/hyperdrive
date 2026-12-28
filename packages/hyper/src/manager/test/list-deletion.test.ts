import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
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
