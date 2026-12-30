import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, inject, test, vi } from 'vitest'
import * as keeperClient from '../../keeper/client.js'
import { type KeeperClient, spawnKeeper } from '../../keeper/client.js'
import type { ConnectionId, Incarnation } from '../../keeper/record.js'
import { localSocketRoot, prepareSocketRoot } from '../../platform/host.js'
import type {
  EndRunningWork,
  AnyProvider as Provider
} from '../../providers/contract.js'
import { sessionId, stdioChannel } from '../../test/fake-keeper.js'
import { fakeProvider, fixtureDefinition } from '../../test/fake-provider.js'
import { stopTestKeeper } from '../../test/stop-keeper.js'
import { testAgentEnvironment } from '../../test/temp-root.js'
import { createAgentRunner, type LiveAgent } from '../agent/live.js'
import {
  createKeeperProcesses,
  type KeeperProcesses
} from '../agent/process.js'
import { createAllSessions } from '../all-sessions.js'
import { createTakeAway } from '../change/take-away.js'
import { createGates } from '../gates.js'
import { createLifecycle } from '../lifecycle.js'
import { createRoster } from '../roster.js'
import { DurableSessionStore } from '../session-store.js'
import { createStopSignals } from '../stop-signals.js'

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
    sessionDirectory: string
    keeper: KeeperClient
    processes: KeeperProcesses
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
      socketRoot,
      ownsFolder: () => true
    })
    await run({
      directory,
      sessionDirectory,
      keeper,
      processes,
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
    // No such process: the Keeper reads as gone once stopped.
    descriptor: { keeper: { pid: 2 ** 30 } },
    identify: async () => ({
      maxEpochSeen: 1,
      protocolVersion: 1,
      incarnation: 'incarnation',
      child: { pid: 2 }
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
    socketRoot: 'unused',
    ownsFolder: () => true
  })
  await processes.stop(keeper as never, undefined, provider, controller.signal)
  expect(calls).toEqual(['write', 'stop'])
})

// A close can stop an agent while an unfinished restart cleans it up.
test.skipIf(keeperBinary === null)(
  'two takeaways of one agent at once both succeed, and its running work still ends first',
  () =>
    withAgent(
      agents.answers,
      async ({ directory, sessionDirectory, processes, stopped }) => {
        const live = {
          recordSaved: true,
          tools: { cancelAll() {} },
          controller: new AbortController(),
          result: Promise.resolve(null),
          dispose() {},
          store: { definition: { providerId: 'fake' } }
        }
        let driven: typeof live | undefined = live
        const takeAway = createTakeAway({
          processes,
          roster: {
            get: () => driven,
            remove: () => {
              driven = undefined
            }
          },
          providerFor: () => provider,
          stopSignals: createStopSignals(),
          lifecycle: { attachSignal: () => undefined }
        } as never)
        await Promise.all([
          takeAway(sessionDirectory, sessionId),
          takeAway(sessionDirectory, sessionId)
        ])
        expect(existsSync(join(directory, 'finished'))).toBe(true)
        expect(await stopped()).toBe(true)
      }
    ),
  120_000
)

// Starts a pump over the Keeper, then has its agent exit on its own.
const withLeavingAgent = async (
  {
    directory,
    sessionDirectory,
    keeper
  }: Parameters<Parameters<typeof withAgent>[1]>[0],
  processes: KeeperProcesses,
  roster: ReturnType<typeof createRoster<LiveAgent>>
): Promise<LiveAgent> => {
  const store = DurableSessionStore.create(
    sessionDirectory,
    fixtureDefinition(
      sessionId,
      'incarnation' as Incarnation,
      { folder: directory },
      { tools: [], hash: 'none' }
    )
  )
  const runner = createAgentRunner({
    hooks: {},
    roster,
    processes,
    gates: createGates(),
    lifecycle: {
      phase: () => 'live',
      epoch: () => 1,
      signal: () => new AbortController().signal,
      attachSignal: () => undefined
    }
  } as never)
  await expect(
    runner.run(store, keeper, fakeProvider(), false)
  ).resolves.toBeNull()
  const live = roster.get(sessionId, 'candidate')!
  await writeFile(join(directory, 'leave'), '')
  return live
}
const leaves = `setInterval(() => {
  if (require('node:fs').existsSync('leave')) process.exit(0)
}, 5)`

// Until its process ends, a stopped Keeper can take a connection unanswered.
test.skipIf(keeperBinary === null)(
  'after an agent exits on its own, a connect waits for its Keeper to have left',
  () =>
    withAgent(leaves, async agent => {
      const { keeper, processes, sessionDirectory } = agent
      const live = await withLeavingAgent(
        agent,
        processes,
        createRoster<LiveAgent>()
      )
      try {
        await live.result
        await expect(processes.connect(sessionDirectory)).resolves.toBeNull()
        expect(existsSync(keeper.descriptor.socketPath)).toBe(false)
      } finally {
        live.dispose()
      }
    }),
  30_000
)

test.skipIf(keeperBinary === null)(
  "a takeaway waits for the pump's own stop of an agent that has just exited",
  () =>
    withAgent(leaves, async agent => {
      const { processes, sessionDirectory } = agent
      const asked = Promise.withResolvers<void>()
      const answer = Promise.withResolvers<void>()
      const connect = keeperClient.connectKeeper
      const spy = vi
        .spyOn(keeperClient, 'connectKeeper')
        .mockImplementation(async (...input) => {
          const client = await connect(...input)
          if (client === null) return null
          return {
            ...client,
            async stop(...stopping) {
              await client.stop(...stopping)
              asked.resolve()
              await answer.promise
            }
          }
        })
      const roster = createRoster<LiveAgent>()
      const takeAway = createTakeAway({
        processes,
        roster,
        lifecycle: { attachSignal: () => undefined },
        providerFor: () => undefined,
        stopSignals: createStopSignals()
      } as never)
      try {
        await withLeavingAgent(agent, processes, roster)
        await asked.promise
        const taken = takeAway(sessionDirectory, sessionId, 'candidate')
        await expect(
          Promise.race([taken.then(() => 'taken'), delay(100, 'waiting')])
        ).resolves.toBe('waiting')
        // Its Keeper is leaving: nothing else may connect to it.
        expect(spy).toHaveBeenCalledOnce()
        answer.resolve()
        await taken
      } finally {
        answer.resolve()
        spy.mockRestore()
      }
    }),
  30_000
)

test.skipIf(keeperBinary === null)(
  'a Keeper that acknowledges a stop and never exits cannot hold up a release',
  () =>
    withAgent(leaves, async agent => {
      const { directory, processes, sessionDirectory } = agent
      const connect = keeperClient.connectKeeper
      const stop = vi.fn(async () => {})
      const spy = vi
        .spyOn(keeperClient, 'connectKeeper')
        .mockImplementation(async (...input) => {
          const client = await connect(...input)
          return client === null ? null : { ...client, stop }
        })
      const lifecycle = createLifecycle(directory)
      await lifecycle.open(1_000, async () => {})
      const roster = createRoster<LiveAgent>()
      const { release } = createAllSessions({
        roster,
        lifecycle,
        files: { releaseHistoryReaders() {} },
        attach: { settled: async () => {} }
      } as never)
      const takeAway = createTakeAway({
        processes,
        roster,
        lifecycle,
        providerFor: () => undefined,
        stopSignals: createStopSignals()
      } as never)
      try {
        // The pump ends although its Keeper does not.
        await (await withLeavingAgent(agent, processes, roster)).result
        expect(stop).toHaveBeenCalledOnce()
        // As a restart's cleanup and a close would, tracked by the host.
        const stops = [
          takeAway(sessionDirectory, sessionId, null),
          takeAway(sessionDirectory, sessionId, null)
        ].map(stopping => lifecycle.track(stopping))
        const settled = Promise.allSettled(stops)
        await expect(
          Promise.race([settled, delay(200, 'waiting')])
        ).resolves.toBe('waiting')
        await release()
        expect(lifecycle.ownsFolder()).toBe(false)
        expect(await settled).toMatchObject([
          { status: 'rejected', reason: { kind: 'hyper-unavailable' } },
          { status: 'rejected', reason: { kind: 'hyper-unavailable' } }
        ])
      } finally {
        spy.mockRestore()
        const client = await connect(sessionDirectory)
        if (client !== null) await stopTestKeeper(client, 0)
      }
    }),
  30_000
)

// A close waits for launches to settle, then stops whatever Keepers it finds.
test.skipIf(keeperBinary === null)(
  'a launch cancelled as its Keeper starts settles only once that Keeper is gone',
  () =>
    withAgent(
      'setInterval(() => {}, 1 << 30)',
      async ({ directory, processes, stop }) => {
        await stop(AbortSignal.abort())
        const cancelled = join(directory, 'cancelled')
        const store = DurableSessionStore.create(
          cancelled,
          fixtureDefinition(
            sessionId,
            'cancelled' as Incarnation,
            { folder: directory },
            { tools: [], hash: 'none' }
          )
        )
        const controller = new AbortController()
        const spawning = Promise.withResolvers<void>()
        const record = store.recordAgentLaunch.bind(store)
        vi.spyOn(store, 'recordAgentLaunch').mockImplementation(version => {
          record(version)
          controller.abort()
          spawning.resolve()
        })
        try {
          const launch = processes.launch({
            directory: cancelled,
            store,
            provider: fakeProvider(),
            signal: controller.signal,
            spec: {
              command: process.execPath,
              // Outlasts the request to end, so the stop is still under way.
              args: [
                '-e',
                `process.on('SIGTERM', () => {}); setInterval(() => {}, 1 << 30)`
              ],
              cwd: directory,
              env: testAgentEnvironment(),
              channels: [{ type: 'stdio', id: stdioChannel }]
            }
          })
          const refused = expect(launch).rejects.toThrow()
          await spawning.promise
          await processes.launchesSettled()
          await expect(processes.connect(cancelled)).resolves.toBeNull()
          await refused
        } finally {
          store.close()
        }
      }
    ),
  30_000
)
