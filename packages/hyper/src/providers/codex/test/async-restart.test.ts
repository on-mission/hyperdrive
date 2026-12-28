import { type ChildProcess, fork } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, inject, test } from 'vitest'
import { prepareSocketRoot } from '../../../platform/host.js'
import {
  testAgentEnvironment,
  testSocketRoot,
  testTempRoot
} from '../../../test/temp-root.js'

const keeper = inject('hyperKeeperBinary')
const it = test.skipIf(keeper === null)

it('an async question survives its settled turn and host death', async () => {
  const root = await mkdtemp(join(testTempRoot(), 'hxar-'))
  await prepareSocketRoot(testSocketRoot(root))
  const children: ChildProcess[] = []
  const launch = (side: 'A' | 'B') => {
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
          CODEX_LIVE_SIDE: side,
          CODEX_LIVE_CASE: 'async-offline'
        },
        stdio: ['ignore', 'ignore', 'pipe', 'ipc']
      }
    )
    children.push(child)
    const messages: Array<Record<string, unknown>> = []
    let errors = ''
    child.stderr?.on('data', data => {
      errors += String(data)
    })
    child.on('message', value =>
      messages.push(value as Record<string, unknown>)
    )
    const wait = async (type: string, text?: string) => {
      const until = Date.now() + 20000
      while (Date.now() < until) {
        const hit = messages.find(
          message =>
            message['type'] === type &&
            (text === undefined || message['text'] === text)
        )
        if (hit) return hit
        const failure = messages.find(message => message['type'] === 'error')
        if (failure || child.exitCode !== null)
          throw new Error(`${JSON.stringify(failure)} ${errors}`)
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      throw new Error(`timed out waiting for ${type}/${text}: ${errors}`)
    }
    return { child, wait }
  }
  try {
    const a = launch('A')
    await a.wait('question', 'Continue?')
    await a.wait('turn-end')
    a.child.kill('SIGKILL')
    await new Promise<void>(resolve => a.child.once('exit', () => resolve()))
    const b = launch('B')
    await b.wait('question', 'Continue?')
    b.child.send({ type: 'answer' })
    await b.wait('answer-result')
    const answer = await b.wait('async-answer')
    expect(answer['questionId']).toBe('async:async-item')
    expect(answer['text']).toBe('Yes')
    await b.wait('turn-end')
    const replies = (await readFile(join(root, 'async-replies'), 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line))
    expect(replies).toEqual([
      [{ type: 'text', text: 'Yes', text_elements: [] }]
    ])
    b.child.send({ type: 'finish' })
    await new Promise<void>(resolve => b.child.once('exit', () => resolve()))
  } finally {
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL')
    await rm(root, { recursive: true, force: true })
  }
}, 60000)
