import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, inject, test, vi } from 'vitest'
import { spawnKeeper } from '../../keeper/client.js'
import type { ConnectionId, Incarnation } from '../../keeper/record.js'
import { localSocketRoot, prepareSocketRoot } from '../../platform/host.js'
import type {
  EndRunningWork,
  AnyProvider as Provider
} from '../../providers/contract.js'
import { stdioChannel } from '../../test/fake-keeper.js'
import { testAgentEnvironment } from '../../test/temp-root.js'
import { createKeeperProcesses } from '../agent/process.js'

const keeperBinary = inject('hyperKeeperBinary')

// A provider whose agent is asked with `end` and answers `ended`.
const provider = {
  agent: {
    endRunningWork: (): EndRunningWork => {
      let seen = ''
      return {
        connection: 'stdio#0' as ConnectionId,
        bytes: Buffer.from('end\n'),
        ended(entry) {
          if (entry.kind !== 'bytes' || entry.dir !== 'in') return false
          seen += Buffer.from(entry.bytes).toString('utf8')
          return seen.includes('ended\n')
        }
      }
    }
  }
} as unknown as Provider

// Each agent takes its time over `end`, far longer than the Keeper's grace.
const agents = {
  answers: `process.stdin.on('data', () => setTimeout(() => {
    require('node:fs').writeFileSync('finished', '')
    process.stdout.write('ended\\n')
  }, 1000))`,
  exits: `process.stdin.on('data', () => setTimeout(() => {
    require('node:fs').writeFileSync('finished', '')
    process.exit(0)
  }, 1000))`
}
// One that is asked and never answers.
const silent = `process.stdin.on('data', () => require('node:fs').writeFileSync('asked', ''))`

const withAgent = async (
  script: string,
  run: (input: {
    directory: string
    stop: (signal?: AbortSignal) => Promise<void>
    stopped: () => Promise<boolean>
  }) => Promise<void>
) => {
  if (keeperBinary === null)
    throw new Error('Keeper test binary is unavailable.')
  const directory = await mkdtemp(join(tmpdir(), 'hyper-end-work-'))
  const socketRoot = localSocketRoot(randomBytes(8).toString('hex'))
  const sessionDirectory = join(directory, 'session')
  try {
    await mkdir(sessionDirectory, { mode: 0o700 })
    await prepareSocketRoot(socketRoot)
    const keeper = await spawnKeeper({
      keeperBinary,
      incarnation: 'incarnation' as Incarnation,
      sessionDirectory,
      socketRoot,
      diagnosticLog: join(directory, 'keeper.log'),
      recordCapBytes: null,
      launch: {
        command: process.execPath,
        args: ['-e', script],
        cwd: directory,
        env: testAgentEnvironment(),
        channels: [{ type: 'stdio', id: stdioChannel }]
      }
    })
    const processes = createKeeperProcesses({
      keeperBinary,
      nodeBinary: process.execPath,
      socketRoot
    })
    await run({
      directory,
      stop: async signal => {
        try {
          await processes.stop(keeper, undefined, provider, signal)
        } finally {
          keeper.close()
        }
      },
      stopped: async () => (await processes.connect(sessionDirectory)) === null
    })
  } finally {
    await rm(directory, { force: true, recursive: true })
    await rm(socketRoot, { force: true, recursive: true }).catch(() => {})
  }
}

test.skipIf(keeperBinary === null).each(Object.entries(agents))(
  'without a signal, stopping an agent waits for it to end its running work: an agent that %s',
  (_name, script) =>
    withAgent(script, async ({ directory, stop, stopped }) => {
      await stop()
      expect(existsSync(join(directory, 'finished'))).toBe(true)
      expect(await stopped()).toBe(true)
    }),
  120_000
)

test.skipIf(keeperBinary === null)(
  'an abort during the wait goes on to stop the agent',
  () =>
    withAgent(silent, async ({ directory, stop, stopped }) => {
      const controller = new AbortController()
      const stopping = stop(controller.signal)
      // The agent has the request, and the stop is still waiting on it.
      await vi.waitFor(
        () => expect(existsSync(join(directory, 'asked'))).toBe(true),
        { timeout: 60_000 }
      )
      await expect(
        Promise.race([stopping.then(() => 'stopped'), delay(300, 'waiting')])
      ).resolves.toBe('waiting')
      controller.abort()
      await stopping
      expect(await stopped()).toBe(true)
    }),
  120_000
)

test.skipIf(keeperBinary === null)(
  'an already aborted signal stops the agent without asking it',
  () =>
    withAgent(silent, async ({ directory, stop, stopped }) => {
      await stop(AbortSignal.abort())
      expect(existsSync(join(directory, 'asked'))).toBe(false)
      expect(await stopped()).toBe(true)
    }),
  120_000
)

test('an abort while the request is being written stops the agent without watching for an answer', async () => {
  const controller = new AbortController()
  const calls: string[] = []
  const keeper = {
    identify: async () => ({
      maxEpochSeen: 1,
      protocolVersion: 1,
      incarnation: 'incarnation',
      child: { pid: 2 },
      // No such process: the Keeper reads as gone once stopped.
      keeper: { pid: 2 ** 30 }
    }),
    acquire: async (epoch: number) => ({ epoch }),
    write: async () => {
      calls.push('write')
      controller.abort()
      return { seq: 1 }
    },
    watch: () => {
      calls.push('watch')
      return (async function* () {})()
    },
    stop: async () => {
      calls.push('stop')
    }
  }
  const processes = createKeeperProcesses({
    keeperBinary: 'unused',
    nodeBinary: process.execPath,
    socketRoot: 'unused'
  })
  await processes.stop(keeper as never, undefined, provider, controller.signal)
  expect(calls).toEqual(['write', 'stop'])
})
