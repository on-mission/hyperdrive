import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, onTestFinished, test } from 'vitest'
import type { JsonValue } from '../../events/values.js'
import { incarnation, sessionId } from '../../test/fake-keeper.js'
import { fixtureDefinition } from '../../test/fake-provider.js'
import { DurableSessionStore } from '../session-store.js'
import { keeperWith, runCatchUp } from './pump-batches-rows.js'

const fixture = fileURLToPath(
  new URL('./pump-batches-kill.fixture.ts', import.meta.url)
)
const freshDirectory = () => {
  const root = mkdtempSync(join(tmpdir(), 'hyper-batches-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, 'session')
  DurableSessionStore.create<JsonValue>(
    directory,
    fixtureDefinition(sessionId, incarnation, {}, { hash: '', tools: [] })
  ).close()
  return directory
}

// Polls until the condition holds.
const waitFor = async (condition: () => boolean) => {
  for (let i = 0; i < 2000 && !condition(); i++)
    await new Promise(resolve => setTimeout(resolve, 5))
  expect(condition()).toBe(true)
}

/** Keys the restarted catch-up saves, once its final commit is written. */
const finish = async (directory: string, settled: boolean) => {
  const store = DurableSessionStore.open<JsonValue>(directory)
  const saved: string[] = []
  let done = false
  const { result, controller } = runCatchUp(store, keeperWith(3000, settled), {
    saved: batch => {
      for (const { key } of batch.display) saved.push(String(key))
    },
    commit: batch => {
      for (const { key } of batch.display) saved.push(String(key))
      done = true
    }
  })
  await waitFor(() => done)
  controller.abort()
  await result
  store.close()
  return { saved }
}

test.each([
  { killAt: 2, phase: 'after' as const, settled: true },
  { killAt: 3, phase: 'before' as const, settled: true },
  // A turn that ends while its background work goes on: its completion is
  // kept for the final commit, so batches stop before it.
  { killAt: 2, phase: 'after' as const, settled: false }
])('a real store killed at batch $killAt ($phase its write, settled $settled) resumes with nothing doubled', async ({
  killAt,
  phase,
  settled
}) => {
  // A whole catch-up, in its own store, for comparison.
  const whole = freshDirectory()
  const wholeStore = DurableSessionStore.open<JsonValue>(whole)
  const wholeKeys: string[] = []
  let wholeDone = false
  const run = runCatchUp(wholeStore, keeperWith(3000, settled), {
    saved: batch => {
      for (const { key } of batch.display) wholeKeys.push(String(key))
    },
    commit: batch => {
      for (const { key } of batch.display) wholeKeys.push(String(key))
      wholeDone = true
    }
  })
  await waitFor(() => wholeDone)
  run.controller.abort()
  await run.result
  wholeStore.close()

  // The killed child: the batches it reported as saved are the ones on disk.
  const directory = freshDirectory()
  const child = fork(
    fixture,
    [directory, String(killAt), phase, settled ? 'settled' : 'unsettled'],
    { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }
  )
  const reported: { type: string; savedSeq?: number; keys?: string[] }[] = []
  child.on('message', message => {
    reported.push(message as never)
    // The child is stopped at its kill point and writes nothing more: this kill
    // is abrupt, and works the same on Windows, where a self-kill reports no signal.
    if ((message as { type?: string }).type === 'kill-point')
      child.kill('SIGKILL')
  })
  const [code, signal] = await once(child, 'exit')
  expect(signal ?? code).toBe('SIGKILL')
  const savedBefore = reported.filter(message => message.type === 'saved')
  expect(savedBefore.length).toBe(phase === 'after' ? killAt : killAt - 1)

  // Reopened: the saved position is the last batch the child reported.
  const reopened = DurableSessionStore.open<JsonValue>(directory)
  const savedSeq = reopened.state().savedSeq
  reopened.close()
  expect(savedSeq).toBe(savedBefore.at(-1)?.savedSeq ?? null)
  const beforeKeys = savedBefore.flatMap(message => message.keys ?? [])

  // The restart saves the rest. Nothing it saves repeats what was saved.
  const after = await finish(directory, settled)
  expect(after.saved.filter(key => beforeKeys.includes(key))).toEqual([])
  // Together, what was saved is what an uninterrupted catch-up saves.
  expect([...beforeKeys, ...after.saved].sort()).toEqual([...wholeKeys].sort())
  expect(new Set([...beforeKeys, ...after.saved]).size).toBe(
    beforeKeys.length + after.saved.length
  )
}, 60_000)
