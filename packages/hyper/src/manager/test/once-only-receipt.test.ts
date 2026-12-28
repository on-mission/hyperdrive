import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, inject, test, vi } from 'vitest'
import { testTempRoot } from '../../test/temp-root.js'

const binary = inject('hyperKeeperBinary')
const fixture = fileURLToPath(
  new URL('./once-only-receipt.fixture.ts', import.meta.url)
)

test.skipIf(binary === null)(
  'host killed after vendor receipt cannot resend after summary replaces the directory',
  async () => {
    if (binary === null) throw new Error('Keeper unavailable')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-receipt-kill-'))
    const children: ReturnType<typeof fork>[] = []
    const spawn = (role: string) => {
      const child = fork(fixture, [root, binary, role], {
        execArgv: [],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc']
      })
      children.push(child)
      const messages: { type: string; result?: string }[] = []
      let error = ''
      child.on('message', value =>
        messages.push(value as (typeof messages)[number])
      )
      child.stderr?.on('data', value => {
        error += String(value)
      })
      const exited = once(child, 'exit')
      const wait = async (type: string) => {
        await vi.waitFor(
          () =>
            expect(
              messages.find(message => message.type === type),
              error
            ).toBeDefined(),
          { timeout: 8000 }
        )
        return messages.find(message => message.type === type)!
      }
      return { child, exited, wait }
    }
    try {
      const a = spawn('a')
      await a.wait('before-result')
      a.child.kill('SIGKILL')
      await a.exited
      const b = spawn('b')
      expect(await b.wait('done')).toMatchObject({ result: 'started' })
      await b.exited
      expect(
        (await readFile(join(root, 'writes'), 'utf8'))
          .trim()
          .split('\n')
          .filter(line => line === 'command/original/0')
      ).toHaveLength(1)
    } finally {
      for (const child of children)
        if (child.exitCode === null && child.signalCode === null)
          child.kill('SIGKILL')
      await rm(root, { recursive: true, force: true })
    }
  },
  30000
)
