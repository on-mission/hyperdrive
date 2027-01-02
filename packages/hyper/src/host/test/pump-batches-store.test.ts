import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, onTestFinished, test } from 'vitest'
import type { JsonValue } from '../../events/values.js'
import type { Incarnation } from '../../keeper/record.js'
import { incarnation, sessionId } from '../../test/fake-keeper.js'
import { fakeProvider, fixtureDefinition } from '../../test/fake-provider.js'
import { handoffDelivered } from '../files/pending-handoff.js'
import { createSessionFiles } from '../files/session-files.js'
import { createKeeperHost } from '../host.js'
import { DurableSessionStore, type ReplacementPlan } from '../session-store.js'
import { driveCatchUp, driveRecord, turnIds } from './pump-batches-drive.js'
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
    fixtureDefinition(
      sessionId,
      incarnation,
      { folder: '/' },
      { hash: '', tools: [] }
    )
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

test.each([
  false,
  true
])('reopening without Keeper recovers a killed handoff delivery (index already updated: %s)', async indexUpdated => {
  const root = mkdtempSync(join(tmpdir(), 'hyper-handoff-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const files = createSessionFiles({ sessionsRoot: join(root, 'sessions') })
  const definition = fixtureDefinition(
    sessionId,
    incarnation,
    {},
    { hash: '', tools: [] }
  )
  const directory = files.incarnation(sessionId, incarnation)
  const plan: ReplacementPlan = {
    input: {
      sessionId,
      operationId: 'handoff',
      expected: { incarnation, historyRevision: 0 },
      mode: { kind: 'fresh' },
      historyChange: null,
      firstPrompt: { text: 'carried work' }
    },
    definition,
    result: {
      from: 'source' as Incarnation,
      to: incarnation,
      status: 'confirmed',
      firstPrompt: 'pending'
    },
    step: 'committed'
  }
  const store = DurableSessionStore.create<JsonValue>(directory, definition)
  store.loadLegacyHandoff(plan)
  store.close()
  const index = DurableSessionStore.create(files.root(sessionId), {
    ...definition,
    incarnation: 'source' as Incarnation
  })
  files.promoteReplacement(index, plan, 1, false)
  index.close()

  const child = fork(fixture, [directory, '1', 'handoff'], {
    execArgv: [],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc']
  })
  child.on('message', message => {
    if ((message as { type?: string }).type === 'kill-point')
      child.kill('SIGKILL')
  })
  const [code, signal] = await once(child, 'exit')
  expect(signal ?? code).toBe('SIGKILL')

  const reopened = DurableSessionStore.open<JsonValue>(directory)
  try {
    expect(reopened.state().pendingHandoff).toBeNull()
    expect(reopened.hasCompletedTurn('one')).toBe(true)
    const indexStatus = () =>
      files.withIndex(
        sessionId,
        index => index.replacements()[0]?.result.firstPrompt
      )
    expect(indexStatus()).toBe('pending')
    const deliver = (handoff: Parameters<typeof handoffDelivered>[2]) =>
      handoffDelivered(files, sessionId, handoff)
    // A failure after the index write also leaves a retryable marker.
    if (indexUpdated) {
      expect(() =>
        reopened.finishHandoffDelivery(handoff => {
          deliver(handoff)
          throw new Error('interrupted after index write')
        })
      ).toThrow('interrupted after index write')
      expect(indexStatus()).toBeUndefined()
    }
    expect(reopened.state().deliveredHandoff).toBeDefined()
  } finally {
    reopened.close()
  }
  const gone: string[] = []
  const host = createKeeperHost({
    directory: root,
    socketRoot: root,
    keeperBinary: 'unused',
    nodeBinary: process.execPath,
    providers: [fakeProvider()],
    onAgentGone: async id => {
      gone.push(id)
    }
  })
  try {
    await host.attach({ lockTimeoutMs: 100 })
    expect(gone).toEqual([sessionId])
    expect(
      host.getConversationReplacement(plan.input)?.result.firstPrompt
    ).toBeUndefined()
    await expect(host.replaceConversation(plan.input)).resolves.toEqual({
      from: plan.result.from,
      to: plan.result.to,
      status: 'confirmed'
    })
    expect(
      files.withActive(sessionId, store => store.state().deliveredHandoff)
    ).toBeUndefined()
  } finally {
    await host.release()
  }
}, 60_000)

type DriveNotice =
  | { type: 'display'; keys: string[]; completed: unknown[] }
  | { type: 'disposition'; id: string }
  | { type: 'handoff'; text: string }
  | { type: 'steer' }
  | {
      type: 'completion'
      turnId: string
      saved: boolean
      openSteers: boolean
      openPrompt: boolean
    }

const setupDrive = async (directory: string) => {
  const store = DurableSessionStore.open<JsonValue>(directory)
  store.stageCreation(
    {
      providerId: 'fake',
      settings: { folder: '/' },
      declaredTools: { hash: '', tools: [] }
    },
    [],
    undefined,
    'carried work'
  )
  const keeper = await driveRecord(store)
  store.close()
  return keeper
}

const resumeDrive = async (
  directory: string,
  keeper: Awaited<ReturnType<typeof driveRecord>>
) => {
  const store = DurableSessionStore.open<JsonValue>(directory)
  const notices: DriveNotice[] = []
  try {
    const result = await driveCatchUp(
      store,
      keeper,
      {
        onCommit: (_id, batch) => {
          notices.push({
            type: 'display',
            keys: batch.display.map(item => String(item.key)),
            completed: batch.display.flatMap(({ event }) =>
              event.type === 'turn.completed' ? [event['turnId']] : []
            )
          })
        },
        onSteer: () => {
          notices.push({ type: 'steer' })
        },
        onAnswerFailure: (_id, id) => {
          notices.push({ type: 'disposition', id })
        }
      },
      {
        handoff: handoff => {
          notices.push({ type: 'handoff', text: handoff.text })
        },
        committed: async (batch, live) => {
          for (const turnId of batch.completedTurns ?? []) {
            notices.push({
              type: 'completion',
              turnId,
              saved: store.hasCompletedTurn(turnId),
              openSteers: live.steers.any(),
              openPrompt: live.prompts.has(`prompt-${turnId}`)
            })
          }
        }
      }
    )
    expect(result).toBeNull()
    expect(keeper.calls).toEqual([])
    return {
      notices,
      state: store.state(),
      splitReceipt: (await store.ledger.getCommand('split-command'))?.result,
      hostToolsReceipt: (await store.ledger.getCommand('host-tools'))?.result,
      unknownSteer: (await store.ledger.getCommand('unknown-steer'))?.result,
      commands: await Promise.all(
        turnIds.flatMap(turnId =>
          ['answer', 'prompt', 'steer'].map(kind =>
            store.ledger.getCommand(`${kind}-${turnId}`)
          )
        )
      ),
      history: store.history().flatMap(entry =>
        entry.type === 'batch'
          ? entry.batch.display.map(item => {
              const { at: _at, ...event } = item.event
              return { key: item.key, event }
            })
          : []
      )
    }
  } finally {
    store.close()
  }
}

test.each([
  2, 3
])('the drive resumes a catch-up killed after %i finished turns with the same settlement', async killAt => {
  const wholeDirectory = freshDirectory()
  const whole = await resumeDrive(
    wholeDirectory,
    await setupDrive(wholeDirectory)
  )
  const directory = freshDirectory()
  const keeper = await setupDrive(directory)
  const child = fork(fixture, [directory, String(killAt), 'drive'], {
    execArgv: [],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc']
  })
  const before: DriveNotice[] = []
  child.on('message', message => {
    if ((message as { type?: string }).type === 'kill-point')
      child.kill('SIGKILL')
    else before.push(message as DriveNotice)
  })
  const [code, signal] = await once(child, 'exit')
  expect(signal ?? code).toBe('SIGKILL')

  // The first two turns are unsettled. The third establishes a replay
  // boundary after the first action of a command that still needs its receipt.
  const partial = DurableSessionStore.open<JsonValue>(directory)
  try {
    expect(partial.state().settled).toHaveLength(killAt - 2)
    expect(partial.hasCompletedTurn('one')).toBe(true)
    expect(partial.hasCompletedTurn('two')).toBe(true)
    expect(partial.hasCompletedTurn('three')).toBe(killAt === 3)
    if (killAt === 3) {
      expect(partial.state().receiptCheckpoint).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: expect.stringContaining('split-command/0')
          }),
          expect.objectContaining({
            id: expect.stringContaining('host-tools/0'),
            delivery: expect.objectContaining({ state: 'written' })
          })
        ])
      )
      const hostTools = await partial.ledger.getCommand('host-tools')
      expect(hostTools).toMatchObject({ id: 'host-tools' })
      expect(hostTools?.result).toBeUndefined()
    }
    expect(partial.state().pendingHandoff).toBeNull()
  } finally {
    partial.close()
  }
  const resumed = await resumeDrive(directory, keeper)
  expect(resumed.history).toEqual(whole.history)
  expect(resumed.state).toEqual(whole.state)
  expect(resumed.commands).toEqual(whole.commands)
  expect(whole.splitReceipt).toEqual({ delivery: 'written' })
  expect(resumed.splitReceipt).toEqual(whole.splitReceipt)
  expect(whole.hostToolsReceipt).toEqual({ delivery: 'written' })
  expect(resumed.hostToolsReceipt).toEqual(whole.hostToolsReceipt)
  const notices = [...before, ...resumed.notices]
  expect(notices).toEqual(whole.notices)
  expect(notices.filter(notice => notice.type === 'handoff')).toEqual([
    { type: 'handoff', text: 'carried work' }
  ])
  const keys = notices.flatMap(notice =>
    notice.type === 'display' ? notice.keys : []
  )
  expect(new Set(keys).size).toBe(keys.length)
  for (const turnId of turnIds) {
    const completionAt = notices.findIndex(
      notice => notice.type === 'completion' && notice.turnId === turnId
    )
    const dispositionAt = notices.findIndex(
      notice =>
        notice.type === 'disposition' && notice.id === `answer-${turnId}`
    )
    expect(dispositionAt).toBeGreaterThanOrEqual(0)
    const displayAt = notices.findIndex(
      notice => notice.type === 'display' && notice.completed.includes(turnId)
    )
    expect(displayAt).toBeGreaterThan(dispositionAt)
    expect(completionAt).toBeGreaterThan(displayAt)
    if (turnId === 'one')
      expect(displayAt).toBeGreaterThan(
        notices.findIndex(notice => notice.type === 'handoff')
      )
    expect(notices[completionAt]).toEqual({
      type: 'completion',
      turnId,
      saved: true,
      openSteers: false,
      openPrompt: false
    })
    const answer = resumed.commands.find(
      command => command?.id === `answer-${turnId}`
    )
    expect(answer?.result).toMatchObject({
      delivery: 'written',
      disposition: 'rejected'
    })
  }
}, 60_000)
