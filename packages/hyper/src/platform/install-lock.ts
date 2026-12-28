import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { link, mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tryit } from 'radash'
import { z } from 'zod'
import { assertIdentifier } from '../events/id.js'
import { HyperFailure } from '../failure.js'
import {
  groupRunning,
  identifyProcess,
  isErrno,
  processOwnerSchema,
  readProcessStart,
  userStateDirectory
} from './index.js'

// The owner's start sits flat between its pid and `deferred`, in exactly one
// host's shape: macOS keeps the bytes it has always written.
const lockSchema = processOwnerSchema(
  {
    deferred: z.boolean().optional(),
    phase: z.enum(['reserved', 'spawning', 'running']),
    groupPid: z.number().int().positive().nullable()
  },
  { before: { runId: z.string().min(1) } }
)

type Lock = z.infer<typeof lockSchema>

/** Where install locks live when the caller names no folder: Hyper's state. */
export const installLockDirectory = (): string =>
  join(userStateDirectory(), 'install-locks')

const readLock = async (path: string): Promise<Lock | null> => {
  const [readError, body] = await tryit(async () => {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    return file.readFile('utf8').finally(() => file.close())
  })()
  if (readError !== undefined) return null
  const [parseError, value] = tryit((): unknown => JSON.parse(body))()
  if (parseError !== undefined) return null
  const parsed = lockSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

const writeExclusive = async (path: string, lock: Lock): Promise<boolean> => {
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  await writeFile(temporary, JSON.stringify(lock), { flag: 'wx', mode: 0o600 })
  try {
    await link(temporary, path)
    return true
  } catch (error) {
    if (isErrno(error, 'EEXIST')) return false
    throw error
  } finally {
    await rm(temporary, { force: true })
  }
}

const groupGone = async (pid: number | null): Promise<boolean> =>
  pid === null || !(await groupRunning(pid))

const stale = async (lock: Lock): Promise<boolean> => {
  if ((await identifyProcess(lock)) !== 'dead') return false
  if (lock.phase === 'reserved') return true
  if (lock.phase === 'spawning')
    return lock.deferred === true && lock.groupPid === null
  return lock.groupPid !== null && (await groupGone(lock.groupPid))
}

const reclaimTurn = async (
  directory: string,
  providerId: string,
  lock: Lock
): Promise<string | null> => {
  const walk = { generation: 0 }
  while (true) {
    const path = join(directory, `${providerId}.reclaim.${walk.generation}`)
    if (await writeExclusive(path, lock)) return path
    const current = await readLock(path)
    if (current === null) return null
    if ((await identifyProcess(current)) !== 'dead') return null
    walk.generation += 1
  }
}

export type InstallLock = {
  markSpawning: () => Promise<void>
  markNeverSpawned: () => void
  setGroup: (pid: number | undefined) => Promise<void>
  release: () => Promise<boolean>
  abandon: () => Promise<void>
  groupGone: () => Promise<boolean>
}

export const claimInstall = async (
  providerId: string,
  runId: string,
  directory = installLockDirectory()
): Promise<{ lock: InstallLock } | { busy: string }> => {
  assertIdentifier(providerId, 'The provider id is not valid.')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const own = await readProcessStart(process.pid)
  if (own.status !== 'running')
    throw new HyperFailure(
      'other',
      'The installer owner could not be identified.',
      { cause: own.detail }
    )
  const path = join(directory, `${providerId}.lock`)
  const lock: Lock = {
    runId,
    pid: process.pid,
    ...own.start,
    deferred: true,
    phase: 'reserved',
    groupPid: null
  }
  const attempt = async (): Promise<boolean> => writeExclusive(path, lock)
  if (!(await attempt())) {
    const current = await readLock(path)
    if (current === null) return { busy: 'unknown' }
    if (!(await stale(current))) return { busy: current.runId }
    const turn = await reclaimTurn(directory, providerId, lock)
    if (turn === null) return { busy: current.runId }
    try {
      const observed = await readLock(path)
      if (
        observed === null ||
        observed.runId !== current.runId ||
        !(await stale(observed))
      )
        return { busy: observed?.runId ?? 'unknown' }
      await rm(path)
      if (!(await attempt()))
        return { busy: (await readLock(path))?.runId ?? 'unknown' }
    } finally {
      await rm(turn, { force: true })
    }
  }
  const state: { groupPid: number | null; spawned: boolean } = {
    groupPid: null,
    spawned: false
  }
  const confirmedGone = async (): Promise<boolean> =>
    !state.spawned ||
    (state.groupPid !== null && (await groupGone(state.groupPid)))
  const writeState = async (next: Lock): Promise<void> => {
    const temporary = `${path}.${runId}.update`
    await writeFile(temporary, JSON.stringify(next), {
      flag: 'wx',
      mode: 0o600
    })
    await rename(temporary, path)
  }
  const removeOwn = async (): Promise<void> => {
    const current = await readLock(path)
    if (current?.runId === runId) await rm(path, { force: true })
  }
  return {
    lock: {
      markSpawning: async () => {
        await writeState({ ...lock, phase: 'spawning' })
        state.spawned = true
      },
      markNeverSpawned: () => {
        if (state.groupPid === null) state.spawned = false
      },
      setGroup: async pid => {
        if (pid === undefined) return
        state.groupPid = pid
        await writeState({ ...lock, phase: 'running', groupPid: pid })
      },
      groupGone: confirmedGone,
      abandon: removeOwn,
      release: async () => {
        if (!(await confirmedGone())) return false
        const current = await readLock(path)
        if (current?.runId !== runId) return false
        await removeOwn()
        return true
      }
    }
  }
}
