import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { expect, inject, test, vi } from 'vitest'
import * as keeperClient from '../../keeper/client.js'
import {
  connectKeeper,
  type KeeperClient,
  KeeperIdentityMismatch,
  spawnKeeper
} from '../../keeper/client.js'
import type { Incarnation } from '../../keeper/record.js'
import { localSocketRoot, prepareSocketRoot } from '../../platform/host.js'
import { stdioChannel } from '../../test/fake-keeper.js'
import { stopTestKeeper } from '../../test/stop-keeper.js'
import { testAgentEnvironment } from '../../test/temp-root.js'
import { createKeeperProcesses } from '../agent/process.js'

const keeperBinary = inject('hyperKeeperBinary')

test.skipIf(keeperBinary === null)(
  "a descriptor whose pid and address now belong to a newer Keeper reads as gone, and the newer Keeper's is untouched",
  async () => {
    if (keeperBinary === null)
      throw new Error('Keeper test binary is unavailable.')
    const directory = await mkdtemp(join(tmpdir(), 'hyper-reused-pid-'))
    const socketRoot = localSocketRoot(randomBytes(8).toString('hex'))
    const spawnIn = async (name: string) => {
      const sessionDirectory = join(directory, name)
      await mkdir(sessionDirectory, { mode: 0o700 })
      return spawnKeeper({
        keeperBinary,
        incarnation: `${name}-incarnation` as Incarnation,
        sessionDirectory,
        socketRoot,
        diagnosticLog: join(directory, `${name}.log`),
        recordCapBytes: null,
        launch: {
          command: process.execPath,
          args: ['-e', 'setInterval(() => {}, 1 << 30)'],
          cwd: directory,
          env: testAgentEnvironment(),
          channels: [{ type: 'stdio', id: stdioChannel }]
        }
      })
    }
    let newer: KeeperClient | undefined
    try {
      await prepareSocketRoot(socketRoot)
      await stopTestKeeper(await spawnIn('ended'), 0)
      // Linux counts process starts in ticks of 10 ms, and a pid cannot come
      // around again within one. Two Keepers started here can share a tick.
      await setTimeout(20)
      newer = await spawnIn('newer')
      // What pid reuse leaves behind: the ended Keeper's descriptor, naming
      // the pid and so the address that the newer Keeper now holds.
      const stalePath = join(directory, 'ended', 'keeper.json')
      const stale = JSON.parse(await readFile(stalePath, 'utf8'))
      const current = JSON.parse(
        await readFile(join(directory, 'newer', 'keeper.json'), 'utf8')
      )
      await writeFile(
        stalePath,
        JSON.stringify({
          ...stale,
          socketPath: current.socketPath,
          keeper: { ...stale.keeper, pid: current.keeper.pid }
        })
      )

      await expect(
        connectKeeper(join(directory, 'ended'))
      ).rejects.toMatchObject({
        constructor: KeeperIdentityMismatch,
        otherKeeper: true
      })
      const processes = createKeeperProcesses({
        keeperBinary,
        nodeBinary: process.execPath,
        socketRoot,
        ownsFolder: () => true
      })
      await expect(processes.connect(join(directory, 'ended'))).resolves.toBe(
        null
      )
      const again = await processes.connect(join(directory, 'newer'))
      if (again === null) throw new Error('The newer Keeper reads as gone.')
      expect((await again.identify()).incarnation).toBe('newer-incarnation')
      again.close()

      // A stopped Keeper whose pid passed on before its exit was seen: to a
      // process that is no Keeper, then to the newer Keeper. Pid 1 is running
      // and started in another second, the finest start macOS reports. Windows
      // has no pid 1, and tells the test runner's start from the Keeper's.
      const other = process.platform === 'win32' ? process.ppid : 1
      for (const descriptor of [
        { ...stale, keeper: { ...stale.keeper, pid: other } },
        {
          ...stale,
          socketPath: current.socketPath,
          keeper: { ...stale.keeper, pid: current.keeper.pid }
        }
      ]) {
        const connect = vi
          .spyOn(keeperClient, 'connectKeeper')
          .mockResolvedValue({
            descriptor,
            identify: async () => ({ maxEpochSeen: 0, protocolVersion: 1 }),
            acquire: async () => ({ epoch: 1 }),
            stop: async () => {},
            close() {}
          } as never)
        await processes.stopEnded(
          'reused',
          new AbortController().signal,
          undefined
        )
        connect.mockRestore()
        await expect(processes.exited('reused')).resolves.toBeUndefined()
      }
    } finally {
      try {
        if (newer !== undefined) await stopTestKeeper(newer, 0)
      } finally {
        await rm(directory, { force: true, recursive: true, maxRetries: 5 })
      }
      await rm(socketRoot, { force: true, recursive: true }).catch(() => {})
    }
  },
  60_000
)
