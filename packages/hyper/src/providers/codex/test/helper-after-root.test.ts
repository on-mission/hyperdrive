import { fork } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, inject, test, vi } from 'vitest'
import { prepareSocketRoot } from '../../../platform/host.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../../test/temp-root.js'

const keeper = inject('hyperKeeperBinary')
const it = test.skipIf(keeper === null)

it('helper callbacks remain tied to its live turn after the root ends', async () => {
  const root = await mkdtemp(join(testTempRoot(), 'hxhr-'))
  await prepareSocketRoot(testSocketRoot(root))
  const child = fork(
    fileURLToPath(new URL('./live-host.ts', import.meta.url)),
    [],
    {
      execArgv: ['--import', 'tsx'],
      env: {
        ...testAgentEnvironment(),
        ...process.env,
        HYPER_KEEPER_TEST_BINARY: keeper!,
        CODEX_LIVE_ROOT: root,
        CODEX_LIVE_SIDE: 'A',
        CODEX_LIVE_CASE: 'helper-offline'
      },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc']
    }
  )
  const messages: Array<Record<string, unknown>> = []
  let errors = ''
  child.stderr?.on('data', data => {
    errors += String(data)
  })
  child.on('message', value => messages.push(value as Record<string, unknown>))
  try {
    await vi.waitFor(
      async () => {
        const text = await readFile(join(root, 'helper-replies'), 'utf8')
        expect(text.trim().split('\n')).toHaveLength(3)
      },
      { timeout: 20000 }
    )
    const replies = (await readFile(join(root, 'helper-replies'), 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line))
    expect(replies).toEqual([
      {
        id: 1,
        result: {
          success: true,
          contentItems: [{ type: 'inputText', text: 'pong' }]
        }
      },
      { id: 2, result: { decision: 'accept' } },
      { id: 3, result: { answers: { q: { answers: ['yes'] } } } }
    ])
    const callbacks = messages.filter(
      message =>
        message['type'] === 'helper-request' ||
        message['type'] === 'host-tool-called'
    )
    expect(callbacks).toHaveLength(3)
    for (const callback of callbacks)
      expect(callback['origin']).toMatchObject({
        helperId: expect.any(String),
        turnId: expect.any(String)
      })
    const helperTurn = (callbacks[0]?.['origin'] as { turnId: string }).turnId
    const rootEnd = messages.findIndex(
      message =>
        message['type'] === 'observed-turn-completed' &&
        message['turn'] !== helperTurn
    )
    const firstCallback = messages.findIndex(
      message => message['type'] === 'host-tool-called'
    )
    expect(rootEnd).toBeGreaterThanOrEqual(0)
    expect(firstCallback).toBeGreaterThan(rootEnd)
    for (const callback of callbacks)
      expect(callback['origin']).toMatchObject({ turnId: helperTurn })
    await vi.waitFor(
      () =>
        expect(messages.some(message => message['type'] === 'turn-end')).toBe(
          true
        ),
      { timeout: 10000 }
    )
    child.send({ type: 'finish' })
    await new Promise<void>(resolve => child.once('exit', () => resolve()))
  } catch (error) {
    throw new Error(
      `${String(error)} messages=${JSON.stringify(messages)} stderr=${errors}`
    )
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL')
    await rm(root, { recursive: true, force: true })
  }
}, 30000)
