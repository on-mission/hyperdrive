import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test, vi } from 'vitest'
import { summarizeRange } from '../../conversation/summarize.js'
import { turns } from '../../conversation/test/history-fixture.js'
import type { JsonValue, SessionId } from '../../events/values.js'
import { incarnation } from '../../test/fake-keeper.js'
import { fakeProvider, fixtureDefinition } from '../../test/fake-provider.js'
import { testTempRoot } from '../../test/temp-root.js'
import { createFork } from '../change/fork.js'
import { createKeeperHost } from '../host.js'
import { DurableSessionStore } from '../session-store.js'

vi.mock('../../keeper/client.js', async original => ({
  ...(await original<object>()),
  connectKeeper: async () => null,
  spawnKeeper: async () => {
    throw new Error('admitted')
  }
}))

const sessionId = 'session-1' as SessionId

/** A stopped conversation whose provider forks in the new agent. */
const conversation = async () => {
  const directory = await mkdtemp(join(testTempRoot(), 'fork-'))
  const session = join(directory, 'sessions', sessionId)
  const store = DurableSessionStore.create(
    session,
    fixtureDefinition(
      sessionId,
      incarnation,
      { folder: directory },
      { tools: [], hash: 'none' }
    )
  )
  store.appendHistory(
    'turns',
    turns(['one', 'two', 'three']) as unknown as JsonValue[]
  )
  store.setInitialResume({ vendorSessionId: 'source' })
  store.close()
  const provider = fakeProvider()
  const host = createKeeperHost({
    directory,
    socketRoot: directory,
    keeperBinary: 'unused',
    nodeBinary: process.execPath,
    providers: [
      {
        ...provider,
        support: {
          ...provider.support,
          fork: { latest: true, throughTurn: true, ephemeral: false }
        },
        agent: { ...provider.agent, forkRunsIn: 'candidate' }
      }
    ]
  })
  await host.attach({ lockTimeoutMs: 100 })
  return {
    host,
    rewrite: () => {
      const before = host.historySnapshot(sessionId).historyRevision
      const db = new DatabaseSync(join(session, 'session.sqlite'))
      db.exec('UPDATE history SET position = position')
      db.close()
      expect(host.historySnapshot(sessionId).historyRevision).toBe(before)
    },
    close: async () => {
      await host.release()
      await rm(directory, { recursive: true, force: true })
    }
  }
}

test('a summary fork planned from rows rewritten since is refused', async () => {
  const { host, rewrite, close } = await conversation()
  try {
    const summarize = (planned: () => void) =>
      summarizeRange(
        {
          ...host,
          // Asked once the plan is read, before the fork.
          forksAsItIs: async id => {
            planned()
            return host.forksAsItIs(id)
          }
        },
        { sessionId, below: { messageId: 'message-2' }, fallback: false },
        { sessionDirectory: () => '', scratchTarget: async source => source }
      )
    await expect(summarize(() => undefined)).resolves.toMatchObject({
      reason: 'admitted'
    })
    await expect(summarize(rewrite)).resolves.toMatchObject({
      reason: 'The source conversation changed.'
    })
  } finally {
    await close()
  }
})

test('a source agent is not asked to fork rows rewritten since', async () => {
  const asked: unknown[] = []
  let epoch = 'planned'
  const store = {
    definition: { incarnation },
    state: () => ({ activeTurnId: null }),
    fork: () => undefined,
    saveFork: (_id: string, input: unknown) => asked.push(input)
  }
  const live = {
    store,
    forkSupport: { latest: true, throughTurn: true, runsIn: 'source' },
    requests: new Map(),
    forkReplies: new Map(),
    commands: {
      send: async () => ({ refused: 'asked', delivery: 'not-written' }),
      notify: () => undefined
    }
  }
  const fork = createFork({
    roster: { get: () => live },
    lifecycle: {
      phase: () => 'live',
      duringWork: <T>(work: () => Promise<T>) => work()
    },
    gates: {},
    files: { withEach: () => [] },
    history: { epoch: () => epoch }
  } as never)
  const expected = { incarnation, historyRevision: 1 }
  const input = {
    sessionId,
    operationId: 'operation',
    point: { kind: 'latest' as const }
  }
  const request = { ...input, expected: { ...expected, epoch } }
  await expect(fork(request, true)).resolves.toEqual({ refused: 'asked' })
  expect(asked[0]).toEqual({ ...input, expected })
  epoch = 'rewritten'
  asked.length = 0
  await expect(fork(request, true)).resolves.toMatchObject({
    refused: { code: 'source-changed' }
  })
  expect(asked).toEqual([])
})
