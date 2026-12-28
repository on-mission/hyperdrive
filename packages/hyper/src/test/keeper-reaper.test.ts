import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { expect, inject, onTestFinished, test, vi } from 'vitest'
import { spawnKeeper } from '../keeper/client.js'
import { localSocketRoot, prepareSocketRoot } from '../platform/host.js'
import { incarnation, stdioChannel } from './fake-keeper.js'
import { leaseKeeper } from './keeper-lease.mjs'
import { testAgentEnvironment } from './temp-root.js'

const keeperBinary = inject('hyperKeeperBinary')
const windows = process.platform === 'win32'
const waitMs = 15_000

const running = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** A Keeper from `binary` holding an agent that waits on its input. */
const keeperFrom = async (binary: string, directory: string) => {
  const socketRoot = localSocketRoot(randomBytes(8).toString('hex'))
  await prepareSocketRoot(socketRoot)
  await mkdir(join(directory, 'session'), { mode: 0o700 })
  const client = await spawnKeeper({
    keeperBinary: binary,
    incarnation,
    sessionDirectory: join(directory, 'session'),
    socketRoot,
    diagnosticLog: join(directory, 'diagnostic.log'),
    recordCapBytes: null,
    launch: {
      command: process.execPath,
      args: ['-e', 'process.stdin.resume()'],
      cwd: directory,
      env: testAgentEnvironment(),
      channels: [{ type: 'stdio', id: stdioChannel }]
    }
  })
  const identity = await client.identify()
  client.close()
  return { keeper: identity.keeper.pid, agent: identity.child?.pid ?? 0 }
}

async function workerLease(source: string, signal?: NodeJS.Signals) {
  const worker = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { leaseKeeper } from ${JSON.stringify(new URL('./keeper-lease.mjs', import.meta.url).href)}
       const lease = await leaseKeeper(process.argv[1])
       console.log(lease.binary)
       process.stdin.resume()`,
      source
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] }
  )
  const exited = once(worker, 'close')
  const output = createInterface({ input: worker.stdout })
  try {
    const binary = await Promise.race([
      once(output, 'line').then(([line]) => String(line)),
      exited.then(() => {
        throw Error('Lease owner exited before reporting its Keeper path')
      })
    ])
    return {
      binary,
      async stop() {
        worker.kill(signal)
        await exited
      }
    }
  } finally {
    output.close()
  }
}

async function signalReaper(source: string) {
  const directory = await mkdtemp(join(tmpdir(), 'hyper-keeper-lease-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const binary = join(directory, basename(source))
  await copyFile(source, binary)
  const reaper = spawn(
    process.execPath,
    [fileURLToPath(new URL('./keeper-reaper.mjs', import.meta.url)), binary],
    { detached: true, stdio: ['pipe', 'ignore', 'inherit', 'ipc'] }
  )
  const exited = once(reaper, 'close')
  await Promise.race([
    once(reaper, 'message'),
    exited.then(() => {
      throw Error('Keeper reaper exited before it was ready')
    })
  ])
  return {
    binary,
    async stop() {
      // Keep the owner's pipe open, as when a teardown signals descendants.
      reaper.kill('SIGTERM')
      const [code, signal] = await exited
      expect([code, signal]).toEqual([0, null])
    }
  }
}

test.skipIf(keeperBinary === null).each([
  { ending: 'normal teardown', acquire: leaseKeeper },
  ...(windows
    ? [{ ending: 'owner termination', acquire: workerLease }]
    : [
        ...(['SIGKILL', 'SIGINT', 'SIGTERM'] as const).map(signal => ({
          ending: signal,
          acquire: (source: string) => workerLease(source, signal)
        })),
        { ending: 'SIGTERM to the reaper itself', acquire: signalReaper }
      ])
])(
  'the reaper stops only its own Keepers and agents after $ending',
  async ({ acquire }) => {
    if (keeperBinary === null) throw new Error('Keeper is unavailable.')
    const own = await mkdtemp(join(tmpdir(), 'hyper-reaper-own-'))
    const other = await mkdtemp(join(tmpdir(), 'hyper-reaper-other-'))
    const lease = await acquire(keeperBinary)
    const ours = await keeperFrom(lease.binary, own)
    const theirs = await keeperFrom(keeperBinary, other)
    try {
      expect(ours.agent).toBeGreaterThan(0)
      await lease.stop()
      // The reaper removes its folder after it has stopped the processes.
      await vi.waitFor(
        async () => {
          expect(running(ours.keeper)).toBe(false)
          expect(running(ours.agent)).toBe(false)
          await expect(stat(lease.binary)).rejects.toThrow()
        },
        { timeout: waitMs }
      )
      expect(running(theirs.keeper)).toBe(true)
      expect(running(theirs.agent)).toBe(true)
    } finally {
      // The pids this test started, from Keeper's own identity.
      for (const pid of [
        windows ? theirs.agent : -theirs.agent,
        theirs.keeper,
        windows ? ours.agent : -ours.agent,
        ours.keeper
      ])
        if (pid !== 0 && running(pid)) process.kill(pid, 'SIGKILL')
      await rm(own, { recursive: true, force: true })
      await rm(other, { recursive: true, force: true })
    }
  }
)

test.skipIf(keeperBinary === null)(
  'an unrelated process with the Keeper path in its arguments survives the reaper',
  async () => {
    if (keeperBinary === null) throw Error('Keeper is unavailable')
    const lease = await leaseKeeper(keeperBinary)
    const unrelated = windows
      ? spawn(process.execPath, [
          '-e',
          'setInterval(() => {}, 1000)',
          lease.binary
        ])
      : spawn('/bin/sleep', ['10'], { argv0: lease.binary })
    const exited = once(unrelated, 'close')
    try {
      await once(unrelated, 'spawn')
      await lease.stop()
      expect(unrelated.pid).toBeDefined()
      if (unrelated.pid === undefined)
        throw Error('The unrelated process was not started')
      expect(running(unrelated.pid)).toBe(true)
    } finally {
      unrelated.kill('SIGKILL')
      await exited
      await lease.stop()
    }
  }
)

test.skipIf(keeperBinary === null)(
  'closes the launch path and reaps a Keeper that appears during teardown',
  async () => {
    if (keeperBinary === null) throw Error('Keeper is unavailable')
    const lease = await leaseKeeper(keeperBinary)
    const retired = join(
      dirname(lease.binary),
      `retired-${basename(lease.binary)}`
    )
    const deadline = AbortSignal.timeout(waitMs)
    const pipeName = `hk-reaper-${randomBytes(8).toString('hex')}`
    // Hold the bootstrap connection open without sending a launch frame.
    const server = windows
      ? createServer(socket => socket.on('error', () => {}))
      : null
    const connected = server === null ? null : once(server, 'connection')
    if (server !== null) {
      server.listen(`\\\\.\\pipe\\${pipeName}`)
      await once(server, 'listening')
    }
    try {
      const closing = lease.stop()
      void closing.catch(() => {})
      while (!existsSync(retired))
        await delay(5, undefined, { signal: deadline })
      expect(existsSync(lease.binary)).toBe(false)
      // Launch through the renamed file to put a real Keeper in the
      // window after retiring the launch path but before the scan.
      const late = windows
        ? spawn(retired, ['--bootstrap-pipe', pipeName], { windowsHide: true })
        : spawn(retired, ['--bootstrap-fd', '3'], {
            stdio: ['ignore', 'ignore', 'inherit', 'pipe']
          })
      const exited = once(late, 'exit')
      try {
        if (connected !== null) {
          await Promise.race([
            connected,
            exited.then(() => {
              throw Error('Late Keeper did not connect')
            })
          ])
        }
        await closing
        const [code, signal] = await Promise.race([
          exited,
          delay(waitMs, undefined, { ref: false }).then(() => {
            throw Error('Late Keeper survived')
          })
        ])
        if (windows) expect(code).not.toBe(0)
        else expect([code, signal]).toEqual([null, 'SIGKILL'])
      } finally {
        late.kill('SIGKILL')
        await exited
      }
    } finally {
      server?.close()
      await lease.stop()
    }
  }
)
