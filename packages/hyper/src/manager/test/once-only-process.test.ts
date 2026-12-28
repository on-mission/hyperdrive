import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, inject, test, vi } from 'vitest'
import { testTempRoot } from '../../test/temp-root.js'

const binary = inject('hyperKeeperBinary')
const fixture = fileURLToPath(
  new URL('./once-only.fixture.ts', import.meta.url)
)

// These waits are on real processes: helper programs started through tsx,
// each with a Keeper and an agent. On a busy machine one start alone can take
// many seconds, so each wait gets two minutes, and the test enough for all of
// its waits in a row. A healthy run ends as soon as the processes answer.
const processWaitMs = 120_000
const testTimeoutMs = 600_000

test.skipIf(binary === null).each([
  { scenario: 'start', handoff: 'detach' },
  { scenario: 'start', handoff: 'kill' },
  { scenario: 'reload', handoff: 'detach' },
  { scenario: 'reload', handoff: 'kill' },
  { scenario: 'reload-gate', handoff: 'kill' }
] as const)(
  '$scenario remains once-only across host $handoff',
  async ({ scenario, handoff }) => {
    if (binary === null) throw new Error('Missing Keeper binary')
    const root = await mkdtemp(join(testTempRoot(), 'hyper-once-only-'))
    const children: ReturnType<typeof fork>[] = []
    const spawn = (role: string) => {
      const child = fork(fixture, [root, binary, role, scenario], {
        execArgv: [],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc']
      })
      children.push(child)
      const messages: Array<{
        type: string
        result?: string
        message?: string
      }> = []
      let stderr = ''
      child.on('message', value =>
        messages.push(value as (typeof messages)[number])
      )
      child.stderr?.on('data', value => {
        stderr += String(value)
      })
      const exited = once(child, 'exit')
      const wait = async (type: string) => {
        await vi.waitFor(
          () =>
            expect(
              messages.find(item => item.type === type),
              stderr
            ).toBeDefined(),
          { timeout: processWaitMs }
        )
        return messages.find(item => item.type === type)!
      }
      return { child, messages, exited, wait }
    }
    let b: ReturnType<typeof spawn> | undefined
    try {
      const a = spawn('a')
      if (scenario === 'reload-gate') await a.wait('before-retry')
      else {
        await a.wait('ready')
        await vi.waitFor(() => stat(join(root, 'submitted')), {
          timeout: processWaitMs
        })
      }
      if (handoff === 'detach') {
        a.child.send('detach')
        await a.wait('detached')
      } else a.child.kill('SIGKILL')
      await a.exited
      b = spawn('b')
      await b.wait('ready')
      if (scenario === 'start') {
        b.child.send('stop')
        await new Promise(resolve => setTimeout(resolve, 150))
        expect(b.messages.find(item => item.type === 'stopped')).toBeUndefined()
        await writeFile(join(root, 'start-turn'), '')
        expect(await b.wait('stopped')).toMatchObject({ result: 'stopped' })
        expect(await readFile(join(root, 'interrupts'), 'utf8')).toBe('turn\n')
      } else {
        await vi.waitFor(() => stat(join(root, 'submitted')), {
          timeout: processWaitMs
        })
        expect(
          (await readFile(join(root, 'writes'), 'utf8')).trim().split('\n')
        ).toHaveLength(2)
        await writeFile(join(root, 'start-turn'), '')
      }
    } finally {
      await writeFile(join(root, 'start-turn'), '').catch(() => undefined)
      if (b?.child.connected) {
        b.child.send('close')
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
