import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, inject, test, vi } from 'vitest'
import type { SharedEntry } from '../../index.js'
import { createSessionManager } from '../../index.js'
import { connectKeeper } from '../../keeper/client.js'
import { testTempRoot } from '../../test/temp-root.js'
import { handoverProvider, startHandover } from './steer-handover.fixture.js'

const keeperBinary = inject('hyperKeeperBinary')
const waitForReportTurn = (
  manager: Awaited<ReturnType<typeof createSessionManager>>,
  session: { sessionId: string }
) =>
  vi.waitFor(async () => {
    const completed: SharedEntry[] = []
    await manager.read(session, entry => {
      if (entry.type === 'turn.completed' && entry.turnId === 'report')
        completed.push(entry)
    })
    expect(completed).toHaveLength(1)
  })

test.skipIf(keeperBinary === null).each([
  { mode: 'kill', confirms: true, outcome: 'accepted-away' },
  { mode: 'detach', confirms: true, outcome: 'accepted-away' },
  { mode: 'detach', confirms: true, outcome: 'accepted-later' },
  { mode: 'detach', confirms: true, outcome: 'echo-in-another-turn' },
  { mode: 'close', confirms: true, outcome: 'unknown' },
  { mode: 'close', confirms: true, outcome: 'new-agent-unknown' },
  { mode: 'close', confirms: false, outcome: 'unknown' }
] as const)(
  'act-now retry after $mode settles $outcome once',
  async ({ mode, confirms, outcome }) => {
    if (keeperBinary === null) throw new Error('Keeper is unavailable.')
    const folder = await mkdtemp(join(testTempRoot(), 'hyper-act-now-'))
    const dataDirectory = join(folder, 'data')
    const session = { sessionId: 'handover' }
    const open = () =>
      createSessionManager({
        dataDirectory,
        keeperBinary,
        providers: [handoverProvider(confirms)]
      })
    let manager: Awaited<ReturnType<typeof open>> | undefined
    let host: ReturnType<typeof fork> | undefined
    let first: Promise<unknown> | undefined
    try {
      if (mode === 'kill') {
        host = fork(
          fileURLToPath(
            new URL('./steer-handover.fixture.ts', import.meta.url)
          ),
          [dataDirectory, keeperBinary, folder, 'act-now'],
          {
            execArgv: ['--import', 'tsx'],
            stdio: ['ignore', 'ignore', 'inherit', 'ipc']
          }
        )
        await Promise.race([
          once(host, 'message'),
          once(host, 'exit').then(exit => {
            throw new Error(`Host exited: ${exit}`)
          })
        ])
      } else {
        manager = await open()
        const { sent } = await startHandover(manager, folder, true)
        first = sent.catch((error: unknown) => error)
      }
      await vi.waitFor(() => stat(join(folder, 'steer-entered')))
      if (host !== undefined) {
        const exited = once(host, 'exit')
        host.kill('SIGKILL')
        await exited
      } else if (mode === 'detach') await manager?.detach()
      else await manager?.close()
      manager = undefined

      if (outcome === 'echo-in-another-turn') {
        await writeFile(join(folder, 'echo-only'), '')
        await writeFile(join(folder, 'next-turn'), '')
      }
      if (outcome === 'accepted-away' || outcome === 'echo-in-another-turn')
        await writeFile(join(folder, 'take-steer'), '')
      const reopened = await open()
      manager = reopened
      if (outcome === 'accepted-away' || outcome === 'echo-in-another-turn')
        await vi.waitFor(async () =>
          expect((await reopened.getSession(session)).activeTurnId).toBe(
            outcome === 'accepted-away' ? null : 'later-turn'
          )
        )
      if (outcome === 'new-agent-unknown') {
        await reopened.send({
          queue: false,
          ...session,
          commandId: 'new-agent-turn',
          prompt: 'busy'
        })
        await vi.waitFor(async () =>
          expect((await reopened.getSession(session)).activeTurnId).toBe(
            'new-agent-turn'
          )
        )
      }
      const retry = reopened.send({
        queue: false,
        ...session,
        commandId: 'report',
        prompt: 'report'
      })
      void retry.catch(() => undefined)
      if (outcome === 'new-agent-unknown')
        await writeFile(join(folder, 'finish-new-agent-turn'), '')
      if (outcome === 'accepted-later')
        await writeFile(join(folder, 'take-steer'), '')
      if (outcome === 'unknown' || outcome === 'new-agent-unknown')
        await expect(retry).rejects.toMatchObject({
          kind: 'other',
          message: 'The provider did not report whether it accepted the steer.'
        })
      else await expect(retry).resolves.toBe('steered')
      expect(await readFile(join(folder, 'reports'), 'utf8')).toBe('steer\n')
      const users: SharedEntry[] = []
      await reopened.read(session, entry => {
        if (entry.type === 'message.user' && entry.messageId === 'report')
          users.push(entry)
      })
      expect(users).toHaveLength(
        outcome === 'unknown' || outcome === 'new-agent-unknown' ? 0 : 1
      )
      if (first !== undefined)
        expect(await first).toMatchObject({ kind: 'hyper-unavailable' })
    } finally {
      host?.kill('SIGKILL')
      await (manager ?? (await open())).close()
      await rm(folder, { recursive: true, force: true })
    }
  }
)

test.skipIf(keeperBinary === null).each([
  { reopen: true, outcome: 'stop' },
  { reopen: true, outcome: 'missed' },
  { reopen: true, outcome: 'accepted' },
  { reopen: false, outcome: 'missed' },
  { reopen: false, outcome: 'accepted' }
])(
  'an unanswered act-now steer settles on $outcome (reattach: $reopen)',
  async ({ reopen, outcome }) => {
    if (keeperBinary === null) throw new Error('Keeper is unavailable.')
    const folder = await mkdtemp(join(testTempRoot(), 'hyper-act-now-'))
    const session = { sessionId: 'handover' }
    const open = () =>
      createSessionManager({
        dataDirectory: join(folder, 'data'),
        keeperBinary,
        providers: [handoverProvider(true)]
      })
    let manager = await open()
    try {
      const { sent } = await startHandover(manager, folder, true)
      await vi.waitFor(() => stat(join(folder, 'steer-entered')))
      let result = sent
      if (reopen) {
        await manager.detach()
        await expect(sent).rejects.toMatchObject({ kind: 'hyper-unavailable' })
        manager = await open()
        await vi.waitFor(async () =>
          expect((await manager.getSession(session)).activeTurnId).toBe('busy')
        )
        result = manager.send({
          queue: false,
          ...session,
          commandId: 'report',
          prompt: 'report'
        })
        void result.catch(() => undefined)
        await new Promise<void>(resolve => setImmediate(resolve))
      }
      let settled = false
      void result.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        }
      )
      if (outcome === 'stop')
        await expect(
          manager.stop({ ...session, commandId: 'stop' })
        ).resolves.toBe('stopped')
      else await writeFile(join(folder, 'end-before-steer'), '')

      await vi.waitFor(async () =>
        expect((await manager.getSession(session)).activeTurnId).toBeNull()
      )
      if (outcome !== 'stop') {
        expect(settled).toBe(false)
        await writeFile(
          join(folder, outcome === 'missed' ? 'miss-steer' : 'take-steer'),
          ''
        )
      }
      await vi.waitFor(() => expect(settled).toBe(true))
      if (outcome === 'stop')
        await expect(result).rejects.toMatchObject({ kind: 'cancelled' })
      else
        await expect(result).resolves.toBe(
          outcome === 'missed' ? 'queued' : 'steered'
        )
      if (outcome === 'missed') await waitForReportTurn(manager, session)
      await expect(
        manager.send({
          queue: false,
          ...session,
          commandId: 'next',
          prompt: 'next'
        })
      ).resolves.toBe('queued')
      expect(await readFile(join(folder, 'reports'), 'utf8')).toBe(
        outcome === 'missed' ? 'steer\nprompt\n' : 'steer\n'
      )
    } finally {
      await manager.close()
      await rm(folder, { recursive: true, force: true })
    }
  }
)

test.skipIf(keeperBinary === null)(
  'a steer that may have landed reports the original error and is never resent after reattach',
  async () => {
    if (keeperBinary === null) throw new Error('Keeper unavailable')
    const folder = await mkdtemp(join(testTempRoot(), 'hyper-steer-unknown-'))
    const dataDirectory = join(folder, 'data')
    const open = () =>
      createSessionManager({
        dataDirectory,
        keeperBinary,
        providers: [handoverProvider(false)]
      })
    let manager = await open()
    try {
      await writeFile(join(folder, 'throw-steer'), '')
      const { sent } = await startHandover(manager, folder, true)
      await expect(sent).rejects.toMatchObject({
        kind: 'other',
        message: expect.stringContaining('delivery is unknown'),
        raw: { message: 'fixture steer error' }
      })
      expect(await readFile(join(folder, 'reports'), 'utf8')).toBe('steer\n')
      await manager.detach()
      manager = await open()
      await expect(
        manager.send({
          queue: false,
          sessionId: 'handover',
          commandId: 'report',
          prompt: 'report'
        })
      ).rejects.toMatchObject({
        kind: 'other',
        message: expect.stringContaining('delivery is unknown'),
        raw: { message: 'fixture steer error' }
      })
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(await readFile(join(folder, 'reports'), 'utf8')).toBe('steer\n')
    } finally {
      await manager.close().catch(() => undefined)
      await rm(folder, { recursive: true, force: true })
    }
  },
  12000
)
