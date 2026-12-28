import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, inject, test, vi } from 'vitest'
import { testTempRoot } from '../../test/temp-root.js'

const binary = inject('hyperKeeperBinary')
const fixture = fileURLToPath(
  new URL('./reader-kill.fixture.ts', import.meta.url)
)

// These waits are on real processes: helper programs started through tsx,
// each with a Keeper. On a busy machine one start alone can take many
// seconds, so each wait gets two minutes, and the test enough for all of its
// waits in a row. A healthy run ends as soon as the processes answer.
const processWaitMs = 120_000
const testTimeoutMs = 600_000

test.skipIf(binary === null)(
  'a saved reader checkpoint survives host SIGKILL',
  async () => {
    const root = await mkdtemp(join(testTempRoot(), 'hyper-reader-kill-'))
    const children: ReturnType<typeof fork>[] = []
    const start = (role: string) => {
      const child = fork(fixture, [root, binary!, role], {
        execArgv: [],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc']
      })
      children.push(child)
      const messages: Array<{
        type: string
        anchor?: string
        equal?: boolean
        found?: boolean
      }> = []
      let stderr = ''
      child.stderr?.on('data', data => {
        stderr += String(data)
      })
      child.on('message', message =>
        messages.push(message as (typeof messages)[number])
      )
      const exited = once(child, 'exit')
      const wait = async (type: string) => {
        await vi.waitFor(
          () =>
            expect(
              messages.find(message => message.type === type),
              stderr
            ).toBeDefined(),
          { timeout: processWaitMs }
        )
        return messages.find(message => message.type === type)!
      }
      return { child, wait, exited }
    }
    let b: ReturnType<typeof start> | undefined
    try {
      const a = start('a')
      const ready = await a.wait('ready')
      expect(ready.anchor).toBeDefined()
      a.child.kill('SIGKILL')
      await a.exited
      b = start('b')
      await b.wait('ready')
      b.child.send({ type: 'read', anchor: ready.anchor })
      expect(await b.wait('read')).toMatchObject({
        equal: true,
        found: true,
        cacheUsed: true
      })
    } finally {
      if (b?.child.connected) {
        b.child.send({ type: 'close' })
        await b.exited.catch(() => undefined)
      }
      for (const child of children)
        if (child.exitCode === null && child.signalCode === null)
          child.kill('SIGKILL')
      await rm(root, { recursive: true, force: true })
    }
  },
  testTimeoutMs
)
