import { beforeEach, expect, test, vi } from 'vitest'

// Only the two programs a Windows tree stop runs are faked: PowerShell, which
// prints the CIM listing (`pid parentPid created` per line), and taskkill,
// whose arguments are recorded.
const programs = vi.hoisted(() => ({
  listing: null as string | null,
  taskkill: [] as string[][]
}))

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const execFile = (
    program: string,
    args: readonly string[],
    _options: unknown,
    callback: (error: Error | null, output?: object) => void
  ) => {
    if (program === 'taskkill') {
      programs.taskkill.push([...args])
      callback(null, { stdout: '', stderr: '' })
    } else if (programs.listing === null) {
      callback(Object.assign(new Error('CIM failed'), { code: 1, stderr: '' }))
    } else callback(null, { stdout: programs.listing, stderr: '' })
  }
  return { ...actual, execFile }
})

const { endWindowsTreeOf, windowsStopTarget } = await import(
  '../windows-process.js'
)

beforeEach(() => {
  programs.listing = null
  programs.taskkill = []
})

// Leader 100, created at 5000, with its real child 101. Stranger 102 names
// 100 as its parent but was created before 100: its own parent ended and
// Windows gave that pid to the leader later.
const listing = [
  '1 0 1',
  '100 1 5000',
  '101 100 6000',
  '102 100 4000',
  ''
].join('\r\n')

test('a Windows tree stop ends the leader and its real child by pid, never the stranger and never with /T', async () => {
  programs.listing = listing
  await endWindowsTreeOf(windowsStopTarget(100, '5000'))
  expect(programs.taskkill).toEqual([['/F', '/PID', '100', '/PID', '101']])
})

test('with no creation time recorded, the listing’s own for the leader decides the same members', async () => {
  programs.listing = listing
  await endWindowsTreeOf(windowsStopTarget(100, null))
  expect(programs.taskkill).toEqual([['/F', '/PID', '100', '/PID', '101']])
})

test('a listing that cannot be read ends only the target’s own pid', async () => {
  await endWindowsTreeOf(windowsStopTarget(100, '5000'))
  expect(programs.taskkill).toEqual([['/F', '/PID', '100']])
})
