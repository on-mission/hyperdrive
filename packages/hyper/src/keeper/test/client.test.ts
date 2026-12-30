import { randomBytes } from 'node:crypto'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, inject, test, vi } from 'vitest'
import { CommandInbox } from '../../host/commands.js'
import { MemorySessionLedger } from '../../host/ledger.js'
import type { PumpCommit, PumpStore } from '../../host/pump.js'
import { pump } from '../../host/pump.js'
import { localSocketRoot, prepareSocketRoot } from '../../platform/host.js'
import {
  incarnation,
  sessionId,
  stdio,
  stdioChannel
} from '../../test/fake-keeper.js'
import { fakeProvider } from '../../test/fake-provider.js'
import { testAgentEnvironment } from '../../test/temp-root.js'
import type { KeeperClient } from '../client.js'
import { connectKeeper, spawnKeeper } from '../client.js'
import { MAX_HEADER_BYTES, MAX_SPAWN_HEADER_BYTES } from '../protocol.gen.js'

const keeperBinary = inject('hyperKeeperBinary')

test('reports this build’s spawn header limit without exposing environment values', async () => {
  const secret = 'environment-value-must-not-appear'
  let error: unknown
  try {
    await spawnKeeper({
      keeperBinary: '/keeper-must-not-start',
      incarnation,
      sessionDirectory: '/session',
      socketRoot: '/socket',
      diagnosticLog: '/diagnostic.log',
      recordCapBytes: null,
      launch: {
        command: 'agent',
        args: [],
        cwd: '/',
        env: { LARGE: secret + 'x'.repeat(MAX_SPAWN_HEADER_BYTES) },
        channels: [{ type: 'stdio', id: stdioChannel }]
      }
    })
  } catch (caught) {
    error = caught
  }
  expect(error).toBeInstanceOf(Error)
  if (!(error instanceof Error)) throw new Error('Expected an error.')
  expect(error.message).toMatch(
    new RegExp(
      `^The launch header is \\d+ bytes \\(environment \\d+ bytes, arguments 2 bytes\\); this build of Keeper accepts up to ${MAX_SPAWN_HEADER_BYTES.toLocaleString('en-US')} bytes\\.$`
    )
  )
  expect(error.message).not.toContain(secret)
})

test.skipIf(process.platform === 'win32')(
  'adds an older-Keeper size hint when an oversized bootstrap closes early',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'hyper-old-keeper-'))
    const keeperBinary = join(directory, 'old-keeper')
    const secret = 'environment-value-must-not-appear'
    const options = {
      keeperBinary,
      incarnation,
      sessionDirectory: join(directory, 'session'),
      socketRoot: join(directory, 'socket'),
      diagnosticLog: join(directory, 'diagnostic.log'),
      recordCapBytes: null,
      launch: {
        command: 'agent',
        args: [],
        cwd: directory,
        env: { LARGE: secret + 'x'.repeat(200_000) },
        channels: [{ type: 'stdio' as const, id: stdioChannel }]
      }
    }
    const headerBytes = Buffer.byteLength(
      JSON.stringify({
        incarnation: options.incarnation,
        sessionDirectory: options.sessionDirectory,
        socketRoot: options.socketRoot,
        diagnosticLog: options.diagnosticLog,
        recordCapBytes: options.recordCapBytes,
        launch: options.launch,
        formatVersion: 1
      }),
      'utf8'
    )
    try {
      await writeFile(keeperBinary, '#!/bin/sh\nexit 0\n')
      await chmod(keeperBinary, 0o700)
      let error: unknown
      try {
        await spawnKeeper(options)
      } catch (caught) {
        error = caught
      }
      expect(error).toBeInstanceOf(Error)
      if (!(error instanceof Error)) throw new Error('Expected an error.')
      expect(error.message).toMatch(
        new RegExp(
          `The launch header was ${headerBytes} bytes; Keeper builds before this spawn-header change accept up to ${MAX_HEADER_BYTES.toLocaleString('en-US')} bytes\\.`
        )
      )
      expect(error.message).not.toContain(secret)
    } finally {
      await rm(directory, { force: true, recursive: true })
    }
  }
)

test.skipIf(keeperBinary === null || process.platform === 'win32')(
  'the real Keeper starts an agent with a 200 KB environment',
  async () => {
    if (keeperBinary === null)
      throw new Error('Keeper test binary is unavailable.')
    const directory = await mkdtemp(join(tmpdir(), 'hyper-large-spawn-'))
    const socketRoot = localSocketRoot(randomBytes(8).toString('hex'))
    const sessionDirectory = join(directory, 'session')
    const expected = 'x'.repeat(200_000)
    const output = join(directory, 'agent-environment.txt')
    const env = {
      ...testAgentEnvironment(),
      HYPER_ENV_PROOF: output,
      ...Object.fromEntries(
        Array.from({ length: 10 }, (_, index) => [
          `HYPER_LARGE_${index}`,
          expected.slice(index * 20_000, (index + 1) * 20_000)
        ])
      )
    }
    let client: KeeperClient | undefined
    try {
      await prepareSocketRoot(socketRoot)
      await mkdir(sessionDirectory, { mode: 0o700 })
      client = await spawnKeeper({
        keeperBinary,
        incarnation,
        sessionDirectory,
        socketRoot,
        diagnosticLog: join(directory, 'diagnostic.log'),
        recordCapBytes: null,
        launch: {
          command: process.execPath,
          args: [
            '-e',
            `const fs = require('node:fs'); fs.writeFileSync(process.env.HYPER_ENV_PROOF, Array.from({ length: 10 }, (_, i) => process.env['HYPER_LARGE_' + i]).join(''))`
          ],
          cwd: directory,
          env,
          channels: [{ type: 'stdio', id: stdioChannel }]
        }
      })
      await vi.waitFor(async () => {
        expect(await readFile(output, 'utf8')).toBe(expected)
      })
    } finally {
      if (client !== undefined) {
        try {
          const identity = await client.identify()
          const lease = await client.acquire(
            identity.maxEpochSeen + 1,
            identity.protocolVersion
          )
          await client.stop(lease, 0)
        } catch {
          // The agent can exit after writing its environment proof.
        } finally {
          client.close()
        }
      }
      await rm(directory, { force: true, recursive: true })
      await rm(socketRoot, { force: true, recursive: true }).catch(() => {})
    }
  },
  30_000
)

const echo = `
  const input = require('node:readline').createInterface({ input: process.stdin });
  input.on('line', line => {
    const { id, text } = JSON.parse(line);
    if (text === 'exit') process.exit(0);
    for (const frame of [
      { type: 'start', turn: id },
      { type: 'event', item: id, text },
      { type: 'end', turn: id, settled: true }
    ]) process.stdout.write(JSON.stringify(frame) + '\\n');
  });
`

test.skipIf(keeperBinary === null)(
  'the real Keeper replays after host disconnect and continues on the same child',
  async () => {
    if (keeperBinary === null)
      throw new Error('Keeper test binary is unavailable.')
    const directory = await mkdtemp(join(tmpdir(), 'hyper-client-'))
    const socketRoot = localSocketRoot(randomBytes(8).toString('hex'))
    const sessionDirectory = join(directory, 'session')
    const ledger = new MemorySessionLedger()
    const clients: KeeperClient[] = []
    const pumps: ReturnType<typeof host>[] = []
    const bundle = fakeProvider()
    bundle.agent.driver.encode = (_state, command, id) =>
      command.type === 'prompt'
        ? [
            {
              connection: stdio,
              bytes: Buffer.from(
                JSON.stringify({ id, text: command.text }) + '\n'
              )
            }
          ]
        : []

    function host(keeper: KeeperClient, epoch: number, store: PumpStore) {
      const signal = new AbortController()
      const commands = new CommandInbox()
      const commits: PumpCommit<null>[] = []
      const result = pump({
        keeper,
        epoch,
        store,
        agent: bundle.agent,
        ledger,
        commands,
        start: {
          nodeBinary: process.execPath,
          mode: 'continue',
          sessionId,
          incarnation,
          body: null,
          folder: '/',
          settings: {},
          tools: { hash: '', tools: [] }
        },
        signal: signal.signal,
        effects: {
          async commit(batch) {
            commits.push(batch)
          },
          openRequest() {},
          closeRequest() {},
          unknownWrite() {}
        }
      })
      void result.catch(() => undefined)
      return { signal, commands, commits, result }
    }

    try {
      await prepareSocketRoot(socketRoot)
      await mkdir(sessionDirectory, { mode: 0o700 })
      const a = await spawnKeeper({
        keeperBinary,
        incarnation,
        sessionDirectory,
        socketRoot,
        diagnosticLog: join(directory, 'diagnostic.log'),
        recordCapBytes: null,
        launch: {
          command: process.execPath,
          args: ['-e', echo],
          cwd: directory,
          env: testAgentEnvironment(),
          channels: [{ type: 'stdio', id: stdioChannel }]
        }
      })
      clients.push(a)
      const child = (await a.identify()).child
      expect(child?.pid).toBeGreaterThan(0)
      const saved: PumpStore = {
        replayFrom: { seq: 0, byteOffset: 0 },
        savedSeq: null,
        shownKeys: new Set(),
        finalizedItems: new Set()
      }
      const first = host(a, 1, saved)
      pumps.push(first)
      await first.commands.send('first', { type: 'prompt', text: 'hello' })
      await vi.waitFor(() => {
        expect(first.commits.flatMap(batch => batch.ends)).toHaveLength(1)
      })
      const shown = first.commits.flatMap(batch => batch.display)
      expect(shown.map(item => item.event)).toEqual([
        { type: 'text', text: 'hello', at: expect.any(Number) }
      ])
      const savedSeq = first.commits.at(-1)!.savedSeq
      // Trim the stream-open prefix and keep the first turn in the replay.
      await a.ack({ epoch: 1 }, { through: 1, opIdFloor: 0 })
      a.close()
      await expect(first.result).resolves.toMatchObject({
        failed: { code: 'watch-closed' }
      })

      const b = await connectKeeper(sessionDirectory)
      expect(b).not.toBeNull()
      if (b === null) throw new Error('Keeper descriptor disappeared.')
      clients.push(b)
      expect((await b.identify()).child).toEqual(child)
      const second = host(b, 2, {
        ...saved,
        replayFrom: { seq: 2, byteOffset: 0 },
        savedSeq,
        shownKeys: new Set(shown.map(item => item.key))
      })
      pumps.push(second)
      await second.commands.send('second', { type: 'prompt', text: 'again' })
      await vi.waitFor(() => {
        expect(second.commits.flatMap(batch => batch.ends)).toHaveLength(1)
      })
      expect(
        second.commits.flatMap(batch => batch.display.map(item => item.event))
      ).toEqual([{ type: 'text', text: 'again', at: expect.any(Number) }])
      const end = second.commits.flatMap(batch => batch.ends)[0]!
      await b.ack(
        { epoch: 2 },
        {
          through: end.replayFrom.seq - 1,
          opIdFloor: end.replayFrom.seq - 1
        }
      )
      await second.commands.send('exit', { type: 'prompt', text: 'exit' })
      await expect(second.result).resolves.toEqual({ ok: true })
    } finally {
      for (const active of pumps) active.signal.abort()
      for (const client of clients) client.close()
      await Promise.allSettled(pumps.map(active => active.result))
      const cleanup = await connectKeeper(sessionDirectory).catch(() => null)
      if (cleanup !== null) {
        try {
          const identity = await cleanup.identify()
          const lease = await cleanup.acquire(
            identity.maxEpochSeen + 1,
            identity.protocolVersion
          )
          await cleanup.stop(lease, 0)
        } catch {
          // A Keeper that has already recorded Exit can close during cleanup.
        } finally {
          cleanup.close()
        }
      }
      await rm(directory, { force: true, recursive: true })
      await rm(socketRoot, { force: true, recursive: true }).catch(() => {})
    }
  },
  60_000
)
