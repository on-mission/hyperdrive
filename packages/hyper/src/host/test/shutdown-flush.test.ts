import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { KeeperClient } from '../../keeper/client.js'
import { FakeKeeper, incarnation, sessionId } from '../../test/fake-keeper.js'
import {
  fakeProvider,
  fixtureDefinition,
  line
} from '../../test/fake-provider.js'
import { createAgentRunner, type LiveAgent } from '../agent/live.js'
import { createTakeAway } from '../change/take-away.js'
import { createGates } from '../gates.js'
import { createRoster } from '../roster.js'
import { DurableSessionStore } from '../session-store.js'

test.each([
  { waitAt: 'identify', savedOnShutdown: false },
  { waitAt: 'commit', savedOnShutdown: true }
])('shutdown timeout at $waitAt preserves exactly one copy of each event', async ({
  waitAt,
  savedOnShutdown
}) => {
  const directory = await mkdtemp(join(tmpdir(), 'hyper-shutdown-flush-'))
  const store = DurableSessionStore.create(
    directory,
    fixtureDefinition(
      sessionId,
      incarnation,
      { folder: directory },
      {
        tools: [],
        hash: 'none'
      }
    )
  )
  const closeStore = vi.spyOn(store, 'close')
  const keeper = new FakeKeeper()
  const provider = fakeProvider()
  const roster = createRoster<LiveAgent>()
  const takeAway = createTakeAway({
    processes: { connect: async () => null, exited: async () => {} },
    lifecycle: { attachSignal: () => undefined },
    roster,
    providerFor: () => provider
  } as never)
  const runner = createAgentRunner({
    hooks: {},
    roster,
    gates: createGates(),
    lifecycle: {
      phase: () => 'live',
      epoch: () => 1,
      signal: () => new AbortController().signal
    }
  } as never)
  const stop = () => takeAway(directory, sessionId, 'candidate')
  const display = (saved: typeof store) =>
    saved
      .history()
      .flatMap(row => (row.type === 'batch' ? row.batch.display : []))

  const committed = keeper.inbound(
    line({ type: 'event', item: 'before-shutdown', text: 'committed' })
  )
  const port = keeper.connect()
  const withheld = Promise.withResolvers<never>()
  void withheld.promise.catch(() => undefined)
  const allowCommit = Promise.withResolvers<void>()
  const reachedCommit = Promise.withResolvers<void>()
  const clientClosed = Promise.withResolvers<void>()
  let pending: number | undefined
  let stopping: Promise<void> | undefined
  const client = {
    ...port,
    identify: () => {
      if (stopping === undefined) return port.identify()
      // Add a durable row during the shutdown sample so the live pump could
      // not have persisted it before aborting.
      pending = keeper.inbound(
        line({ type: 'event', item: 'during-shutdown', text: 'pending' })
      )
      return waitAt === 'identify' ? withheld.promise : port.identify()
    },
    close: vi.fn(() => {
      withheld.reject(Error('Keeper control connection closed'))
      clientClosed.resolve()
    })
  }
  try {
    await expect(
      runner.run(store, client as unknown as KeeperClient, provider, false)
    ).resolves.toBeNull()
    expect(store.state().savedSeq).toBe(committed)
    expect(display(store)).toMatchObject([{ event: { text: 'committed' } }])

    if (waitAt === 'commit') {
      const commit = store.commit.bind(store)
      vi.spyOn(store, 'commit').mockImplementation(async (...args) => {
        reachedCommit.resolve()
        await allowCommit.promise
        return commit(...args)
      })
    }
    stopping = stop()
    void stopping.catch(() => undefined)
    if (waitAt === 'commit') {
      await Promise.race([
        reachedCommit.promise,
        stopping.then(() => {
          throw Error('the shutdown flush did not reach commit')
        })
      ])
      await clientClosed.promise
      expect(closeStore).not.toHaveBeenCalled()
      expect(store.state().savedSeq).toBe(committed)
      allowCommit.resolve()
    }
    await stopping
    expect(pending).toBeGreaterThan(committed)
    expect(client.close).toHaveBeenCalledOnce()
    expect(closeStore).toHaveBeenCalledOnce()

    const reopened = DurableSessionStore.open(directory)
    let handedOff = false
    try {
      expect(reopened.state().savedSeq).toBe(
        savedOnShutdown ? pending : committed
      )
      const historyBeforeReplay = reopened.historyRevision()
      const reconnect = { ...keeper.connect(), close() {} }
      handedOff = true
      await expect(
        runner.run(reopened, reconnect as KeeperClient, provider, false)
      ).resolves.toBeNull()
      expect(reopened.state().savedSeq).toBe(pending)
      expect(display(reopened)).toMatchObject([
        { event: { text: 'committed' } },
        { event: { text: 'pending' } }
      ])
      expect(reopened.historyRevision()).toBe(
        historyBeforeReplay + (savedOnShutdown ? 0 : 1)
      )
    } finally {
      if (!handedOff) reopened.close()
      else if (roster.get(sessionId, 'candidate')?.store === reopened)
        await stop()
    }
  } finally {
    allowCommit.resolve()
    withheld.reject(Error('fixture cleanup'))
    await stopping?.catch(() => undefined)
    if (roster.get(sessionId, 'candidate') !== undefined) await stop()
    await rm(directory, { recursive: true, force: true })
  }
})
