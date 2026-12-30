import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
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
  { ending: 'detach', waitAt: 'identify' },
  { ending: 'detach', waitAt: 'commit' },
  { ending: 'take-away', waitAt: 'identify' },
  { ending: 'take-away', waitAt: 'commit' }
])('$ending at $waitAt preserves exactly one copy of each event', async ({
  ending,
  waitAt
}) => {
  const detaching = ending === 'detach'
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
  const takeAway = createTakeAway({
    processes: {
      connect: async () => ({ ...keeper.connect(), close() {} }),
      exited: async () => {},
      stop: async () => {}
    },
    lifecycle: { attachSignal: () => undefined },
    stopSignals: { wait: (_id: string, stop: () => Promise<void>) => stop() },
    roster,
    runner,
    providerFor: () => provider
  } as never)
  const stop = async () => {
    if (!detaching) return takeAway(directory, sessionId, 'candidate')
    const live = roster.get(sessionId, 'candidate')!
    live.controller.abort()
    await live.result
    live.dispose()
    roster.remove(sessionId, 'candidate')
  }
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
  const identifying = Promise.withResolvers<void>()
  let stallIdentify = false
  let pending: number | undefined
  let stopping: Promise<void> | undefined
  const client = {
    ...port,
    identify: () => {
      if (!stallIdentify) return port.identify()
      identifying.resolve()
      return withheld.promise
    },
    close: vi.fn((reason?: unknown) => {
      withheld.reject(reason ?? Error('Keeper control connection closed'))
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
    } else {
      await setImmediate()
      stallIdentify = true
      const live = roster.get(sessionId, 'candidate')!
      void live.commands
        .send('interrupt', { type: 'interrupt' })
        .catch(() => {})
      await identifying.promise
    }
    pending = keeper.inbound(
      line({ type: 'event', item: 'during-shutdown', text: 'pending' })
    )
    if (waitAt === 'commit') await reachedCommit.promise
    stopping = stop()
    void stopping.catch(() => undefined)
    // A row that becomes durable only after the stop was asked for.
    const late = keeper.inbound(
      line({ type: 'event', item: 'late', text: 'late' })
    )
    await clientClosed.promise
    if (waitAt === 'commit') {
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
      const saved = reopened.state().savedSeq!
      if (detaching) expect(saved).toBeLessThan(late)
      else expect(saved).toBe(late)
      const historyBeforeReplay = reopened.historyRevision()
      const reconnect = { ...keeper.connect(), close() {} }
      handedOff = true
      await expect(
        runner.run(reopened, reconnect as KeeperClient, provider, false)
      ).resolves.toBeNull()
      expect(reopened.state().savedSeq).toBe(late)
      expect(display(reopened)).toMatchObject([
        { event: { text: 'committed' } },
        { event: { text: 'pending' } },
        { event: { text: 'late' } }
      ])
      expect(reopened.historyRevision()).toBe(
        historyBeforeReplay + (detaching ? 1 : 0)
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
