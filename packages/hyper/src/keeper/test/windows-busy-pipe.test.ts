import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, inject, test } from 'vitest'
import { powerShellArgv } from '../../platform/powershell.js'
import { testAgentEnvironment } from '../../test/temp-root.js'
import { connectKeeper, spawnKeeper } from '../client.js'

// Evidence about how a Windows pipe that is busy or going away reaches Hyper's
// Keeper client. Node (libuv) waits for a free instance itself, and a pipe
// with no instance left is ENOENT, which the host's connect reads as "Keeper
// gone". An EBUSY never reaches Hyper, so its connect needs no retry of its own.
const onWindows = process.platform === 'win32'
const keeperBinary = inject('hyperKeeperBinary')

// A pipe server with ONE instance, held by a connected client: every other
// client is refused with ERROR_PIPE_BUSY until the server lets go.
const busyServer = (name: string) => {
  const script = `
$pipe = New-Object System.IO.Pipes.NamedPipeServerStream('${name}', 'InOut', 1, 'Byte', 'Asynchronous')
[Console]::Out.WriteLine('listening'); [Console]::Out.Flush()
$pipe.WaitForConnection()
[Console]::Out.WriteLine('held'); [Console]::Out.Flush()
[Console]::In.ReadLine() | Out-Null
`
  const [program, ...args] = powerShellArgv(script)
  const child = spawn(program, args, {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'inherit']
  })
  const seen = new Set<string>()
  const waiters: Array<() => void> = []
  let output = ''
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8')
    for (const line of output.split(/\r?\n/u)) if (line) seen.add(line)
    for (const wake of waiters.splice(0)) wake()
  })
  const reached = async (line: string): Promise<void> => {
    while (!seen.has(line)) await new Promise<void>(r => waiters.push(r))
  }
  return { child, reached }
}

test.skipIf(!onWindows)(
  'a busy pipe makes the connect wait, then it ends as Keeper gone when the last instance closes',
  async () => {
    const name = `hk-busy-${process.pid}-${randomBytes(4).toString('hex')}`
    const directory = await mkdtemp(join(tmpdir(), 'hyper-busy-'))
    const server = busyServer(name)
    let first: Socket | null = null
    try {
      await server.reached('listening')
      first = createConnection(`\\\\.\\pipe\\${name}`)
      first.on('error', () => {})
      await server.reached('held')
      // The descriptor of a Keeper whose only pipe instance is in use.
      await writeFile(
        join(directory, 'keeper.json'),
        JSON.stringify({
          formatVersion: 1,
          protocolVersion: 1,
          keeperVersion: 'test',
          incarnation: 'busy',
          socketPath: `\\\\.\\pipe\\${name}`,
          keeper: {
            pid: process.pid,
            startedAt: { type: 'windows', created: '1' }
          },
          child: null
        })
      )
      let settled: string | null = null
      const connecting = connectKeeper(directory).then(
        () => {
          settled = 'connected'
          return settled
        },
        (error: unknown) => {
          settled =
            error instanceof Error && 'code' in error
              ? `${error.code}`
              : 'error'
          return settled
        }
      )
      // Busy: the connect waits, it neither fails nor connects.
      await new Promise(resolve => setTimeout(resolve, 500))
      expect(settled).toBeNull()
      // The last instance closes: the connect ends as ENOENT, which the host
      // agent's `connect` reads as Keeper gone (null).
      const closed = Date.now()
      server.child.kill()
      expect(await connecting).toBe('ENOENT')
      expect(Date.now() - closed).toBeLessThan(10_000)
    } finally {
      first?.destroy()
      server.child.kill()
      await rm(directory, { force: true, recursive: true })
    }
  },
  60_000
)

test.skipIf(!onWindows || keeperBinary === null)(
  'after Stop with a watch held open, reaching the Keeper ends as identified or gone, never as a busy pipe',
  async () => {
    if (keeperBinary === null) throw new Error('Keeper is unavailable.')
    const directory = await mkdtemp(join(tmpdir(), 'hyper-busy-'))
    const sessionDirectory = join(directory, 'session')
    await mkdir(sessionDirectory)
    const socketRoot = `\\\\.\\pipe\\hk-busy-${process.pid}-${randomBytes(4).toString('hex')}-`
    try {
      const keeper = await spawnKeeper({
        keeperBinary,
        incarnation: 'busy',
        sessionDirectory,
        socketRoot,
        diagnosticLog: join(directory, 'diagnostic.log'),
        recordCapBytes: null,
        launch: {
          command: process.execPath,
          args: ['-e', 'setTimeout(() => {}, 120000)'],
          cwd: directory,
          env: testAgentEnvironment(),
          channels: [{ type: 'stdio', id: 'stdio' }]
        }
      })
      const identity = await keeper.identify()
      const lease = await keeper.acquire(1, identity.protocolVersion)
      const watching = keeper.watch(0)[Symbol.asyncIterator]()
      await watching.next()
      await keeper.stop(lease, 0)
      // Reach the Keeper over and over while it shuts down, as the host does.
      const outcomes: string[] = []
      const end = Date.now() + 15_000
      for (;;) {
        expect(Date.now() < end, 'the Keeper never went away').toBe(true)
        try {
          const client = await connectKeeper(sessionDirectory)
          if (client === null) break
          try {
            await client.identify()
          } finally {
            client.close()
          }
        } catch (error) {
          const code =
            error instanceof Error && 'code' in error ? error.code : undefined
          if (code === 'ENOENT') break
          outcomes.push(String(error))
        }
      }
      // A client let in a moment before shutdown can still lose its reply, as
      // on Unix; a busy pipe must not reach the caller.
      expect(outcomes.filter(text => /EBUSY/u.test(text))).toEqual([])
      await watching.return?.()
      keeper.close()
    } finally {
      await rm(directory, { force: true, recursive: true })
    }
  },
  60_000
)
